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

test("mcp: exposes the expected tools and no tool to delete, move or add accounts", async () => {
  const { client } = await connect();
  const { tools } = await client.listTools();
  const names = tools.map((t) => t.name).sort();
  assert.equal(names.length, 21);
  for (const n of ["search_emails", "get_conversation", "waiting_on_me", "find_opportunities", "create_draft", "send_draft"]) assert.ok(names.includes(n), n);
  assert.ok(!names.some((n) => /delete_email|trash|archive|move|add_account|remove_account|forward/.test(n)));
  const send = tools.find((t) => t.name === "send_draft")!;
  assert.equal(send.annotations?.destructiveHint, true);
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
