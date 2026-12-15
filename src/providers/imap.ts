import { ImapFlow } from "imapflow";
import { simpleParser, type ParsedMail, type AddressObject } from "mailparser";
import nodemailer from "nodemailer";
import type { Credential } from "../vault.js";
import type { Address, DraftInput, FolderInfo, MailboxAction, MailboxActionResult, NormalizedMessage, ProviderAdapter, ProviderDraft, SyncBatch, TrashItem } from "../types.js";
import { splitReferences, stripAngle } from "../util/addr.js";
import { htmlToText } from "../util/text.js";
import { buildMime } from "../util/mime.js";

/**
 * IMAP/SMTP adapter for Yahoo, iCloud, Zoho, Proton Bridge, hosting providers and any
 * standard mailbox. Uses an app password (Yahoo and iCloud require one).
 *
 * Sync state per folder: { uidValidity, lastUid }. If the server changes
 * UIDVALIDITY the folder is re-read for the backfill window (dedup in the store
 * keeps that from creating duplicates).
 */

type PasswordCred = Extract<Credential, { type: "password" }>;

/** The subset of ImapFlow OmniMail uses, so tests can supply a fake server. */
export interface ImapClientLike {
  connect(): Promise<void>;
  logout(): Promise<void>;
  list(): Promise<{ path: string; specialUse?: string; flags?: Set<string> }[]>;
  getMailboxLock(path: string): Promise<{ release(): void }>;
  mailbox: false | { uidValidity: bigint | number; uidNext: number; path: string };
  search(query: object, opts: { uid: true }): Promise<number[] | false>;
  fetch(range: string | number[], query: object, opts: { uid: true }): AsyncIterable<{ uid: number; source?: Buffer; headers?: Buffer; flags?: Set<string> }>;
  append(path: string, content: Buffer, flags?: string[]): Promise<unknown>;
  messageFlagsAdd(range: number[], flags: string[], opts: { uid: true }): Promise<boolean>;
  messageFlagsRemove(range: number[], flags: string[], opts: { uid: true }): Promise<boolean>;
  messageMove(range: number[], destination: string, opts: { uid: true }): Promise<{ uidValidity?: bigint; uidMap?: Map<number, number> } | false>;
  messageDelete(range: number[], opts: { uid: true }): Promise<boolean>;
  /** Create a folder (ImapFlow mailboxCreate). Optional so older test doubles still type-check. */
  mailboxCreate?(path: string): Promise<unknown>;
}

/** Split an IMAP provider id "folder|uidvalidity|uid" (folder names may contain "|"). */
export function parseImapId(providerId: string): { path: string; validity: string; uid: number } {
  const parts = providerId.split("|");
  if (parts.length < 3) throw new Error(`Not an IMAP message id: ${providerId}`);
  const uid = Number(parts.pop());
  const validity = parts.pop()!;
  return { path: parts.join("|"), validity, uid };
}

const lastSegment = (path: string) => path.split(/[/.]/).pop() ?? path;

export interface ImapAdapterOptions {
  email: string;
  loadCredential: () => PasswordCred;
  clientFactory?: (c: PasswordCred) => ImapClientLike;
  smtpSend?: (c: PasswordCred, mime: Buffer, envelope: { from: string; to: string[] }) => Promise<string>;
  maxInitialPerFolder?: number;
}

interface FolderState { uidValidity: string; lastUid: number }
interface Cursor { folders: Record<string, FolderState> }

const defaultFactory = (c: PasswordCred): ImapClientLike =>
  new ImapFlow({ host: c.host, port: c.port, secure: c.secure, auth: { user: c.user, pass: c.password }, logger: false }) as unknown as ImapClientLike;

const defaultSmtp = async (c: PasswordCred, mime: Buffer, envelope: { from: string; to: string[] }) => {
  const t = nodemailer.createTransport({ host: c.smtpHost ?? c.host.replace(/^imap\./, "smtp."), port: c.smtpPort ?? 465, secure: (c.smtpPort ?? 465) === 465, auth: { user: c.user, pass: c.password } });
  const info = await t.sendMail({ envelope, raw: mime });
  return String(info.messageId ?? "");
};

export class ImapAdapter implements ProviderAdapter {
  readonly kind = "imap" as const;
  private client: ImapClientLike | null = null;

  constructor(private o: ImapAdapterOptions) {}

  private async conn(): Promise<ImapClientLike> {
    if (this.client) return this.client;
    const c = (this.o.clientFactory ?? defaultFactory)(this.o.loadCredential());
    await c.connect();
    this.client = c;
    return c;
  }

  private async folders(c: ImapClientLike): Promise<{ inbox: string; sent?: string; drafts?: string; trash?: string; archive?: string; all: { path: string; specialUse?: string }[] }> {
    const list = await c.list();
    const find = (use: string, names: RegExp) => list.find((f) => f.specialUse === use)?.path ?? list.find((f) => names.test(f.path) || names.test(lastSegment(f.path)))?.path;
    return {
      inbox: "INBOX",
      sent: find("\\Sent", /^(sent|sent items|sent messages|envoy[ée]s)$/i),
      drafts: find("\\Drafts", /^(drafts|brouillons)$/i),
      trash: find("\\Trash", /^(trash|deleted items|deleted messages|bin|corbeille)$/i),
      archive: find("\\Archive", /^(archive|archives|archived)$/i),
      all: list,
    };
  }

  async fetchChanges(cursorStr: string | null, opts: { backfillDays: number }): Promise<SyncBatch> {
    const c = await this.conn();
    const cursor: Cursor = cursorStr ? JSON.parse(cursorStr) : { folders: {} };
    const f = await this.folders(c);
    const messages: NormalizedMessage[] = [];
    let fullResync = false;
    for (const [path, isSent] of [[f.inbox, false], ...(f.sent ? [[f.sent, true]] : [])] as [string, boolean][]) {
      const lock = await c.getMailboxLock(path);
      try {
        const mb = c.mailbox;
        if (!mb) continue;
        const validity = String(mb.uidValidity);
        const prev = cursor.folders[path];
        let uids: number[];
        if (!prev || prev.uidValidity !== validity) {
          if (prev) fullResync = true;
          const since = new Date(Date.now() - opts.backfillDays * 86_400_000);
          uids = ((await c.search({ since }, { uid: true })) || []).sort((a, b) => a - b).slice(-(this.o.maxInitialPerFolder ?? 3000));
        } else {
          uids = mb.uidNext > prev.lastUid + 1 ? range(prev.lastUid + 1, mb.uidNext - 1) : [];
        }
        let lastUid = prev && prev.uidValidity === validity ? prev.lastUid : 0;
        if (uids.length) {
          for await (const msg of c.fetch(uids, { uid: true, source: true, flags: true }, { uid: true })) {
            if (msg.uid <= lastUid && prev?.uidValidity === validity) continue;
            if (!msg.source) continue;
            const parsed = await simpleParser(msg.source);
            messages.push(toNormalized(parsed, `${path}|${validity}|${msg.uid}`, isSent, [path, ...(msg.flags ? [...msg.flags] : [])]));
            lastUid = Math.max(lastUid, msg.uid);
          }
        }
        cursor.folders[path] = { uidValidity: validity, lastUid: Math.max(lastUid, uids.length ? uids[uids.length - 1] : 0) };
      } finally {
        lock.release();
      }
    }
    return { messages, cursor: JSON.stringify(cursor), fullResync };
  }

  async createDraft(d: DraftInput): Promise<ProviderDraft> {
    const c = await this.conn();
    const f = await this.folders(c);
    if (!f.drafts) throw new Error("This mailbox has no Drafts folder that OmniMail can find.");
    const mime = await buildMime(this.o.email, d);
    const res: any = await c.append(f.drafts, mime, ["\\Draft", "\\Seen"]);
    const id = stripAngle(mime.toString("utf8").match(/^Message-ID:\s*(.+)$/im)?.[1]) ?? "";
    return { providerDraftId: JSON.stringify({ folder: f.drafts, uid: res?.uid ?? null, messageId: id }) };
  }

  async sendDraft(_providerDraftId: string, d: DraftInput): Promise<{ providerMessageId: string }> {
    const mime = await buildMime(this.o.email, d);
    const to = [...d.to, ...d.cc].map((a) => a.email);
    const id = await (this.o.smtpSend ?? defaultSmtp)(this.o.loadCredential(), mime, { from: this.o.email, to });
    return { providerMessageId: id };
  }

  async getAttachment(providerRef: string): Promise<Buffer> {
    const [path, validity, uid, idx] = providerRef.split("|");
    const c = await this.conn();
    const lock = await c.getMailboxLock(path);
    try {
      if (!c.mailbox || String(c.mailbox.uidValidity) !== validity) throw new Error("The folder changed on the server since this message was synced. Sync again.");
      for await (const msg of c.fetch([Number(uid)], { uid: true, source: true }, { uid: true })) {
        const parsed = await simpleParser(msg.source!);
        const a = parsed.attachments[Number(idx)];
        if (a) return a.content;
      }
    } finally {
      lock.release();
    }
    throw new Error("Attachment not found on the server.");
  }

  // ---------- mailbox changes ----------

  /** Select the folder of a message and check it is still the same folder generation. */
  private async withMessage<T>(providerId: string, fn: (c: ImapClientLike, uid: number, path: string) => Promise<T>): Promise<T> {
    const { path, validity, uid } = parseImapId(providerId);
    const c = await this.conn();
    const lock = await c.getMailboxLock(path);
    try {
      if (!c.mailbox || String(c.mailbox.uidValidity) !== validity) throw new Error("The folder changed on the server since this message was synced. Sync again.");
      return await fn(c, uid, path);
    } finally {
      lock.release();
    }
  }

  private async flagsOf(c: ImapClientLike, uid: number): Promise<string[] | null> {
    for await (const m of c.fetch([uid], { uid: true, flags: true }, { uid: true })) return m.flags ? [...m.flags] : [];
    return null;
  }

  private location(path: string, f: { inbox: string; trash?: string; archive?: string }) {
    return path === f.inbox ? "inbox" : path === f.trash ? "trash" : path === f.archive ? "archive" : path;
  }

  private async move(providerId: string, dest: string): Promise<MailboxActionResult> {
    const c = await this.conn();
    const f = await this.folders(c);
    const { path } = parseImapId(providerId);
    if (path === dest) {
      return this.withMessage(providerId, async (cc, uid) => ({ providerId, labels: [path, ...((await this.flagsOf(cc, uid)) ?? [])], location: this.location(dest, f) }));
    }
    let rfcId: string | undefined;
    let newUid: number | undefined;
    let destValidity: string | undefined;
    await this.withMessage(providerId, async (cc, uid) => {
      for await (const m of cc.fetch([uid], { uid: true, headers: ["message-id"] }, { uid: true })) {
        const head = (m.headers ?? m.source)?.toString("utf8") ?? "";
        rfcId = head.match(/^Message-ID:\s*(.+)$/im)?.[1]?.trim();
      }
      const res = await cc.messageMove([uid], dest, { uid: true });
      if (!res) throw new Error(`The server refused to move the message to ${dest}.`);
      newUid = res.uidMap?.get(uid);
      if (res.uidValidity !== undefined) destValidity = String(res.uidValidity);
    });
    const lock = await c.getMailboxLock(dest);
    try {
      if (!c.mailbox) throw new Error(`Could not open ${dest}.`);
      destValidity = destValidity ?? String(c.mailbox.uidValidity);
      if (newUid === undefined && rfcId) {
        const found = await c.search({ header: { "message-id": rfcId } }, { uid: true });
        if (found && found.length) newUid = Math.max(...found);
      }
      if (newUid === undefined) return { providerId: null, location: this.location(dest, f) };
      const flags = (await this.flagsOf(c, newUid)) ?? [];
      return { providerId: `${dest}|${destValidity}|${newUid}`, labels: [dest, ...flags], location: this.location(dest, f) };
    } finally {
      lock.release();
    }
  }

  async modify(providerId: string, action: MailboxAction): Promise<MailboxActionResult> {
    const c = await this.conn();
    const f = await this.folders(c);
    switch (action.kind) {
      case "archive":
        if (!f.archive) throw new Error("This mailbox has no Archive folder that OmniMail can find. Call check_accounts with include_folders and use organize_emails with action move and the folder you want.");
        return this.move(providerId, f.archive);
      case "trash":
        if (!f.trash) throw new Error("This mailbox has no Trash folder that OmniMail can find, so nothing was deleted.");
        return this.move(providerId, f.trash);
      case "restore":
        return this.move(providerId, f.inbox);
      case "move": {
        const target = f.all.find((x) => x.path === action.folder) ?? f.all.find((x) => x.path.toLowerCase() === action.folder.toLowerCase());
        if (target) return this.move(providerId, target.path);
        if (!action.createMissing) throw new Error(`This mailbox has no folder "${action.folder}". Call check_accounts with include_folders to see the folders, or set create_missing to true to create it.`);
        if (!c.mailboxCreate) throw new Error("This mailbox cannot create folders through OmniMail. Nothing was changed.");
        await c.mailboxCreate(action.folder);
        return { ...(await this.move(providerId, action.folder)), createdFolder: action.folder };
      }
      case "read":
        return this.withMessage(providerId, async (cc, uid, path) => {
          if (action.read) await cc.messageFlagsAdd([uid], ["\\Seen"], { uid: true });
          else await cc.messageFlagsRemove([uid], ["\\Seen"], { uid: true });
          return { providerId, labels: [path, ...((await this.flagsOf(cc, uid)) ?? [])], location: this.location(path, f) };
        });
      case "label":
        throw new Error("Labels are a Gmail feature. On this mailbox, use organize_emails with action move to put messages in a folder (check_accounts with include_folders lists them).");
    }
  }

  async createFolder(name: string): Promise<{ name: string; created: boolean }> {
    const c = await this.conn();
    const f = await this.folders(c);
    const existing = f.all.find((x) => x.path === name) ?? f.all.find((x) => x.path.toLowerCase() === name.toLowerCase());
    if (existing) return { name: existing.path, created: false };
    if (!c.mailboxCreate) throw new Error("This mailbox cannot create folders through OmniMail. Nothing was changed.");
    await c.mailboxCreate(name);
    return { name, created: true };
  }

  async fetchMessage(providerId: string): Promise<NormalizedMessage | null> {
    const c = await this.conn();
    const f = await this.folders(c);
    const { path } = parseImapId(providerId);
    if (path === f.trash || path === f.drafts) return null;
    return this.withMessage(providerId, async (cc, uid) => {
      for await (const msg of cc.fetch([uid], { uid: true, source: true, flags: true }, { uid: true })) {
        if (!msg.source) return null;
        const parsed = await simpleParser(msg.source);
        return toNormalized(parsed, providerId, path === f.sent, [path, ...(msg.flags ? [...msg.flags] : [])]);
      }
      return null;
    });
  }

  async listFolders(): Promise<FolderInfo[]> {
    const c = await this.conn();
    const roles: Record<string, string> = { "\\Sent": "sent", "\\Drafts": "drafts", "\\Trash": "trash", "\\Archive": "archive", "\\Junk": "junk", "\\All": "all" };
    return (await c.list()).map((x) => {
      const role = x.path === "INBOX" ? "inbox" : x.specialUse ? roles[x.specialUse] : undefined;
      return { name: x.path, type: role ? "system" as const : "user" as const, ...(role ? { role } : {}) };
    });
  }

  /** Remove one draft from the Drafts folder by uid, or by Message-ID when the uid is unknown. */
  async listTrash(limit: number): Promise<{ total: number; items: TrashItem[] }> {
    const c = await this.conn();
    const f = await this.folders(c);
    if (!f.trash) throw new Error("This mailbox has no Trash folder that OmniMail can find.");
    const lock = await c.getMailboxLock(f.trash);
    try {
      const mb = c.mailbox;
      if (!mb) return { total: 0, items: [] };
      const validity = String(mb.uidValidity);
      const all = ((await c.search({ all: true }, { uid: true })) || []).sort((a, b) => a - b);
      const newest = all.slice(-limit);
      const items: TrashItem[] = [];
      if (newest.length) {
        for await (const m of c.fetch(newest, { uid: true, headers: ["from", "subject", "date"] }, { uid: true })) {
          const head = m.headers ?? m.source;
          const p = head ? await simpleParser(head) : null;
          const from = p?.from?.value?.[0];
          items.push({
            providerId: `${f.trash}|${validity}|${m.uid}`,
            from: from ? (from.name ? `${from.name} <${from.address}>` : from.address ?? "") : "",
            subject: p?.subject ?? "",
            date: p?.date?.toISOString(),
          });
        }
      }
      items.sort((a, b) => parseImapId(b.providerId).uid - parseImapId(a.providerId).uid);
      return { total: all.length, items };
    } finally {
      lock.release();
    }
  }

  async emptyTrash(providerIds: string[]): Promise<{ deleted: number; skipped: number }> {
    const c = await this.conn();
    const f = await this.folders(c);
    if (!f.trash) throw new Error("This mailbox has no Trash folder that OmniMail can find. Nothing was deleted.");
    const lock = await c.getMailboxLock(f.trash);
    try {
      const mb = c.mailbox;
      const validity = mb ? String(mb.uidValidity) : "";
      // Only ids that point into this Trash folder, at this UIDVALIDITY: anything else is skipped, never deleted.
      const wanted = providerIds.map(parseImapId).filter((p) => p.path === f.trash && p.validity === validity).map((p) => p.uid);
      const present: number[] = [];
      if (wanted.length) {
        for await (const m of c.fetch(wanted, { uid: true, flags: true }, { uid: true })) present.push(m.uid);
      }
      if (present.length) await c.messageDelete(present, { uid: true });
      return { deleted: present.length, skipped: providerIds.length - present.length };
    } finally {
      lock.release();
    }
  }

  private async removeDraft(providerDraftId: string): Promise<boolean> {
    const ref = JSON.parse(providerDraftId) as { folder: string; uid: number | null; messageId: string };
    const c = await this.conn();
    const lock = await c.getMailboxLock(ref.folder);
    try {
      let uids: number[] = [];
      if (ref.messageId) {
        const found = await c.search({ header: { "message-id": ref.messageId } }, { uid: true });
        uids = found || [];
      }
      if (!uids.length && ref.uid) {
        for await (const m of c.fetch([ref.uid], { uid: true, flags: true }, { uid: true })) uids.push(m.uid);
      }
      if (!uids.length) return false;
      await c.messageDelete(uids, { uid: true });
      return true;
    } finally {
      lock.release();
    }
  }

  async updateDraft(providerDraftId: string, d: DraftInput): Promise<ProviderDraft> {
    const fresh = await this.createDraft(d);
    try {
      await this.removeDraft(providerDraftId);
      return fresh;
    } catch {
      return { ...fresh, warning: "The new version is saved, but the old copy could not be removed from the Drafts folder." };
    }
  }

  async deleteDraft(providerDraftId: string): Promise<{ existed: boolean }> {
    return { existed: await this.removeDraft(providerDraftId) };
  }

  async close() {
    if (this.client) { try { await this.client.logout(); } catch { /* ignore */ } this.client = null; }
  }
}

function range(a: number, b: number): number[] {
  const out: number[] = [];
  for (let i = a; i <= b && out.length < 5000; i++) out.push(i);
  return out;
}

function addrs(o: AddressObject | AddressObject[] | undefined): Address[] {
  if (!o) return [];
  const list = Array.isArray(o) ? o : [o];
  return list.flatMap((x) => x.value).filter((v) => v.address).map((v) => ({ name: v.name ?? "", email: v.address! }));
}

export function toNormalized(p: ParsedMail, providerId: string, sentByOwner: boolean, labels: string[]): NormalizedMessage {
  const refs = Array.isArray(p.references) ? p.references : p.references ? splitReferences(p.references) : [];
  return {
    providerId,
    rfcMessageId: stripAngle(p.messageId),
    inReplyTo: stripAngle(p.inReplyTo),
    references: refs.map((r) => stripAngle(r)!).filter(Boolean),
    from: addrs(p.from)[0] ?? { name: "", email: "unknown@unknown" },
    replyTo: addrs(p.replyTo),
    to: addrs(p.to),
    cc: addrs(p.cc),
    date: (p.date ?? new Date()).toISOString(),
    subject: p.subject ?? "",
    bodyText: p.text ?? (typeof p.html === "string" ? htmlToText(p.html) : ""),
    labels,
    sentByOwner,
    listUnsubscribe: p.headers.has("list-unsubscribe"),
    attachments: p.attachments.map((a, i) => ({ providerRef: `${providerId}|${i}`, filename: a.filename ?? `attachment-${i + 1}`, mimeType: a.contentType, size: a.size })),
  };
}
