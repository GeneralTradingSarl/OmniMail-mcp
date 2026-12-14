import { test } from "node:test";
import assert from "node:assert/strict";
import { makeEnv } from "./helpers.js";
import { classify } from "../src/intel/classify.js";
import { awaitingMyReply, awaitingTheirReply, commitments, opportunities, report } from "../src/intel/insights.js";
import { searchMessages } from "../src/query.js";
import { decideLink, findContacts, probableMatches, confirmedGroup } from "../src/intel/identity.js";
import { normalizeEmail } from "../src/util/addr.js";

const cat = (app: any, providerId: string) => app.store.get("SELECT category, categories, priority FROM messages WHERE provider_id = ?", providerId);

test("classification: opportunity, newsletter, phishing, invoice, job, personal", async () => {
  const { app } = await makeEnv();
  assert.equal(cat(app, "d1").category, "business_opportunity");
  assert.ok(JSON.parse(cat(app, "d1").categories).includes("potential_client"));
  assert.equal(cat(app, "d5").category, "marketing_newsletter", "a newsletter about pricing is not a lead");
  assert.equal(cat(app, "d7").category, "spam_suspicious");
  assert.equal(cat(app, "d7").priority, "low", "urgent wording in phishing does not raise priority");
  assert.equal(cat(app, "d6").category, "invoice_receipt");
  assert.equal(cat(app, "p1").category, "job_opportunity");
  assert.equal(cat(app, "p2").category, "personal");
  assert.ok(JSON.parse(cat(app, "d4").categories).includes("collaboration"), "French partnership mail");
});

test("priority uses context: an urgent request from a known client is critical", async () => {
  const { app } = await makeEnv();
  assert.equal(cat(app, "b6").priority, "critical");
  const r = classify({ direction: "in", fromEmail: "x@shop.example", fromName: "X", replyTo: [], subject: "urgent", body: "urgent today", listUnsubscribe: true, hasAttachments: false, attachmentNames: [], ownerInTo: true, priorOutgoingToSender: 0 });
  assert.notEqual(r.priority, "critical", "keyword alone is not enough");
});

test("waiting_on_me finds people who asked something, not robots or newsletters", async () => {
  const { app } = await makeEnv();
  const ids = app.accounts.resolveEnabled();
  const items = awaitingMyReply(app.store, ids, app.accountViews());
  const subjects = items.map((i) => i.subject);
  assert.ok(subjects.includes("Custom MT5 indicator for our desk"));
  assert.ok(subjects.includes("URGENT: EA stopped trading"));
  assert.ok(subjects.includes("Remote full-stack position: interview?"));
  assert.ok(subjects.some((s) => s.startsWith("Partenariat")));
  assert.ok(!subjects.includes("Our new pricing plans are here"));
  assert.ok(!subjects.includes("Invoice #2026-114"));
  assert.ok(!subjects.some((s) => s.startsWith("Action required")));
  assert.equal(items[0].subject, "URGENT: EA stopped trading", "most important first");
  for (const i of items) assert.ok(i.source.ref && i.source.account);
});

test("waiting_on_them finds the unanswered GPU price question", async () => {
  const { app } = await makeEnv();
  const items = awaitingTheirReply(app.store, app.accounts.resolveEnabled(), app.accountViews());
  assert.equal(items.length, 1);
  assert.equal(items[0].subject, "GPU server for backtesting");
  assert.deepEqual(items[0].sentTo, ["lina@gpuhost.example"]);
  assert.ok(items[0].daysWithoutAnswer >= 5);
});

test("commitments: verbatim quotes, both directions, French included", async () => {
  const { app } = await makeEnv();
  const c = commitments(app.store, app.accounts.resolveEnabled(), app.accountViews());
  const mine = c.filter((x) => x.who === "you").map((x) => x.quote);
  const theirs = c.filter((x) => x.who === "them").map((x) => x.quote);
  assert.ok(mine.some((q) => q.startsWith("Thanks Lina. I will send you the benchmark results by Friday")) || mine.some((q) => q.includes("I will send you the benchmark results by Friday")));
  assert.ok(mine.some((q) => q.includes("Je vais vous envoyer une proposition")));
  assert.ok(theirs.some((q) => q.includes("I will pay the second milestone")));
  assert.ok(theirs.some((q) => q.includes("Je vais payer l'acompte")));
  for (const x of c) {
    const body = app.store.get("SELECT body_text FROM messages WHERE ref = ?", x.source.ref)!.body_text.replace(/\s+/g, " ");
    assert.ok(body.includes(x.quote.replace(/…$/, "")), "quote is verbatim from its source");
  }
});

test("opportunities: leads with source, status and next step; newsletter excluded", async () => {
  const { app } = await makeEnv();
  const o = opportunities(app.store, app.accounts.resolveEnabled(), app.accountViews());
  const subj = o.map((x) => x.subject);
  assert.ok(subj.includes("Custom MT5 indicator for our desk"));
  assert.ok(subj.some((s) => s.startsWith("Partenariat")));
  assert.ok(!subj.includes("Our new pricing plans are here"));
  const kofi = o.find((x) => x.subject === "Custom MT5 indicator for our desk")!;
  assert.equal(kofi.waitingOn, "you");
  assert.match(kofi.inferred.suggestedNextStep, /first reply/);
  assert.ok(kofi.sources.length >= 1);
  const marc = o.find((x) => x.subject.startsWith("Partenariat"))!;
  assert.equal(marc.accounts.length, 2);
});

test("identity: same person on two addresses is a probable match, never auto-merged; user decisions stick", async () => {
  const { app } = await makeEnv();
  const [a] = findContacts(app.store, "kofi@mensah-trading.example");
  const [b] = findContacts(app.store, "kofi.mensah@mailbox.example");
  assert.ok(a && b && a !== b);
  const pm = probableMatches(app.store, a);
  assert.equal(pm.length, 1);
  assert.equal(pm[0].status, "probable");
  assert.ok(pm[0].evidence.some((e: string) => e.includes("same full name")));
  assert.deepEqual(confirmedGroup(app.store, a), [a]);
  decideLink(app.store, a, b, "confirmed");
  assert.deepEqual(new Set(confirmedGroup(app.store, a)), new Set([a, b]));
  decideLink(app.store, a, b, "rejected");
  assert.deepEqual(confirmedGroup(app.store, a), [a]);
  const { refreshIdentityLinks } = await import("../src/intel/identity.js");
  refreshIdentityLinks(app.store);
  assert.equal(app.store.get("SELECT status FROM identity_links")!.status, "rejected", "a refresh does not override the user");
});

test("address normalisation: Gmail dots and +tags, case", () => {
  assert.equal(normalizeEmail("John.Doe+news@GoogleMail.com"), "johndoe@gmail.com");
  assert.equal(normalizeEmail("john.doe@company.example"), "john.doe@company.example");
});

test("search: keywords across accounts, filters, French accents, attachments by name", async () => {
  const { app, ids } = await makeEnv();
  const all = app.accounts.resolveEnabled();
  const v = app.accountViews();
  const gpu = searchMessages(app.store, all, v, { text: "GPU server" });
  assert.ok(gpu.length >= 2);
  assert.ok(gpu.every((r) => r.source.ref));
  const mt5 = searchMessages(app.store, all, v, { text: "MT5 indicator", match: "any" });
  assert.deepEqual(new Set(mt5.map((r) => r.account)), new Set(["dev@omni-demo.example", "bots@omni-demo.example"]));
  assert.equal(searchMessages(app.store, [ids.perso], v, { text: "MT5" }).length, 0, "account filter holds");
  assert.ok(searchMessages(app.store, all, v, { text: "developpez" }).length >= 1, "accents ignored");
  assert.equal(searchMessages(app.store, all, v, { text: "results.csv" })[0].subject, "GPU server for backtesting");
  assert.ok(searchMessages(app.store, all, v, { category: "invoice_receipt" }).length === 1);
  const recent = searchMessages(app.store, all, v, { after: new Date(Date.now() - 12 * 3600_000).toISOString() });
  assert.ok(recent.every((r) => Date.parse(r.date) >= Date.now() - 12 * 3600_000));
  assert.doesNotThrow(() => searchMessages(app.store, all, v, { text: `"); DROP TABLE messages; --` }));
});

test("reports: daily and weekly are built from synced mail with sources", async () => {
  const { app } = await makeEnv();
  const all = app.accounts.resolveEnabled();
  const d: any = report(app.store, all, app.accountViews(), "daily");
  assert.equal(d.kind, "daily");
  assert.ok(d.needsAttention.some((x: any) => x.subject === "URGENT: EA stopped trading"));
  assert.ok(d.syncStatus.every((s: any) => s.status === "ok"));
  const w: any = report(app.store, all, app.accountViews(), "weekly");
  assert.ok(w.newContacts.length >= 3);
  assert.ok(w.newOpportunities.length >= 2);
  assert.ok(w.financial.some((f: any) => f.subject === "Invoice #2026-114"));
  assert.ok(typeof w.followUpPerformance.conversationsYouAnswered === "number");
});
