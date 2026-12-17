import { randomBytes } from "node:crypto";
import type { Store } from "./store/db.js";
import { j } from "./store/db.js";
import type { Credential, Vault } from "./vault.js";
import type { ProviderKind } from "./types.js";
import { normalizeEmail } from "./util/addr.js";

export interface Account {
  id: string;
  email: string;
  displayName: string;
  provider: ProviderKind;
  enabled: boolean;
  aliases: string[];
  settings: Record<string, unknown>;
  createdAt: string;
  lastSyncAt?: string;
  lastSyncStatus?: string;
  lastError?: string;
}

function rowToAccount(r: any): Account {
  return {
    id: r.id,
    email: r.email,
    displayName: r.display_name,
    provider: r.provider,
    enabled: !!r.enabled,
    aliases: j<string[]>(r.aliases, []),
    settings: j<Record<string, unknown>>(r.settings, {}),
    createdAt: r.created_at,
    lastSyncAt: r.last_sync_at ?? undefined,
    lastSyncStatus: r.last_sync_status ?? undefined,
    lastError: r.last_error ?? undefined,
  };
}

/**
 * Account registry. Each account is an independent unit: its own credentials
 * (separately encrypted), its own sync cursor, and its own data rows. Adding an
 * account never touches another one. Accounts are added with the CLI, or from an MCP
 * client through the two-step sign-in page in connect.ts (the credential is typed on
 * this computer, never passed through a tool). Enabling, disabling and removing stay
 * command line only.
 */
export class AccountRegistry {
  constructor(private store: Store, private vault: Vault) {}

  add(input: { email: string; provider: ProviderKind; displayName?: string; aliases?: string[]; settings?: Record<string, unknown> }, cred: Credential, actor: "cli" | "mcp" = "cli"): Account {
    const existing = this.store.get("SELECT id FROM accounts WHERE email = ?", input.email.toLowerCase());
    if (existing) throw new Error(`Account ${input.email} is already connected (${existing.id}).`);
    const id = `acc_${randomBytes(5).toString("hex")}`;
    this.store.run(
      "INSERT INTO accounts(id, email, display_name, provider, enabled, aliases, settings, created_at) VALUES(?,?,?,?,1,?,?,?)",
      id, input.email.toLowerCase(), input.displayName ?? "", input.provider,
      JSON.stringify(input.aliases ?? []), JSON.stringify(input.settings ?? {}), new Date().toISOString(),
    );
    this.vault.put(id, cred);
    this.store.audit(actor, "account.add", id, { email: input.email, provider: input.provider });
    return this.get(id)!;
  }

  list(includeDisabled = true): Account[] {
    return this.store
      .all(`SELECT * FROM accounts ${includeDisabled ? "" : "WHERE enabled = 1"} ORDER BY created_at`)
      .map(rowToAccount);
  }

  get(idOrEmail: string): Account | undefined {
    const r = this.store.get("SELECT * FROM accounts WHERE id = ? OR email = ?", idOrEmail, idOrEmail.toLowerCase());
    return r ? rowToAccount(r) : undefined;
  }

  /** Resolve a list of ids or emails to enabled account ids. Unknown or disabled ones raise. */
  resolveEnabled(selectors?: string[]): string[] {
    const enabled = this.list(false);
    if (!selectors || selectors.length === 0) return enabled.map((a) => a.id);
    return selectors.map((s) => {
      const a = enabled.find((x) => x.id === s || x.email === s.toLowerCase());
      if (!a) throw new Error(`Account "${s}" is not connected or is disabled.`);
      return a.id;
    });
  }

  setEnabled(id: string, enabled: boolean) {
    this.store.run("UPDATE accounts SET enabled = ? WHERE id = ?", enabled ? 1 : 0, id);
    this.store.audit("cli", enabled ? "account.enable" : "account.disable", id);
  }

  /** All addresses that count as "me" for this account (used to tell sent from received). */
  ownAddresses(id: string): Set<string> {
    const a = this.get(id);
    if (!a) return new Set();
    return new Set([a.email, ...a.aliases].map(normalizeEmail));
  }

  /** Every address of every connected account. */
  allOwnAddresses(): Set<string> {
    const s = new Set<string>();
    for (const a of this.list()) for (const e of [a.email, ...a.aliases]) s.add(normalizeEmail(e));
    return s;
  }

  credential(id: string): Credential {
    return this.vault.get(id);
  }

  updateCredential(id: string, cred: Credential) {
    this.vault.put(id, cred);
  }

  /**
   * Disconnect: delete credentials and every row derived from this account
   * (messages, index entries, attachments metadata, drafts, sync cursor).
   * Contacts seen only through this account are removed too.
   */
  remove(id: string) {
    const a = this.get(id);
    if (!a) throw new Error(`Unknown account ${id}`);
    this.store.tx(() => {
      this.store.run("DELETE FROM messages_fts WHERE ref IN (SELECT ref FROM messages WHERE account_id = ?)", id);
      this.store.run("DELETE FROM accounts WHERE id = ?", id); // cascades to messages, refs, attachments, drafts, sync_state
      // Contacts that no remaining message mentions.
      this.store.run(`DELETE FROM contacts WHERE id NOT IN (
        SELECT ca.contact_id FROM contact_addresses ca
        WHERE ca.email_norm IN (SELECT from_norm FROM messages UNION SELECT email_norm FROM message_recipients))`);
      // Memory notes whose only sources were in this account.
      for (const m of this.store.all("SELECT id, source_refs FROM memory")) {
        const refs = j<string[]>(m.source_refs, []);
        if (refs.length && refs.every((r) => r.startsWith(`${id}:`))) this.store.run("DELETE FROM memory WHERE id = ?", m.id);
      }
      this.store.audit("cli", "account.remove", id, { email: a.email });
    });
    this.vault.delete(id);
  }

  markSync(id: string, status: "ok" | "error", error?: string) {
    this.store.run(
      "UPDATE accounts SET last_sync_at = ?, last_sync_status = ?, last_error = ? WHERE id = ?",
      new Date().toISOString(), status, error ?? null, id,
    );
  }
}
