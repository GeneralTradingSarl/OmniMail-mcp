import type { Store, Row } from "./store/db.js";
import { j } from "./store/db.js";
import type { Address, SourceRef } from "./types.js";
import { stripQuoted } from "./util/text.js";
import { normalizeEmail } from "./util/addr.js";

/**
 * Read-side queries. Every query takes the list of account ids the caller may see
 * (enabled accounts, optionally narrowed by the tool call) and never reads rows
 * outside it.
 */

export interface AccountView { id: string; email: string; provider: string }

export function inList(ids: string[]): string {
  return ids.map(() => "?").join(",") || "NULL";
}

export function webLink(acc: AccountView | undefined, row: Row): string | undefined {
  if (!acc) return undefined;
  if (acc.provider === "gmail") {
    const id = row.provider_thread_id || row.provider_id;
    return `https://mail.google.com/mail/u/${encodeURIComponent(acc.email)}/#all/${id}`;
  }
  return undefined;
}

export function sourceRef(row: Row, accounts: Map<string, AccountView>): SourceRef {
  const acc = accounts.get(row.account_id);
  return {
    ref: row.ref,
    account: acc?.email ?? row.account_id,
    date: row.date,
    from: row.from_name ? `${row.from_name} <${row.from_email}>` : row.from_email,
    subject: row.subject,
    link: webLink(acc, row),
  };
}

export interface SearchParams {
  text?: string;
  match?: "all" | "any";
  from?: string;
  to?: string;
  after?: string;
  before?: string;
  category?: string;
  priority?: string;
  direction?: "in" | "out";
  hasAttachment?: boolean;
  conversationId?: string;
  limit?: number;
  collapseCopies?: boolean;
}

/** Turn free text into a safe FTS5 query: quoted tokens, AND or OR. */
export function ftsQuery(text: string, match: "all" | "any" = "all"): string | null {
  const tokens = text.match(/[\p{L}\p{N}][\p{L}\p{N}'._-]*/gu) ?? [];
  const cleaned = tokens.map((t) => t.replace(/"/g, "")).filter((t) => t.length > 1);
  if (!cleaned.length) return null;
  return cleaned.map((t) => `"${t}"`).join(match === "any" ? " OR " : " ");
}

export function searchMessages(store: Store, accountIds: string[], accounts: Map<string, AccountView>, p: SearchParams) {
  const where: string[] = [`m.account_id IN (${inList(accountIds)})`];
  const params: any[] = [...accountIds];
  let join = "";
  let order = "m.date DESC";
  if (p.text) {
    const q = ftsQuery(p.text, p.match);
    if (q) {
      join = "JOIN messages_fts f ON f.ref = m.ref";
      where.push("messages_fts MATCH ?");
      params.push(q);
      order = "bm25(messages_fts, 0, 4.0, 1.0, 2.0, 2.0), m.date DESC";
    }
  }
  if (p.from) {
    where.push("(m.from_norm LIKE ? OR LOWER(m.from_name) LIKE ?)");
    params.push(p.from.includes("@") ? normalizeEmail(p.from) : `%${p.from.toLowerCase()}%`, `%${p.from.toLowerCase()}%`);
  }
  if (p.to) {
    where.push("EXISTS (SELECT 1 FROM message_recipients r WHERE r.message_ref = m.ref AND r.email_norm LIKE ?)");
    params.push(p.to.includes("@") ? normalizeEmail(p.to) : `%${p.to.toLowerCase()}%`);
  }
  if (p.after) { where.push("m.date >= ?"); params.push(new Date(p.after).toISOString()); }
  if (p.before) { where.push("m.date < ?"); params.push(new Date(p.before).toISOString()); }
  if (p.category) { where.push("EXISTS (SELECT 1 FROM json_each(m.categories) WHERE value = ?)"); params.push(p.category); }
  if (p.priority) { where.push("m.priority = ?"); params.push(p.priority); }
  if (p.direction) { where.push("m.direction = ?"); params.push(p.direction); }
  if (p.hasAttachment !== undefined) { where.push("m.has_attachments = ?"); params.push(p.hasAttachment ? 1 : 0); }
  if (p.conversationId) { where.push("m.conversation_id = ?"); params.push(p.conversationId); }

  const limit = Math.min(Math.max(p.limit ?? 20, 1), 100);
  const rows = store.all(`SELECT m.* FROM messages m ${join} WHERE ${where.join(" AND ")} ORDER BY ${order} LIMIT ?`, ...params, limit * 3);

  const out: any[] = [];
  const seen = new Map<string, any>();
  for (const r of rows) {
    const key = r.rfc_message_id && p.collapseCopies !== false ? `rfc:${r.rfc_message_id}` : `ref:${r.ref}`;
    const prev = seen.get(key);
    if (prev) { prev.alsoIn.push(accounts.get(r.account_id)?.email ?? r.account_id); continue; }
    const item = {
      ref: r.ref,
      account: accounts.get(r.account_id)?.email ?? r.account_id,
      alsoIn: [] as string[],
      date: r.date,
      direction: r.direction,
      from: r.from_name ? `${r.from_name} <${r.from_email}>` : r.from_email,
      to: j<Address[]>(r.to_json, []).map((a) => a.email),
      subject: r.subject,
      snippet: r.snippet,
      conversationId: r.conversation_id,
      hasAttachments: !!r.has_attachments,
      inferred: { category: r.category, priority: r.priority },
      source: sourceRef(r, accounts),
    };
    seen.set(key, item);
    out.push(item);
    if (out.length >= limit) break;
  }
  return out;
}

export function getMessageRow(store: Store, accountIds: string[], ref: string): Row {
  const r = store.get(`SELECT * FROM messages WHERE ref = ? AND account_id IN (${inList(accountIds)})`, ref, ...accountIds);
  if (!r) throw new Error(`Message ${ref} was not found in the accounts you can access.`);
  return r;
}

export function getMessage(store: Store, accountIds: string[], accounts: Map<string, AccountView>, ref: string, maxChars = 20000) {
  const r = getMessageRow(store, accountIds, ref);
  const atts = store.all("SELECT id, filename, mime_type, size FROM attachments WHERE message_ref = ?", ref);
  const copies = r.rfc_message_id
    ? store.all(`SELECT ref, account_id FROM messages WHERE rfc_message_id = ? AND ref <> ? AND account_id IN (${inList(accountIds)})`, r.rfc_message_id, ref, ...accountIds)
    : [];
  const body: string = r.body_text;
  return {
    ref: r.ref,
    account: accounts.get(r.account_id)?.email,
    alsoIn: copies.map((c) => ({ ref: c.ref, account: accounts.get(c.account_id)?.email })),
    conversationId: r.conversation_id,
    date: r.date,
    direction: r.direction,
    from: { name: r.from_name, email: r.from_email },
    replyTo: j<Address[]>(r.reply_to, []),
    to: j<Address[]>(r.to_json, []),
    cc: j<Address[]>(r.cc_json, []),
    subject: r.subject,
    labels: j<string[]>(r.labels, []),
    body: body.length > maxChars ? body.slice(0, maxChars) : body,
    bodyTruncated: body.length > maxChars,
    attachments: atts.map((a) => ({ attachmentId: a.id, filename: a.filename, mimeType: a.mime_type, size: a.size })),
    inferred: {
      note: "Labels below come from OmniMail's rules, not from the sender. Check them against the message.",
      category: r.category,
      categories: j<string[]>(r.categories, []),
      priority: r.priority,
      reasons: j<string[]>(r.intel_reasons, []),
    },
    source: sourceRef(r, accounts),
  };
}

export function getConversation(store: Store, accountIds: string[], accounts: Map<string, AccountView>, idOrRef: string, maxCharsPerMessage = 4000) {
  let convId = idOrRef;
  if (!idOrRef.startsWith("conv_")) convId = getMessageRow(store, accountIds, idOrRef).conversation_id;
  const rows = store.all(`SELECT * FROM messages WHERE conversation_id = ? AND account_id IN (${inList(accountIds)}) ORDER BY date ASC, ref ASC`, convId, ...accountIds);
  if (!rows.length) throw new Error(`Conversation ${convId} was not found in the accounts you can access.`);
  const seen = new Map<string, any>();
  const messages: any[] = [];
  for (const r of rows) {
    const key = r.rfc_message_id ? `rfc:${r.rfc_message_id}` : `ref:${r.ref}`;
    const prev = seen.get(key);
    if (prev) { prev.alsoIn.push(accounts.get(r.account_id)?.email); continue; }
    const fresh = stripQuoted(r.body_text);
    const item = {
      ref: r.ref,
      account: accounts.get(r.account_id)?.email,
      alsoIn: [] as string[],
      date: r.date,
      direction: r.direction,
      from: r.from_name ? `${r.from_name} <${r.from_email}>` : r.from_email,
      to: j<Address[]>(r.to_json, []).map((a) => a.email),
      subject: r.subject,
      newText: fresh.length > maxCharsPerMessage ? fresh.slice(0, maxCharsPerMessage) + "…" : fresh,
      attachments: store.all("SELECT filename FROM attachments WHERE message_ref = ?", r.ref).map((a) => a.filename),
    };
    seen.set(key, item);
    messages.push(item);
  }
  const accountsInvolved = [...new Set(rows.map((r) => accounts.get(r.account_id)?.email))];
  const participants = [...new Set(rows.flatMap((r) => [r.from_email, ...j<Address[]>(r.to_json, []).map((a) => a.email)]))];
  const last = messages[messages.length - 1];
  return {
    conversationId: convId,
    subject: rows[0].subject,
    accountsInvolved,
    spansAccounts: accountsInvolved.length > 1,
    participants,
    messageCount: messages.length,
    firstDate: messages[0].date,
    lastDate: last.date,
    waitingOn: last.direction === "in" ? "you" : "them",
    messages,
    notes: store.all("SELECT id, text, kind, source_refs, updated_at FROM memory WHERE subject_type = 'conversation' AND subject_id = ?", convId)
      .map((n) => ({ id: n.id, text: n.text, kind: n.kind, sources: j<string[]>(n.source_refs, []), updatedAt: n.updated_at })),
  };
}
