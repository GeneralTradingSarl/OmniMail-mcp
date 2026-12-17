import { homedir } from "node:os";
import { join } from "node:path";
import { Store } from "./store/db.js";
import { Vault } from "./vault.js";
import { AccountRegistry, type Account } from "./accounts.js";
import type { ProviderAdapter } from "./types.js";
import type { AccountView } from "./query.js";
import { defaultConnectDeps, type ConnectDeps } from "./connect.js";

export type AdapterFactory = (account: Account, app: App) => ProviderAdapter;

export interface AppOptions {
  dataDir?: string;
  dbPath?: string;
  vaultPath?: string | null;
  masterKeyHex?: string;
  passphrase?: string;
  adapterFactory: AdapterFactory;
  backfillDays?: number;
  /** How the add-account sign-in page checks logins. Tests replace it. */
  connectDeps?: ConnectDeps;
}

/** Wires store, vault, registry and adapters together. One instance per process. */
export class App {
  readonly store: Store;
  readonly vault: Vault;
  readonly accounts: AccountRegistry;
  readonly backfillDays: number;
  private adapters = new Map<string, ProviderAdapter>();
  private factory: AdapterFactory;
  readonly connectDeps: ConnectDeps;

  constructor(opts: AppOptions) {
    const dir = opts.dataDir ?? process.env.OMNIMAIL_HOME ?? join(homedir(), ".omnimail");
    this.store = new Store(opts.dbPath ?? join(dir, "omnimail.db"));
    this.vault = Vault.open(opts.vaultPath === undefined ? join(dir, "vault.json") : opts.vaultPath, {
      keyHex: opts.masterKeyHex ?? process.env.OMNIMAIL_MASTER_KEY,
      passphrase: opts.passphrase ?? process.env.OMNIMAIL_PASSPHRASE,
    });
    this.accounts = new AccountRegistry(this.store, this.vault);
    this.factory = opts.adapterFactory;
    this.connectDeps = opts.connectDeps ?? defaultConnectDeps;
    this.backfillDays = opts.backfillDays ?? Number(process.env.OMNIMAIL_BACKFILL_DAYS ?? 90);
  }

  adapter(accountId: string): ProviderAdapter {
    const acc = this.accounts.get(accountId);
    if (!acc) throw new Error(`Unknown account ${accountId}`);
    if (!acc.enabled) throw new Error(`Account ${acc.email} is disabled.`);
    let a = this.adapters.get(accountId);
    if (!a) { a = this.factory(acc, this); this.adapters.set(accountId, a); }
    return a;
  }

  accountViews(): Map<string, AccountView> {
    return new Map(this.accounts.list().map((a) => [a.id, { id: a.id, email: a.email, provider: a.provider }]));
  }

  get sendingEnabled(): boolean {
    return this.store.getSetting("allow_send") === "true";
  }

  /** On unless the user ran `omnimail config mailbox-changes off`. Covers archive, Trash, emptying Trash, labels, folders, read status and discarding drafts. */
  get mailboxChangesEnabled(): boolean {
    return this.store.getSetting("allow_mailbox_changes") !== "false";
  }

  async close() {
    for (const a of this.adapters.values()) await a.close?.();
    this.store.close();
  }
}
