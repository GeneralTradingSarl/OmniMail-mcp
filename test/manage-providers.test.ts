import { test } from "node:test";
import assert from "node:assert/strict";
import { GmailAdapter, GMAIL_FULL_SCOPE, GMAIL_SCOPES } from "../src/providers/gmail.js";
import { ImapAdapter, parseImapId, type ImapClientLike } from "../src/providers/imap.js";

// ---------- Gmail mailbox changes, against a fake fetch (no network) ----------

function fakeGmail(opts: { scopes?: string[]; status?: Record<string, number>; trash?: string[] } = {}) {
  const calls: { method: string; path: string; body?: any }[] = [];
  const labels = [
    { id: "INBOX", name: "INBOX", type: "system" }, { id: "TRASH", name: "TRASH", type: "system" },
    { id: "STARRED", name: "STARRED", type: "system" }, { id: "CATEGORY_SOCIAL", name: "CATEGORY_SOCIAL", type: "system" },
    { id: "Label_7", name: "Clients", type: "user" },
  ];
  let msgLabels = ["INBOX", "UNREAD"];
  const trash = new Set(opts.trash ?? []);
  const cred: any = { type: "oauth", provider: "gmail", clientId: "cid", refreshToken: "rt", accessToken: "at", expiresAt: Date.now() + 3_600_000, scopes: opts.scopes ?? GMAIL_SCOPES };
  const json = (status: number, body: unknown) => status === 204 ? new Response(null, { status }) : new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const f = async (url: any, init: any = {}) => {
    const path = String(url).replace("https://gmail.googleapis.com/gmail/v1/users/me/", "");
    const method = init.method ?? "GET";
    const body = init.body ? JSON.parse(init.body) : undefined;
    calls.push({ method, path, body });
    for (const [k, v] of Object.entries(opts.status ?? {})) if (path.startsWith(k)) return json(v, {});
    if (path === "labels" && method === "GET") return json(200, { labels });
    if (path === "labels" && method === "POST") { const l = { id: "Label_9", name: body.name, type: "user" }; labels.push(l); return json(200, l); }
    let m = path.match(/^messages\/(\w+)\/modify$/);
    if (m) { msgLabels = [...msgLabels.filter((l) => !(body.removeLabelIds ?? []).includes(l)), ...(body.addLabelIds ?? []).filter((l: string) => !msgLabels.includes(l))]; return json(200, { id: m[1], labelIds: msgLabels }); }
    m = path.match(/^messages\/(\w+)\/trash$/);
    if (m) { msgLabels = [...msgLabels.filter((l) => l !== "INBOX"), "TRASH"]; return json(200, { id: m[1], labelIds: msgLabels }); }
    m = path.match(/^messages\/(\w+)\/untrash$/);
    if (m) { msgLabels = msgLabels.filter((l) => l !== "TRASH"); return json(200, { id: m[1], labelIds: msgLabels }); }
    if (path === "labels/TRASH") return json(200, { id: "TRASH", messagesTotal: trash.size });
    if (path.startsWith("messages?") && path.includes("labelIds=TRASH")) return json(200, { messages: [...trash].map((id) => ({ id })) });
    if (path === "messages/batchDelete" && method === "POST") { for (const id of body.ids) trash.delete(id); return json(204, {}); }
    m = path.match(/^messages\/(\w+)\?format=(metadata|minimal)/);
    if (m && method === "GET") {
      if (!trash.has(m[1]) && m[1] !== "m1") return json(404, {});
      return json(200, { id: m[1], labelIds: trash.has(m[1]) ? ["TRASH"] : msgLabels, internalDate: "1765184400000", payload: { headers: [{ name: "From", value: "Bob <bob@vendor.example>" }, { name: "Subject", value: `Old ${m[1]}` }] } });
    }
    if (path.startsWith("drafts/") && method === "PUT") return json(200, { id: path.split("/")[1] });
    if (path.startsWith("drafts/") && method === "DELETE") return path.endsWith("gone") ? json(404, {}) : json(204, {});
    return json(404, {});
  };
  const adapter = new GmailAdapter({ email: "me@omni-demo.example", loadCredential: () => cred, saveCredential: () => {}, fetchImpl: f as any });
  return { adapter, calls, labels: () => msgLabels, trash };
}

test("gmail: archive, read status, Trash and restore use modify/trash/untrash, never delete", async () => {
  const g = fakeGmail();
  const a = await g.adapter.modify("m1", { kind: "archive" });
  assert.deepEqual(g.calls.at(-1), { method: "POST", path: "messages/m1/modify", body: { addLabelIds: [], removeLabelIds: ["INBOX"] } });
  assert.equal(a.location, "archive (All Mail)");
  assert.equal(a.providerId, "m1");
  await g.adapter.modify("m1", { kind: "read", read: true });
  assert.ok(!g.labels().includes("UNREAD"));
  await g.adapter.modify("m1", { kind: "read", read: false });
  assert.ok(g.labels().includes("UNREAD"));
  const t = await g.adapter.modify("m1", { kind: "trash" });
  assert.equal(t.location, "trash");
  assert.equal(g.calls.at(-1)!.path, "messages/m1/trash");
  const r = await g.adapter.modify("m1", { kind: "restore" });
  assert.equal(r.location, "inbox");
  assert.ok(g.calls.some((c) => c.path === "messages/m1/untrash"));
  assert.ok(!g.calls.some((c) => c.method === "DELETE"), "no permanent delete");
});

test("gmail: labels resolve by name, unknown ones are refused unless create_missing, and Trash cannot be set as a label", async () => {
  const g = fakeGmail();
  await g.adapter.modify("m1", { kind: "label", add: ["clients", "STARRED"], remove: [] });
  assert.deepEqual(g.calls.at(-1)!.body, { addLabelIds: ["Label_7", "STARRED"], removeLabelIds: [] });
  await assert.rejects(g.adapter.modify("m1", { kind: "label", add: ["Invoices"], remove: [] }), /no label "Invoices".*create_missing/);
  assert.ok(!g.calls.some((c) => c.path === "labels" && c.method === "POST"));
  await g.adapter.modify("m1", { kind: "label", add: ["Invoices"], remove: [], createMissing: true });
  assert.ok(g.calls.some((c) => c.path === "labels" && c.method === "POST" && c.body.name === "Invoices"));
  assert.ok(g.labels().includes("Label_9"));
  await assert.rejects(g.adapter.modify("m1", { kind: "label", add: ["TRASH"], remove: [] }), /cannot be set/);
  const mv = await g.adapter.modify("m1", { kind: "move", folder: "Clients" });
  assert.equal(mv.location, "Clients");
  assert.deepEqual(g.calls.at(-1)!.body, { addLabelIds: ["Label_7"], removeLabelIds: ["INBOX"] });
  const folders = await g.adapter.listFolders();
  assert.ok(folders.some((f) => f.name === "Clients" && f.type === "user"));
  assert.ok(!folders.some((f) => f.name.startsWith("CATEGORY_")));
});

test("gmail: an account connected with 0.1.0 scopes gets a reconnect message and nothing is called", async () => {
  const g = fakeGmail({ scopes: GMAIL_SCOPES.slice(0, 2) });
  await assert.rejects(g.adapter.modify("m1", { kind: "archive" }), /omnimail account reconnect me@omni-demo\.example.*Nothing was changed/);
  assert.equal(g.calls.length, 0);
  const g403 = fakeGmail({ status: { "messages/m1/modify": 403 } });
  await assert.rejects(g403.adapter.modify("m1", { kind: "archive" }), /HTTP 403.*reconnect/);
});

test("gmail: drafts are updated in place and discarded with DELETE; a draft already gone is reported, not an error", async () => {
  const g = fakeGmail();
  const u = await g.adapter.updateDraft("r-draft-1", { to: [{ name: "", email: "ana@client.example" }], cc: [], subject: "v2", bodyText: "new text", providerThreadId: "th-1" });
  assert.equal(u.providerDraftId, "r-draft-1");
  const put = g.calls.at(-1)!;
  assert.equal(put.method, "PUT");
  assert.equal(put.body.message.threadId, "th-1");
  assert.ok(!g.calls.some((c) => c.path.includes("drafts/send")));
  assert.deepEqual(await g.adapter.deleteDraft("r-draft-1"), { existed: true });
  assert.deepEqual(await g.adapter.deleteDraft("gone"), { existed: false });
});

// ---------- IMAP mailbox changes, against a fake server (no network) ----------

const mail = (n: number) => Buffer.from(`From: Bob <bob@vendor.example>\r\nTo: me@yahoo-demo.example\r\nSubject: Message ${n}\r\nMessage-ID: <imap-${n}@vendor.example>\r\nDate: Tue, 8 Dec 2026 09:00:00 +0000\r\n\r\nBody ${n}`);

class FakeImap implements ImapClientLike {
  boxes: Record<string, { validity: number; msgs: Map<number, Buffer> }> = {
    INBOX: { validity: 1, msgs: new Map([[1, mail(1)], [2, mail(2)]]) },
    Drafts: { validity: 3, msgs: new Map() },
    Archive: { validity: 5, msgs: new Map([[10, mail(9)]]) },
    Trash: { validity: 6, msgs: new Map() },
    "Clients|2026": { validity: 8, msgs: new Map() },
  };
  flags = new Map<string, Set<string>>();
  uidplus = true;
  hasTrash = true;
  mailbox: ImapClientLike["mailbox"] = false;
  async connect() {}
  async logout() {}
  async list() {
    return Object.keys(this.boxes).filter((p) => this.hasTrash || p !== "Trash").map((path) => ({
      path, specialUse: ({ Drafts: "\\Drafts", Archive: "\\Archive", Trash: "\\Trash" } as Record<string, string>)[path],
    }));
  }
  async getMailboxLock(path: string) {
    const b = this.boxes[path];
    this.mailbox = { path, uidValidity: BigInt(b.validity), uidNext: Math.max(0, ...b.msgs.keys()) + 1 };
    return { release: () => { this.mailbox = false; } };
  }
  private path() { return (this.mailbox as any).path as string; }
  private fl(path: string, uid: number) { const k = `${path}#${uid}`; if (!this.flags.has(k)) this.flags.set(k, new Set()); return this.flags.get(k)!; }
  async search(q: any = {}) {
    const id = q.header?.["message-id"];
    return [...this.boxes[this.path()].msgs.entries()].filter(([, s]) => !id || s.toString().includes(id)).map(([u]) => u);
  }
  async *fetch(range: string | number[]) {
    const p = this.path();
    for (const uid of range as number[]) { const s = this.boxes[p].msgs.get(uid); if (s) yield { uid, source: s, flags: new Set(this.fl(p, uid)) }; }
  }
  async append(path: string, content: Buffer) { const b = this.boxes[path]; const uid = Math.max(0, ...b.msgs.keys()) + 1; b.msgs.set(uid, content); return { uid }; }
  async messageFlagsAdd(uids: number[], f: string[]) { for (const u of uids) for (const x of f) this.fl(this.path(), u).add(x); return true; }
  async messageFlagsRemove(uids: number[], f: string[]) { for (const u of uids) for (const x of f) this.fl(this.path(), u).delete(x); return true; }
  async messageMove(uids: number[], dest: string) {
    const from = this.path(), to = this.boxes[dest];
    const uidMap = new Map<number, number>();
    for (const u of uids) {
      const next = Math.max(0, ...to.msgs.keys()) + 1;
      to.msgs.set(next, this.boxes[from].msgs.get(u)!); this.boxes[from].msgs.delete(u); uidMap.set(u, next);
      this.flags.set(`${dest}#${next}`, new Set(this.fl(from, u)));
    }
    return this.uidplus ? { uidValidity: BigInt(to.validity), uidMap } : {};
  }
  async messageDelete(uids: number[]) { for (const u of uids) this.boxes[this.path()].msgs.delete(u); return true; }
  created: string[] = [];
  async mailboxCreate(path: string) { this.boxes[path] = { validity: 20 + this.created.length, msgs: new Map() }; this.created.push(path); return { path, created: true }; }
}

const imap = (server: FakeImap) => new ImapAdapter({
  email: "me@yahoo-demo.example",
  loadCredential: () => ({ type: "password", host: "imap.example", port: 993, secure: true, user: "me", password: "x" }),
  clientFactory: () => server,
});

test("imap: archive and Trash move the message and return its new id; restore brings it back to INBOX", async () => {
  const s = new FakeImap();
  const a = imap(s);
  const arch = await a.modify("INBOX|1|1", { kind: "archive" });
  assert.equal(arch.providerId, "Archive|5|11");
  assert.equal(arch.location, "archive");
  assert.ok(!s.boxes.INBOX.msgs.has(1));
  const fetched = await a.fetchMessage(arch.providerId!);
  assert.equal(fetched!.subject, "Message 1");
  const tr = await a.modify(arch.providerId!, { kind: "trash" });
  assert.equal(tr.providerId, "Trash|6|1");
  assert.equal(tr.location, "trash");
  assert.equal(await a.fetchMessage(tr.providerId!), null, "Trash is not indexed");
  const back = await a.modify(tr.providerId!, { kind: "restore" });
  assert.equal(back.location, "inbox");
  assert.equal(parseImapId(back.providerId!).path, "INBOX");
  assert.equal(s.boxes.Trash.msgs.size, 0);
});

test("imap: without UIDPLUS the new uid is found by Message-ID; folder names with | are parsed", async () => {
  const s = new FakeImap();
  s.uidplus = false;
  const a = imap(s);
  const mv = await a.modify("INBOX|1|2", { kind: "move", folder: "clients|2026" });
  assert.equal(mv.providerId, "Clients|2026|8|1");
  assert.deepEqual(parseImapId(mv.providerId!), { path: "Clients|2026", validity: "8", uid: 1 });
  await assert.rejects(a.modify("INBOX|1|1", { kind: "move", folder: "Nope" }), /no folder "Nope"/);
});

test("imap: read status sets the Seen flag; labels and a missing Trash are refused clearly", async () => {
  const s = new FakeImap();
  const a = imap(s);
  const r = await a.modify("INBOX|1|1", { kind: "read", read: true });
  assert.ok(r.labels!.includes("\\Seen"));
  assert.equal(r.providerId, "INBOX|1|1");
  const u = await a.modify("INBOX|1|1", { kind: "read", read: false });
  assert.ok(!u.labels!.includes("\\Seen"));
  await assert.rejects(a.modify("INBOX|1|1", { kind: "label", add: ["x"], remove: [] }), /Gmail feature.*organize_emails/);
  await assert.rejects(a.modify("INBOX|9|1", { kind: "read", read: true }), /folder changed/);
  const noTrash = new FakeImap();
  noTrash.hasTrash = false;
  await assert.rejects(imap(noTrash).modify("INBOX|1|1", { kind: "trash" }), /no Trash folder.*nothing was deleted/);
  assert.ok(noTrash.boxes.INBOX.msgs.has(1));
});

test("imap: updating a draft replaces the old copy; deleting removes it; listFolders gives roles", async () => {
  const s = new FakeImap();
  const a = imap(s);
  const d1 = await a.createDraft({ to: [{ name: "", email: "bob@vendor.example" }], cc: [], subject: "v1", bodyText: "one", references: [] });
  assert.equal(s.boxes.Drafts.msgs.size, 1);
  const d2 = await a.updateDraft(d1.providerDraftId, { to: [{ name: "", email: "bob@vendor.example" }], cc: [], subject: "v2", bodyText: "two", references: [] });
  assert.equal(s.boxes.Drafts.msgs.size, 1);
  assert.match([...s.boxes.Drafts.msgs.values()][0].toString(), /Subject: v2/);
  assert.equal(d2.warning, undefined);
  assert.deepEqual(await a.deleteDraft(d2.providerDraftId), { existed: true });
  assert.equal(s.boxes.Drafts.msgs.size, 0);
  assert.deepEqual(await a.deleteDraft(d2.providerDraftId), { existed: false });
  const folders = await a.listFolders();
  assert.deepEqual(folders.find((f) => f.name === "INBOX"), { name: "INBOX", type: "system", role: "inbox" });
  assert.equal(folders.find((f) => f.name === "Trash")!.role, "trash");
  assert.equal(folders.find((f) => f.name === "Clients|2026")!.type, "user");
});

test("gmail: move and label can create a missing label on request, and say so", async () => {
  const g = fakeGmail();
  await assert.rejects(g.adapter.modify("m1", { kind: "move", folder: "Receipts" }), /no label "Receipts".*create_missing/);
  assert.ok(!g.calls.some((c) => c.path === "labels" && c.method === "POST"));
  const mv = await g.adapter.modify("m1", { kind: "move", folder: "Receipts", createMissing: true });
  assert.equal(mv.createdFolder, "Receipts");
  assert.deepEqual(g.calls.at(-1)!.body, { addLabelIds: ["Label_9"], removeLabelIds: ["INBOX"] });
  const again = await g.adapter.modify("m1", { kind: "move", folder: "Receipts", createMissing: true });
  assert.equal(again.createdFolder, undefined, "an existing label is not created twice");
  assert.equal(g.calls.filter((c) => c.path === "labels" && c.method === "POST").length, 1);
});

test("imap: move creates a missing folder only with createMissing, and never without", async () => {
  const s = new FakeImap();
  const a = imap(s);
  await assert.rejects(a.modify("INBOX|1|1", { kind: "move", folder: "Receipts" }), /no folder "Receipts".*create_missing/);
  assert.deepEqual(s.created, []);
  const mv = await a.modify("INBOX|1|1", { kind: "move", folder: "Receipts", createMissing: true });
  assert.deepEqual(s.created, ["Receipts"]);
  assert.equal(mv.createdFolder, "Receipts");
  assert.equal(parseImapId(mv.providerId!).path, "Receipts");
  assert.ok(!s.boxes.INBOX.msgs.has(1));
  const back = await a.modify(mv.providerId!, { kind: "restore" });
  assert.equal(back.location, "inbox");
});

test("gmail: createFolder makes a label once and finds an existing one by name", async () => {
  const g = fakeGmail();
  assert.deepEqual(await g.adapter.createFolder("clients"), { name: "Clients", created: false });
  assert.ok(!g.calls.some((c) => c.path === "labels" && c.method === "POST"));
  assert.deepEqual(await g.adapter.createFolder("Receipts"), { name: "Receipts", created: true });
  assert.deepEqual(g.calls.find((c) => c.path === "labels" && c.method === "POST")!.body, { name: "Receipts", labelListVisibility: "labelShow", messageListVisibility: "show" });
  assert.deepEqual(await g.adapter.createFolder("Receipts"), { name: "Receipts", created: false });
  assert.equal(g.calls.filter((c) => c.path === "labels" && c.method === "POST").length, 1);
  assert.ok(!g.calls.some((c) => c.path.startsWith("messages/")), "no message touched");
  await assert.rejects(g.adapter.createFolder("TRASH"), /cannot be set or removed/);
});

test("imap: createFolder creates a missing folder once and leaves existing ones alone", async () => {
  const s = new FakeImap();
  const a = imap(s);
  assert.deepEqual(await a.createFolder("clients|2026"), { name: "Clients|2026", created: false });
  assert.deepEqual(s.created, []);
  assert.deepEqual(await a.createFolder("Receipts"), { name: "Receipts", created: true });
  assert.deepEqual(await a.createFolder("Receipts"), { name: "Receipts", created: false });
  assert.deepEqual(s.created, ["Receipts"]);
  assert.equal(s.boxes.INBOX.msgs.size > 0, true, "inbox untouched");
});

test("gmail: Trash is listed with the default scopes, but emptying it needs the user's full-access opt-in", async () => {
  const g = fakeGmail({ trash: ["t1", "t2"] });
  const l = await g.adapter.listTrash(100);
  assert.equal(l.total, 2);
  assert.deepEqual(l.items.map((i) => [i.providerId, i.subject, i.from]), [["t1", "Old t1", "Bob <bob@vendor.example>"], ["t2", "Old t2", "Bob <bob@vendor.example>"]]);
  await assert.rejects(g.adapter.emptyTrash(["t1", "t2"]), /--allow-empty-trash.*Nothing was deleted/);
  assert.ok(!g.calls.some((c) => c.path.includes("batchDelete")), "nothing deleted without the opt-in");

  const full = fakeGmail({ scopes: [...GMAIL_SCOPES, GMAIL_FULL_SCOPE], trash: ["t1", "t2"] });
  // t9 left Trash before the confirm (or never was there): it must not be deleted.
  const r = await full.adapter.emptyTrash(["t1", "t2", "t9"]);
  assert.deepEqual(r, { deleted: 2, skipped: 1 });
  const del = full.calls.filter((c) => c.path === "messages/batchDelete");
  assert.equal(del.length, 1);
  assert.deepEqual(del[0].body, { ids: ["t1", "t2"] });
});

test("imap: Trash lists newest first; emptying deletes only the listed messages still in Trash", async () => {
  const s = new FakeImap();
  s.boxes.Trash.msgs.set(4, mail(4));
  s.boxes.Trash.msgs.set(5, mail(5));
  const a = imap(s);
  const l = await a.listTrash(100);
  assert.equal(l.total, 2);
  assert.deepEqual(l.items.map((i) => i.providerId), ["Trash|6|5", "Trash|6|4"]);
  assert.equal(l.items[0].subject, "Message 5");
  assert.equal(l.items[0].from, "Bob <bob@vendor.example>");
  s.boxes.Trash.msgs.set(6, mail(6)); // trashed after the list
  const r = await a.emptyTrash([...l.items.map((i) => i.providerId), "INBOX|1|1", "Trash|99|6"]);
  assert.deepEqual(r, { deleted: 2, skipped: 2 });
  assert.deepEqual([...s.boxes.Trash.msgs.keys()], [6], "only the listed messages went");
  assert.ok(s.boxes.INBOX.msgs.has(1), "an id outside Trash is never deleted");
  s.hasTrash = false;
  await assert.rejects(imap(s).emptyTrash(["Trash|6|6"]), /no Trash folder.*Nothing was deleted/);
});
