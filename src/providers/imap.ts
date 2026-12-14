import { ImapFlow } from "imapflow";
import { simpleParser, type ParsedMail, type AddressObject } from "mailparser";
import nodemailer from "nodemailer";
import type { Credential } from "../vault.js";
import type { Address, DraftInput, NormalizedMessage, ProviderAdapter, ProviderDraft, SyncBatch } from "../types.js";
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
  fetch(range: string | number[], query: object, opts: { uid: true }): AsyncIterable<{ uid: number; source?: Buffer; flags?: Set<string> }>;
  append(path: string, content: Buffer, flags?: string[]): Promise<unknown>;
}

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

  private async folders(c: ImapClientLike): Promise<{ inbox: string; sent?: string; drafts?: string }> {
    const list = await c.list();
    const find = (use: string, names: RegExp) => list.find((f) => f.specialUse === use)?.path ?? list.find((f) => names.test(f.path))?.path;
    return { inbox: "INBOX", sent: find("\\Sent", /^(sent|sent items|sent messages|envoy[ée]s)$/i), drafts: find("\\Drafts", /^(drafts|brouillons)$/i) };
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
