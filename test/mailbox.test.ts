import { test } from "node:test";
import assert from "node:assert/strict";
import { makeEnv } from "./helpers.js";
import { applyMailboxAction, createFolder, emptyTrash, listFolders, MAX_BATCH, prepareEmptyTrash } from "../src/mailbox.js";
import { createDraft, deleteDraft, listDrafts, prepareSend, sendDraft, updateDraft } from "../src/drafts.js";
import { saveNote, listNotes } from "../src/memory.js";
import { searchMessages } from "../src/query.js";
import { DEMO_ACCOUNTS } from "../src/demo/fixtures.js";

const row = (app: any, providerId: string) => app.store.get("SELECT * FROM messages WHERE provider_id = ?", providerId);

test("archive: leaves the inbox, stays searchable, is audited and can be undone", async () => {
  const { app, mocks } = await makeEnv();
  const ids = app.accounts.resolveEnabled();
  const ref = row(app, "d1").ref;
  const r = await applyMailboxAction(app, ids, [ref], { kind: "archive" });
  assert.equal(r.changed, 1);
  assert.equal(r.results[0].location, "archive");
  assert.match(r.undo!, /organize_emails with action restore/);
  assert.ok(!mocks.get(DEMO_ACCOUNTS.dev)!.peek("d1")!.labels.includes("INBOX"));
  assert.ok(!JSON.parse(row(app, "d1").labels).includes("INBOX"), "local labels follow the mailbox");
  assert.ok(searchMessages(app.store, ids, app.accountViews(), { text: "order blocks" }).some((x) => x.ref === ref));
  await applyMailboxAction(app, ids, [ref], { kind: "restore" });
  assert.ok(mocks.get(DEMO_ACCOUNTS.dev)!.peek("d1")!.labels.includes("INBOX"));
  const audit = app.store.all("SELECT action FROM audit_log WHERE action LIKE 'mailbox.%'").map((x) => x.action);
  assert.deepEqual(audit, ["mailbox.archive", "mailbox.restore"]);
});

test("trash: recoverable; the message leaves the index and restore brings it back with its conversation", async () => {
  const { app, mocks } = await makeEnv();
  const ids = app.accounts.resolveEnabled();
  const d2 = row(app, "d2");
  const r = await applyMailboxAction(app, ids, [d2.ref], { kind: "trash" });
  assert.equal(r.results[0].restoreRef, d2.ref);
  assert.ok(mocks.get(DEMO_ACCOUNTS.dev)!.peek("d2"), "still in the mailbox, in Trash");
  assert.ok(mocks.get(DEMO_ACCOUNTS.dev)!.peek("d2")!.labels.includes("TRASH"));
  assert.equal(row(app, "d2"), undefined);
  assert.equal(app.store.get("SELECT COUNT(*) AS n FROM messages_fts WHERE ref = ?", d2.ref)!.n, 0);
  const back = await applyMailboxAction(app, ids, [d2.ref], { kind: "restore" });
  assert.equal(back.changed, 1);
  assert.equal(back.results[0].subject, "GPU server for backtesting");
  const again = row(app, "d2");
  assert.equal(again.conversation_id, d2.conversation_id, "rejoins the same conversation");
  assert.equal(row(app, "d3").conversation_id, d2.conversation_id);
});

test("move with a new id (IMAP-style): the index follows, conversation and memory notes keep pointing at it", async () => {
  const { app, mocks } = await makeEnv();
  mocks.get(DEMO_ACCOUNTS.dev)!.moveChangesId = true;
  const ids = app.accounts.resolveEnabled();
  const d2 = row(app, "d2");
  const note = saveNote(app.store, ids, { subjectType: "topic", subjectId: "gpu", text: "Offer for 2 RTX cards", kind: "stated", sources: [d2.ref] });
  const r = await applyMailboxAction(app, ids, [d2.ref], { kind: "move", folder: "Clients" });
  const newRef = r.results[0].newRef;
  assert.ok(newRef && newRef !== d2.ref);
  assert.equal(app.store.get("SELECT 1 FROM messages WHERE ref = ?", d2.ref), undefined);
  const moved = app.store.get("SELECT * FROM messages WHERE ref = ?", newRef)!;
  assert.equal(moved.conversation_id, d2.conversation_id);
  assert.equal(app.store.get("SELECT COUNT(*) AS n FROM attachments WHERE message_ref = ?", newRef)!.n, 1);
  assert.deepEqual(listNotes(app.store).find((n: any) => n.id === note.id)!.sources, [newRef]);
  const back = await applyMailboxAction(app, ids, [newRef], { kind: "restore" });
  assert.ok(back.results[0].newRef);
});

test("read status, labels and folders; per-message errors do not stop the batch", async () => {
  const { app, mocks } = await makeEnv();
  const ids = app.accounts.resolveEnabled();
  const dev = mocks.get(DEMO_ACCOUNTS.dev)!;
  const d1 = row(app, "d1").ref;
  await applyMailboxAction(app, ids, [d1], { kind: "read", read: false });
  assert.ok(dev.peek("d1")!.labels.includes("UNREAD"));
  await applyMailboxAction(app, ids, [d1], { kind: "read", read: true });
  assert.ok(!dev.peek("d1")!.labels.includes("UNREAD"));
  const bad = await applyMailboxAction(app, ids, [d1], { kind: "label", add: ["Invoices"], remove: [] });
  assert.equal(bad.failed, 1);
  assert.match(bad.results[0].error, /create_missing/);
  const mixed = await applyMailboxAction(app, ids, [d1, `${app.accounts.resolveEnabled()[0]}:nope`, "garbage"], { kind: "label", add: ["Invoices"], remove: [], createMissing: true });
  assert.equal(mixed.changed, 1);
  assert.equal(mixed.failed, 2);
  assert.ok(dev.peek("d1")!.labels.includes("Invoices"));
  const folders = await listFolders(app, [ids[0]]);
  assert.ok(folders.accounts[0].folders.some((f: any) => f.name === "Invoices"));
});

test("limits: batch size, disabled accounts and the mailbox-changes switch", async () => {
  const { app, ids: acc, mocks } = await makeEnv();
  const ids = app.accounts.resolveEnabled();
  await assert.rejects(applyMailboxAction(app, ids, Array.from({ length: MAX_BATCH + 1 }, (_, i) => `x:${i}`), { kind: "archive" }), /At most 100/);
  const p1 = row(app, "p1").ref;
  app.accounts.setEnabled(acc.perso, false);
  const off = await applyMailboxAction(app, app.accounts.resolveEnabled(), [p1], { kind: "archive" });
  assert.equal(off.failed, 1);
  assert.match(off.results[0].error, /not in the accounts you can access/);
  app.accounts.setEnabled(acc.perso, true);

  app.store.setSetting("allow_mailbox_changes", "false");
  await assert.rejects(applyMailboxAction(app, ids, [p1], { kind: "trash" }), /turned off.*Nothing was changed/);
  assert.ok(!mocks.get(DEMO_ACCOUNTS.perso)!.peek("p1")!.labels.includes("TRASH"));
  assert.ok(row(app, "p1"));
});

test("drafts: list, update (voids the send code), delete (needs confirm), and sent drafts stay untouched", async () => {
  const { app, mocks } = await makeEnv();
  const ids = app.accounts.resolveEnabled();
  const dev = mocks.get(DEMO_ACCOUNTS.dev)!;
  const d = await createDraft(app, ids, { account: DEMO_ACCOUNTS.dev, to: [{ name: "", email: "kofi@mensah-trading.example" }], subject: "Quote", body: "Price: 500 USD." });
  assert.equal(listDrafts(app, ids).count, 1);

  app.store.setSetting("allow_send", "true");
  const code = prepareSend(app, ids, d.draftId).confirmationCode;
  assert.equal(listDrafts(app, ids).drafts[0].sendCodePending, true);
  const u = await updateDraft(app, ids, d.draftId, { body: "Price: 450 USD." });
  assert.equal(u.body, "Price: 450 USD.");
  assert.equal(u.previous.body, "Price: 500 USD.");
  assert.equal(u.subject, "Quote");
  assert.equal(dev.drafts[0].draft.bodyText, "Price: 450 USD.");
  await assert.rejects(sendDraft(app, ids, d.draftId, true, code), /does not match/, "a code for the old text cannot send the new one");
  assert.equal(dev.sent.length, 0);
  await assert.rejects(updateDraft(app, ids, d.draftId, {}), /Nothing to change/);
  await assert.rejects(updateDraft(app, ids, d.draftId, { to: [] }), /at least one recipient/);

  await assert.rejects(deleteDraft(app, ids, d.draftId, false), /confirm must be true/);
  const del = await deleteDraft(app, ids, d.draftId, true);
  assert.equal(del.existedInMailbox, true);
  assert.equal(del.deletedContent.body, "Price: 450 USD.");
  assert.equal(dev.drafts.length, 0);
  assert.equal(listDrafts(app, ids, { status: "all" }).count, 0);

  const s = await createDraft(app, ids, { account: DEMO_ACCOUNTS.dev, to: [{ name: "", email: "kofi@mensah-trading.example" }], subject: "Sent one", body: "x" });
  await sendDraft(app, ids, s.draftId, true, prepareSend(app, ids, s.draftId).confirmationCode);
  await assert.rejects(updateDraft(app, ids, s.draftId, { body: "y" }), /already sent/);
  await assert.rejects(deleteDraft(app, ids, s.draftId, true), /already sent/);
  assert.equal(listDrafts(app, ids, { status: "sent" }).count, 1);
  const audit = app.store.all("SELECT action FROM audit_log WHERE action LIKE 'draft.%'").map((x) => x.action);
  assert.deepEqual(audit, ["draft.create", "draft.update", "draft.delete", "draft.create", "draft.send"]);
});

test("upgrade: a database made by 0.1.0 gets the new draft column without losing drafts", async () => {
  const { DatabaseSync } = await import("node:sqlite");
  const { mkdtempSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { tmpdir } = await import("node:os");
  const { Store } = await import("../src/store/db.js");
  const path = join(mkdtempSync(join(tmpdir(), "omnimail-mig-")), "old.db");
  const old = new DatabaseSync(path);
  old.exec(`CREATE TABLE drafts (id TEXT PRIMARY KEY, account_id TEXT NOT NULL, provider_draft_id TEXT NOT NULL, to_json TEXT NOT NULL, cc_json TEXT NOT NULL,
    subject TEXT NOT NULL, body TEXT NOT NULL, in_reply_to_ref TEXT, headers TEXT NOT NULL DEFAULT '{}', status TEXT NOT NULL CHECK (status IN ('draft','sent')),
    confirmation_code TEXT, code_expires_at TEXT, created_at TEXT NOT NULL, sent_at TEXT);
    INSERT INTO drafts(id, account_id, provider_draft_id, to_json, cc_json, subject, body, status, created_at) VALUES('dr_old','acc_x','p','[]','[]','s','b','draft','2026-12-01');`);
  old.close();
  const s = new Store(path);
  assert.ok(s.all("PRAGMA table_info(drafts)").some((c) => c.name === "updated_at"));
  assert.equal(s.get("SELECT subject FROM drafts WHERE id = 'dr_old'")!.subject, "s");
  s.close();
  new Store(path).close(); // running the migration twice is harmless
});

test("create_folder: makes an empty folder once, reports an existing one, and is audited", async () => {
  const { app, mocks, ids: acc } = await makeEnv();
  const dev = mocks.get(DEMO_ACCOUNTS.dev)!;
  const before = dev.peek("d1")!.labels.slice();
  const r = await createFolder(app, [acc.dev], "  Projects/2027  ");
  assert.equal(r.created, 1);
  assert.equal(r.results[0].folder, "Projects/2027");
  assert.ok(dev.userLabels.has("Projects/2027"));
  assert.deepEqual(dev.peek("d1")!.labels, before, "no message was moved");
  assert.match(r.note!, /action move/);
  const again = await createFolder(app, [acc.dev], "projects/2027");
  assert.equal(again.created, 0);
  assert.equal(again.existing, 1);
  assert.equal(again.results[0].folder, "Projects/2027", "matched case-insensitively, existing name returned");
  const audits = app.store.all("SELECT * FROM audit_log WHERE action = 'mailbox.create_folder'");
  assert.equal(audits.length, 1, "only the real creation is logged");
  const folders = await listFolders(app, [acc.dev]);
  assert.ok(folders.accounts[0].folders.some((f: any) => f.name === "Projects/2027" && f.type === "user"));
});

test("create_folder: checks the name, keeps per-account errors apart, and obeys the mailbox-changes switch", async () => {
  const { app, mocks, ids: acc } = await makeEnv();
  await assert.rejects(createFolder(app, [acc.dev], "   "), /Give the folder/);
  await assert.rejects(createFolder(app, [acc.dev], "x".repeat(201)), /at most 200/);
  await assert.rejects(createFolder(app, [acc.dev], "bad\nname"), /control characters/);
  mocks.get(DEMO_ACCOUNTS.bots)!.failNext = new Error("server said no");
  const mixed = await createFolder(app, [acc.dev, acc.bots], "Invoices");
  assert.equal(mixed.created, 1);
  assert.equal(mixed.failed, 1);
  assert.match(mixed.results[1].error, /server said no/);
  app.store.setSetting("allow_mailbox_changes", "false");
  await assert.rejects(createFolder(app, [acc.perso], "Later"), /turned off.*Nothing was changed/);
  assert.ok(!mocks.get(DEMO_ACCOUNTS.perso)!.userLabels.has("Later"));
});

test("empty trash: step 1 lists and deletes nothing; step 2 deletes exactly the listed messages, once", async () => {
  const { app, mocks } = await makeEnv();
  const ids = app.accounts.resolveEnabled();
  const dev = app.accounts.get(DEMO_ACCOUNTS.dev)!.id;
  const mock = mocks.get(DEMO_ACCOUNTS.dev)!;
  await applyMailboxAction(app, ids, [row(app, "d1").ref, row(app, "d2").ref], { kind: "trash" });

  const p = await prepareEmptyTrash(app, [dev]);
  assert.equal(p.willDelete, 2);
  assert.match(p.confirmationCode!, /^\d{6}$/);
  assert.match(p.instruction!, /cannot be undone/);
  assert.deepEqual(p.results[0].messages.map((m: any) => m.subject).sort(), [mock.peek("d1")!.subject, mock.peek("d2")!.subject].sort());
  assert.ok(mock.peek("d1") && mock.peek("d2"), "prepare deletes nothing");

  // Mail trashed after the list was shown must survive the confirm.
  await applyMailboxAction(app, ids, [row(app, "d3").ref], { kind: "trash" });

  await assert.rejects(emptyTrash(app, ids, true, "000000"), /does not match.*Nothing was deleted/);
  await assert.rejects(emptyTrash(app, ids, false as any, p.confirmationCode!), /confirm must be true/);
  const r = await emptyTrash(app, ids, true, p.confirmationCode!);
  assert.equal(r.deleted, 2);
  assert.match(r.note!, /cannot be restored/);
  assert.equal(mock.peek("d1"), undefined);
  assert.equal(mock.peek("d2"), undefined);
  assert.ok(mock.peek("d3")!.labels.includes("TRASH"), "trashed after the list, so untouched");
  await assert.rejects(emptyTrash(app, ids, true, p.confirmationCode!), /does not match or has expired/, "a code works once");

  const restore = await applyMailboxAction(app, ids, [`${dev}:d1`], { kind: "restore" });
  assert.equal(restore.changed, 0, "a permanently deleted message cannot be restored");
  const audit = app.store.all("SELECT action FROM audit_log WHERE action LIKE 'mailbox.%empty%'").map((x) => x.action);
  assert.deepEqual(audit, ["mailbox.prepare_empty_trash", "mailbox.empty_trash"]);
});

test("empty trash: no code for an empty Trash, the mailbox-changes switch stops both steps, codes expire", async () => {
  const { app } = await makeEnv();
  const ids = app.accounts.resolveEnabled();
  const dev = app.accounts.get(DEMO_ACCOUNTS.dev)!.id;
  const empty = await prepareEmptyTrash(app, [dev]);
  assert.equal(empty.willDelete, 0);
  assert.equal((empty as any).confirmationCode, undefined);

  await applyMailboxAction(app, ids, [row(app, "d1").ref], { kind: "trash" });
  const p = await prepareEmptyTrash(app, [dev]);
  app.store.setSetting("allow_mailbox_changes", "false");
  await assert.rejects(prepareEmptyTrash(app, [dev]), /turned off/);
  await assert.rejects(emptyTrash(app, ids, true, p.confirmationCode!), /turned off/);
  app.store.setSetting("allow_mailbox_changes", "true");

  const realNow = Date.now;
  Date.now = () => realNow() + 11 * 60_000;
  try {
    await assert.rejects(emptyTrash(app, ids, true, p.confirmationCode!), /expired/);
  } finally {
    Date.now = realNow;
  }
  // A code is refused when its account is no longer enabled.
  const q = await prepareEmptyTrash(app, [dev]);
  await assert.rejects(emptyTrash(app, ids.filter((x) => x !== dev), true, q.confirmationCode!), /no longer enabled/);
});
