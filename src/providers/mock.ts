import type { DraftInput, FolderInfo, TrashItem, MailboxAction, MailboxActionResult, NormalizedMessage, ProviderAdapter, ProviderDraft, SyncBatch } from "../types.js";

const SYSTEM = ["INBOX", "SENT", "TRASH", "UNREAD", "STARRED", "IMPORTANT", "DRAFT", "SPAM"];

/**
 * In-memory provider for tests and for `omnimail demo`. Messages are released
 * in the order they were pushed; the cursor is the count already delivered.
 *
 * Mailbox changes follow Gmail's model (labels, stable ids) by default. With
 * moveChangesId: true, a move gives the message a new id, like IMAP does.
 */
export class MockAdapter implements ProviderAdapter {
  readonly kind = "mock" as const;
  readonly drafts: { id: string; draft: DraftInput }[] = [];
  readonly sent: { id: string; draft: DraftInput }[] = [];
  readonly userLabels = new Set<string>(["Clients", "Receipts"]);
  moveChangesId = false;
  private msgs: NormalizedMessage[] = [];
  private files = new Map<string, Buffer>();
  private moves = 0;
  private deleted = new Set<NormalizedMessage>();
  failNext: Error | null = null;

  constructor(initial: NormalizedMessage[] = [], files: Record<string, Buffer> = {}) {
    this.msgs.push(...initial.map((m) => ({ ...m, labels: [...m.labels] })));
    for (const [k, v] of Object.entries(files)) this.files.set(k, v);
  }

  push(...m: NormalizedMessage[]) { this.msgs.push(...m); }

  /** Current state of a message as the provider sees it (tests only). */
  peek(providerId: string): NormalizedMessage | undefined {
    return this.msgs.find((m) => m.providerId === providerId && !this.deleted.has(m));
  }

  async fetchChanges(cursor: string | null): Promise<SyncBatch> {
    if (this.failNext) { const e = this.failNext; this.failNext = null; throw e; }
    const from = cursor ? Number(cursor) : 0;
    return { messages: this.msgs.slice(from).filter((m) => !m.labels.includes("TRASH")), cursor: String(this.msgs.length) };
  }

  async createDraft(draft: DraftInput): Promise<ProviderDraft> {
    const id = `mockdraft-${this.drafts.length + 1}`;
    this.drafts.push({ id, draft });
    return { providerDraftId: id };
  }

  async sendDraft(providerDraftId: string, draft: DraftInput) {
    this.sent.push({ id: providerDraftId, draft });
    return { providerMessageId: `mocksent-${this.sent.length}` };
  }

  async getAttachment(providerRef: string): Promise<Buffer> {
    const f = this.files.get(providerRef);
    if (!f) throw new Error("Attachment not found");
    return f;
  }

  async modify(providerId: string, action: MailboxAction): Promise<MailboxActionResult> {
    if (this.failNext) { const e = this.failNext; this.failNext = null; throw e; }
    const m = this.peek(providerId);
    if (!m) throw new Error("Message not found in the mailbox.");
    const add = (l: string) => { if (!m.labels.includes(l)) m.labels.push(l); };
    const del = (l: string) => { m.labels = m.labels.filter((x) => x !== l); };
    const known = (l: string) => SYSTEM.includes(l) || this.userLabels.has(l);
    let moved = false;
    let created: string | undefined;
    switch (action.kind) {
      case "archive": del("INBOX"); break;
      case "trash": add("TRASH"); del("INBOX"); moved = true; break;
      case "restore": del("TRASH"); add("INBOX"); moved = true; break;
      case "read": if (action.read) del("UNREAD"); else add("UNREAD"); break;
      case "label":
        for (const l of action.add) {
          if (!known(l)) {
            if (!action.createMissing) throw new Error(`Label "${l}" does not exist. Set create_missing to true to create it.`);
            this.userLabels.add(l);
            created = created ? `${created}, ${l}` : l;
          }
          add(l);
        }
        for (const l of action.remove) del(l);
        break;
      case "move":
        if (!this.userLabels.has(action.folder)) {
          if (!action.createMissing) throw new Error(`Folder "${action.folder}" does not exist. Set create_missing to true to create it.`);
          this.userLabels.add(action.folder);
          created = action.folder;
        }
        add(action.folder); del("INBOX"); moved = true; break;
    }
    if (moved && this.moveChangesId) m.providerId = `${providerId.split("~")[0]}~${++this.moves}`;
    const location = m.labels.includes("TRASH") ? "trash" : m.labels.includes("INBOX") ? "inbox" : "archive";
    return { providerId: m.providerId, labels: [...m.labels], location, ...(created ? { createdFolder: created } : {}) };
  }

  async createFolder(name: string): Promise<{ name: string; created: boolean }> {
    if (this.failNext) { const e = this.failNext; this.failNext = null; throw e; }
    const existing = [...SYSTEM, ...this.userLabels].find((l) => l.toLowerCase() === name.toLowerCase());
    if (existing) return { name: existing, created: false };
    this.userLabels.add(name);
    return { name, created: true };
  }

  async listTrash(limit: number): Promise<{ total: number; items: TrashItem[] }> {
    if (this.failNext) { const e = this.failNext; this.failNext = null; throw e; }
    const all = this.msgs.filter((m) => m.labels.includes("TRASH") && !this.deleted.has(m)).sort((a, b) => b.date.localeCompare(a.date));
    return {
      total: all.length,
      items: all.slice(0, limit).map((m) => ({ providerId: m.providerId, from: m.from.name ? `${m.from.name} <${m.from.email}>` : m.from.email, subject: m.subject, date: m.date })),
    };
  }

  async emptyTrash(providerIds: string[]): Promise<{ deleted: number; skipped: number }> {
    if (this.failNext) { const e = this.failNext; this.failNext = null; throw e; }
    const want = new Set(providerIds);
    let deleted = 0;
    // Deleted messages stay in the array (the sync cursor is a position in it) but are gone for every other call.
    for (const m of this.msgs) {
      if (want.has(m.providerId) && m.labels.includes("TRASH") && !this.deleted.has(m)) { this.deleted.add(m); deleted++; }
    }
    return { deleted, skipped: want.size - deleted };
  }

  async fetchMessage(providerId: string): Promise<NormalizedMessage | null> {
    const m = this.peek(providerId);
    return m && !m.labels.includes("TRASH") ? { ...m, labels: [...m.labels] } : null;
  }

  async listFolders(): Promise<FolderInfo[]> {
    return [
      ...SYSTEM.map((name) => ({ name, type: "system" as const, role: name.toLowerCase() })),
      ...[...this.userLabels].map((name) => ({ name, type: "user" as const })),
    ];
  }

  async updateDraft(providerDraftId: string, draft: DraftInput): Promise<ProviderDraft> {
    const d = this.drafts.find((x) => x.id === providerDraftId);
    if (!d) throw new Error("Draft not found in the mailbox.");
    d.draft = draft;
    return { providerDraftId };
  }

  async deleteDraft(providerDraftId: string): Promise<{ existed: boolean }> {
    const i = this.drafts.findIndex((x) => x.id === providerDraftId);
    if (i < 0) return { existed: false };
    this.drafts.splice(i, 1);
    return { existed: true };
  }
}
