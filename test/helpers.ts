import { App } from "../src/app.js";
import { Vault } from "../src/vault.js";
import { MockAdapter } from "../src/providers/mock.js";
import { demoMailboxes, DEMO_ACCOUNTS } from "../src/demo/fixtures.js";
import { syncAll } from "../src/sync.js";

export interface TestEnv {
  app: App;
  mocks: Map<string, MockAdapter>;
  ids: { dev: string; bots: string; perso: string };
  now: Date;
}

export async function makeEnv(opts: { sync?: boolean } = {}): Promise<TestEnv> {
  const now = new Date();
  const boxes = demoMailboxes(now);
  const mocks = new Map<string, MockAdapter>();
  for (const b of Object.values(boxes)) mocks.set(b.email, new MockAdapter(b.messages, b.files));
  const app = new App({
    dbPath: ":memory:", vaultPath: null, masterKeyHex: Vault.generateKeyHex(),
    adapterFactory: (acc) => mocks.get(acc.email)!,
  });
  const ids = {
    dev: app.accounts.add({ email: DEMO_ACCOUNTS.dev, provider: "mock" }, { type: "mock" }).id,
    bots: app.accounts.add({ email: DEMO_ACCOUNTS.bots, provider: "mock" }, { type: "mock" }).id,
    perso: app.accounts.add({ email: DEMO_ACCOUNTS.perso, provider: "mock" }, { type: "mock" }).id,
  };
  if (opts.sync !== false) await syncAll(app);
  return { app, mocks, ids, now };
}
