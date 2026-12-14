import { createHash, randomBytes } from "node:crypto";
import type { Store } from "./store/db.js";
import type { NormalizedMessage } from "./types.js";
import { classify } from "./intel/classify.js";
import { normalizeEmail, normalizeName } from "./util/addr.js";
import { snippet } from "./util/text.js";

export interface IngestResult {
  inserted: number;
  skippedDuplicate: number;
  updated: number;
  refs: string[];
}

export function contentHash(m: NormalizedMessage): string {
  return createHash("sha256")
    .update([m.rfcMessageId ?? "", normalizeEmail(m.from.email), m.date, m.subject, m.bodyText.slice(0, 4000)].join("\u0000"))
    .digest("hex")
    .slice(0, 32);
}

/**
 * Store one account's batch of messages.
 *
 * Deduplication rules:
 *  1. Same (account, providerId) again: update labels only (re-sync is idempotent).
 *  2. Same account, same RFC Message-ID and same content under another providerId
 *     (IMAP copies across folders, Gmail duplicates): skipped as a duplicate.
 *  3. Same RFC Message-ID in two different accounts (you were cc'd on both):
 *     both copies are kept, because each account is its own security boundary,
 *     and search collapses them into one result with "alsoIn".
 *
 * Conversation linking: a message joins the conversation of any known message it
 * references (In-Reply-To / References), of any known message that references
 * it, or of the provider thread it belongs to. When those point at several
 * conversations they are merged. This is what links one thread that reached two
 * of your mailboxes.
 */
export function ingestBatch(store: Store, accountId: string, ownAddresses: Set<string>, msgs: NormalizedMessage[], allOwnAddresses: Set<string> = ownAddresses): IngestResult {
  const res: IngestResult = { inserted: 0, skippedDuplicate: 0, updated: 0, refs: [] };
  store.tx(() => {
    for (const m of msgs) {
      const ref = `${accountId}:${m.providerId}`;
      const existing = store.get("SELECT ref FROM messages WHERE ref = ?", ref);
      if (existing) {
        store.run("UPDATE messages SET labels = ? WHERE ref = ?", JSON.stringify(m.labels), ref);
        res.updated++;
        continue;
      }
      const hash = contentHash(m);
      if (m.rfcMessageId) {
        const dup = store.get("SELECT ref FROM messages WHERE account_id = ? AND rfc_message_id = ? AND content_hash = ?", accountId, m.rfcMessageId, hash);
        if (dup) { res.skippedDuplicate++; continue; }
      }

      const fromNorm = normalizeEmail(m.from.email);
      const direction: "in" | "out" = m.sentByOwner || ownAddresses.has(fromNorm) ? "out" : "in";
      const conversationId = resolveConversation(store, accountId, m);

      const ownerInTo = m.to.some((a) => ownAddresses.has(normalizeEmail(a.email)));
      const prior = direction === "in"
        ? (store.get(
            `SELECT COUNT(*) AS n FROM messages msg JOIN message_recipients r ON r.message_ref = msg.ref
             WHERE msg.direction = 'out' AND r.email_norm = ?`, fromNorm)?.n ?? 0)
        : 0;
      const c = classify({
        direction,
        fromEmail: m.from.email,
        fromName: m.from.name,
        replyTo: m.replyTo ?? [],
        subject: m.subject,
        body: m.bodyText,
        listUnsubscribe: !!m.listUnsubscribe,
        hasAttachments: m.attachments.length > 0,
        attachmentNames: m.attachments.map((a) => a.filename),
        ownerInTo,
        priorOutgoingToSender: Number(prior),
      });

      store.run(
        `INSERT INTO messages(ref, account_id, provider_id, provider_thread_id, rfc_message_id, in_reply_to, conversation_id,
           from_email, from_norm, from_name, reply_to, to_json, cc_json, date, subject, snippet, body_text, labels, direction,
           list_unsubscribe, has_attachments, content_hash, category, categories, priority, priority_score, intel_reasons, ingested_at)
         VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        ref, accountId, m.providerId, m.providerThreadId ?? null, m.rfcMessageId ?? null, m.inReplyTo ?? null, conversationId,
        m.from.email, fromNorm, m.from.name, JSON.stringify(m.replyTo ?? []), JSON.stringify(m.to), JSON.stringify(m.cc),
        m.date, m.subject, snippet(m.bodyText), m.bodyText, JSON.stringify(m.labels), direction,
        m.listUnsubscribe ? 1 : 0, m.attachments.length ? 1 : 0, hash, c.category, JSON.stringify(c.categories),
        c.priority, c.priorityScore, JSON.stringify(c.reasons.concat(c.isRequest ? ["contains a question or request"] : [])),
        new Date().toISOString(),
      );
      for (const r of new Set([m.inReplyTo, ...m.references].filter(Boolean) as string[])) {
        store.run("INSERT OR IGNORE INTO message_refs(message_ref, rfc_id) VALUES(?, ?)", ref, r);
      }
      for (const [kind, list] of [["to", m.to], ["cc", m.cc]] as const) {
        for (const a of list) store.run("INSERT OR IGNORE INTO message_recipients(message_ref, email_norm, kind) VALUES(?,?,?)", ref, normalizeEmail(a.email), kind);
      }
      for (const a of m.attachments) {
        store.run("INSERT INTO attachments(message_ref, account_id, provider_ref, filename, mime_type, size) VALUES(?,?,?,?,?,?)",
          ref, accountId, a.providerRef, a.filename, a.mimeType, a.size);
      }
      const people = [m.from, ...m.to, ...m.cc].map((a) => `${a.name} ${a.email}`).join(" ");
      store.run("INSERT INTO messages_fts(ref, subject, body, people, attachment_names) VALUES(?,?,?,?,?)",
        ref, m.subject, m.bodyText, people, m.attachments.map((a) => a.filename).join(" "));

      for (const a of [m.from, ...m.to, ...m.cc]) {
        if (ownAddresses.has(normalizeEmail(a.email)) || allOwnAddresses.has(normalizeEmail(a.email))) continue;
        upsertContact(store, a.email, a.name, m.date);
      }
      res.inserted++;
      res.refs.push(ref);
    }
  });
  return res;
}

function resolveConversation(store: Store, accountId: string, m: NormalizedMessage): string {
  const candidates = new Set<string>();
  const refs = [m.inReplyTo, ...m.references].filter(Boolean) as string[];
  for (const r of refs) {
    for (const row of store.all("SELECT conversation_id FROM messages WHERE rfc_message_id = ?", r)) candidates.add(row.conversation_id);
  }
  if (m.rfcMessageId) {
    for (const row of store.all(
      "SELECT DISTINCT msg.conversation_id FROM message_refs r JOIN messages msg ON msg.ref = r.message_ref WHERE r.rfc_id = ?", m.rfcMessageId,
    )) candidates.add(row.conversation_id);
    for (const row of store.all("SELECT conversation_id FROM messages WHERE rfc_message_id = ?", m.rfcMessageId)) candidates.add(row.conversation_id);
  }
  if (m.providerThreadId) {
    for (const row of store.all("SELECT DISTINCT conversation_id FROM messages WHERE account_id = ? AND provider_thread_id = ?", accountId, m.providerThreadId)) {
      candidates.add(row.conversation_id);
    }
  }
  if (candidates.size === 0) return `conv_${randomBytes(6).toString("hex")}`;
  const [keep, ...others] = [...candidates].sort();
  for (const o of others) store.run("UPDATE messages SET conversation_id = ? WHERE conversation_id = ?", keep, o);
  if (others.length) store.run(`UPDATE memory SET subject_id = ? WHERE subject_type = 'conversation' AND subject_id IN (${others.map(() => "?").join(",")})`, keep, ...others);
  return keep;
}

export function upsertContact(store: Store, email: string, name: string, seenAt: string): string {
  const norm = normalizeEmail(email);
  const row = store.get("SELECT contact_id FROM contact_addresses WHERE email_norm = ?", norm);
  if (row) {
    store.run(
      `UPDATE contacts SET
         last_seen = MAX(last_seen, ?), first_seen = MIN(first_seen, ?),
         display_name = CASE WHEN display_name = '' THEN ? ELSE display_name END,
         name_norm = CASE WHEN name_norm = '' THEN ? ELSE name_norm END
       WHERE id = ?`,
      seenAt, seenAt, name, normalizeName(name), row.contact_id,
    );
    return row.contact_id;
  }
  const id = `ct_${randomBytes(5).toString("hex")}`;
  store.run("INSERT INTO contacts(id, display_name, name_norm, first_seen, last_seen) VALUES(?,?,?,?,?)", id, name, normalizeName(name), seenAt, seenAt);
  store.run("INSERT INTO contact_addresses(email_norm, contact_id, email_raw) VALUES(?,?,?)", norm, id, email);
  return id;
}
