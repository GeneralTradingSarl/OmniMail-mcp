import { test } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { buildServer } from "../src/mcp/server.js";
import { makeEnv } from "./helpers.js";
import { DEMO_ACCOUNTS } from "../src/demo/fixtures.js";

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

test("mcp: exposes the expected tools, and none that deletes permanently, forwards or adds accounts", async () => {
  const { client } = await connect();
  const { tools } = await client.listTools();
  const names = tools.map((t) => t.name).sort();
  assert.equal(names.length, 31);
  for (const n of ["search_emails", "get_conversation", "waiting_on_me", "find_opportunities", "create_draft", "send_draft",
    "archive_emails", "trash_emails", "restore_emails", "set_read_status", "label_emails", "move_emails", "list_folders",
    "list_drafts", "update_draft", "delete_draft"]) assert.ok(names.includes(n), n);
  assert.ok(!names.some((n) => /delete_email|purge|expunge|empty_trash|permanent|forward|add_account|remove_account/.test(n)));
  const ann = (n: string) => tools.find((t) => t.name === n)!.annotations!;
  for (const n of ["send_draft", "trash_emails", "delete_draft"]) assert.equal(ann(n).destructiveHint, true, n);
  for (const n of ["archive_emails", "restore_emails", "set_read_status", "label_emails", "move_emails"]) assert.equal(ann(n).destructiveHint, false, n);
  for (const n of ["list_folders", "list_drafts"]) assert.equal(ann(n).readOnlyHint, true, n);
});

test("mcp: trash and delete_draft refuse to run without confirm: true", async () => {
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
  const back = await call("restore_emails", { refs: [ref] });
  assert.equal(back.json.changed, 1);
  const d = await call("create_draft", { account: DEMO_ACCOUNTS.dev, to: [{ email: "kofi@mensah-trading.example" }], subject: "Quote", body: "Hello" });
  const del = await call("delete_draft", { draft_id: d.json.draftId });
  assert.equal(del.isError, true);
  const listed = await call("list_drafts", {});
  assert.equal(listed.json.count, 1);
  assert.ok(!/confirmation_code|confirmationCode/.test(listed.text));
});

test("mcp: list_folders and label_emails work through the protocol", async () => {
  const { call, app, mocks } = await connect();
  const f = await call("list_folders", { accounts: [DEMO_ACCOUNTS.dev] });
  assert.ok(f.json.accounts[0].folders.some((x: any) => x.name === "Clients" && x.type === "user"));
  const ref = app.store.get("SELECT ref FROM messages WHERE provider_id = 'd1'")!.ref;
  const empty = await call("label_emails", { refs: [ref] });
  assert.equal(empty.isError, true);
  const r = await call("label_emails", { refs: [ref], add: ["Clients"] });
  assert.equal(r.json.changed, 1);
  assert.ok(mocks.get(DEMO_ACCOUNTS.dev)!.peek("d1")!.labels.includes("Clients"));
});

test("mcp: list_accounts never returns credentials", async () => {
  const { call } = await connect();
  const r = await call("list_accounts");
  assert.equal(r.isError, false);
  assert.equal(r.json.length, 3);
  assert.ok(!/VAULT-SECRET|password|refreshToken|accessToken/i.test(r.text));
});

test("mcp: search, conversation and waiting_on_me return structured results with sources", async () => {
  const { call } = await connect();
  const s = await call("search_emails", { query: "MT5 indicator", match: "any" });
  assert.ok(s.json.count >= 2);
  assert.ok(s.json.results.every((x: any) => x.source.ref && x.source.account));
  const conv = await call("get_conversation", { conversation: s.json.results[0].ref });
  assert.equal(conv.isError, false);
  const w = await call("waiting_on_me", {});
  assert.equal(w.isError, false);
  assert.ok(JSON.stringify(w.json).includes("URGENT: EA stopped trading"));
});

test("mcp: errors come back as tool errors, and sending is refused while allow_send is off", async () => {
  const { call } = await connect();
  const bad = await call("get_email", { ref: "acc_x:nope" });
  assert.equal(bad.isError, true);
  const unknown = await call("search_emails", { query: "x", accounts: ["nobody@nowhere.example"] });
  assert.equal(unknown.isError, true);
  const d = await call("create_draft", { account: DEMO_ACCOUNTS.dev, to: [{ email: "kofi@mensah-trading.example" }], subject: "Quote", body: "Hello" });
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
