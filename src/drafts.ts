import { randomBytes, randomInt } from "node:crypto";
import type { App } from "./app.js";
import { j } from "./store/db.js";
import type { Address, DraftInput } from "./types.js";
import { getMessageRow } from "./query.js";
import { normalizeEmail } from "./util/addr.js";
import { stripQuoted } from "./util/text.js";
import { mailboxChangesAllowed } from "./mailbox.js";

/**
 * Drafting and the send gate.
 *
 * Creating a draft only saves it in the provider's Drafts folder. Sending needs
 * three things at once, and fails closed otherwise:
 *   1. the "allow_send" setting, which only the local CLI can turn on;
 *   2. a confirmation code returned by prepare_send for that exact draft, valid 10 minutes;
 *   3. confirm: true on the send call.
 * Changing a draft (save_draft with a draft_id) voids any code already issued for it, so a
 * code always matches the exact text the user saw. There is no forward tool.
 */

export interface CreateDraftParams {
  account?: string;
  replyToRef?: string;
  replyAll?: boolean;
  to?: Address[];
  cc?: Address[];
  subject?: string;
  body: string;
  quoteOriginal?: boolean;
}

export async function createDraft(app: App, accountIds: string[], p: CreateDraftParams) {
  let accountId: string;
  let draft: DraftInput;
  const views = app.accountViews();

  if (p.replyToRef) {
    const orig = getMessageRow(app.store, accountIds, p.replyToRef);
    accountId = p.account ? app.accounts.resolveEnabled([p.account])[0] : orig.account_id;
    const own = app.accounts.allOwnAddresses();
    const origTo = j<Address[]>(orig.to_json, []);
    const origCc = j<Address[]>(orig.cc_json, []);
    const replyTo = j<Address[]>(orig.reply_to, []);
    let to: Address[];
    if (p.to?.length) to = p.to;
    else if (orig.direction === "out") to = origTo;
    else to = replyTo.length ? replyTo : [{ name: orig.from_name, email: orig.from_email }];
    let cc: Address[] = p.cc ?? [];
    if (p.replyAll && !p.cc) {
      const toNorm = new Set(to.map((a) => normalizeEmail(a.email)));
      cc = [...origTo, ...origCc].filter((a) => !own.has(normalizeEmail(a.email)) && !toNorm.has(normalizeEmail(a.email)));
    }
    const refs = app.store.all("SELECT rfc_id FROM message_refs WHERE message_ref = ?", orig.ref).map((r) => r.rfc_id);
    const subject = p.subject ?? (/^(re|tr|fwd?)\s*:/i.test(orig.subject) ? orig.subject : `Re: ${orig.subject}`);
    let body = p.body;
    if (p.quoteOriginal !== false) {
      const quoted = stripQuoted(orig.body_text).split("\n").map((l: string) => `> ${l}`).join("\n");
      body = `${p.body}\n\nOn ${orig.date}, ${orig.from_name || orig.from_email} wrote:\n${quoted}`;
    }
    draft = {
      to, cc, subject, bodyText: body,
      inReplyTo: orig.rfc_message_id ?? undefined,
      references: [...refs, ...(orig.rfc_message_id ? [orig.rfc_message_id] : [])],
      providerThreadId: accountId === orig.account_id ? orig.provider_thread_id ?? undefined : undefined,
    };
  } else {
    if (!p.account) throw new Error("Say which account the new message is from (account email or id).");
    if (!p.to?.length) throw new Error("A new message needs at least one recipient.");
    accountId = app.accounts.resolveEnabled([p.account])[0];
    draft = { to: p.to, cc: p.cc ?? [], subject: p.subject ?? "", bodyText: p.body, references: [] };
  }

  const res = await app.adapter(accountId).createDraft(draft);
  const id = `dr_${randomBytes(5).toString("hex")}`;
  app.store.run(
    `INSERT INTO drafts(id, account_id, provider_draft_id, to_json, cc_json, subject, body, in_reply_to_ref, headers, status, created_at)
     VALUES(?,?,?,?,?,?,?,?,?, 'draft', ?)`,
    id, accountId, res.providerDraftId, JSON.stringify(draft.to), JSON.stringify(draft.cc), draft.subject, draft.bodyText,
    p.replyToRef ?? null, JSON.stringify({ inReplyTo: draft.inReplyTo, references: draft.references, providerThreadId: draft.providerThreadId }),
    new Date().toISOString(),
  );
  app.store.audit("mcp", "draft.create", accountId, { draftId: id, to: draft.to.map((a) => a.email) });
  return {
    draftId: id,
    status: "saved as a draft, not sent",
    account: views.get(accountId)?.email,
    to: draft.to.map((a) => a.email),
    cc: draft.cc.map((a) => a.email),
    subject: draft.subject,
    body: draft.bodyText,
    threadedReplyTo: p.replyToRef ?? null,
  };
}

function loadDraft(app: App, accountIds: string[], draftId: string) {
  const d = app.store.get(`SELECT * FROM drafts WHERE id = ? AND account_id IN (${accountIds.map(() => "?").join(",") || "NULL"})`, draftId, ...accountIds);
  if (!d) throw new Error(`Draft ${draftId} was not found in the accounts you can access.`);
  return d;
}

export function prepareSend(app: App, accountIds: string[], draftId: string) {
  if (!app.sendingEnabled) {
    throw new Error("Sending is turned off. The draft is saved in the mailbox and the user can send it there. To let OmniMail send, the user runs `omnimail config allow-send on` on their own computer.");
  }
  const d = loadDraft(app, accountIds, draftId);
  if (d.status !== "draft") throw new Error(`Draft ${draftId} was already sent.`);
  const code = String(randomInt(100000, 1000000));
  const expires = new Date(Date.now() + 10 * 60_000).toISOString();
  app.store.run("UPDATE drafts SET confirmation_code = ?, code_expires_at = ? WHERE id = ?", code, expires, draftId);
  return {
    draftId,
    from: app.accountViews().get(d.account_id)?.email,
    to: j<Address[]>(d.to_json, []).map((a) => a.email),
    cc: j<Address[]>(d.cc_json, []).map((a) => a.email),
    subject: d.subject,
    body: d.body,
    confirmationCode: code,
    expiresAt: expires,
    instruction: "Show this whole message and every recipient to the user. Call send_draft with this code and confirm: true only after the user explicitly says to send it.",
  };
}

export async function sendDraft(app: App, accountIds: string[], draftId: string, confirm: boolean, code: string) {
  if (!app.sendingEnabled) throw new Error("Sending is turned off (allow_send is off). Nothing was sent.");
  if (confirm !== true) throw new Error("confirm must be true. Nothing was sent.");
  const d = loadDraft(app, accountIds, draftId);
  if (d.status !== "draft") throw new Error(`Draft ${draftId} was already sent.`);
  if (!d.confirmation_code || d.confirmation_code !== code) throw new Error("Confirmation code does not match. Call prepare_send again. Nothing was sent.");
  if (Date.parse(d.code_expires_at) < Date.now()) throw new Error("Confirmation code expired. Call prepare_send again. Nothing was sent.");
  const headers = j<any>(d.headers, {});
  const input: DraftInput = { to: j(d.to_json, []), cc: j(d.cc_json, []), subject: d.subject, bodyText: d.body, inReplyTo: headers.inReplyTo, references: headers.references, providerThreadId: headers.providerThreadId };
  const res = await app.adapter(d.account_id).sendDraft(d.provider_draft_id, input);
  app.store.run("UPDATE drafts SET status = 'sent', sent_at = ?, confirmation_code = NULL WHERE id = ?", new Date().toISOString(), draftId);
  app.store.audit("mcp", "draft.send", d.account_id, { draftId, to: input.to.map((a) => a.email) });
  return { draftId, status: "sent", providerMessageId: res.providerMessageId };
}

function draftView(app: App, d: any, maxBody = 4000) {
  const body: string = d.body;
  return {
    draftId: d.id,
    account: app.accountViews().get(d.account_id)?.email,
    status: d.status,
    to: j<Address[]>(d.to_json, []).map((a) => a.email),
    cc: j<Address[]>(d.cc_json, []).map((a) => a.email),
    subject: d.subject,
    body: body.length > maxBody ? body.slice(0, maxBody) + "…" : body,
    threadedReplyTo: d.in_reply_to_ref ?? null,
    createdAt: d.created_at,
    updatedAt: d.updated_at ?? null,
    sentAt: d.sent_at ?? null,
    // Whether prepare_send has issued a code that is still valid. The code itself is never listed.
    sendCodePending: !!d.confirmation_code && Date.parse(d.code_expires_at) > Date.now(),
  };
}

export function listDrafts(app: App, accountIds: string[], p: { status?: "draft" | "sent" | "all"; limit?: number } = {}) {
  const status = p.status ?? "draft";
  const rows = app.store.all(
    `SELECT * FROM drafts WHERE account_id IN (${accountIds.map(() => "?").join(",") || "NULL"}) ${status === "all" ? "" : "AND status = ?"}
     ORDER BY COALESCE(updated_at, created_at) DESC LIMIT ?`,
    ...accountIds, ...(status === "all" ? [] : [status]), Math.min(Math.max(p.limit ?? 50, 1), 200));
  return { status, count: rows.length, drafts: rows.map((d) => draftView(app, d, 1000)) };
}

export interface UpdateDraftParams { to?: Address[]; cc?: Address[]; subject?: string; body?: string }

export async function updateDraft(app: App, accountIds: string[], draftId: string, p: UpdateDraftParams) {
  const d = loadDraft(app, accountIds, draftId);
  if (d.status !== "draft") throw new Error(`Draft ${draftId} was already sent and cannot be changed.`);
  if (p.to === undefined && p.cc === undefined && p.subject === undefined && p.body === undefined) throw new Error("Nothing to change: give to, cc, subject or body.");
  if (p.to !== undefined && p.to.length === 0) throw new Error("A draft needs at least one recipient.");
  const adapter = app.adapter(d.account_id);
  if (!adapter.updateDraft) throw new Error("This account cannot update drafts yet.");
  const headers = j<any>(d.headers, {});
  const input: DraftInput = {
    to: p.to ?? j(d.to_json, []), cc: p.cc ?? j(d.cc_json, []), subject: p.subject ?? d.subject, bodyText: p.body ?? d.body,
    inReplyTo: headers.inReplyTo, references: headers.references, providerThreadId: headers.providerThreadId,
  };
  const previous = draftView(app, d, 100_000);
  const res = await adapter.updateDraft(d.provider_draft_id, input);
  app.store.run(
    `UPDATE drafts SET provider_draft_id = ?, to_json = ?, cc_json = ?, subject = ?, body = ?, confirmation_code = NULL, code_expires_at = NULL, updated_at = ? WHERE id = ?`,
    res.providerDraftId, JSON.stringify(input.to), JSON.stringify(input.cc), input.subject, input.bodyText, new Date().toISOString(), draftId,
  );
  app.store.audit("mcp", "draft.update", d.account_id, { draftId, to: input.to.map((a) => a.email) });
  return {
    ...draftView(app, loadDraft(app, accountIds, draftId), 100_000),
    result: "updated, not sent",
    previous: { to: previous.to, cc: previous.cc, subject: previous.subject, body: previous.body },
    note: "Any confirmation code from an earlier prepare_send no longer works. To send this version, call prepare_send again.",
    ...(res.warning ? { warning: res.warning } : {}),
  };
}

export async function deleteDraft(app: App, accountIds: string[], draftId: string, confirm: boolean) {
  mailboxChangesAllowed(app);
  if (confirm !== true) throw new Error("confirm must be true. Nothing was deleted.");
  const d = loadDraft(app, accountIds, draftId);
  if (d.status !== "draft") throw new Error(`Draft ${draftId} was already sent; there is no draft left to delete.`);
  const adapter = app.adapter(d.account_id);
  if (!adapter.deleteDraft) throw new Error("This account cannot delete drafts yet.");
  const content = draftView(app, d, 100_000);
  const res = await adapter.deleteDraft(d.provider_draft_id);
  app.store.run("DELETE FROM drafts WHERE id = ?", draftId);
  app.store.audit("mcp", "draft.delete", d.account_id, { draftId, to: content.to, existedInMailbox: res.existed });
  return {
    draftId,
    status: "deleted",
    existedInMailbox: res.existed,
    ...(res.existed ? {} : { note: "The draft was already gone from the mailbox (sent or discarded there). OmniMail's record of it was removed." }),
    deletedContent: { account: content.account, to: content.to, cc: content.cc, subject: content.subject, body: content.body },
  };
}
