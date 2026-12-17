import { test } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { buildServer } from "../src/mcp/server.js";
import { makeEnv } from "./helpers.js";
import { DEMO_ACCOUNTS } from "../src/demo/fixtures.js";
import { readFileSync } from "node:fs";
import { VERSION } from "../src/version.js";
import { awaitingMyReply, awaitingTheirReply, commitments, opportunities, report } from "../src/intel/insights.js";

async function connect() {
  const env = await makeEnv();
  env.app.vault.put(env.ids.dev, { type: "password", host: "imap.example", port: 993, secure: true, user: "dev", password: "VAULT-SECRET-123" });
  const server = buildServer(env.app);
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await server.connect(st);
  const client = new Client({ name: "test", version: "1.0.0" });
  await client.connect(ct);
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const r: any = await client.callTool({ name, arguments: args });
    return { isError: !!r.isError, text: r.content.map((c: any) => c.text ?? "").join("\n"), json: (() => { try { return JSON.parse(r.content[0].text); } catch { return null; } })() };
  };
  return { ...env, client, call };
}

const TOOLS = [
  "add_account", "check_accounts", "delete_draft", "empty_trash", "get_attachment", "list_drafts", "lookup_contact",
  "manage_notes", "organize_emails", "prepare_add_account", "prepare_empty_trash", "prepare_send", "read_email", "resolve_contact_match",
  "save_draft", "search_emails", "send_draft", "summarize_inbox", "track_followups", "trash_emails", "triage_inbox",
];

test("mcp: exposes exactly the 21 tools; the only permanent delete is the two-step empty_trash, and none forwards or removes accounts", async () => {
  const { client } = await connect();
  const { tools } = await client.listTools();
  const names = tools.map((t) => t.name).sort();
  assert.deepEqual(names, TOOLS);
  assert.ok(!names.some((n) => /delete_email|purge|expunge|permanent|forward|remove_account|disable_account|delete_folder/.test(n)));
  assert.deepEqual(names.filter((n) => /trash/.test(n)), ["empty_trash", "prepare_empty_trash", "trash_emails"]);
  assert.deepEqual(names.filter((n) => /account/.test(n)), ["add_account", "check_accounts", "prepare_add_account"]);
  for (const n of ["prepare_add_account", "add_account"]) {
    const props = Object.keys((tools.find((t) => t.name === n)!.inputSchema as any).properties ?? {});
    assert.ok(!props.some((p) => /pass|secret|token|key/i.test(p)), `${n} takes no credential argument`);
  }
  assert.ok(names.every((n) => /^[a-z]+_[a-z_]+$/.test(n)), "verb_noun snake_case names");
  const ann = (n: string) => tools.find((t) => t.name === n)!.annotations!;
  for (const n of ["send_draft", "trash_emails", "delete_draft", "manage_notes", "empty_trash"]) assert.equal(ann(n).destructiveHint, true, n);
  for (const n of ["organize_emails", "save_draft", "check_accounts", "resolve_contact_match"]) assert.equal(ann(n).destructiveHint, false, n);
  for (const n of ["prepare_empty_trash", "search_emails", "read_email", "get_attachment", "lookup_contact", "triage_inbox", "track_followups", "summarize_inbox", "list_drafts"]) {
    assert.equal(ann(n).readOnlyHint, true, n);
  }
  assert.equal(ann("manage_notes").openWorldHint, false);
});

test("mcp: every tool has a title and description, and every argument is described", async () => {
  const { client } = await connect();
  const { tools } = await client.listTools();
  for (const t of tools) {
    assert.ok(t.description && t.description.length > 60, `${t.name} description`);
    assert.ok(t.annotations?.title || (t as any).title, `${t.name} title`);
    for (const [arg, schema] of Object.entries((t.inputSchema as any).properties ?? {})) {
      assert.ok((schema as any).description, `${t.name}.${arg} has no description`);
    }
  }
});

test("mcp: server version matches package.json", async () => {
  const { client } = await connect();
  const pkg = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8"));
  assert.equal(VERSION, pkg.version);
  assert.equal(client.getServerVersion()?.version, pkg.version);
});

test("mcp: trash and delete_draft refuse to run without confirm: true; organize_emails restores", async () => {
  const { call, app } = await connect();
  const ref = app.store.get("SELECT ref FROM messages WHERE provider_id = 'd1'")!.ref;
  const noConfirm = await call("trash_emails", { refs: [ref] });
  assert.equal(noConfirm.isError, true);
  const falseConfirm = await call("trash_emails", { refs: [ref], confirm: false });
  assert.equal(falseConfirm.isError, true);
  assert.ok(app.store.get("SELECT 1 FROM messages WHERE ref = ?", ref), "still indexed, nothing changed");
  const ok = await call("trash_emails", { refs: [ref], confirm: true });
  assert.equal(ok.isError, false);
  assert.equal(ok.json.changed, 1);
  assert.equal(ok.json.results[0].restoreRef, ref);
  assert.match(ok.json.undo, /organize_emails with action restore/);
  const back = await call("organize_emails", { refs: [ref], action: "restore" });
  assert.equal(back.json.changed, 1);
  const d = await call("save_draft", { account: DEMO_ACCOUNTS.dev, to: [{ email: "kofi@mensah-trading.example" }], subject: "Quote", body: "Hello" });
  const del = await call("delete_draft", { draft_id: d.json.draftId });
  assert.equal(del.isError, true);
  const listed = await call("list_drafts", {});
  assert.equal(listed.json.count, 1);
  assert.ok(!/confirmation_code|confirmationCode/.test(listed.text));
});

test("mcp: organize_emails covers archive, read status, labels and moves, and checks its arguments", async () => {
  const { call, app, mocks } = await connect();
  const ref = app.store.get("SELECT ref FROM messages WHERE provider_id = 'd1'")!.ref;
  const mock = mocks.get(DEMO_ACCOUNTS.dev)!;
  for (const bad of [
    { refs: [ref], action: "label" },
    { refs: [ref], action: "move" },
    { refs: [ref], action: "archive", folder: "Clients" },
    { refs: [ref], action: "mark_read", add: ["Clients"] },
    { refs: [ref], action: "archive", create_missing: true },
    { refs: [ref], action: "explode" },
  ]) {
    const r = await call("organize_emails", bad);
    assert.equal(r.isError, true, JSON.stringify(bad));
  }
  assert.ok(mock.peek("d1")!.labels.includes("INBOX"), "nothing changed by refused calls");

  const label = await call("organize_emails", { refs: [ref], action: "label", add: ["Clients"] });
  assert.equal(label.json.changed, 1);
  assert.ok(mock.peek("d1")!.labels.includes("Clients"));

  await call("organize_emails", { refs: [ref], action: "mark_read" });
  assert.ok(!mock.peek("d1")!.labels.includes("UNREAD"));
  const unread = await call("organize_emails", { refs: [ref], action: "mark_unread" });
  assert.match(unread.json.undo, /mark_read or mark_unread/);
  assert.ok(mock.peek("d1")!.labels.includes("UNREAD"));

  const arch = await call("organize_emails", { refs: [ref], action: "archive" });
  assert.equal(arch.json.results[0].location, "archive");
  await call("organize_emails", { refs: [ref], action: "restore" });
  assert.ok(mock.peek("d1")!.labels.includes("INBOX"));

  const missing = await call("organize_emails", { refs: [ref], action: "move", folder: "Receipts 2026" });
  assert.equal(missing.json.changed, 0);
  assert.match(missing.json.results[0].error, /create_missing/);
  const made = await call("organize_emails", { refs: [ref], action: "move", folder: "Receipts 2026", create_missing: true });
  assert.equal(made.json.changed, 1);
  assert.deepEqual(made.json.createdFolders, ["Receipts 2026"]);
  assert.match(made.json.undo, /stays; OmniMail does not delete folders/);
  assert.ok(mock.peek("d1")!.labels.includes("Receipts 2026"));
  assert.ok(!mock.peek("d1")!.labels.includes("INBOX"));
});

test("mcp: check_accounts lists accounts, folders and syncs, and never returns credentials", async () => {
  const { call } = await connect();
  const r = await call("check_accounts");
  assert.equal(r.isError, false);
  assert.equal(r.json.accounts.length, 3);
  assert.equal(r.json.sync, undefined);
  assert.ok(!r.json.accounts[0].folders, "folders only on request");
  assert.ok(!/VAULT-SECRET|password|refreshToken|accessToken/i.test(r.text));
  const f = await call("check_accounts", { accounts: [DEMO_ACCOUNTS.dev], include_folders: true, sync: true });
  assert.equal(f.isError, false);
  assert.equal(f.json.accounts.length, 1);
  assert.ok(f.json.accounts[0].folders.some((x: any) => x.name === "Clients" && x.type === "user"));
  assert.ok(Array.isArray(f.json.sync) && f.json.sync.length === 1);
  assert.ok(!/VAULT-SECRET|password|refreshToken|accessToken/i.test(f.text));
  const unknown = await call("check_accounts", { accounts: ["nobody@nowhere.example"] });
  assert.equal(unknown.isError, true);
});

test("mcp: search and read_email return one message or the whole conversation with sources", async () => {
  const { call } = await connect();
  const s = await call("search_emails", { query: "MT5 indicator", match: "any" });
  assert.ok(s.json.count >= 2);
  assert.ok(s.json.results.every((x: any) => x.source.ref && x.source.account));
  const ref = s.json.results[0].ref;
  const one = await call("read_email", { ref });
  assert.equal(one.isError, false);
  assert.ok(!Array.isArray(one.json.messages), "single message");
  const conv = await call("read_email", { ref, thread: true });
  assert.equal(conv.isError, false);
  assert.ok(Array.isArray(conv.json.messages) && conv.json.messages.length >= 1);
  const byId = await call("read_email", { ref: conv.json.conversationId });
  assert.deepEqual(byId.json.messages.map((m: any) => m.ref ?? m.source?.ref), conv.json.messages.map((m: any) => m.ref ?? m.source?.ref));
});

test("mcp: track_followups gives the same items as the 0.2.0 tools for each kind", async () => {
  const { call, app } = await connect();
  const ids = app.accounts.resolveEnabled();
  const v = app.accountViews();
  const items = async (args: Record<string, unknown>) => {
    const r = await call("track_followups", args);
    assert.equal(r.isError, false, r.text);
    return r.json.items.map(({ owedBy, ...rest }: any) => rest);
  };
  const same = (a: unknown, b: unknown) => assert.deepEqual(JSON.parse(JSON.stringify(a)), JSON.parse(JSON.stringify(b)));
  const mine = await items({ kind: "replies", owed_by: "me" });
  same(mine, awaitingMyReply(app.store, ids, v));
  assert.ok(JSON.stringify(mine).includes("URGENT: EA stopped trading"));
  same(await items({ kind: "replies", owed_by: "them" }), awaitingTheirReply(app.store, ids, v));
  same(await items({ kind: "replies", owed_by: "them", min_age_hours: 0 }), awaitingTheirReply(app.store, ids, v, { minDays: 0 }));
  const both = await call("track_followups", { kind: "replies" });
  assert.equal(both.json.owedBy, "both");
  assert.equal(both.json.count, awaitingMyReply(app.store, ids, v).length + awaitingTheirReply(app.store, ids, v).length);
  same(await items({ kind: "promises", owed_by: "me" }), commitments(app.store, ids, v, { who: "you" }));
  same(await items({ kind: "promises", owed_by: "them" }), commitments(app.store, ids, v, { who: "them" }));
  same(await items({ kind: "promises" }), commitments(app.store, ids, v, { who: "both" }));
  same(await items({ kind: "leads", include_jobs: true }), opportunities(app.store, ids, v, { includeJobs: true }));
  same(await items({ kind: "leads", owed_by: "me" }), opportunities(app.store, ids, v, { onlyUnanswered: true }));
  same(await items({ kind: "leads", owed_by: "them" }), opportunities(app.store, ids, v).filter((o: any) => o.waitingOn === "them"));
  const bad = await call("track_followups", { kind: "everything" });
  assert.equal(bad.isError, true);
});

test("mcp: summarize_inbox returns the daily and weekly digest", async () => {
  const { call, app } = await connect();
  const ids = app.accounts.resolveEnabled();
  for (const period of ["daily", "weekly"] as const) {
    const r = await call("summarize_inbox", { period });
    assert.equal(r.isError, false);
    assert.equal(r.json.kind, period);
    assert.deepEqual(Object.keys(r.json).sort(), Object.keys(report(app.store, ids, app.accountViews(), period)).sort());
  }
});

test("mcp: manage_notes saves, lists, updates and deletes, and checks required fields", async () => {
  const { call, app } = await connect();
  const ref = app.store.get("SELECT ref, conversation_id FROM messages WHERE provider_id = 'd1'")!;
  const missing = await call("manage_notes", { action: "save", subject_type: "topic", subject_id: "pricing", text: "Prefers fixed price" });
  assert.equal(missing.isError, true);
  assert.match(missing.text, /needs kind/);
  const unsourced = await call("manage_notes", { action: "save", subject_type: "topic", subject_id: "pricing", text: "x", kind: "stated" });
  assert.equal(unsourced.isError, true);
  const saved = await call("manage_notes", { action: "save", subject_type: "conversation", subject_id: ref.conversation_id, text: "Client wants a quote by Friday", kind: "stated", sources: [ref.ref] });
  assert.equal(saved.isError, false, saved.text);
  const list = await call("manage_notes", { action: "list", text: "quote" });
  assert.equal(list.json.notes.length, 1);
  const upd = await call("manage_notes", { action: "update", id: saved.json.id, text: "Client wants a quote by Monday" });
  assert.equal(upd.isError, false, upd.text);
  assert.match((await call("manage_notes", { action: "list" })).text, /Monday/);
  assert.equal((await call("manage_notes", { action: "delete" })).isError, true);
  assert.equal((await call("manage_notes", { action: "delete", id: saved.json.id })).isError, false);
  assert.equal((await call("manage_notes", { action: "list" })).json.notes.length, 0);
});

test("mcp: save_draft creates and edits drafts; reply-only fields are refused on an edit", async () => {
  const { call } = await connect();
  const d = await call("save_draft", { account: DEMO_ACCOUNTS.dev, to: [{ email: "kofi@mensah-trading.example" }], subject: "Quote", body: "Hello" });
  assert.equal(d.json.status, "saved as a draft, not sent");
  const noBody = await call("save_draft", { account: DEMO_ACCOUNTS.dev, to: [{ email: "kofi@mensah-trading.example" }] });
  assert.equal(noBody.isError, true);
  const edit = await call("save_draft", { draft_id: d.json.draftId, body: "Hello Kofi" });
  assert.equal(edit.isError, false, edit.text);
  const fixed = await call("save_draft", { draft_id: d.json.draftId, reply_to_ref: "acc_x:1" });
  assert.equal(fixed.isError, true);
  assert.match(fixed.text, /cannot change on an existing draft/);
  const listed = await call("list_drafts", {});
  assert.match(listed.text, /Hello Kofi/);
});

test("mcp: errors come back as tool errors, and sending is refused while allow_send is off", async () => {
  const { call } = await connect();
  const bad = await call("read_email", { ref: "acc_x:nope" });
  assert.equal(bad.isError, true);
  const unknown = await call("search_emails", { query: "x", accounts: ["nobody@nowhere.example"] });
  assert.equal(unknown.isError, true);
  const d = await call("save_draft", { account: DEMO_ACCOUNTS.dev, to: [{ email: "kofi@mensah-trading.example" }], subject: "Quote", body: "Hello" });
  assert.equal(d.json.status, "saved as a draft, not sent");
  const p = await call("prepare_send", { draft_id: d.json.draftId });
  assert.equal(p.isError, true);
  assert.match(p.text, /Sending is turned off/);
  const s = await call("send_draft", { draft_id: d.json.draftId, confirm: true, confirmation_code: "123456" });
  assert.equal(s.isError, true);
  const noConfirm: any = await call("send_draft", { draft_id: d.json.draftId, confirm: false, confirmation_code: "123456" });
  assert.equal(noConfirm.isError, true);
});

test("mcp: get_attachment returns text attachments inline", async () => {
  const { call, app } = await connect();
  const att = app.store.get("SELECT id FROM attachments WHERE filename = 'results.csv'")!;
  const r = await call("get_attachment", { attachment_id: att.id });
  assert.equal(r.isError, false);
  assert.match(r.text, /profit_factor/);
});

test("mcp: organize_emails create_folder makes an empty folder in the named accounts and checks its arguments", async () => {
  const { call, app, mocks } = await connect();
  const ref = app.store.get("SELECT ref FROM messages WHERE provider_id = 'd1'")!.ref;
  const dev = mocks.get(DEMO_ACCOUNTS.dev)!;
  for (const bad of [
    { action: "create_folder" },
    { action: "create_folder", folder: "Projects" },
    { action: "create_folder", folder: "Projects", refs: [ref], accounts: [DEMO_ACCOUNTS.dev] },
    { action: "create_folder", folder: "Projects", create_missing: true, accounts: [DEMO_ACCOUNTS.dev] },
    { action: "create_folder", folder: "Projects", accounts: ["nobody@nowhere.example"] },
    { action: "archive" },
    { action: "archive", refs: [ref], accounts: [DEMO_ACCOUNTS.dev] },
  ]) {
    const r = await call("organize_emails", bad);
    assert.equal(r.isError, true, JSON.stringify(bad));
  }
  assert.ok(!dev.userLabels.has("Projects"), "nothing was created by a refused call");
  const ok = await call("organize_emails", { action: "create_folder", folder: "Projects", accounts: [DEMO_ACCOUNTS.dev] });
  assert.equal(ok.isError, false, ok.text);
  assert.equal(ok.json.created, 1);
  assert.equal(ok.json.results[0].account, DEMO_ACCOUNTS.dev);
  assert.ok(dev.userLabels.has("Projects"));
  for (const other of [DEMO_ACCOUNTS.bots, DEMO_ACCOUNTS.perso]) assert.ok(!mocks.get(other)!.userLabels.has("Projects"), other);
  const mv = await call("organize_emails", { refs: [ref], action: "move", folder: "Projects" });
  assert.equal(mv.json.changed, 1, "the new folder can be used right away without create_missing");
});

test("mcp: empty_trash needs the code from prepare_empty_trash and confirm: true", async () => {
  const { call, app } = await connect();
  const dev = app.accounts.get(DEMO_ACCOUNTS.dev)!.id;
  const ref = app.store.get("SELECT ref FROM messages WHERE provider_id = 'd1'")!.ref;
  assert.equal((await call("trash_emails", { refs: [ref], confirm: true })).isError, false);
  const many = await call("prepare_empty_trash", {});
  assert.equal(many.isError, true, "several accounts: must say whose Trash");
  const p = await call("prepare_empty_trash", { accounts: [DEMO_ACCOUNTS.dev] });
  assert.equal(p.json.willDelete, 1);
  const code = p.json.confirmationCode;
  assert.equal((await call("empty_trash", { confirmation_code: code })).isError, true, "confirm is required");
  assert.equal((await call("empty_trash", { confirmation_code: code, confirm: false })).isError, true);
  const ok = await call("empty_trash", { confirmation_code: code, confirm: true });
  assert.equal(ok.isError, false, ok.text);
  assert.equal(ok.json.deleted, 1);
  assert.equal((await call("empty_trash", { confirmation_code: code, confirm: true })).isError, true, "single use");
  assert.equal((await call("organize_emails", { action: "restore", refs: [`${dev}:d1`] })).json.changed, 0);
});
