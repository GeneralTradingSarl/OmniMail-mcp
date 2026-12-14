// Shared types for OmniMail. Provider adapters translate their own formats
// into NormalizedMessage; everything above the adapters is provider-agnostic.

export type ProviderKind = "gmail" | "imap" | "graph" | "mock";

export interface Address {
  name: string;
  email: string;
}

export interface AttachmentMeta {
  /** Provider-specific handle used to download the content on demand. */
  providerRef: string;
  filename: string;
  mimeType: string;
  size: number;
}

export interface NormalizedMessage {
  /** Provider's own id for this message inside the account (Gmail id, IMAP folder+uid, ...). */
  providerId: string;
  /** Provider thread id when the provider has one (Gmail threadId). */
  providerThreadId?: string;
  /** RFC 5322 Message-ID, without angle brackets. */
  rfcMessageId?: string;
  inReplyTo?: string;
  references: string[];
  from: Address;
  replyTo?: Address[];
  to: Address[];
  cc: Address[];
  /** ISO 8601 date from the Date header (or provider internal date as fallback). */
  date: string;
  subject: string;
  bodyText: string;
  labels: string[];
  /** True when the provider says the account owner sent it (Gmail SENT label, IMAP Sent folder). */
  sentByOwner?: boolean;
  listUnsubscribe?: boolean;
  attachments: AttachmentMeta[];
}

export interface SyncBatch {
  messages: NormalizedMessage[];
  /** Opaque cursor to persist; passed back on the next incremental sync. */
  cursor: string;
  /** True when the provider could not continue from the old cursor and did a fresh window. */
  fullResync?: boolean;
}

export interface DraftInput {
  to: Address[];
  cc: Address[];
  subject: string;
  bodyText: string;
  inReplyTo?: string;
  references?: string[];
  providerThreadId?: string;
}

export interface ProviderDraft {
  providerDraftId: string;
}

/** What every mail provider adapter must implement. */
export interface ProviderAdapter {
  readonly kind: ProviderKind;
  /** Incremental fetch. cursor === null means first sync (backfill window). */
  fetchChanges(cursor: string | null, opts: { backfillDays: number }): Promise<SyncBatch>;
  createDraft(draft: DraftInput): Promise<ProviderDraft>;
  /** Only ever called by the gated send path in drafts.ts. */
  sendDraft(providerDraftId: string, draft: DraftInput): Promise<{ providerMessageId: string }>;
  getAttachment(providerRef: string): Promise<Buffer>;
  /** Link that opens the message in the provider's own web UI, when one exists. */
  webLink?(msg: { providerId: string; providerThreadId?: string }): string | undefined;
  close?(): Promise<void>;
}

/** A reference back to an original message, returned with every result. */
export interface SourceRef {
  ref: string; // "acc_x:providerId", stable OmniMail message reference
  account: string; // account email address
  date: string;
  from: string;
  subject: string;
  link?: string;
}
