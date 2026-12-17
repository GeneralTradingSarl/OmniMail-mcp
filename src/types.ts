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
  /** Set when the provider accepted the change but something minor went wrong (an old copy left behind). */
  warning?: string;
}

/**
 * A change to messages already in the mailbox. Every action here is reversible:
 * "trash" moves to the provider's Trash (recoverable), never a permanent delete.
 */
export type MailboxAction =
  | { kind: "archive" }
  | { kind: "trash" }
  | { kind: "restore" }
  | { kind: "read"; read: boolean }
  | { kind: "label"; add: string[]; remove: string[]; createMissing?: boolean }
  | { kind: "move"; folder: string; createMissing?: boolean };

export interface MailboxActionResult {
  /** Provider id after the action. Gmail ids never change; an IMAP move gives a new folder/uid. null when the new place could not be found. */
  providerId: string | null;
  /** Labels or flags after the action, when known. */
  labels?: string[];
  /** Where the message is now, in plain words: "inbox", "archive", "trash" or a folder name. */
  location?: string;
  /** Name of a folder or label that was created for this action (move or label with createMissing). */
  createdFolder?: string;
}

export interface FolderInfo {
  name: string;
  /** "system" for provider-defined labels and special folders, "user" for ones the user made. */
  type: "system" | "user";
  /** What the folder is for when the provider says so: inbox, sent, drafts, trash, archive, junk, all. */
  role?: string;
}

/** One message in Trash, as shown to the user before emptying it. */
export interface TrashItem {
  providerId: string;
  from: string;
  subject: string;
  date?: string;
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
  /** Archive, trash, restore, mark read/unread, label or move one message. Only called by mailbox.ts. */
  modify?(providerId: string, action: MailboxAction): Promise<MailboxActionResult>;
  /** Read one message by provider id; null when it is gone, in Trash or a draft. */
  fetchMessage?(providerId: string): Promise<NormalizedMessage | null>;
  listFolders?(): Promise<FolderInfo[]>;
  /** Create an empty folder (IMAP) or label (Gmail). created is false when it already existed. Only called by mailbox.ts. */
  createFolder?(name: string): Promise<{ name: string; created: boolean }>;
  /** The newest messages in Trash (at most limit) and how many Trash holds in all. Read only. */
  listTrash?(limit: number): Promise<{ total: number; items: TrashItem[] }>;
  /**
   * Permanently delete these messages. Only ids that are still in Trash are deleted, so mail
   * trashed after the user saw the list is never touched. Only called by mailbox.ts, after a
   * confirmed prepare_empty_trash.
   */
  emptyTrash?(providerIds: string[]): Promise<{ deleted: number; skipped: number }>;
  /** Replace a saved (unsent) draft's content. May return a new provider draft id. */
  updateDraft?(providerDraftId: string, draft: DraftInput): Promise<ProviderDraft>;
  /** Discard a saved (unsent) draft. existed is false when it was already gone from the mailbox. */
  deleteDraft?(providerDraftId: string): Promise<{ existed: boolean }>;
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
