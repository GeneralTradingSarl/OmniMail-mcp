import type { Credential } from "../vault.js";
import type { AttachmentMeta, DraftInput, FolderInfo, TrashItem, MailboxAction, MailboxActionResult, NormalizedMessage, ProviderAdapter, ProviderDraft, SyncBatch } from "../types.js";
import { parseAddressList, splitReferences, stripAngle } from "../util/addr.js";
import { htmlToText } from "../util/text.js";
import { base64url, buildMime, fromBase64url } from "../util/mime.js";

/**
 * Gmail / Google Workspace adapter over the Gmail REST API (no SDK, plain fetch).
 * Scopes used: gmail.readonly (read and sync), gmail.compose (drafts; also allows
 * sending, which OmniMail gates in drafts.ts) and gmail.modify (archive, labels,
 * read status, move to Trash). gmail.modify does not allow permanent deletion.
 * Emptying Trash needs the full https://mail.google.com/ scope, which OmniMail asks
 * for only when the user runs `omnimail account reconnect <email> --allow-empty-trash`.
 *
 * Sync: first run lists messages newer than the backfill window; later runs use
 * users.history.list from the saved historyId. If Google says the historyId is too
 * old (404), the adapter falls back to a fresh window and reports fullResync.
 */

export const GMAIL_SCOPES = [
  "https://www.googleapis.com/auth/gmail.readonly",
  "https://www.googleapis.com/auth/gmail.compose",
  "https://www.googleapis.com/auth/gmail.modify",
];

export const GMAIL_MODIFY_SCOPE = "https://www.googleapis.com/auth/gmail.modify";

/** Full mailbox access: the only Gmail scope that allows permanent deletion. Requested only on the user's own opt-in. */
export const GMAIL_FULL_SCOPE = "https://mail.google.com/";

/** Gmail system labels that the label tool must not touch: each has its own tool or is not the user's to set. */
const PROTECTED_LABELS = new Set(["TRASH", "SPAM", "DRAFT", "SENT", "CHAT"]);

type OAuthCred = Extract<Credential, { type: "oauth" }>;
type Fetch = typeof fetch;

export interface GmailAdapterOptions {
  email: string;
  loadCredential: () => OAuthCred;
  saveCredential: (c: OAuthCred) => void;
  fetchImpl?: Fetch;
  maxInitialMessages?: number;
}

export class GmailAdapter implements ProviderAdapter {
  readonly kind = "gmail" as const;
  private fetch: Fetch;
  private base = "https://gmail.googleapis.com/gmail/v1/users/me";
  private labelCache: { id: string; name: string; type: string }[] | null = null;

  constructor(private o: GmailAdapterOptions) {
    this.fetch = o.fetchImpl ?? fetch;
  }

  private async token(force = false): Promise<string> {
    const c = this.o.loadCredential();
    if (!force && c.accessToken && c.expiresAt && c.expiresAt > Date.now() + 60_000) return c.accessToken;
    const body = new URLSearchParams({ grant_type: "refresh_token", refresh_token: c.refreshToken, client_id: c.clientId });
    if (c.clientSecret) body.set("client_secret", c.clientSecret);
    const r = await this.fetch("https://oauth2.googleapis.com/token", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body });
    if (!r.ok) throw new Error(`Google token refresh failed (HTTP ${r.status}). The account may need to be reconnected with \`omnimail account reconnect ${this.o.email}\`.`);
    const t: any = await r.json();
    const next = { ...c, accessToken: t.access_token, expiresAt: Date.now() + Number(t.expires_in ?? 3600) * 1000 };
    this.o.saveCredential(next);
    return next.accessToken!;
  }

  private async api(path: string, init: RequestInit = {}, retried = false): Promise<any> {
    const tok = await this.token(retried);
    const r = await this.fetch(`${this.base}/${path}`, { ...init, headers: { ...(init.headers ?? {}), authorization: `Bearer ${tok}`, "content-type": "application/json" } });
    if (r.status === 401 && !retried) return this.api(path, init, true);
    if (!r.ok) {
      const err: any = new Error(`Gmail API ${init.method ?? "GET"} ${path.split("?")[0]} failed with HTTP ${r.status}`);
      err.status = r.status;
      throw err;
    }
    return r.status === 204 ? {} : r.json();
  }

  async fetchChanges(cursor: string | null, opts: { backfillDays: number }): Promise<SyncBatch> {
    if (cursor) {
      try {
        return await this.incremental(cursor);
      } catch (e: any) {
        if (e.status !== 404) throw e;
        const b = await this.window(opts.backfillDays);
        return { ...b, fullResync: true };
      }
    }
    return this.window(opts.backfillDays);
  }

  private async window(days: number): Promise<SyncBatch> {
    const profile = await this.api("profile");
    const ids: string[] = [];
    let pageToken: string | undefined;
    const max = this.o.maxInitialMessages ?? 5000;
    do {
      const q = new URLSearchParams({ q: `newer_than:${days}d -in:chats`, maxResults: "500" });
      if (pageToken) q.set("pageToken", pageToken);
      const page = await this.api(`messages?${q}`);
      for (const m of page.messages ?? []) ids.push(m.id);
      pageToken = page.nextPageToken;
    } while (pageToken && ids.length < max);
    const messages = await this.getMany(ids.slice(0, max));
    return { messages, cursor: String(profile.historyId) };
  }

  private async incremental(startHistoryId: string): Promise<SyncBatch> {
    const ids = new Set<string>();
    let pageToken: string | undefined;
    let latest = startHistoryId;
    do {
      const q = new URLSearchParams({ startHistoryId, historyTypes: "messageAdded", maxResults: "500" });
      if (pageToken) q.set("pageToken", pageToken);
      const page = await this.api(`history?${q}`);
      for (const h of page.history ?? []) for (const a of h.messagesAdded ?? []) ids.add(a.message.id);
      if (page.historyId) latest = String(page.historyId);
      pageToken = page.nextPageToken;
    } while (pageToken);
    return { messages: await this.getMany([...ids]), cursor: latest };
  }

  private async getMany(ids: string[]): Promise<NormalizedMessage[]> {
    const out: NormalizedMessage[] = [];
    const CONCURRENCY = 8;
    for (let i = 0; i < ids.length; i += CONCURRENCY) {
      const chunk = await Promise.all(ids.slice(i, i + CONCURRENCY).map(async (id) => {
        try { return await this.api(`messages/${id}?format=full`); }
        catch (e: any) { if (e.status === 404) return null; throw e; } // deleted since listed
      }));
      for (const raw of chunk) {
        if (!raw) continue;
        const labels: string[] = raw.labelIds ?? [];
        if (labels.includes("DRAFT") || labels.includes("TRASH")) continue;
        out.push(parseGmailMessage(raw));
      }
    }
    return out;
  }

  async createDraft(d: DraftInput): Promise<ProviderDraft> {
    const raw = base64url(await buildMime(this.o.email, d));
    const res = await this.api("drafts", { method: "POST", body: JSON.stringify({ message: { raw, threadId: d.providerThreadId } }) });
    return { providerDraftId: res.id };
  }

  async sendDraft(providerDraftId: string): Promise<{ providerMessageId: string }> {
    const res = await this.api("drafts/send", { method: "POST", body: JSON.stringify({ id: providerDraftId }) });
    return { providerMessageId: res.id };
  }

  async getAttachment(providerRef: string): Promise<Buffer> {
    const [messageId, attachmentId] = providerRef.split("/");
    const res = await this.api(`messages/${messageId}/attachments/${attachmentId}`);
    return fromBase64url(res.data);
  }

  // ---------- mailbox changes ----------

  private reconnectHint() {
    return `${this.o.email} was connected before OmniMail could organize mail. Run \`omnimail account reconnect ${this.o.email}\` once to allow archive, labels, read status and Trash. Nothing was changed.`;
  }

  /** Calls that change mail need gmail.modify; accounts connected with 0.1.0 only have read and compose. */
  private async write(path: string, init: RequestInit): Promise<any> {
    const scopes = this.o.loadCredential().scopes ?? [];
    if (!scopes.includes(GMAIL_MODIFY_SCOPE)) throw new Error(this.reconnectHint());
    try {
      return await this.api(path, init);
    } catch (e: any) {
      if (e.status === 403) throw new Error(`Google refused the change (HTTP 403). ${this.reconnectHint()}`);
      if (e.status === 404) throw new Error("Gmail no longer has this message. It may have been deleted; sync to refresh.");
      throw e;
    }
  }

  private async labels(refresh = false) {
    if (!this.labelCache || refresh) {
      const res = await this.api("labels");
      this.labelCache = (res.labels ?? []).map((l: any) => ({ id: l.id, name: l.name, type: l.type }));
    }
    return this.labelCache!;
  }

  private async labelId(name: string, createMissing = false): Promise<string> {
    return (await this.labelRef(name, createMissing)).id;
  }

  private async labelRef(name: string, createMissing = false): Promise<{ id: string; created: boolean }> {
    const find = (list: { id: string; name: string }[]) =>
      list.find((l) => l.id === name) ?? list.find((l) => l.name.toLowerCase() === name.toLowerCase());
    let l = find(await this.labels()) ?? find(await this.labels(true));
    let created = false;
    if (!l) {
      if (!createMissing) throw new Error(`Gmail has no label "${name}". Call check_accounts with include_folders to see the labels, or set create_missing to true to create it.`);
      const made = await this.write("labels", { method: "POST", body: JSON.stringify({ name, labelListVisibility: "labelShow", messageListVisibility: "show" }) });
      this.labelCache = null;
      l = { id: made.id, name: made.name };
      created = true;
    }
    if (PROTECTED_LABELS.has(l.id)) throw new Error(`The ${l.id} label cannot be set or removed here. Use trash_emails, or organize_emails with action restore, for Trash.`);
    return { id: l.id, created };
  }

  private result(res: any): MailboxActionResult {
    const labels: string[] = res.labelIds ?? [];
    const location = labels.includes("TRASH") ? "trash" : labels.includes("INBOX") ? "inbox" : "archive (All Mail)";
    return { providerId: res.id, labels, location };
  }

  async modify(id: string, action: MailboxAction): Promise<MailboxActionResult> {
    const mod = (add: string[], remove: string[]) =>
      this.write(`messages/${encodeURIComponent(id)}/modify`, { method: "POST", body: JSON.stringify({ addLabelIds: add, removeLabelIds: remove }) });
    switch (action.kind) {
      case "archive": return this.result(await mod([], ["INBOX"]));
      case "trash": return this.result(await this.write(`messages/${encodeURIComponent(id)}/trash`, { method: "POST" }));
      case "restore": {
        await this.write(`messages/${encodeURIComponent(id)}/untrash`, { method: "POST" });
        return this.result(await mod(["INBOX"], []));
      }
      case "read": return this.result(action.read ? await mod([], ["UNREAD"]) : await mod(["UNREAD"], []));
      case "label": {
        const add: string[] = [];
        const made: string[] = [];
        for (const n of action.add) {
          const r = await this.labelRef(n, action.createMissing);
          add.push(r.id);
          if (r.created) made.push(n);
        }
        const remove: string[] = [];
        for (const n of action.remove) remove.push(await this.labelId(n));
        const res = this.result(await mod(add, remove));
        return made.length ? { ...res, createdFolder: made.join(", ") } : res;
      }
      case "move": {
        const target = await this.labelRef(action.folder, action.createMissing);
        const r = this.result(await mod([target.id], target.id === "INBOX" ? [] : ["INBOX"]));
        return { ...r, location: action.folder, ...(target.created ? { createdFolder: action.folder } : {}) };
      }
    }
  }

  async createFolder(name: string): Promise<{ name: string; created: boolean }> {
    const r = await this.labelRef(name, true);
    const label = (await this.labels()).find((l) => l.id === r.id);
    return { name: label?.name ?? name, created: r.created };
  }

  async fetchMessage(id: string): Promise<NormalizedMessage | null> {
    try {
      const raw = await this.api(`messages/${encodeURIComponent(id)}?format=full`);
      const labels: string[] = raw.labelIds ?? [];
      if (labels.includes("DRAFT") || labels.includes("TRASH")) return null;
      return parseGmailMessage(raw);
    } catch (e: any) {
      if (e.status === 404) return null;
      throw e;
    }
  }

  async listTrash(limit: number): Promise<{ total: number; items: TrashItem[] }> {
    const label = await this.api("labels/TRASH");
    const page = await this.api(`messages?${new URLSearchParams({ labelIds: "TRASH", maxResults: String(limit) })}`);
    const items: TrashItem[] = [];
    for (const m of page.messages ?? []) {
      const q = new URLSearchParams({ format: "metadata" });
      for (const h of ["From", "Subject", "Date"]) q.append("metadataHeaders", h);
      const raw = await this.api(`messages/${encodeURIComponent(m.id)}?${q}`);
      const h = new Map<string, string>((raw.payload?.headers ?? []).map((x: any) => [String(x.name).toLowerCase(), String(x.value)]));
      const date = raw.internalDate ? new Date(Number(raw.internalDate)).toISOString() : undefined;
      items.push({ providerId: m.id, from: h.get("from") ?? "", subject: h.get("subject") ?? "", date });
    }
    return { total: Number(label.messagesTotal ?? items.length), items };
  }

  async emptyTrash(providerIds: string[]): Promise<{ deleted: number; skipped: number }> {
    const scopes = this.o.loadCredential().scopes ?? [];
    if (!scopes.includes(GMAIL_FULL_SCOPE)) {
      throw new Error(`Google only lets apps delete Gmail permanently with full mailbox access, which ${this.o.email} has not given OmniMail. To allow it, the user runs \`omnimail account reconnect ${this.o.email} --allow-empty-trash\` on their own computer. Until then, Gmail empties Trash by itself after 30 days. Nothing was deleted.`);
    }
    // Re-check each message: only ones still in Trash are deleted.
    const still: string[] = [];
    for (const id of providerIds) {
      try {
        const m = await this.api(`messages/${encodeURIComponent(id)}?format=minimal`);
        if ((m.labelIds ?? []).includes("TRASH")) still.push(id);
      } catch (e: any) {
        if (e.status !== 404) throw e;
      }
    }
    if (still.length) {
      try {
        await this.api("messages/batchDelete", { method: "POST", body: JSON.stringify({ ids: still }) });
      } catch (e: any) {
        if (e.status === 403) throw new Error(`Google refused the delete (HTTP 403). Run \`omnimail account reconnect ${this.o.email} --allow-empty-trash\` again. Nothing was deleted.`);
        throw e;
      }
    }
    return { deleted: still.length, skipped: providerIds.length - still.length };
  }

  async listFolders(): Promise<FolderInfo[]> {
    const roles: Record<string, string> = { INBOX: "inbox", SENT: "sent", DRAFT: "drafts", TRASH: "trash", SPAM: "junk" };
    return (await this.labels(true))
      .filter((l) => l.id !== "CHAT" && !l.id.startsWith("CATEGORY_"))
      .map((l) => ({ name: l.name, type: l.type === "user" ? "user" as const : "system" as const, ...(roles[l.id] ? { role: roles[l.id] } : {}) }));
  }

  async updateDraft(providerDraftId: string, d: DraftInput): Promise<ProviderDraft> {
    const raw = base64url(await buildMime(this.o.email, d));
    try {
      const res = await this.api(`drafts/${encodeURIComponent(providerDraftId)}`, { method: "PUT", body: JSON.stringify({ id: providerDraftId, message: { raw, threadId: d.providerThreadId } }) });
      return { providerDraftId: res.id ?? providerDraftId };
    } catch (e: any) {
      if (e.status === 404) throw new Error("This draft is no longer in Gmail (it may have been sent or discarded there).");
      throw e;
    }
  }

  async deleteDraft(providerDraftId: string): Promise<{ existed: boolean }> {
    try {
      await this.api(`drafts/${encodeURIComponent(providerDraftId)}`, { method: "DELETE" });
      return { existed: true };
    } catch (e: any) {
      if (e.status === 404) return { existed: false };
      throw e;
    }
  }
}

export function parseGmailMessage(raw: any): NormalizedMessage {
  const headers = new Map<string, string>();
  for (const h of raw.payload?.headers ?? []) headers.set(String(h.name).toLowerCase(), h.value);
  const attachments: AttachmentMeta[] = [];
  let plain = "", html = "";
  const walk = (part: any) => {
    if (!part) return;
    const mime = String(part.mimeType ?? "");
    if (part.filename && part.body?.attachmentId) {
      attachments.push({ providerRef: `${raw.id}/${part.body.attachmentId}`, filename: part.filename, mimeType: mime, size: Number(part.body.size ?? 0) });
    } else if (mime === "text/plain" && part.body?.data && !plain) {
      plain = fromBase64url(part.body.data).toString("utf8");
    } else if (mime === "text/html" && part.body?.data && !html) {
      html = fromBase64url(part.body.data).toString("utf8");
    }
    for (const p of part.parts ?? []) walk(p);
  };
  walk(raw.payload);
  const dateHeader = headers.get("date");
  const parsedDate = dateHeader ? Date.parse(dateHeader) : NaN;
  const date = new Date(Number.isFinite(parsedDate) ? parsedDate : Number(raw.internalDate)).toISOString();
  const from = parseAddressList(headers.get("from"))[0] ?? { name: "", email: "unknown@unknown" };
  const labels: string[] = raw.labelIds ?? [];
  return {
    providerId: raw.id,
    providerThreadId: raw.threadId,
    rfcMessageId: stripAngle(headers.get("message-id")),
    inReplyTo: stripAngle(headers.get("in-reply-to")),
    references: splitReferences(headers.get("references")),
    from,
    replyTo: parseAddressList(headers.get("reply-to")),
    to: parseAddressList(headers.get("to")),
    cc: parseAddressList(headers.get("cc")),
    date,
    subject: headers.get("subject") ?? "",
    bodyText: plain || (html ? htmlToText(html) : raw.snippet ?? ""),
    labels,
    sentByOwner: labels.includes("SENT"),
    listUnsubscribe: headers.has("list-unsubscribe"),
    attachments,
  };
}

/** Authorization URL for the loopback OAuth flow (PKCE). */
export function gmailAuthUrl(clientId: string, redirectUri: string, challenge: string, state: string, loginHint?: string, scopes: string[] = GMAIL_SCOPES): string {
  const q = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: "code",
    scope: scopes.join(" "),
    access_type: "offline",
    prompt: "consent",
    code_challenge: challenge,
    code_challenge_method: "S256",
    state,
  });
  if (loginHint) q.set("login_hint", loginHint);
  return `https://accounts.google.com/o/oauth2/v2/auth?${q}`;
}

export async function gmailExchangeCode(clientId: string, clientSecret: string | undefined, code: string, verifier: string, redirectUri: string, fetchImpl: Fetch = fetch) {
  const body = new URLSearchParams({ grant_type: "authorization_code", code, client_id: clientId, code_verifier: verifier, redirect_uri: redirectUri });
  if (clientSecret) body.set("client_secret", clientSecret);
  const r = await fetchImpl("https://oauth2.googleapis.com/token", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body });
  if (!r.ok) throw new Error(`Google refused the authorization code (HTTP ${r.status}).`);
  const t: any = await r.json();
  if (!t.refresh_token) throw new Error("Google returned no refresh token. Remove OmniMail's access at myaccount.google.com/permissions and try again.");
  return {
    refreshToken: t.refresh_token as string, accessToken: t.access_token as string, expiresAt: Date.now() + Number(t.expires_in ?? 3600) * 1000,
    /** The scopes Google actually granted, when it says. */
    grantedScopes: typeof t.scope === "string" ? (t.scope as string).split(" ").filter(Boolean) : undefined,
  };
}
