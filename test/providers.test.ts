import { test } from "node:test";
import assert from "node:assert/strict";
import { GmailAdapter, parseGmailMessage, gmailAuthUrl } from "../src/providers/gmail.js";
import { ImapAdapter, type ImapClientLike } from "../src/providers/imap.js";
import { safeError } from "../src/sync.js";
import { base64url } from "../src/util/mime.js";

// ---------- Gmail, against a fake fetch (no network) ----------

const b64 = (s: string) => base64url(Buffer.from(s, "utf8"));

function gmailRaw(id: string, extra: Partial<{ labelIds: string[]; subject: string }> = {}) {
  return {
    id, threadId: "th-" + id, labelIds: extra.labelIds ?? ["INBOX"], internalDate: String(Date.now()),
    payload: {
      mimeType: "multipart/mixed",
      headers: [
        { name: "From", value: "Ana Example <ana@client.example>" },
        { name: "To", value: "me@omni-demo.example" },
        { name: "Subject", value: extra.subject ?? `Hello ${id}` },
        { name: "Message-ID", value: `<${id}@client.example>` },
        { name: "References", value: "<a@x.example> <b@x.example>" },
        { name: "Date", value: "Mon, 7 Dec 2026 10:00:00 +0000" },
      ],
      parts: [
        { mimeType: "multipart/alternative", parts: [
          { mimeType: "text/plain", body: { data: b64("Plain body for " + id) } },
          { mimeType: "text/html", body: { data: b64("<p>HTML body</p>") } },
        ] },
        { mimeType: "application/pdf", filename: "spec.pdf", body: { attachmentId: "att1", size: 1234 } },
      ],
    },
  };
}

function fakeGmail(opts: { historyStatus?: number } = {}) {
  const calls: string[] = [];
  let cred: any = { type: "oauth", provider: "gmail", clientId: "cid", refreshToken: "rt-SECRET", scopes: [] };
  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const f = async (url: any, init: any = {}) => {
    const u = String(url);
    calls.push(`${init.method ?? "GET"} ${u.replace("https://gmail.googleapis.com/gmail/v1/users/me/", "")}`);
    if (u.startsWith("https://oauth2.googleapis.com/token")) return json(200, { access_token: "at-" + calls.length, expires_in: 3600 });
    if (u.endsWith("/profile")) return json(200, { historyId: "100" });
    if (u.includes("/messages?")) return json(200, { messages: [{ id: "m1" }, { id: "m2" }, { id: "draft1" }] });
    if (u.includes("/history?")) return opts.historyStatus ? json(opts.historyStatus, {}) : json(200, { historyId: "105", history: [{ messagesAdded: [{ message: { id: "m3" } }] }] });
    if (u.includes("/messages/draft1?")) return json(200, gmailRaw("draft1", { labelIds: ["DRAFT"] }));
    const m = u.match(/\/messages\/(m\d)\?format=full/);
    if (m) return json(200, gmailRaw(m[1]));
    if (u.includes("/attachments/att1")) return json(200, { data: b64("PDFDATA") });
    if (u.endsWith("/drafts") && init.method === "POST") return json(200, { id: "r-draft-1" });
    return json(404, {});
  };
  const adapter = new GmailAdapter({ email: "me@omni-demo.example", loadCredential: () => cred, saveCredential: (c) => { cred = c; }, fetchImpl: f as any });
  return { adapter, calls, cred: () => cred };
}

test("gmail: parses headers, plain body, threading refs and attachments", () => {
  const m = parseGmailMessage(gmailRaw("m9"));
  assert.equal(m.from.email, "ana@client.example");
  assert.equal(m.from.name, "Ana Example");
  assert.equal(m.rfcMessageId, "m9@client.example");
  assert.deepEqual(m.references, ["a@x.example", "b@x.example"]);
  assert.equal(m.bodyText, "Plain body for m9");
  assert.deepEqual(m.attachments.map((a) => [a.filename, a.providerRef]), [["spec.pdf", "m9/att1"]]);
  assert.equal(m.date, "2026-12-07T10:00:00.000Z");
});

test("gmail: first sync lists the window, skips drafts, refreshes the token and stores it", async () => {
  const g = fakeGmail();
  const b = await g.adapter.fetchChanges(null, { backfillDays: 30 });
  assert.deepEqual(b.messages.map((m) => m.providerId), ["m1", "m2"]);
  assert.equal(b.cursor, "100");
  assert.ok(g.calls[0].includes("oauth2.googleapis.com/token"));
  assert.ok(g.cred().accessToken && g.cred().expiresAt > Date.now());
  assert.ok(g.calls.some((c) => c.includes("newer_than%3A30d")));
});

test("gmail: incremental sync uses history; an expired history id falls back to a full window", async () => {
  const g = fakeGmail();
  const inc = await g.adapter.fetchChanges("100", { backfillDays: 30 });
  assert.deepEqual(inc.messages.map((m) => m.providerId), ["m3"]);
  assert.equal(inc.cursor, "105");
  const g404 = fakeGmail({ historyStatus: 404 });
  const full = await g404.adapter.fetchChanges("1", { backfillDays: 30 });
  assert.equal(full.fullResync, true);
  assert.equal(full.messages.length, 2);
  const g500 = fakeGmail({ historyStatus: 500 });
  await assert.rejects(g500.adapter.fetchChanges("1", { backfillDays: 30 }), /HTTP 500/);
});

test("gmail: attachments and drafts go through the API; the auth URL asks for read, compose and modify, never full access", async () => {
  const g = fakeGmail();
  assert.equal((await g.adapter.getAttachment("m1/att1")).toString(), "PDFDATA");
  const d = await g.adapter.createDraft({ to: [{ name: "", email: "ana@client.example" }], cc: [], subject: "Re: x", bodyText: "hi", references: [] });
  assert.equal(d.providerDraftId, "r-draft-1");
  assert.ok(!g.calls.some((c) => c.includes("drafts/send")), "creating a draft never sends");
  const url = new URL(gmailAuthUrl("cid", "http://127.0.0.1:5555/cb", "chal", "st"));
  assert.equal(url.searchParams.get("scope"), "https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/gmail.compose https://www.googleapis.com/auth/gmail.modify");
  assert.ok(!url.searchParams.get("scope")!.includes("https://mail.google.com/"));
  assert.equal(url.searchParams.get("code_challenge_method"), "S256");
});

// ---------- IMAP, against a fake server (no network) ----------

function rawMail(uid: number, extra = "") {
  return Buffer.from([
    `From: Bob Sender <bob@vendor.example>`,
    `To: me@yahoo-demo.example`,
    `Subject: Message ${uid}`,
    `Message-ID: <imap-${uid}@vendor.example>`,
    `Date: Tue, 8 Dec 2026 09:00:00 +0000`,
    extra,
    `Content-Type: text/plain; charset=utf-8`,
    ``,
    `Body of message ${uid}`,
  ].filter((l, i) => l !== "" || i > 5).join("\r\n"));
}

class FakeImap implements ImapClientLike {
  boxes: Record<string, { validity: number; msgs: Map<number, Buffer> }> = {
    INBOX: { validity: 1, msgs: new Map([[1, rawMail(1)], [2, rawMail(2)]]) },
    "Sent Messages": { validity: 7, msgs: new Map() },
    Drafts: { validity: 3, msgs: new Map() },
  };
  appended: { path: string; flags?: string[]; content: string }[] = [];
  flags = new Map<string, Set<string>>();
  uidplus = true;
  mailbox: ImapClientLike["mailbox"] = false;
  async connect() {}
  async logout() {}
  async list() {
    return [{ path: "INBOX" }, { path: "Sent Messages", specialUse: "\\Sent" }, { path: "Drafts", specialUse: "\\Drafts" },
      ...Object.keys(this.boxes).filter((p) => !["INBOX", "Sent Messages", "Drafts"].includes(p)).map((path) => ({ path, specialUse: path === "Trash" ? "\\Trash" : path === "Archive" ? "\\Archive" : undefined }))];
  }
  private cur() { return this.boxes[(this.mailbox as any).path]; }
  private fl(path: string, uid: number) { const k = `${path}|${uid}`; if (!this.flags.has(k)) this.flags.set(k, new Set()); return this.flags.get(k)!; }
  async messageFlagsAdd(uids: number[], f: string[]) { for (const u of uids) for (const x of f) this.fl((this.mailbox as any).path, u).add(x); return true; }
  async messageFlagsRemove(uids: number[], f: string[]) { for (const u of uids) for (const x of f) this.fl((this.mailbox as any).path, u).delete(x); return true; }
  async messageMove(uids: number[], dest: string) {
    const src = this.cur(), from = (this.mailbox as any).path, to = this.boxes[dest];
    const uidMap = new Map<number, number>();
    for (const u of uids) {
      const next = Math.max(0, ...to.msgs.keys()) + 1;
      to.msgs.set(next, src.msgs.get(u)!); src.msgs.delete(u); uidMap.set(u, next);
      this.flags.set(`${dest}|${next}`, new Set(this.fl(from, u)));
    }
    return this.uidplus ? { uidValidity: BigInt(to.validity), uidMap } : { };
  }
  async messageDelete(uids: number[]) { for (const u of uids) this.cur().msgs.delete(u); return true; }
  async getMailboxLock(path: string) {
    const b = this.boxes[path];
    this.mailbox = { path, uidValidity: BigInt(b.validity), uidNext: Math.max(0, ...b.msgs.keys()) + 1 };
    return { release: () => { this.mailbox = false; } };
  }
  async search(q: any = {}) {
    const b = this.cur();
    const id = q.header?.["message-id"];
    return [...b.msgs.entries()].filter(([, src]) => !id || src.toString().includes(id)).map(([u]) => u);
  }
  async *fetch(range: string | number[]) {
    const b = this.cur(), path = (this.mailbox as any).path;
    for (const uid of range as number[]) { const s = b.msgs.get(uid); if (s) yield { uid, source: s, flags: new Set(this.fl(path, uid)) }; }
  }
  async append(path: string, content: Buffer, flags?: string[]) {
    this.appended.push({ path, flags, content: content.toString() });
    const b = this.boxes[path]; const uid = Math.max(98, ...b.msgs.keys()) + 1; b.msgs.set(uid, content);
    return { uid };
  }
}

test("imap: uid cursor picks up only new mail, and a UIDVALIDITY change triggers a re-read", async () => {
  const server = new FakeImap();
  const cred: any = { type: "password", host: "imap.example", port: 993, secure: true, user: "me", password: "app-pass-SECRET" };
  const a = new ImapAdapter({ email: "me@yahoo-demo.example", loadCredential: () => cred, clientFactory: () => server });
  const first = await a.fetchChanges(null, { backfillDays: 30 });
  assert.deepEqual(first.messages.map((m) => m.subject), ["Message 1", "Message 2"]);
  assert.equal(first.messages[0].rfcMessageId, "imap-1@vendor.example");
  assert.equal(first.messages[0].providerId, "INBOX|1|1");
  assert.ok(!first.cursor.includes("SECRET"));

  server.boxes.INBOX.msgs.set(3, rawMail(3));
  const second = await a.fetchChanges(first.cursor, { backfillDays: 30 });
  assert.deepEqual(second.messages.map((m) => m.subject), ["Message 3"]);

  const third = await a.fetchChanges(second.cursor, { backfillDays: 30 });
  assert.equal(third.messages.length, 0);

  server.boxes.INBOX.validity = 2;
  const fourth = await a.fetchChanges(third.cursor, { backfillDays: 30 });
  assert.equal(fourth.fullResync, true);
  assert.equal(fourth.messages.length, 3);
});

test("imap: drafts are appended to Drafts with the Draft flag; sending uses SMTP only when called", async () => {
  const server = new FakeImap();
  const sent: string[] = [];
  const cred: any = { type: "password", host: "imap.example", port: 993, secure: true, user: "me", password: "x" };
  const a = new ImapAdapter({ email: "me@yahoo-demo.example", loadCredential: () => cred, clientFactory: () => server, smtpSend: async (_c, mime, env) => { sent.push(env.to.join(",")); return "<sent-1>"; } });
  const d = { to: [{ name: "Bob", email: "bob@vendor.example" }], cc: [], subject: "Re: Message 1", bodyText: "Thanks Bob", inReplyTo: "imap-1@vendor.example", references: ["imap-1@vendor.example"] };
  await a.createDraft(d);
  assert.equal(server.appended.length, 1);
  assert.equal(server.appended[0].path, "Drafts");
  assert.ok(server.appended[0].flags!.includes("\\Draft"));
  assert.match(server.appended[0].content, /In-Reply-To: <imap-1@vendor\.example>/);
  assert.equal(sent.length, 0);
  await a.sendDraft("x", d);
  assert.deepEqual(sent, ["bob@vendor.example"]);
});

test("errors: tokens and passwords are scrubbed before they are stored or shown", () => {
  const e = safeError(new Error('401 Bearer ya29.a0AfH6SM refresh_token=1//0gabc password: hunter2 {"client_secret":"GOCSPX-xyz"}'));
  for (const secret of ["ya29.a0AfH6SM", "1//0gabc", "hunter2", "GOCSPX-xyz"]) assert.ok(!e.includes(secret), secret);
});
