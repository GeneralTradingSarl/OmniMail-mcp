import type { Credential } from "../vault.js";
import type { AttachmentMeta, DraftInput, NormalizedMessage, ProviderAdapter, ProviderDraft, SyncBatch } from "../types.js";
import { parseAddressList, splitReferences, stripAngle } from "../util/addr.js";
import { htmlToText } from "../util/text.js";
import { base64url, buildMime, fromBase64url } from "../util/mime.js";

/**
 * Gmail / Google Workspace adapter over the Gmail REST API (no SDK, plain fetch).
 * Scopes used: gmail.readonly (read and sync) and gmail.compose (create drafts;
 * also allows sending, which OmniMail gates in drafts.ts).
 *
 * Sync: first run lists messages newer than the backfill window; later runs use
 * users.history.list from the saved historyId. If Google says the historyId is too
 * old (404), the adapter falls back to a fresh window and reports fullResync.
 */

export const GMAIL_SCOPES = [
  "https://www.googleapis.com/auth/gmail.readonly",
  "https://www.googleapis.com/auth/gmail.compose",
];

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
export function gmailAuthUrl(clientId: string, redirectUri: string, challenge: string, state: string, loginHint?: string): string {
  const q = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: "code",
    scope: GMAIL_SCOPES.join(" "),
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
  return { refreshToken: t.refresh_token as string, accessToken: t.access_token as string, expiresAt: Date.now() + Number(t.expires_in ?? 3600) * 1000 };
}
