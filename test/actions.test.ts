import { test } from "node:test";
import assert from "node:assert/strict";
import { makeEnv } from "./helpers.js";
import { createDraft, prepareSend, sendDraft } from "../src/drafts.js";
import { saveNote, listNotes, updateNote, deleteNote } from "../src/memory.js";
import { searchMessages } from "../src/query.js";
import { syncAll } from "../src/sync.js";
import { DEMO_ACCOUNTS } from "../src/demo/fixtures.js";

const refOf = (app: any, providerId: string) => app.store.get("SELECT ref FROM messages WHERE provider_id = ?", providerId)!.ref as string;

test("drafts: a reply is saved in the receiving account, threaded, and nothing is sent", async () => {
  const { app, mocks } = await makeEnv();
  const ids = app.accounts.resolveEnabled();
  const d = await createDraft(app, ids, { replyToRef: refOf(app, "b6"), body: "Looking at it now." });
  assert.equal(d.account, DEMO_ACCOUNTS.bots);
  assert.equal(d.status, "saved as a draft, not sent");
  assert.deepEqual(d.to, ["tomas@vargafx.example"]);
  const bots = mocks.get(DEMO_ACCOUNTS.bots)!;
  assert.equal(bots.drafts.length, 1);
  assert.equal(bots.sent.length, 0);
  assert.match(bots.drafts[0].draft.subject, /^Re: URGENT/);
  assert.ok(bots.drafts[0].draft.inReplyTo);
  assert.ok(bots.drafts[0].draft.references!.includes(bots.drafts[0].draft.inReplyTo!));
  for (const m of mocks.values()) assert.equal(m.sent.length, 0);
});

test("drafts: reply-all keeps the other people but never the user's own addresses", async () => {
  const { app } = await makeEnv();
  const d = await createDraft(app, app.accounts.resolveEnabled(), { replyToRef: refOf(app, "d4"), body: "Oui, parlons-en.", replyAll: true });
  assert.deepEqual(d.to, ["marc@studio-aubert.example"]);
  assert.ok(!d.cc.some((e: string) => e.endsWith("omni-demo.example")));
});

test("send gate: off by default, then needs the code and confirm", async () => {
  const { app, mocks } = await makeEnv();
  const ids = app.accounts.resolveEnabled();
  const d = await createDraft(app, ids, { account: DEMO_ACCOUNTS.dev, to: [{ name: "", email: "kofi@mensah-trading.example" }], subject: "Quote", body: "Here is the quote." });
  assert.throws(() => prepareSend(app, ids, d.draftId), /Sending is turned off/);
  await assert.rejects(sendDraft(app, ids, d.draftId, true, "123456"), /turned off/);

  app.store.setSetting("allow_send", "true");
  const p = prepareSend(app, ids, d.draftId);
  assert.match(p.confirmationCode, /^\d{6}$/);
  await assert.rejects(sendDraft(app, ids, d.draftId, false, p.confirmationCode), /confirm must be true/);
  const wrong = p.confirmationCode === "000000" ? "111111" : "000000";
  await assert.rejects(sendDraft(app, ids, d.draftId, true, wrong), /does not match/);
  assert.equal(mocks.get(DEMO_ACCOUNTS.dev)!.sent.length, 0);

  app.store.run("UPDATE drafts SET code_expires_at = ? WHERE id = ?", new Date(Date.now() - 1000).toISOString(), d.draftId);
  await assert.rejects(sendDraft(app, ids, d.draftId, true, p.confirmationCode), /expired/);

  const p2 = prepareSend(app, ids, d.draftId);
  const r = await sendDraft(app, ids, d.draftId, true, p2.confirmationCode);
  assert.equal(r.status, "sent");
  assert.equal(mocks.get(DEMO_ACCOUNTS.dev)!.sent.length, 1);
  await assert.rejects(sendDraft(app, ids, d.draftId, true, p2.confirmationCode), /already sent/);
  const audit = app.store.all("SELECT action FROM audit_log WHERE action LIKE 'draft.%'").map((x) => x.action);
  assert.deepEqual(audit, ["draft.create", "draft.send"]);
});

test("memory: notes must be traceable and can be corrected and deleted", async () => {
  const { app } = await makeEnv();
  const ids = app.accounts.resolveEnabled();
  const conv = app.store.get("SELECT conversation_id FROM messages WHERE provider_id = 'd1'")!.conversation_id;
  assert.throws(() => saveNote(app.store, ids, { subjectType: "conversation", subjectId: conv, text: "Budget 600 USD", kind: "stated" }), /must cite/);
  assert.throws(() => saveNote(app.store, ids, { subjectType: "conversation", subjectId: conv, text: "x", kind: "stated", sources: ["acc_nope:zzz"] }), /not a message/);
  const n = saveNote(app.store, ids, { subjectType: "conversation", subjectId: conv, text: "Budget is around 600 USD", kind: "stated", sources: [refOf(app, "d1")] });
  const u = saveNote(app.store, ids, { subjectType: "topic", subjectId: "pricing", text: "Prefers fixed-price quotes", kind: "user" });
  assert.equal(listNotes(app.store).length, 2);
  assert.equal(updateNote(app.store, n.id, "Budget is 600 USD, flexible").text, "Budget is 600 USD, flexible");
  deleteNote(app.store, u.id);
  assert.equal(listNotes(app.store).length, 1);
});

test("isolation: a disabled account is invisible to every query and tool scope", async () => {
  const { app, ids } = await makeEnv();
  app.accounts.setEnabled(ids.perso, false);
  const scope = app.accounts.resolveEnabled();
  assert.ok(!scope.includes(ids.perso));
  assert.equal(searchMessages(app.store, scope, app.accountViews(), { text: "dimanche" }).length, 0);
  assert.throws(() => app.accounts.resolveEnabled([DEMO_ACCOUNTS.perso]), /disabled/);
  assert.throws(() => app.adapter(ids.perso), /disabled/);
  const r = await syncAll(app);
  assert.ok(!r.some((x) => x.account === DEMO_ACCOUNTS.perso));
});

test("disconnect: removing an account deletes its mail, index, contacts, notes and credentials", async () => {
  const { app, ids } = await makeEnv();
  const ref = refOf(app, "p2");
  saveNote(app.store, [ids.perso], { subjectType: "topic", subjectId: "weekend", text: "Sunday plan", kind: "stated", sources: [ref] });
  assert.ok(app.vault.has(ids.perso));
  app.accounts.remove(ids.perso);
  assert.equal(app.store.get("SELECT COUNT(*) AS n FROM messages WHERE account_id = ?", ids.perso)!.n, 0);
  assert.equal(app.store.get("SELECT COUNT(*) AS n FROM messages_fts WHERE ref = ?", ref)!.n, 0);
  assert.equal(app.store.get("SELECT COUNT(*) AS n FROM contact_addresses WHERE email_norm = 'sena.h@mailbox.example'")?.n ?? 0, 0);
  assert.equal(listNotes(app.store).length, 0);
  assert.equal(app.vault.has(ids.perso), false);
  assert.equal(app.store.get("SELECT COUNT(*) AS n FROM messages")!.n, 13, "other accounts untouched");
});
