import { test } from "node:test";
import assert from "node:assert/strict";
import { App } from "../src/app.js";
import { Vault } from "../src/vault.js";
import { MockAdapter } from "../src/providers/mock.js";
import { addAccount, closeSignInPages, prepareAddAccount, type ConnectDeps } from "../src/connect.js";

function makeApp(over: Partial<ConnectDeps> = {}) {
  const logins: { user: string; password: string; host: string }[] = [];
  const deps: ConnectDeps = {
    async verifyImap(c) { logins.push({ user: c.user, password: c.password, host: c.host }); if (c.password !== "good-app-password") throw new Error("AUTHENTICATIONFAILED"); },
    gmailClient: () => ({ clientId: "cid", clientSecret: "csecret" }),
    gmailExchange: async () => ({ refreshToken: "rt-new", accessToken: "at-new", expiresAt: Date.now() + 3_600_000 }),
    gmailProfileEmail: async () => "new.person@gmail.com",
    ...over,
  };
  const app = new App({ dbPath: ":memory:", vaultPath: null, masterKeyHex: Vault.generateKeyHex(), adapterFactory: () => new MockAdapter(), connectDeps: deps });
  return { app, logins };
}

const post = (url: string, password: string) => fetch(url, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ password }) });

test("add account (IMAP): the password is typed on the local page, checked, and saved only on confirm", async () => {
  const { app, logins } = makeApp();
  try {
    const p = await prepareAddAccount(app, { email: "Me@Yahoo.com" });
    assert.equal(p.email, "me@yahoo.com");
    assert.equal(p.provider, "imap");
    assert.equal(p.server, "imap.mail.yahoo.com:993");
    assert.match(p.signInLink, /^http:\/\/127\.0\.0\.1:\d+\/connect\/[0-9a-f]{48}$/);
    assert.match(p.confirmationCode, /^\d{6}$/);
    assert.ok(!JSON.stringify(p).includes("password\":"), "no password field in the tool result");
    assert.equal(app.accounts.list().length, 0, "prepare saves nothing");

    const form = await fetch(p.signInLink);
    assert.equal(form.status, 200);
    assert.match(form.headers.get("content-security-policy")!, /default-src 'none'/);
    assert.match(await form.text(), /type="password"/);

    // Not finished yet: nothing saved, the code still works afterwards.
    await assert.rejects(addAccount(app, p.confirmationCode, true), /not finished the sign-in page.*Nothing was added/);

    assert.equal((await post(p.signInLink, "wrong")).status, 401);
    await assert.rejects(addAccount(app, p.confirmationCode, true), /refused the login.*Nothing was added/);
    assert.equal((await post(p.signInLink, "good-app-password")).status, 200);
    assert.deepEqual(logins.at(-1), { user: "me@yahoo.com", password: "good-app-password", host: "imap.mail.yahoo.com" });

    await assert.rejects(addAccount(app, "000000", true), /does not match/);
    await assert.rejects(addAccount(app, p.confirmationCode, false as any), /confirm must be true/);
    const r = await addAccount(app, p.confirmationCode, true);
    assert.equal(r.added, true);
    assert.ok(!JSON.stringify(r).includes("good-app-password"), "the result never carries the credential");
    const acc = app.accounts.get("me@yahoo.com")!;
    assert.equal(acc.provider, "imap");
    const cred = app.accounts.credential(acc.id) as any;
    assert.equal(cred.password, "good-app-password");
    assert.equal(cred.smtpHost, "smtp.mail.yahoo.com");
    await assert.rejects(addAccount(app, p.confirmationCode, true), /does not match or has expired/, "single use");
    await assert.rejects(fetch(p.signInLink), "the page is closed after the account is added");
    const audit = app.store.all("SELECT actor, action FROM audit_log WHERE action LIKE 'account.%'").map((x) => `${x.actor}:${x.action}`);
    assert.deepEqual(audit, ["mcp:account.prepare_add", "mcp:account.add"]);
  } finally {
    closeSignInPages(app);
  }
});

test("add account: refuses a bad address, a connected one and an unknown IMAP server; codes expire", async () => {
  const { app } = makeApp();
  try {
    await assert.rejects(prepareAddAccount(app, { email: "not-an-address" }), /not an email address/);
    await assert.rejects(prepareAddAccount(app, { email: "me@small-host.example" }), /does not know the IMAP server.*pass host/);
    const p = await prepareAddAccount(app, { email: "me@small-host.example", host: "mail.small-host.example", port: 143, user: "me" });
    assert.equal(p.server, "mail.small-host.example:143");
    assert.equal(p.loginUser, "me");
    // A new prepare for the same address replaces the old link and code.
    const q = await prepareAddAccount(app, { email: "me@small-host.example", host: "mail.small-host.example" });
    await assert.rejects(addAccount(app, p.confirmationCode, true), /does not match/);
    await assert.rejects(fetch(p.signInLink));
    await post(q.signInLink, "good-app-password");
    const realNow = Date.now;
    Date.now = () => realNow() + 16 * 60_000;
    try {
      await assert.rejects(addAccount(app, q.confirmationCode, true), /expired/);
    } finally {
      Date.now = realNow;
    }
    app.accounts.add({ email: "taken@yahoo.com", provider: "imap" }, { type: "mock" } as any);
    await assert.rejects(prepareAddAccount(app, { email: "taken@yahoo.com" }), /already connected/);
  } finally {
    closeSignInPages(app);
  }
});

test("add account (Gmail): Google sign-in on the local page, and the signed-in mailbox must match", async () => {
  const { app } = makeApp();
  try {
    const p = await prepareAddAccount(app, { email: "new.person@gmail.com" });
    assert.equal(p.provider, "gmail");
    const go = await fetch(p.signInLink, { redirect: "manual" });
    assert.equal(go.status, 302);
    const google = new URL(go.headers.get("location")!);
    assert.equal(google.host, "accounts.google.com");
    assert.equal(google.searchParams.get("login_hint"), "new.person@gmail.com");
    assert.ok(!google.searchParams.get("scope")!.includes("https://mail.google.com/"), "never the full-access scope");
    const redirect = google.searchParams.get("redirect_uri")!;
    assert.equal((await fetch(`${redirect}?code=c1&state=wrong`)).status, 400);
    assert.equal((await fetch(`${redirect}?code=c1&state=${google.searchParams.get("state")}`)).status, 200);
    const r = await addAccount(app, p.confirmationCode, true);
    const cred = app.accounts.credential(r.id) as any;
    assert.equal(cred.refreshToken, "rt-new");
    assert.equal(cred.clientId, "cid");
  } finally {
    closeSignInPages(app);
  }

  const other = makeApp({ gmailProfileEmail: async () => "someone.else@gmail.com" });
  try {
    const p = await prepareAddAccount(other.app, { email: "new.person@gmail.com" });
    const google = new URL((await fetch(p.signInLink, { redirect: "manual" })).headers.get("location")!);
    const res = await fetch(`${google.searchParams.get("redirect_uri")}?code=c1&state=${google.searchParams.get("state")}`);
    assert.equal(res.status, 400);
    assert.match(await res.text(), /not new\.person@gmail\.com/);
    await assert.rejects(addAccount(other.app, p.confirmationCode, true), /different Google account/);
    assert.equal(other.app.accounts.list().length, 0);
  } finally {
    closeSignInPages(other.app);
  }

  const none = makeApp({ gmailClient: () => null });
  await assert.rejects(prepareAddAccount(none.app, { email: "x@gmail.com" }), /omnimail account add-gmail.*Nothing was added/);
});
