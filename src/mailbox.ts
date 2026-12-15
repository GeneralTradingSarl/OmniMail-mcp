import { randomInt } from "node:crypto";
import type { App } from "./app.js";
import type { Row } from "./store/db.js";
import { j } from "./store/db.js";
import type { MailboxAction, NormalizedMessage } from "./types.js";
import { ingestBatch } from "./ingest.js";
import { safeError } from "./sync.js";

/**
 * Mailbox changes: archive, Trash, restore, read status, labels and folders.
 *
 * Safety model:
 *  - Every action but one is reversible. "trash" moves mail to the provider's Trash
 *    (Gmail keeps it 30 days).
 *  - The one permanent action is emptying Trash, and it takes two steps:
 *    prepareEmptyTrash lists what is in Trash and returns a code; emptyTrash with
 *    that code and confirm: true deletes exactly the listed messages, nothing
 *    trashed later. The code is single use and valid 10 minutes.
 *  - The MCP tool for Trash needs confirm: true; the agent must show the user
 *    which messages first.
 *  - The user can switch all mailbox changes off on their own computer with
 *    `omnimail config mailbox-changes off`; the server cannot switch it back on.
 *  - At most MAX_BATCH messages per call, and every result returns refs to undo.
 *  - Each change is written to the audit log.
 */

export const MAX_BATCH = 100;

const UNDO: Record<MailboxAction["kind"], string> = {
  archive: "organize_emails with action restore and these refs puts them back in the inbox.",
  trash: "organize_emails with action restore and each restoreRef brings the message back to the inbox. Trash is emptied by the provider after a while (30 days on Gmail).",
  restore: "organize_emails with action archive or move, or trash_emails, puts them back.",
  read: "organize_emails with the opposite action (mark_read or mark_unread) undoes this.",
  label: "organize_emails with action label and add and remove swapped undoes this.",
  move: "organize_emails with action restore and each newRef puts the message back in the inbox.",
};

export function mailboxChangesAllowed(app: App) {
  if (!app.mailboxChangesEnabled) {
    throw new Error("Mailbox changes are turned off for this OmniMail install. Nothing was changed. The user can turn them on with `omnimail config mailbox-changes on` on their own computer.");
  }
}

/** Split a message ref "acc_x:providerId" into its account and provider id. */
export function splitRef(ref: string): { accountId: string; providerId: string } {
  const i = ref.indexOf(":");
  if (i <= 0 || i === ref.length - 1) throw new Error(`"${ref}" is not a message ref (expected acc_x:id).`);
  return { accountId: ref.slice(0, i), providerId: ref.slice(i + 1) };
}

/** Remove one message from the local index only. The mailbox is not touched. */
export function forgetMessage(app: App, ref: string) {
  app.store.tx(() => {
    app.store.run("DELETE FROM messages_fts WHERE ref = ?", ref);
    app.store.run("DELETE FROM messages WHERE ref = ?", ref); // cascades to refs, recipients, attachments
  });
}

/** Put a message (fetched again from the provider) into the index, keeping its old conversation and memory links. */
function reindex(app: App, accountId: string, msg: NormalizedMessage, old?: Row): string | null {
  if (old) forgetMessage(app, old.ref);
  const res = ingestBatch(app.store, accountId, app.accounts.ownAddresses(accountId), [msg], app.accounts.allOwnAddresses());
  const newRef = res.refs[0] ?? null;
  if (!newRef || !old) return newRef;
  const conv = app.store.get("SELECT conversation_id FROM messages WHERE ref = ?", newRef)?.conversation_id;
  if (conv && conv !== old.conversation_id) {
    app.store.run("UPDATE messages SET conversation_id = ? WHERE conversation_id = ?", old.conversation_id, conv);
  }
  for (const n of app.store.all("SELECT id, source_refs FROM memory WHERE source_refs LIKE ?", `%${old.ref}%`)) {
    const refs = j<string[]>(n.source_refs, []).map((r) => (r === old.ref ? newRef : r));
    app.store.run("UPDATE memory SET source_refs = ? WHERE id = ?", JSON.stringify(refs), n.id);
  }
  return newRef;
}

export async function applyMailboxAction(app: App, accountIds: string[], refs: string[], action: MailboxAction) {
  mailboxChangesAllowed(app);
  const list = [...new Set(refs)];
  if (!list.length) throw new Error("Give at least one message ref.");
  if (list.length > MAX_BATCH) throw new Error(`At most ${MAX_BATCH} messages per call. Nothing was changed.`);
  const views = app.accountViews();
  const results: any[] = [];

  for (const ref of list) {
    let row: Row | undefined;
    try {
      const { accountId, providerId } = splitRef(ref);
      if (!accountIds.includes(accountId)) throw new Error(`Message ${ref} is not in the accounts you can access.`);
      row = app.store.get("SELECT * FROM messages WHERE ref = ?", ref);
      // Only restore may target a message OmniMail no longer indexes (one it moved to Trash).
      if (!row && action.kind !== "restore") throw new Error(`Message ${ref} was not found in the accounts you can access.`);
      const adapter = app.adapter(accountId);
      if (!adapter.modify) throw new Error(`${views.get(accountId)?.provider ?? "This"} accounts cannot be changed by OmniMail yet.`);

      const res = await adapter.modify(providerId, action);
      const newRef = res.providerId ? `${accountId}:${res.providerId}` : null;
      const item: any = {
        ref, ok: true,
        account: views.get(accountId)?.email,
        subject: row?.subject, from: row ? (row.from_name ? `${row.from_name} <${row.from_email}>` : row.from_email) : undefined,
        location: res.location,
      };
      if (res.createdFolder) item.createdFolder = res.createdFolder;

      if (action.kind === "trash") {
        // Trash is not indexed: OmniMail stops showing the message until it is restored.
        if (row) forgetMessage(app, ref);
        item.restoreRef = newRef;
      } else if (newRef && newRef === ref && row) {
        if (res.labels) app.store.run("UPDATE messages SET labels = ? WHERE ref = ?", JSON.stringify(res.labels), ref);
      } else if (newRef) {
        // The message has a new provider id (an IMAP move) or was not indexed (restored from Trash).
        const fresh = adapter.fetchMessage ? await adapter.fetchMessage(res.providerId!) : null;
        if (fresh) {
          const indexed = reindex(app, accountId, fresh, row);
          item.newRef = indexed ?? newRef;
          if (!row) { item.subject = fresh.subject; item.from = fresh.from.name ? `${fresh.from.name} <${fresh.from.email}>` : fresh.from.email; }
        } else {
          if (row) forgetMessage(app, ref);
          item.newRef = newRef;
          item.note = "Done in the mailbox. OmniMail does not index this folder, so the message will not show in searches.";
        }
      } else {
        if (row) forgetMessage(app, ref);
        item.note = "Done in the mailbox, but OmniMail could not find the message's new place. It will show again after a sync if it is in the inbox or Sent.";
      }
      app.store.audit("mcp", `mailbox.${action.kind}`, accountId, { ref, newRef: item.newRef ?? item.restoreRef ?? undefined });
      results.push(item);
    } catch (e) {
      results.push({ ref, ok: false, subject: row?.subject, error: safeError(e) });
    }
  }

  const changed = results.filter((r) => r.ok).length;
  const created = [...new Set(results.flatMap((r) => (r.createdFolder ? String(r.createdFolder).split(", ") : [])))];
  return {
    action: action.kind, changed, failed: results.length - changed, results,
    createdFolders: created.length ? created : undefined,
    undo: changed ? UNDO[action.kind] + (created.length ? " A folder or label created here stays; OmniMail does not delete folders." : "") : undefined,
  };
}

/** Longest folder or label name OmniMail will create (Gmail allows 225 characters). */
export const MAX_FOLDER_NAME = 200;

/**
 * Create an empty folder (IMAP) or label (Gmail) in each given account.
 * Idempotent: a folder that already exists (any letter case) is reported, not made twice.
 * Creating a folder moves no mail, and OmniMail never deletes folders.
 */
export async function createFolder(app: App, accountIds: string[], name: string) {
  mailboxChangesAllowed(app);
  const folder = name.trim();
  if (!folder) throw new Error("Give the folder or label name. Nothing was changed.");
  if (folder.length > MAX_FOLDER_NAME) throw new Error(`A folder name can be at most ${MAX_FOLDER_NAME} characters. Nothing was changed.`);
  if (/[\u0000-\u001f\u007f]/.test(folder)) throw new Error("A folder name cannot contain control characters. Nothing was changed.");
  if (!accountIds.length) throw new Error("No enabled account to create the folder in. Nothing was changed.");
  const views = app.accountViews();
  const results: any[] = [];
  for (const id of [...new Set(accountIds)]) {
    const v = views.get(id);
    try {
      const a = app.adapter(id);
      if (!a.createFolder) throw new Error(`${v?.provider ?? "This"} accounts cannot create folders through OmniMail yet.`);
      const r = await a.createFolder(folder);
      if (r.created) app.store.audit("mcp", "mailbox.create_folder", id, { folder: r.name });
      results.push({ account: v?.email, ok: true, kind: v?.provider === "gmail" ? "label" : "folder", folder: r.name, created: r.created, ...(r.created ? {} : { note: "It already existed, so nothing was created." }) });
    } catch (e) {
      results.push({ account: v?.email, ok: false, folder, error: safeError(e) });
    }
  }
  const created = results.filter((r) => r.ok && r.created).length;
  return {
    action: "create_folder", created, existing: results.filter((r) => r.ok && !r.created).length, failed: results.filter((r) => !r.ok).length, results,
    note: created ? "The folder is empty. Use organize_emails with action move to file messages into it. OmniMail never deletes folders; the user can remove one in their mail app." : undefined,
  };
}

export async function listFolders(app: App, accountIds: string[]) {
  const views = app.accountViews();
  const out: any[] = [];
  for (const id of accountIds) {
    const v = views.get(id);
    try {
      const a = app.adapter(id);
      if (!a.listFolders) throw new Error(`${v?.provider} accounts do not list folders yet.`);
      out.push({ account: v?.email, provider: v?.provider, kind: v?.provider === "gmail" ? "labels" : "folders", folders: await a.listFolders() });
    } catch (e) {
      out.push({ account: v?.email, provider: v?.provider, error: safeError(e) });
    }
  }
  return { accounts: out };
}

// ---------- emptying Trash (the one permanent action) ----------

/** How long a prepare_empty_trash code stays valid. */
export const EMPTY_TRASH_CODE_MINUTES = 10;

interface PendingEmpty {
  code: string;
  expires: number;
  /** accountId -> the exact provider ids the user was shown */
  accounts: Map<string, string[]>;
}

/** Codes live in memory only: restarting the server voids them, which is the safe direction. */
const pendingEmpties = new WeakMap<App, Map<string, PendingEmpty>>();

function pendingFor(app: App) {
  let m = pendingEmpties.get(app);
  if (!m) { m = new Map(); pendingEmpties.set(app, m); }
  for (const [k, p] of m) if (p.expires < Date.now()) m.delete(k);
  return m;
}

/**
 * Step 1 of 2: list what is in each account's Trash (at most MAX_BATCH per account, newest
 * first) and return a confirmation code bound to exactly those messages. Deletes nothing.
 */
export async function prepareEmptyTrash(app: App, accountIds: string[]) {
  mailboxChangesAllowed(app);
  if (!accountIds.length) throw new Error("No enabled account to empty Trash in. Nothing was deleted.");
  const views = app.accountViews();
  const results: any[] = [];
  const bound = new Map<string, string[]>();
  for (const id of [...new Set(accountIds)]) {
    const v = views.get(id);
    try {
      const a = app.adapter(id);
      if (!a.listTrash || !a.emptyTrash) throw new Error(`${v?.provider ?? "This"} accounts cannot empty Trash through OmniMail yet.`);
      const { total, items } = await a.listTrash(MAX_BATCH);
      if (items.length) bound.set(id, items.map((i) => i.providerId));
      results.push({
        account: v?.email, ok: true, inTrash: total, willDelete: items.length,
        messages: items.map((i) => ({ from: i.from, subject: i.subject, date: i.date })),
        ...(total > items.length ? { note: `Trash holds ${total} messages; only the ${items.length} newest listed here would be deleted. Run prepare_empty_trash again afterwards for the rest.` } : {}),
      });
    } catch (e) {
      results.push({ account: v?.email, ok: false, error: safeError(e) });
    }
  }
  const willDelete = [...bound.values()].reduce((n, ids) => n + ids.length, 0);
  if (!willDelete) {
    return { willDelete: 0, results, note: "Nothing to delete: Trash is empty in these accounts, or could not be read. No code was issued." };
  }
  const code = String(randomInt(100000, 1000000));
  const expires = Date.now() + EMPTY_TRASH_CODE_MINUTES * 60_000;
  pendingFor(app).set(code, { code, expires, accounts: bound });
  for (const [id, ids] of bound) app.store.audit("mcp", "mailbox.prepare_empty_trash", id, { count: ids.length });
  return {
    willDelete, results,
    confirmationCode: code,
    expiresAt: new Date(expires).toISOString(),
    instruction: "This deletes mail permanently; it cannot be undone. Show the user every account and message listed here. Call empty_trash with this code and confirm: true only after the user explicitly says to delete them for good. Mail trashed after this list is not touched.",
  };
}

/** Step 2 of 2: permanently delete exactly the messages that prepareEmptyTrash listed under this code. */
export async function emptyTrash(app: App, accountIds: string[], confirm: boolean, code: string) {
  mailboxChangesAllowed(app);
  if (confirm !== true) throw new Error("confirm must be true. Nothing was deleted.");
  const pending = pendingFor(app);
  const p = pending.get(String(code).trim());
  if (!p) throw new Error("Confirmation code does not match or has expired. Call prepare_empty_trash again. Nothing was deleted.");
  for (const id of p.accounts.keys()) {
    if (!accountIds.includes(id)) throw new Error("That code covers an account that is no longer enabled. Call prepare_empty_trash again. Nothing was deleted.");
  }
  pending.delete(p.code); // single use, even if a provider call fails below
  const views = app.accountViews();
  const results: any[] = [];
  for (const [id, ids] of p.accounts) {
    const v = views.get(id);
    try {
      const r = await app.adapter(id).emptyTrash!(ids);
      app.store.audit("mcp", "mailbox.empty_trash", id, { deleted: r.deleted, skipped: r.skipped });
      results.push({ account: v?.email, ok: true, deleted: r.deleted, ...(r.skipped ? { skipped: r.skipped, note: "Some listed messages had already left Trash (restored or deleted elsewhere), so they were not touched." } : {}) });
    } catch (e) {
      results.push({ account: v?.email, ok: false, error: safeError(e) });
    }
  }
  const deleted = results.reduce((n, r) => n + (r.deleted ?? 0), 0);
  return { action: "empty_trash", deleted, failed: results.filter((r) => !r.ok).length, results, note: deleted ? "These messages are permanently deleted and cannot be restored." : undefined };
}
