import { test } from "node:test";
import assert from "node:assert/strict";
import { makeEnv } from "./helpers.js";
import { syncAll } from "../src/sync.js";
import { searchMessages, getConversation } from "../src/query.js";
import { DEMO_ACCOUNTS } from "../src/demo/fixtures.js";

test("sync: every account is indexed and re-sync adds nothing", async () => {
  const { app } = await makeEnv();
  const count = () => app.store.get("SELECT COUNT(*) AS n FROM messages")!.n;
  assert.equal(count(), 7 + 6 + 2);
  const again = await syncAll(app);
  assert.ok(again.every((r) => r.ok && r.inserted === 0));
  assert.equal(count(), 15);
});

test("sync: incremental cursor picks up only new mail", async () => {
  const { app, mocks, ids } = await makeEnv();
  mocks.get(DEMO_ACCOUNTS.perso)!.push({
    providerId: "p3", rfcMessageId: "new-1@x.example", references: [], from: { name: "New Person", email: "new@x.example" },
    to: [{ name: "", email: DEMO_ACCOUNTS.perso }], cc: [], date: new Date().toISOString(), subject: "Hello", bodyText: "Can we talk?", labels: [], attachments: [],
  });
  const r = await syncAll(app, [ids.perso]);
  assert.equal(r[0].inserted, 1);
});

test("sync: a re-delivered copy in the same account is skipped as a duplicate", async () => {
  const { app, mocks, ids } = await makeEnv();
  const orig = (await mocks.get(DEMO_ACCOUNTS.dev)!.fetchChanges(null)).messages[0];
  mocks.get(DEMO_ACCOUNTS.dev)!.push({ ...orig, providerId: "d1-copy-in-other-folder" });
  const r = await syncAll(app, [ids.dev]);
  assert.equal(r[0].inserted, 0);
  assert.equal(r[0].skippedDuplicate, 1);
});

test("sync: one failing account does not stop the others and its error is recorded without secrets", async () => {
  const { app, mocks, ids } = await makeEnv();
  mocks.get(DEMO_ACCOUNTS.dev)!.failNext = new Error("HTTP 500, Authorization: Bearer ya29.SECRETTOKEN refresh_token=1//abc");
  mocks.get(DEMO_ACCOUNTS.bots)!.push({
    providerId: "b9", rfcMessageId: "b9@x.example", references: [], from: { name: "Z", email: "z@x.example" },
    to: [], cc: [], date: new Date().toISOString(), subject: "z", bodyText: "z", labels: [], attachments: [],
  });
  const r = await syncAll(app);
  const dev = r.find((x) => x.account === DEMO_ACCOUNTS.dev)!;
  assert.equal(dev.ok, false);
  assert.ok(!dev.error!.includes("SECRETTOKEN") && !dev.error!.includes("1//abc"));
  assert.equal(r.find((x) => x.account === DEMO_ACCOUNTS.bots)!.inserted, 1);
  assert.equal(app.accounts.get(ids.dev)!.lastSyncStatus, "error");
});

test("cross-account: a cc copy is one search result with alsoIn, and a thread spanning two accounts is one conversation", async () => {
  const { app } = await makeEnv();
  const ids = app.accounts.resolveEnabled();
  const res = searchMessages(app.store, ids, app.accountViews(), { text: "partenariat" });
  const first = res.filter((r) => r.subject.startsWith("Partenariat"));
  assert.equal(first.length, 1, "the cc copy is collapsed");
  assert.deepEqual(first[0].alsoIn.length, 1);
  const conv = getConversation(app.store, ids, app.accountViews(), first[0].ref);
  assert.equal(conv.spansAccounts, true);
  assert.deepEqual(new Set(conv.accountsInvolved), new Set([DEMO_ACCOUNTS.dev, DEMO_ACCOUNTS.bots]));
  assert.equal(conv.messageCount, 3, "original (deduped), the owner's reply from the other account, Marc's answer");
  assert.equal(conv.waitingOn, "you");
});

test("sent mail is recognised and own addresses never become contacts", async () => {
  const { app } = await makeEnv();
  const out = app.store.all("SELECT ref FROM messages WHERE direction = 'out'");
  assert.equal(out.length, 3);
  const own = app.store.all("SELECT email_norm FROM contact_addresses WHERE email_norm LIKE '%omni-demo.example'");
  assert.equal(own.length, 0);
});
