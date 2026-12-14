import type { DraftInput, NormalizedMessage, ProviderAdapter, ProviderDraft, SyncBatch } from "../types.js";

/**
 * In-memory provider for tests and for `omnimail demo`. Messages are released
 * in the order they were pushed; the cursor is the count already delivered.
 */
export class MockAdapter implements ProviderAdapter {
  readonly kind = "mock" as const;
  readonly drafts: { id: string; draft: DraftInput }[] = [];
  readonly sent: { id: string; draft: DraftInput }[] = [];
  private msgs: NormalizedMessage[] = [];
  private files = new Map<string, Buffer>();
  failNext: Error | null = null;

  constructor(initial: NormalizedMessage[] = [], files: Record<string, Buffer> = {}) {
    this.msgs.push(...initial);
    for (const [k, v] of Object.entries(files)) this.files.set(k, v);
  }

  push(...m: NormalizedMessage[]) { this.msgs.push(...m); }

  async fetchChanges(cursor: string | null): Promise<SyncBatch> {
    if (this.failNext) { const e = this.failNext; this.failNext = null; throw e; }
    const from = cursor ? Number(cursor) : 0;
    return { messages: this.msgs.slice(from), cursor: String(this.msgs.length) };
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
}
