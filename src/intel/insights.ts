import type { Store, Row } from "../store/db.js";
import { j } from "../store/db.js";
import { inList, sourceRef, type AccountView } from "../query.js";
import { isAutomatedAddress, normalizeEmail } from "../util/addr.js";
import { sentences, snippet, stripQuoted } from "../util/text.js";

/**
 * Follow-up, commitment, opportunity and report logic. Everything here works on
 * conversations (which may span accounts) and returns source references for every
 * item. Status words such as "waiting on you" are computed from message order and
 * are labelled as inferred.
 */

const OPP = new Set(["business_opportunity", "potential_client", "collaboration"]);
const NOISE = new Set(["marketing_newsletter", "spam_suspicious"]);
const REQUEST = /(\?|\b(please|could you|can you|would you|let me know|kindly|merci de|pourriez-vous|pouvez-vous|peux-tu|send me|envoyez-moi|confirm|quote|devis|proposal|proposition)\b)/i;

const MY_PROMISE = /\b(i will|i'll|i shall|i am going to|i'm going to|we will|we'll|je vais|je vous (enverrai|envoie|livrerai|ferai)|nous allons|je m'engage|i promise|expect (it|the|my) .* by|you will (have|receive) (it|the))\b/i;
const THEIR_PROMISE = /\b(i will (pay|send|transfer|confirm|get back)|i'll (pay|send|transfer|confirm|get back)|we will (pay|send|transfer|confirm)|payment will|je vais (payer|envoyer|virer|confirmer|revenir)|je vous (paierai|enverrai|confirme)|le paiement (sera|arrive))\b/i;

export interface ConvSummary {
  conversationId: string;
  subject: string;
  accounts: string[];
  messageCount: number;
  first: Row;
  last: Row;
  lastIn?: Row;
  lastOut?: Row;
  categories: Set<string>;
  externalPeople: string[];
  maxPriorityScore: number;
}

export function conversationSummaries(store: Store, accountIds: string[], sinceIso?: string): ConvSummary[] {
  const params: any[] = [...accountIds];
  let filter = "";
  if (sinceIso) { filter = `AND conversation_id IN (SELECT conversation_id FROM messages WHERE date >= ? AND account_id IN (${inList(accountIds)}))`; params.push(sinceIso, ...accountIds); }
  const rows = store.all(`SELECT * FROM messages WHERE account_id IN (${inList(accountIds)}) ${filter} ORDER BY date ASC, ref ASC`, ...params);
  const map = new Map<string, ConvSummary>();
  const seenRfc = new Set<string>();
  for (const r of rows) {
    let s = map.get(r.conversation_id);
    if (!s) {
      s = { conversationId: r.conversation_id, subject: r.subject, accounts: [], messageCount: 0, first: r, last: r, categories: new Set(), externalPeople: [], maxPriorityScore: -99 };
      map.set(r.conversation_id, s);
    }
    // A copy of the same message in another account still counts that account as involved.
    if (!s.accounts.includes(r.account_id)) s.accounts.push(r.account_id);
    if (r.rfc_message_id) { const k = `${r.conversation_id}|${r.rfc_message_id}`; if (seenRfc.has(k)) continue; seenRfc.add(k); }
    s.messageCount++;
    s.last = r;
    if (r.direction === "in") { s.lastIn = r; if (!s.externalPeople.includes(r.from_email)) s.externalPeople.push(r.from_email); s.maxPriorityScore = Math.max(s.maxPriorityScore, r.priority_score ?? 0); }
    else s.lastOut = r;
    for (const c of j<string[]>(r.categories, [])) s.categories.add(c);
  }
  return [...map.values()];
}

function ageDays(iso: string, now: Date) {
  return Math.round(((now.getTime() - Date.parse(iso)) / 86_400_000) * 10) / 10;
}

function isNoise(s: ConvSummary) {
  return [...s.categories].some((c) => NOISE.has(c));
}

export function awaitingMyReply(store: Store, accountIds: string[], accounts: Map<string, AccountView>, opts: { minHours?: number; sinceDays?: number; now?: Date } = {}) {
  const now = opts.now ?? new Date();
  const since = new Date(now.getTime() - (opts.sinceDays ?? 30) * 86_400_000).toISOString();
  return conversationSummaries(store, accountIds, since)
    .filter((s) => s.last.direction === "in")
    .filter((s) => !isNoise(s) && !isAutomatedAddress(s.last.from_email))
    .filter((s) => (now.getTime() - Date.parse(s.last.date)) / 3_600_000 >= (opts.minHours ?? 0))
    .filter((s) => REQUEST.test(stripQuoted(s.last.body_text)) || REQUEST.test(s.last.subject) || [...s.categories].some((c) => OPP.has(c) || c === "job_opportunity" || c === "urgent_request") || !!s.lastOut)
    .sort((a, b) => (b.last.priority_score ?? 0) - (a.last.priority_score ?? 0) || Date.parse(a.last.date) - Date.parse(b.last.date))
    .map((s) => ({
      conversationId: s.conversationId,
      subject: s.subject,
      from: s.last.from_name ? `${s.last.from_name} <${s.last.from_email}>` : s.last.from_email,
      account: accounts.get(s.last.account_id)?.email,
      waitingDays: ageDays(s.last.date, now),
      youRepliedBefore: !!s.lastOut,
      lastMessageSnippet: snippet(stripQuoted(s.last.body_text), 240),
      inferred: { priority: s.last.priority, categories: [...s.categories] },
      source: sourceRef(s.last, accounts),
    }));
}

export function awaitingTheirReply(store: Store, accountIds: string[], accounts: Map<string, AccountView>, opts: { minDays?: number; sinceDays?: number; now?: Date } = {}) {
  const now = opts.now ?? new Date();
  const since = new Date(now.getTime() - (opts.sinceDays ?? 60) * 86_400_000).toISOString();
  const minDays = opts.minDays ?? 3;
  return conversationSummaries(store, accountIds, since)
    .filter((s) => s.last.direction === "out" && !isNoise(s))
    .filter((s) => ageDays(s.last.date, now) >= minDays)
    .filter((s) => REQUEST.test(stripQuoted(s.last.body_text)) || [...s.categories].some((c) => OPP.has(c) || c === "invoice_receipt" || c === "financial"))
    .filter((s) => j<{ email: string }[]>(s.last.to_json, []).some((a) => !isAutomatedAddress(a.email)))
    .filter((s) => {
      // If they have written to you since (in any conversation), it is not "waiting on them".
      const to = j<{ email: string }[]>(s.last.to_json, []).map((a) => normalizeEmail(a.email));
      if (!to.length) return true;
      return !store.get(`SELECT 1 FROM messages WHERE direction = 'in' AND date > ? AND from_norm IN (${inList(to)}) AND account_id IN (${inList(accountIds)}) LIMIT 1`, s.last.date, ...to, ...accountIds);
    })
    .sort((a, b) => Date.parse(a.last.date) - Date.parse(b.last.date))
    .map((s) => ({
      conversationId: s.conversationId,
      subject: s.subject,
      sentTo: j<{ email: string }[]>(s.last.to_json, []).map((a) => a.email),
      account: accounts.get(s.last.account_id)?.email,
      daysWithoutAnswer: ageDays(s.last.date, now),
      yourLastMessage: snippet(stripQuoted(s.last.body_text), 240),
      source: sourceRef(s.last, accounts),
    }));
}

export function commitments(store: Store, accountIds: string[], accounts: Map<string, AccountView>, opts: { sinceDays?: number; now?: Date; who?: "you" | "them" | "both" } = {}) {
  const now = opts.now ?? new Date();
  const since = new Date(now.getTime() - (opts.sinceDays ?? 60) * 86_400_000).toISOString();
  const rows = store.all(`SELECT * FROM messages WHERE account_id IN (${inList(accountIds)}) AND date >= ? ORDER BY date DESC`, ...accountIds, since);
  const out: any[] = [];
  for (const r of rows) {
    if (NOISE.has(r.category)) continue;
    const who = r.direction === "out" ? "you" : "them";
    if (opts.who && opts.who !== "both" && opts.who !== who) continue;
    const re = who === "you" ? MY_PROMISE : THEIR_PROMISE;
    for (const s of sentences(stripQuoted(r.body_text))) {
      if (!re.test(s)) continue;
      const later = store.get(`SELECT COUNT(*) AS n FROM messages WHERE conversation_id = ? AND date > ? AND direction = ? AND account_id IN (${inList(accountIds)})`,
        r.conversation_id, r.date, r.direction, ...accountIds)?.n ?? 0;
      out.push({
        who,
        quote: s.length > 300 ? s.slice(0, 299) + "…" : s,
        quoteIsVerbatim: true,
        date: r.date,
        conversationId: r.conversation_id,
        subject: r.subject,
        counterpart: who === "you" ? j<{ email: string }[]>(r.to_json, []).map((a) => a.email) : [r.from_email],
        inferredStatus: later > 0 ? "possibly_done (the same side wrote again later; check the thread)" : "open (no later message from the same side)",
        source: sourceRef(r, accounts),
      });
    }
  }
  return out;
}

export function opportunities(store: Store, accountIds: string[], accounts: Map<string, AccountView>, opts: { sinceDays?: number; now?: Date; includeJobs?: boolean; onlyUnanswered?: boolean } = {}) {
  const now = opts.now ?? new Date();
  const since = new Date(now.getTime() - (opts.sinceDays ?? 90) * 86_400_000).toISOString();
  const wanted = new Set(OPP);
  if (opts.includeJobs) wanted.add("job_opportunity");
  const list = conversationSummaries(store, accountIds, since)
    .filter((s) => !isNoise(s) && s.lastIn && [...s.categories].some((c) => wanted.has(c)))
    .map((s) => {
      const lead = s.lastIn!;
      const prior = store.get(`SELECT COUNT(DISTINCT conversation_id) AS n FROM messages WHERE from_norm = ? AND conversation_id <> ? AND account_id IN (${inList(accountIds)})`,
        lead.from_norm, s.conversationId, ...accountIds)?.n ?? 0;
      const waitingOn = s.last.direction === "in" ? "you" : "them";
      const age = ageDays(s.last.date, now);
      const reasons = [...new Set(store.all(`SELECT intel_reasons FROM messages WHERE conversation_id = ? AND direction = 'in'`, s.conversationId)
        .flatMap((x) => j<string[]>(x.intel_reasons, []))
        .filter((x) => [...wanted].some((c) => x.startsWith(c))))];
      const suggestedNextStep = waitingOn === "you"
        ? (s.lastOut ? "Reply to their latest message." : "Send a first reply: they have had no answer yet.")
        : age >= 5 ? `Follow up: no answer for ${age} days.` : "Wait for their answer.";
      return {
        conversationId: s.conversationId,
        subject: s.subject,
        contact: lead.from_name ? `${lead.from_name} <${lead.from_email}>` : lead.from_email,
        accounts: s.accounts.map((a) => accounts.get(a)?.email),
        firstContact: s.first.date,
        lastActivity: s.last.date,
        messageCount: s.messageCount,
        waitingOn,
        daysSinceLastActivity: age,
        knownContact: prior > 0 ? `${prior} other conversation(s) with this address` : "first conversation with this address",
        latestFromThem: snippet(stripQuoted(lead.body_text), 280),
        inferred: { categories: [...s.categories].filter((c) => wanted.has(c)), why: reasons, suggestedNextStep },
        sources: [sourceRef(s.first, accounts), ...(s.last.ref !== s.first.ref ? [sourceRef(s.last, accounts)] : [])],
      };
    })
    .filter((o) => !opts.onlyUnanswered || o.waitingOn === "you")
    .sort((a, b) => (a.waitingOn === b.waitingOn ? Date.parse(b.lastActivity) - Date.parse(a.lastActivity) : a.waitingOn === "you" ? -1 : 1));
  return list;
}

export function report(store: Store, accountIds: string[], accounts: Map<string, AccountView>, kind: "daily" | "weekly", now = new Date()) {
  const days = kind === "daily" ? 1 : 7;
  const start = new Date(now.getTime() - days * 86_400_000).toISOString();
  const prevStart = new Date(now.getTime() - 2 * days * 86_400_000).toISOString();
  const ids = inList(accountIds);
  const perAccount = store.all(
    `SELECT account_id, SUM(direction='in') AS received, SUM(direction='out') AS sent FROM messages
     WHERE account_id IN (${ids}) AND date >= ? GROUP BY account_id`, ...accountIds, start,
  ).map((r) => ({ account: accounts.get(r.account_id)?.email, received: r.received, sent: r.sent }));
  const prev = store.get(`SELECT SUM(direction='in') AS received, SUM(direction='out') AS sent FROM messages WHERE account_id IN (${ids}) AND date >= ? AND date < ?`, ...accountIds, prevStart, start);
  const important = store.all(
    `SELECT * FROM messages WHERE account_id IN (${ids}) AND date >= ? AND direction = 'in' AND priority IN ('critical','important') ORDER BY priority_score DESC, date DESC LIMIT 15`,
    ...accountIds, start,
  ).map((r) => ({ priority: r.priority, from: r.from_email, subject: r.subject, why: j<string[]>(r.intel_reasons, []).filter((x) => x.startsWith("priority +")).slice(0, 3), source: sourceRef(r, accounts) }));
  const financial = store.all(
    `SELECT * FROM messages WHERE account_id IN (${ids}) AND date >= ? AND (category IN ('financial','invoice_receipt') OR EXISTS (SELECT 1 FROM json_each(categories) WHERE value IN ('financial','invoice_receipt')))
       AND category NOT IN ('spam_suspicious','marketing_newsletter') ORDER BY date DESC LIMIT 15`, ...accountIds, start,
  ).map((r) => ({ from: r.from_email, subject: r.subject, snippet: r.snippet, source: sourceRef(r, accounts) }));
  const newContacts = store.all(
    `SELECT c.id, c.display_name, c.first_seen, GROUP_CONCAT(ca.email_raw) AS emails FROM contacts c JOIN contact_addresses ca ON ca.contact_id = c.id
     WHERE c.first_seen >= ? AND ca.email_norm IN (SELECT from_norm FROM messages WHERE account_id IN (${ids}) AND direction = 'in')
     GROUP BY c.id ORDER BY c.first_seen DESC LIMIT 20`, start, ...accountIds,
  ).filter((c) => String(c.emails).split(",").some((e) => !isAutomatedAddress(e)))
    .map((c) => ({ contactId: c.id, name: c.display_name, addresses: String(c.emails).split(","), firstSeen: c.first_seen }));
  const opps = opportunities(store, accountIds, accounts, { sinceDays: kind === "daily" ? 30 : 60, now });
  const newOpps = opps.filter((o) => o.firstContact >= start);
  const movedOpps = opps.filter((o) => o.firstContact < start && o.lastActivity >= start);
  const mine = awaitingMyReply(store, accountIds, accounts, { now });
  const theirs = awaitingTheirReply(store, accountIds, accounts, { now });
  const totals = perAccount.reduce((a, r) => ({ received: a.received + Number(r.received), sent: a.sent + Number(r.sent) }), { received: 0, sent: 0 });

  const base = {
    kind,
    window: { from: start, to: now.toISOString() },
    note: "Counts are exact for synced mail. Priorities, categories and 'waiting on' states are OmniMail's inferences; each item has a source to check.",
    syncStatus: [...accounts.values()].filter((a) => accountIds.includes(a.id)).map((a) => {
      const r = store.get("SELECT last_sync_at, last_sync_status, last_error FROM accounts WHERE id = ?", a.id);
      return { account: a.email, lastSync: r?.last_sync_at ?? null, status: r?.last_sync_status ?? "never", error: r?.last_error ?? undefined };
    }),
    totals,
    perAccount,
    needsAttention: important,
    newOpportunities: newOpps,
    opportunityUpdates: movedOpps,
    waitingOnYou: mine.slice(0, 15),
    waitingOnThem: theirs.slice(0, 15),
    financial,
  };
  if (kind === "daily") return base;

  const answered = store.get(
    `SELECT COUNT(DISTINCT m.conversation_id) AS n FROM messages m WHERE m.account_id IN (${ids}) AND m.direction='in' AND m.date >= ?
       AND EXISTS (SELECT 1 FROM messages o WHERE o.conversation_id = m.conversation_id AND o.direction='out' AND o.date > m.date)`, ...accountIds, start)?.n ?? 0;
  const inbound = store.get(
    `SELECT COUNT(DISTINCT conversation_id) AS n FROM messages WHERE account_id IN (${ids}) AND direction='in' AND date >= ? AND category NOT IN ('marketing_newsletter','spam_suspicious','administrative')`,
    ...accountIds, start)?.n ?? 0;
  const topCategories = store.all(
    `SELECT category, COUNT(*) AS n FROM messages WHERE account_id IN (${ids}) AND date >= ? AND direction='in' GROUP BY category ORDER BY n DESC`, ...accountIds, start);
  return {
    ...base,
    newContacts,
    followUpPerformance: {
      conversationsWithInboundFromPeople: inbound,
      conversationsYouAnswered: answered,
      note: "Answered means you sent something later in the same conversation.",
    },
    trend: { thisWeek: totals, previousWeek: { received: Number(prev?.received ?? 0), sent: Number(prev?.sent ?? 0) } },
    mix: topCategories.map((c) => ({ category: c.category, messages: c.n })),
  };
}
