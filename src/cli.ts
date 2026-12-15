#!/usr/bin/env node
import { createServer as createHttpServer } from "node:http";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createInterface } from "node:readline";
import { parseArgs } from "node:util";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { App, type AdapterFactory } from "./app.js";
import { buildServer } from "./mcp/server.js";
import { syncAll, startSyncLoop } from "./sync.js";
import { GmailAdapter, gmailAuthUrl, gmailExchangeCode, GMAIL_FULL_SCOPE, GMAIL_SCOPES } from "./providers/gmail.js";
import { ImapAdapter } from "./providers/imap.js";
import { MockAdapter } from "./providers/mock.js";
import { demoMailboxes } from "./demo/fixtures.js";
import { Vault, type Credential } from "./vault.js";
import { normalizeEmail } from "./util/addr.js";
import { VERSION } from "./version.js";

// Logs go to stderr: stdout belongs to the MCP protocol in stdio mode.
const log = (...a: unknown[]) => console.error(...a);

export const realAdapters: AdapterFactory = (acc, app) => {
  const load = () => app.accounts.credential(acc.id);
  switch (acc.provider) {
    case "gmail":
      return new GmailAdapter({
        email: acc.email,
        loadCredential: () => load() as Extract<Credential, { type: "oauth" }>,
        saveCredential: (c) => app.accounts.updateCredential(acc.id, c),
      });
    case "imap":
      return new ImapAdapter({ email: acc.email, loadCredential: () => load() as Extract<Credential, { type: "password" }> });
    default:
      throw new Error(`Provider ${acc.provider} is not supported in this version.`);
  }
};

function demoApp(): App {
  const dir = mkdtempSync(join(tmpdir(), "omnimail-demo-"));
  const boxes = demoMailboxes();
  const app = new App({
    dataDir: dir, vaultPath: null, masterKeyHex: Vault.generateKeyHex(),
    adapterFactory: (acc) => {
      const box = Object.values(boxes).find((b) => b.email === acc.email)!;
      return new MockAdapter(box.messages, box.files);
    },
  });
  for (const b of Object.values(boxes)) app.accounts.add({ email: b.email, provider: "mock" }, { type: "mock" });
  return app;
}

async function prompt(q: string, hidden = false): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stderr, terminal: true });
  if (hidden) (rl as any)._writeToOutput = (s: string) => { if (s.includes(q)) process.stderr.write(q); };
  return new Promise((res) => rl.question(q, (a) => { rl.close(); if (hidden) process.stderr.write("\n"); res(a.trim()); }));
}

/** Run Google sign-in and return tokens, after checking that the signed-in mailbox is the expected one. */
async function gmailSignIn(email: string, clientId: string, clientSecret?: string, scopes: string[] = GMAIL_SCOPES) {
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const state = randomBytes(16).toString("hex");
  const code = await new Promise<{ code: string; redirect: string }>((resolve, reject) => {
    const srv = createHttpServer((req, res) => {
      const u = new URL(req.url ?? "/", "http://127.0.0.1");
      if (u.pathname !== "/callback") { res.writeHead(404).end(); return; }
      if (u.searchParams.get("state") !== state) { res.writeHead(400).end("State mismatch"); return; }
      const c = u.searchParams.get("code");
      res.writeHead(200, { "content-type": "text/plain; charset=utf-8" }).end(c ? "OmniMail is connected. You can close this tab." : "Authorization was refused.");
      srv.close();
      c ? resolve({ code: c, redirect }) : reject(new Error(u.searchParams.get("error") ?? "No code"));
    });
    let redirect = "";
    srv.listen(0, "127.0.0.1", () => {
      const port = (srv.address() as any).port;
      redirect = `http://127.0.0.1:${port}/callback`;
      log(`\nOpen this link in your browser and sign in as ${email}:\n\n${gmailAuthUrl(clientId, redirect, challenge, state, email, scopes)}\n`);
    });
    setTimeout(() => { srv.close(); reject(new Error("Timed out waiting for Google sign-in (5 minutes).")); }, 5 * 60_000).unref();
  });
  const t = await gmailExchangeCode(clientId, clientSecret, code.code, verifier, code.redirect);
  const r = await fetch("https://gmail.googleapis.com/gmail/v1/users/me/profile", { headers: { authorization: `Bearer ${t.accessToken}` } });
  if (!r.ok) throw new Error(`Could not read the Gmail profile after sign-in (HTTP ${r.status}). Is the Gmail API enabled in your Google Cloud project?`);
  const signedIn = String(((await r.json()) as any).emailAddress ?? "");
  if (normalizeEmail(signedIn) !== normalizeEmail(email)) {
    throw new Error(`You signed in as ${signedIn}, not ${email}. Nothing was saved. Run the command again and pick ${email} in Google's account chooser.`);
  }
  return t;
}

async function addGmail(app: App, email: string, clientId: string, clientSecret?: string) {
  const t = await gmailSignIn(email, clientId, clientSecret);
  return app.accounts.add({ email, provider: "gmail" }, { type: "oauth", provider: "gmail", clientId, clientSecret, refreshToken: t.refreshToken, accessToken: t.accessToken, expiresAt: t.expiresAt, scopes: GMAIL_SCOPES });
}

/** Renew a Gmail account's sign-in (for example after Google's 7-day limit in testing mode). Keeps all indexed mail. */
async function reconnectGmail(app: App, idOrEmail: string, allowEmptyTrash = false) {
  const a = app.accounts.get(idOrEmail);
  if (!a) throw new Error(`No account ${idOrEmail}`);
  if (a.provider !== "gmail") throw new Error(`${a.email} is not a Gmail account. For IMAP, run add-imap again after removing it, or update its app password.`);
  const old = app.accounts.credential(a.id) as Extract<Credential, { type: "oauth" }>;
  const wanted = allowEmptyTrash ? [...GMAIL_SCOPES, GMAIL_FULL_SCOPE] : GMAIL_SCOPES;
  const t = await gmailSignIn(a.email, old.clientId, old.clientSecret, wanted);
  const scopes = allowEmptyTrash ? (t.grantedScopes ?? wanted) : GMAIL_SCOPES;
  app.accounts.updateCredential(a.id, { ...old, refreshToken: t.refreshToken, accessToken: t.accessToken, expiresAt: t.expiresAt, scopes });
  return { account: a, emptyTrash: scopes.includes(GMAIL_FULL_SCOPE) };
}

const IMAP_PRESETS: Record<string, { host: string; smtpHost: string; smtpPort?: number }> = {
  "yahoo.com": { host: "imap.mail.yahoo.com", smtpHost: "smtp.mail.yahoo.com" },
  "yahoo.fr": { host: "imap.mail.yahoo.com", smtpHost: "smtp.mail.yahoo.com" },
  "icloud.com": { host: "imap.mail.me.com", smtpHost: "smtp.mail.me.com", smtpPort: 587 },
  "me.com": { host: "imap.mail.me.com", smtpHost: "smtp.mail.me.com", smtpPort: 587 },
  "zoho.com": { host: "imap.zoho.com", smtpHost: "smtp.zoho.com" },
};

const HELP = `omnimail: one MCP server for all your mailboxes

  omnimail --version                   print the installed OmniMail version
  omnimail key                         print a new random master key (store it in OMNIMAIL_MASTER_KEY)
  omnimail account add-gmail --email you@gmail.com [--client-id ID --client-secret SECRET]
  omnimail account add-imap  --email you@yahoo.com [--host imap.x --port 993 --smtp-host smtp.x --smtp-port 465 --user name]
  omnimail account reconnect <email> [--allow-empty-trash]
                                       renew a Gmail sign-in (Google testing mode expires it after 7 days;
                                       also run it once after upgrading from 0.1.0 to allow archive, labels and Trash).
                                       --allow-empty-trash also grants full mailbox access, which Gmail needs
                                       before Claude can empty Trash (IMAP accounts need nothing extra)
  omnimail account list
  omnimail account disable|enable|remove <email>
  omnimail sync                        fetch new mail for all enabled accounts
  omnimail config allow-send on|off    let Claude send confirmed drafts (off by default)
  omnimail config mailbox-changes on|off
                                       let Claude archive, label, move, mark read and trash mail (on by default;
                                       emptying Trash, the one permanent action, also needs a code and the user's yes)
  omnimail serve [--http --port 8787] [--sync-minutes 10] [--demo]

Environment: OMNIMAIL_MASTER_KEY (or OMNIMAIL_PASSPHRASE), OMNIMAIL_HOME (default ~/.omnimail),
GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET, OMNIMAIL_HTTP_TOKEN (required with --http).`;

export async function main(argv = process.argv.slice(2)) {
  const [cmd, sub, ...rest] = argv;
  if (!cmd || cmd === "help" || cmd === "--help" || cmd === "-h") { console.log(HELP); return; }
  if (cmd === "--version" || cmd === "-v" || cmd === "version") { console.log(VERSION); return; }
  if (cmd === "key") { console.log(Vault.generateKeyHex()); return; }

  if (cmd === "serve") {
    const { values } = parseArgs({ args: argv.slice(1), options: { http: { type: "boolean" }, port: { type: "string" }, "sync-minutes": { type: "string" }, demo: { type: "boolean" } } });
    const app = values.demo ? demoApp() : new App({ adapterFactory: realAdapters });
    const minutes = Number(values["sync-minutes"] ?? 10);
    startSyncLoop(app, minutes, (s) => log(`[sync] ${s}`));
    if (!values.http) {
      await buildServer(app).connect(new StdioServerTransport());
      log("OmniMail MCP server running on stdio.");
      return;
    }
    const token = process.env.OMNIMAIL_HTTP_TOKEN;
    if (!token || token.length < 24) throw new Error("Set OMNIMAIL_HTTP_TOKEN to a long random value (24+ characters) to use --http.");
    const port = Number(values.port ?? 8787);
    const http = createHttpServer(async (req, res) => {
      if (req.headers.authorization !== `Bearer ${token}`) { res.writeHead(401).end("Unauthorized"); return; }
      if (!req.url?.startsWith("/mcp")) { res.writeHead(404).end(); return; }
      const server = buildServer(app);
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
      res.on("close", () => { void transport.close(); void server.close(); });
      await server.connect(transport);
      await transport.handleRequest(req, res);
    });
    http.listen(port, "127.0.0.1", () => log(`OmniMail MCP server on http://127.0.0.1:${port}/mcp (local only)`));
    return;
  }

  // Check the command before opening the vault, so a typo prints help instead of asking for the master key.
  const known = cmd === "account" || cmd === "sync" || (cmd === "config" && (sub === "allow-send" || sub === "mailbox-changes"));
  if (!known) {
    log(`Unknown command: omnimail ${argv.join(" ")}\n`);
    console.log(HELP);
    process.exitCode = 1;
    return;
  }

  const app = new App({ adapterFactory: realAdapters });
  try {
    if (cmd === "account") {
      const { values, positionals } = parseArgs({ args: rest, allowPositionals: true, options: {
        email: { type: "string" }, "client-id": { type: "string" }, "client-secret": { type: "string" },
        host: { type: "string" }, port: { type: "string" }, user: { type: "string" }, "smtp-host": { type: "string" }, "smtp-port": { type: "string" },
        "allow-empty-trash": { type: "boolean" },
      } });
      if (sub === "add-gmail") {
        const email = values.email ?? await prompt("Gmail address: ");
        const clientId = values["client-id"] ?? process.env.GOOGLE_CLIENT_ID ?? await prompt("Google OAuth client ID: ");
        const secret = values["client-secret"] ?? process.env.GOOGLE_CLIENT_SECRET;
        const a = await addGmail(app, email, clientId, secret);
        log(`Connected ${a.email} (${a.id}). Run \`omnimail sync\` to fetch mail.`);
      } else if (sub === "reconnect") {
        const allow = Boolean(values["allow-empty-trash"]);
        const r = await reconnectGmail(app, positionals[0] ?? values.email ?? await prompt("Gmail address to reconnect: "), allow);
        log(`Renewed the Google sign-in for ${r.account.email}. Its indexed mail was kept.`);
        if (allow) log(r.emptyTrash ? "Claude can now empty this account's Trash, after showing you the list and getting a code." : "Google did not grant full mailbox access, so emptying Trash stays off for this account.");
      } else if (sub === "add-imap") {
        const email = values.email ?? await prompt("Email address: ");
        const preset = IMAP_PRESETS[email.split("@")[1]?.toLowerCase() ?? ""];
        const host = values.host ?? preset?.host ?? await prompt("IMAP host: ");
        const password = process.env.OMNIMAIL_IMAP_PASSWORD ?? await prompt("App password (hidden): ", true);
        const a = app.accounts.add({ email, provider: "imap" }, {
          type: "password", host, port: Number(values.port ?? 993), secure: true, user: values.user ?? email, password,
          smtpHost: values["smtp-host"] ?? preset?.smtpHost, smtpPort: Number(values["smtp-port"] ?? preset?.smtpPort ?? 465),
        });
        log(`Connected ${a.email} (${a.id}). Run \`omnimail sync\` to fetch mail.`);
      } else if (sub === "list") {
        for (const a of app.accounts.list()) console.log(`${a.id}  ${a.email}  ${a.provider}  ${a.enabled ? "enabled" : "disabled"}  last sync: ${a.lastSyncAt ?? "never"} ${a.lastSyncStatus ?? ""} ${a.lastError ?? ""}`);
      } else if (sub === "disable" || sub === "enable" || sub === "remove") {
        const a = app.accounts.get(positionals[0] ?? "");
        if (!a) throw new Error(`No account ${positionals[0]}`);
        if (sub === "remove") {
          const ok = await prompt(`Remove ${a.email} and delete its credentials and all of its indexed mail from OmniMail? Your mailbox itself is not touched. Type yes: `);
          if (ok !== "yes") { log("Cancelled."); return; }
          app.accounts.remove(a.id);
        } else app.accounts.setEnabled(a.id, sub === "enable");
        log(`${sub}d ${a.email}`);
      } else throw new Error(`Unknown account command: ${sub}`);
    } else if (cmd === "sync") {
      for (const r of await syncAll(app)) log(`${r.account}: ${r.ok ? `${r.inserted} new, ${r.skippedDuplicate} duplicates skipped${r.fullResync ? " (full resync)" : ""}` : `error: ${r.error}`}`);
    } else if (cmd === "config" && sub === "allow-send") {
      const v = rest[0];
      if (v !== "on" && v !== "off") throw new Error("Use: omnimail config allow-send on|off");
      app.store.setSetting("allow_send", v === "on" ? "true" : "false");
      app.store.audit("cli", "config.allow_send", null, { value: v });
      log(`Sending confirmed drafts is now ${v}.`);
    } else if (cmd === "config" && sub === "mailbox-changes") {
      const v = rest[0];
      if (v !== "on" && v !== "off") throw new Error("Use: omnimail config mailbox-changes on|off");
      app.store.setSetting("allow_mailbox_changes", v === "on" ? "true" : "false");
      app.store.audit("cli", "config.allow_mailbox_changes", null, { value: v });
      log(`Mailbox changes (archive, labels, folders, read status, Trash, discarding drafts) are now ${v}.`);
    } else {
      console.log(HELP);
    }
  } finally {
    await app.close();
  }
}

const entry = process.argv[1];
const sameFile = (a: string, b: string) => (process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b);
const isEntry = !!entry && (() => {
  try { return sameFile(realpathSync(resolve(entry)), realpathSync(fileURLToPath(import.meta.url))); } catch { return false; }
})();
if (isEntry || /[\\/]omnimail(\.cmd|\.ps1)?$/i.test(entry ?? "")) {
  main().catch((e) => { log(`Error: ${e instanceof Error ? e.message : e}`); process.exit(1); });
}
