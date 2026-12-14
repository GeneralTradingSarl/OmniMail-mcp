import type { App } from "./app.js";
import { ingestBatch } from "./ingest.js";
import { refreshIdentityLinks } from "./intel/identity.js";

export interface SyncReport {
  account: string;
  ok: boolean;
  inserted: number;
  skippedDuplicate: number;
  updated: number;
  fullResync?: boolean;
  error?: string;
}

/** Remove anything that looks like a token or password from an error before it is stored or shown. */
export function safeError(e: unknown): string {
  const msg = e instanceof Error ? e.message : String(e);
  return msg
    .replace(/(bearer\s+)[A-Za-z0-9._~+/=-]+/gi, "$1[hidden]")
    .replace(/(access_token|refresh_token|password|pass|client_secret)(["'=:\s]+)[^\s"',&]+/gi, "$1$2[hidden]")
    .slice(0, 500);
}

export async function syncAccount(app: App, accountId: string): Promise<SyncReport> {
  const acc = app.accounts.get(accountId);
  if (!acc) throw new Error(`Unknown account ${accountId}`);
  try {
    const cursor = app.store.get("SELECT cursor FROM sync_state WHERE account_id = ?", accountId)?.cursor ?? null;
    const batch = await app.adapter(accountId).fetchChanges(cursor, { backfillDays: app.backfillDays });
    const res = ingestBatch(app.store, accountId, app.accounts.ownAddresses(accountId), batch.messages, app.accounts.allOwnAddresses());
    app.store.run(
      "INSERT INTO sync_state(account_id, cursor, updated_at) VALUES(?,?,?) ON CONFLICT(account_id) DO UPDATE SET cursor = excluded.cursor, updated_at = excluded.updated_at",
      accountId, batch.cursor, new Date().toISOString(),
    );
    app.accounts.markSync(accountId, "ok");
    return { account: acc.email, ok: true, inserted: res.inserted, skippedDuplicate: res.skippedDuplicate, updated: res.updated, fullResync: batch.fullResync };
  } catch (e) {
    const err = safeError(e);
    app.accounts.markSync(accountId, "error", err);
    return { account: acc.email, ok: false, inserted: 0, skippedDuplicate: 0, updated: 0, error: err };
  }
}

/** Sync every enabled account independently: one failing account does not stop the others. */
export async function syncAll(app: App, accountIds?: string[]): Promise<SyncReport[]> {
  const ids = accountIds ?? app.accounts.list(false).map((a) => a.id);
  const reports: SyncReport[] = [];
  for (const id of ids) reports.push(await syncAccount(app, id));
  refreshIdentityLinks(app.store);
  return reports;
}

/** Background loop used by `omnimail serve`. */
export function startSyncLoop(app: App, minutes: number, log: (s: string) => void = () => {}): () => void {
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      const r = await syncAll(app);
      log(r.map((x) => `${x.account}: ${x.ok ? `+${x.inserted}` : `error ${x.error}`}`).join("; "));
    } finally {
      running = false;
    }
  };
  void tick();
  const t = setInterval(tick, Math.max(1, minutes) * 60_000);
  return () => clearInterval(t);
}
