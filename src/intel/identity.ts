import type { Store } from "../store/db.js";
import { j } from "../store/db.js";
import { FREEMAIL_DOMAINS, domainOf, isAutomatedAddress, localPart, normalizeEmail, normalizeName } from "../util/addr.js";

/**
 * Identity resolution across mailboxes.
 *
 * - CONFIRMED: the same normalised address (that is one contact by construction),
 *   or a link the user confirmed.
 * - PROBABLE: evidence suggests two addresses may be one person (same full name,
 *   same company domain, same local part, appear in the same conversation). These
 *   are never merged automatically; they are shown as "probable" with the evidence
 *   and a score until the user confirms or rejects them.
 */

export interface LinkEvidence { score: number; evidence: string[] }

export function refreshIdentityLinks(store: Store): { probable: number } {
  const contacts = store.all(`
    SELECT c.id, c.name_norm, c.display_name, GROUP_CONCAT(ca.email_norm) AS emails
    FROM contacts c JOIN contact_addresses ca ON ca.contact_id = c.id GROUP BY c.id`);
  const byName = new Map<string, any[]>();
  const byLocal = new Map<string, any[]>();
  for (const c of contacts) {
    const emails: string[] = String(c.emails).split(",");
    c.emailsArr = emails;
    if (emails.every((e) => isAutomatedAddress(e))) continue;
    if (c.name_norm.split(" ").length >= 2) {
      const list = byName.get(c.name_norm) ?? [];
      list.push(c); byName.set(c.name_norm, list);
    }
    for (const e of emails) {
      const lp = localPart(e).replace(/[._-]/g, "");
      if (lp.length >= 6) {
        const list = byLocal.get(lp) ?? [];
        list.push(c); byLocal.set(lp, list);
      }
    }
  }

  const pairs = new Map<string, LinkEvidence>();
  const note = (a: any, b: any, score: number, why: string) => {
    if (a.id === b.id) return;
    const [x, y] = a.id < b.id ? [a, b] : [b, a];
    const k = `${x.id}|${y.id}`;
    const cur = pairs.get(k) ?? { score: 0, evidence: [] };
    if (!cur.evidence.includes(why)) { cur.score += score; cur.evidence.push(why); }
    pairs.set(k, cur);
  };
  for (const [name, list] of byName) {
    for (let i = 0; i < list.length; i++) for (let k = i + 1; k < list.length; k++) {
      note(list[i], list[k], 0.5, `same full name "${list[i].display_name || name}"`);
      const da = new Set<string>(list[i].emailsArr.map(domainOf)), db = list[k].emailsArr.map(domainOf);
      const shared = db.filter((d: string) => da.has(d) && !FREEMAIL_DOMAINS.has(d));
      if (shared.length) note(list[i], list[k], 0.25, `same company domain ${shared[0]}`);
    }
  }
  for (const [lp, list] of byLocal) {
    for (let i = 0; i < list.length; i++) for (let k = i + 1; k < list.length; k++) {
      note(list[i], list[k], 0.3, `same address name "${lp}" on different domains`);
    }
  }
  // Shared conversations raise confidence for pairs already found above.
  for (const [k, ev] of pairs) {
    const [a, b] = k.split("|");
    const shared = store.get(`
      SELECT COUNT(DISTINCT m1.conversation_id) AS n FROM messages m1, messages m2
      WHERE m1.conversation_id = m2.conversation_id
        AND m1.from_norm IN (SELECT email_norm FROM contact_addresses WHERE contact_id = ?)
        AND m2.from_norm IN (SELECT email_norm FROM contact_addresses WHERE contact_id = ?)`, a, b)?.n ?? 0;
    if (shared > 0) { ev.score += 0.2; ev.evidence.push(`both wrote in ${shared} shared conversation(s)`); }
  }

  let probable = 0;
  const now = new Date().toISOString();
  for (const [k, ev] of pairs) {
    if (ev.score < 0.5) continue; // a lone weak signal is not shown
    const [a, b] = k.split("|");
    const existing = store.get("SELECT id, status FROM identity_links WHERE contact_a = ? AND contact_b = ?", a, b);
    if (existing && existing.status !== "probable") continue; // user decisions stand
    const score = Math.min(0.95, Math.round(ev.score * 100) / 100);
    if (existing) store.run("UPDATE identity_links SET score = ?, evidence = ? WHERE id = ?", score, JSON.stringify(ev.evidence), existing.id);
    else store.run("INSERT INTO identity_links(contact_a, contact_b, status, score, evidence, created_at) VALUES(?,?,?,?,?,?)", a, b, "probable", score, JSON.stringify(ev.evidence), now);
    probable++;
  }
  return { probable };
}

export function decideLink(store: Store, contactA: string, contactB: string, decision: "confirmed" | "rejected"): void {
  const [a, b] = contactA < contactB ? [contactA, contactB] : [contactB, contactA];
  for (const id of [a, b]) if (!store.get("SELECT id FROM contacts WHERE id = ?", id)) throw new Error(`Unknown contact ${id}`);
  const now = new Date().toISOString();
  const existing = store.get("SELECT id FROM identity_links WHERE contact_a = ? AND contact_b = ?", a, b);
  if (existing) store.run("UPDATE identity_links SET status = ?, decided_by = 'user', decided_at = ? WHERE id = ?", decision, now, existing.id);
  else store.run("INSERT INTO identity_links(contact_a, contact_b, status, score, evidence, decided_by, created_at, decided_at) VALUES(?,?,?,?,?,?,?,?)",
    a, b, decision, decision === "confirmed" ? 1 : 0, JSON.stringify(["set by the user"]), "user", now, now);
  store.audit("mcp", `identity.${decision}`, null, { a, b });
}

/** Contact ids linked to this one by user-confirmed links (transitively), including itself. */
export function confirmedGroup(store: Store, contactId: string): string[] {
  const seen = new Set([contactId]);
  const queue = [contactId];
  while (queue.length) {
    const c = queue.shift()!;
    for (const r of store.all("SELECT contact_a, contact_b FROM identity_links WHERE status = 'confirmed' AND (contact_a = ? OR contact_b = ?)", c, c)) {
      for (const n of [r.contact_a, r.contact_b]) if (!seen.has(n)) { seen.add(n); queue.push(n); }
    }
  }
  return [...seen];
}

export function findContacts(store: Store, query: string): string[] {
  const q = query.trim();
  if (q.includes("@")) {
    const r = store.get("SELECT contact_id FROM contact_addresses WHERE email_norm = ?", normalizeEmail(q));
    if (r) return [r.contact_id];
    return store.all("SELECT DISTINCT contact_id FROM contact_addresses WHERE email_norm LIKE ? LIMIT 20", `%${q.toLowerCase()}%`).map((r) => r.contact_id);
  }
  const n = normalizeName(q);
  return store.all(
    `SELECT DISTINCT c.id FROM contacts c LEFT JOIN contact_addresses ca ON ca.contact_id = c.id
     WHERE c.name_norm LIKE ? OR ca.email_norm LIKE ? ORDER BY c.last_seen DESC LIMIT 20`,
    `%${n}%`, `%${n.replace(/ /g, "")}%`,
  ).map((r) => r.id);
}

export function contactAddresses(store: Store, contactIds: string[]): string[] {
  if (!contactIds.length) return [];
  return store.all(`SELECT email_norm FROM contact_addresses WHERE contact_id IN (${contactIds.map(() => "?").join(",")})`, ...contactIds).map((r) => r.email_norm);
}

export function probableMatches(store: Store, contactId: string) {
  return store.all(
    `SELECT l.*, c.display_name FROM identity_links l
     JOIN contacts c ON c.id = CASE WHEN l.contact_a = ? THEN l.contact_b ELSE l.contact_a END
     WHERE l.status = 'probable' AND (l.contact_a = ? OR l.contact_b = ?) ORDER BY l.score DESC`,
    contactId, contactId, contactId,
  ).map((r) => ({
    contactId: r.contact_a === contactId ? r.contact_b : r.contact_a,
    name: r.display_name,
    addresses: contactAddresses(store, [r.contact_a === contactId ? r.contact_b : r.contact_a]),
    status: "probable" as const,
    score: r.score,
    evidence: j<string[]>(r.evidence, []),
  }));
}
