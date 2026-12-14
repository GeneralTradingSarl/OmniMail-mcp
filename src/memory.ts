import type { Store } from "./store/db.js";
import { j } from "./store/db.js";
import { inList } from "./query.js";

/**
 * Contextual memory: short notes about a contact, a conversation or a topic.
 * Every note says where it came from:
 *  - "stated": a fact written in a message (must cite at least one message ref)
 *  - "inferred": Claude's or OmniMail's interpretation (must cite the messages it is based on)
 *  - "user": something the user said directly (no message needed)
 * The user can list, correct and delete notes.
 */

export type MemoryKind = "stated" | "inferred" | "user";
export type SubjectType = "contact" | "conversation" | "topic";

export function saveNote(store: Store, accountIds: string[], n: { subjectType: SubjectType; subjectId: string; text: string; kind: MemoryKind; sources?: string[] }) {
  const sources = n.sources ?? [];
  if ((n.kind === "stated" || n.kind === "inferred") && sources.length === 0) {
    throw new Error(`A "${n.kind}" note must cite at least one message ref, so it stays traceable. Use kind "user" for something the user told you.`);
  }
  for (const s of sources) {
    const ok = store.get(`SELECT 1 FROM messages WHERE ref = ? AND account_id IN (${inList(accountIds)})`, s, ...accountIds);
    if (!ok) throw new Error(`Source ${s} is not a message in your connected accounts.`);
  }
  if (n.subjectType === "contact" && !store.get("SELECT 1 FROM contacts WHERE id = ?", n.subjectId)) throw new Error(`Unknown contact ${n.subjectId}`);
  if (n.subjectType === "conversation" && !store.get("SELECT 1 FROM messages WHERE conversation_id = ?", n.subjectId)) throw new Error(`Unknown conversation ${n.subjectId}`);
  const now = new Date().toISOString();
  const r = store.run("INSERT INTO memory(subject_type, subject_id, text, kind, source_refs, created_at, updated_at) VALUES(?,?,?,?,?,?,?)",
    n.subjectType, n.subjectId, n.text.trim(), n.kind, JSON.stringify(sources), now, now);
  return getNote(store, Number(r.lastInsertRowid));
}

export function getNote(store: Store, id: number) {
  const r = store.get("SELECT * FROM memory WHERE id = ?", id);
  if (!r) throw new Error(`No memory note ${id}`);
  return { id: r.id, subjectType: r.subject_type, subjectId: r.subject_id, text: r.text, kind: r.kind, sources: j<string[]>(r.source_refs, []), createdAt: r.created_at, updatedAt: r.updated_at };
}

export function listNotes(store: Store, f: { subjectType?: SubjectType; subjectId?: string; text?: string } = {}) {
  const where: string[] = ["1=1"];
  const params: any[] = [];
  if (f.subjectType) { where.push("subject_type = ?"); params.push(f.subjectType); }
  if (f.subjectId) { where.push("subject_id = ?"); params.push(f.subjectId); }
  if (f.text) { where.push("text LIKE ?"); params.push(`%${f.text}%`); }
  return store.all(`SELECT id FROM memory WHERE ${where.join(" AND ")} ORDER BY updated_at DESC LIMIT 200`, ...params).map((r) => getNote(store, r.id));
}

export function updateNote(store: Store, id: number, text: string, kind?: MemoryKind) {
  getNote(store, id);
  store.run("UPDATE memory SET text = ?, kind = COALESCE(?, kind), updated_at = ? WHERE id = ?", text.trim(), kind ?? null, new Date().toISOString(), id);
  return getNote(store, id);
}

export function deleteNote(store: Store, id: number) {
  getNote(store, id);
  store.run("DELETE FROM memory WHERE id = ?", id);
  return { deleted: id };
}
