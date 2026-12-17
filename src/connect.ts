import { randomBytes, randomInt, createHash } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { ImapFlow } from "imapflow";
import type { App } from "./app.js";
import type { Credential } from "./vault.js";
import { gmailAuthUrl, gmailExchangeCode, GMAIL_SCOPES } from "./providers/gmail.js";
import { normalizeEmail } from "./util/addr.js";

/**
 * Adding an account from an MCP client, in two steps, without the credential ever
 * passing through a tool:
 *
 *   1. prepareAddAccount checks the address and server, then opens a one-time sign-in
 *      page on 127.0.0.1 (this computer only). It returns that link and a code. The user
 *      types the app password there (IMAP) or signs in with Google (Gmail). OmniMail
 *      checks the login and keeps the credential in memory. Nothing is saved yet.
 *   2. addAccount with the code and confirm: true saves the account, once the user has
 *      finished the page and said yes. The code works once and expires after 15 minutes,
 *      and the page closes with it.
 *
 * Removing or disabling accounts stays command line only.
 */

export const IMAP_PRESETS: Record<string, { host: string; smtpHost: string; smtpPort?: number }> = {
  "yahoo.com": { host: "imap.mail.yahoo.com", smtpHost: "smtp.mail.yahoo.com" },
  "yahoo.fr": { host: "imap.mail.yahoo.com", smtpHost: "smtp.mail.yahoo.com" },
  "icloud.com": { host: "imap.mail.me.com", smtpHost: "smtp.mail.me.com", smtpPort: 587 },
  "me.com": { host: "imap.mail.me.com", smtpHost: "smtp.mail.me.com", smtpPort: 587 },
  "zoho.com": { host: "imap.zoho.com", smtpHost: "smtp.zoho.com" },
};

const GMAIL_DOMAINS = new Set(["gmail.com", "googlemail.com"]);
export const ADD_ACCOUNT_MINUTES = 15;

type PasswordCred = Extract<Credential, { type: "password" }>;
type OAuthCred = Extract<Credential, { type: "oauth" }>;

/** What the sign-in page needs from the outside world. Tests replace these; nothing here touches a real server by default in tests. */
export interface ConnectDeps {
  /** Log in to IMAP with these details and log out again. Throws when the login fails. */
  verifyImap(c: PasswordCred): Promise<void>;
  /** The Google OAuth client to use, or null when none is set up. */
  gmailClient(app: App): { clientId: string; clientSecret?: string } | null;
  /** Exchange an authorization code for tokens. */
  gmailExchange(clientId: string, clientSecret: string | undefined, code: string, verifier: string, redirect: string): Promise<{ refreshToken: string; accessToken: string; expiresAt: number }>;
  /** The address of the Gmail mailbox these tokens open. */
  gmailProfileEmail(accessToken: string): Promise<string>;
}

export const defaultConnectDeps: ConnectDeps = {
  async verifyImap(c) {
    const client = new ImapFlow({ host: c.host, port: c.port, secure: c.secure, auth: { user: c.user, pass: c.password }, logger: false });
    await client.connect();
    await client.logout().catch(() => {});
  },
  gmailClient(app) {
    if (process.env.GOOGLE_CLIENT_ID) return { clientId: process.env.GOOGLE_CLIENT_ID, clientSecret: process.env.GOOGLE_CLIENT_SECRET };
    // Reuse the OAuth client of a Gmail account that is already connected.
    for (const a of app.accounts.list()) {
      if (a.provider !== "gmail") continue;
      try {
        const c = app.accounts.credential(a.id);
        if (c.type === "oauth") return { clientId: c.clientId, clientSecret: c.clientSecret };
      } catch { /* try the next one */ }
    }
    return null;
  },
  gmailExchange: (id, secret, code, verifier, redirect) => gmailExchangeCode(id, secret, code, verifier, redirect),
  async gmailProfileEmail(token) {
    const r = await fetch("https://gmail.googleapis.com/gmail/v1/users/me/profile", { headers: { authorization: `Bearer ${token}` } });
    if (!r.ok) throw new Error(`Could not read the Gmail profile after sign-in (HTTP ${r.status}).`);
    return String(((await r.json()) as any).emailAddress ?? "");
  },
};

export interface AddAccountInput {
  email: string;
  provider?: "gmail" | "imap";
  host?: string;
  port?: number;
  smtpHost?: string;
  smtpPort?: number;
  user?: string;
}

interface Pending {
  code: string;
  expires: number;
  email: string;
  provider: "gmail" | "imap";
  imap?: Omit<PasswordCred, "password">;
  credential?: Credential;
  error?: string;
  server: Server;
  url: string;
  timer: NodeJS.Timeout;
}

const pendingByApp = new WeakMap<App, Map<string, Pending>>();

function pendingFor(app: App) {
  let m = pendingByApp.get(app);
  if (!m) { m = new Map(); pendingByApp.set(app, m); }
  for (const p of [...m.values()]) if (p.expires < Date.now()) drop(m, p);
  return m;
}

function drop(m: Map<string, Pending>, p: Pending) {
  clearTimeout(p.timer);
  p.server.close();
  m.delete(p.code);
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

function page(res: ServerResponse, status: number, title: string, body: string) {
  res.writeHead(status, {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
    "x-frame-options": "DENY",
    "referrer-policy": "no-referrer",
    "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'",
  });
  res.end(`<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${esc(title)}</title>
<style>body{font-family:system-ui,sans-serif;max-width:32rem;margin:3rem auto;padding:0 1rem;line-height:1.5;color:#0f172a}input{width:100%;padding:.5rem;font-size:1rem;margin:.5rem 0 1rem;box-sizing:border-box}button{padding:.6rem 1.2rem;font-size:1rem}small{color:#475569}</style>
</head><body><h1>${esc(title)}</h1>${body}</body></html>`);
}

async function readForm(req: IncomingMessage): Promise<URLSearchParams> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > 8192) throw new Error("Form too large");
    chunks.push(c as Buffer);
  }
  return new URLSearchParams(Buffer.concat(chunks).toString("utf8"));
}

/** Step 1 of 2. Opens the one-time sign-in page and returns its link and a code. Saves nothing. */
export async function prepareAddAccount(app: App, input: AddAccountInput) {
  const deps = app.connectDeps;
  const email = input.email.trim().toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new Error(`"${input.email}" is not an email address. Nothing was added.`);
  const existing = app.accounts.get(email);
  if (existing) throw new Error(`${email} is already connected (${existing.id}). Nothing was added.`);
  const domain = email.split("@")[1];
  const provider = input.provider ?? (GMAIL_DOMAINS.has(domain) ? "gmail" : "imap");

  let imap: Pending["imap"];
  let gmailClient: { clientId: string; clientSecret?: string } | null = null;
  if (provider === "imap") {
    const preset = IMAP_PRESETS[domain];
    const host = input.host ?? preset?.host;
    if (!host) throw new Error(`OmniMail does not know the IMAP server for ${domain}. Ask the user for it (often imap.${domain}) and pass host. Nothing was added.`);
    imap = {
      type: "password", host, port: input.port ?? 993, secure: (input.port ?? 993) === 993, user: input.user ?? email,
      smtpHost: input.smtpHost ?? preset?.smtpHost, smtpPort: input.smtpPort ?? preset?.smtpPort ?? 465,
    };
  } else {
    gmailClient = deps.gmailClient(app);
    if (!gmailClient) throw new Error("No Google OAuth client is set up yet. The first Gmail account has to be added on the user's computer with `omnimail account add-gmail` (see the README's Gmail setup). Nothing was added.");
  }

  const pending = pendingFor(app);
  for (const p of [...pending.values()]) if (p.email === email) drop(pending, p); // a new prepare replaces an older one

  const token = randomBytes(24).toString("hex");
  const code = String(randomInt(100000, 1000000));
  const expires = Date.now() + ADD_ACCOUNT_MINUTES * 60_000;
  const verifier = randomBytes(32).toString("base64url");
  const state = randomBytes(16).toString("hex");
  const base = `/connect/${token}`;
  let redirect = "";

  const p = { code, expires, email, provider, imap } as Pending;
  const server = createServer(async (req, res) => {
    try {
      const u = new URL(req.url ?? "/", "http://127.0.0.1");
      if (!u.pathname.startsWith(base) || Date.now() > p.expires) { page(res, 404, "Link expired", "<p>This sign-in link is not valid any more. Ask your assistant for a new one.</p>"); return; }
      if (p.credential) { page(res, 200, "Already done", "<p>This account is signed in. Go back to your assistant to confirm adding it.</p>"); return; }
      const who = `<p>Account: <strong>${esc(email)}</strong></p>`;

      if (provider === "imap") {
        if (req.method === "GET" && u.pathname === base) {
          page(res, 200, "Connect a mailbox to OmniMail", `${who}<p>Server: ${esc(imap!.host)}:${imap!.port}</p>
<form method="post" action="${base}"><label>App password<input type="password" name="password" autocomplete="current-password" required autofocus></label>
<button type="submit">Check and continue</button></form>
<p><small>The password goes only to OmniMail on this computer and to your mail server. Your assistant never sees it. Yahoo and iCloud need an app password, not your normal one.</small></p>`);
          return;
        }
        if (req.method === "POST" && u.pathname === base) {
          const form = await readForm(req);
          const password = form.get("password") ?? "";
          if (!password) { page(res, 400, "Password missing", `<p>Go back and type the app password.</p>`); return; }
          const cred: PasswordCred = { ...imap!, password };
          try {
            await deps.verifyImap(cred);
          } catch {
            p.error = "The mail server refused the login.";
            page(res, 401, "Login refused", `${who}<p>The mail server refused this password. Check that it is an app password and <a href="${base}">try again</a>.</p>`);
            return;
          }
          p.credential = cred;
          p.error = undefined;
          page(res, 200, "Signed in", `${who}<p>The login works. Go back to your assistant and confirm to add this account.</p>`);
          return;
        }
      } else {
        if (req.method === "GET" && u.pathname === base) {
          res.writeHead(302, { location: gmailAuthUrl(gmailClient!.clientId, redirect, createHash("sha256").update(verifier).digest("base64url"), state, email, GMAIL_SCOPES), "cache-control": "no-store" }).end();
          return;
        }
        if (req.method === "GET" && u.pathname === `${base}/callback`) {
          if (u.searchParams.get("state") !== state) { page(res, 400, "Sign-in failed", "<p>This answer from Google does not match the link. Ask your assistant for a new one.</p>"); return; }
          const authCode = u.searchParams.get("code");
          if (!authCode) { p.error = "Google sign-in was cancelled."; page(res, 400, "Sign-in cancelled", "<p>Nothing was connected.</p>"); return; }
          const t = await deps.gmailExchange(gmailClient!.clientId, gmailClient!.clientSecret, authCode, verifier, redirect);
          const signedIn = await deps.gmailProfileEmail(t.accessToken);
          if (normalizeEmail(signedIn) !== normalizeEmail(email)) {
            p.error = `The user signed in as a different Google account, not ${email}.`;
            page(res, 400, "Wrong account", `<p>You signed in as ${esc(signedIn)}, not ${esc(email)}. Nothing was connected. <a href="${base}">Try again</a> and pick ${esc(email)}.</p>`);
            return;
          }
          const cred: OAuthCred = { type: "oauth", provider: "gmail", clientId: gmailClient!.clientId, clientSecret: gmailClient!.clientSecret, refreshToken: t.refreshToken, accessToken: t.accessToken, expiresAt: t.expiresAt, scopes: GMAIL_SCOPES };
          p.credential = cred;
          p.error = undefined;
          page(res, 200, "Signed in", `<p>Account: <strong>${esc(email)}</strong></p><p>Google sign-in worked. Go back to your assistant and confirm to add this account.</p>`);
          return;
        }
      }
      page(res, 404, "Not found", "<p>Nothing here.</p>");
    } catch {
      page(res, 500, "Something went wrong", "<p>Nothing was connected. Ask your assistant for a new link.</p>");
    }
  });
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", () => resolve()); });
  const port = (server.address() as any).port as number;
  redirect = `http://127.0.0.1:${port}${base}/callback`;
  p.server = server;
  p.url = `http://127.0.0.1:${port}${base}`;
  p.timer = setTimeout(() => drop(pending, p), ADD_ACCOUNT_MINUTES * 60_000);
  p.timer.unref();
  server.unref();
  pending.set(code, p);
  app.store.audit("mcp", "account.prepare_add", null, { email, provider });

  return {
    email, provider,
    ...(imap ? { server: `${imap.host}:${imap.port}`, smtpServer: imap.smtpHost ? `${imap.smtpHost}:${imap.smtpPort}` : undefined, loginUser: imap.user } : {}),
    signInLink: p.url,
    confirmationCode: code,
    expiresAt: new Date(expires).toISOString(),
    instruction: `Give the user this link to open in a browser on the computer that runs OmniMail. ${provider === "gmail" ? "They sign in with Google there" : "They type the app password there"}; you never see it. Once they say they are done and want ${email} added, call add_account with this code and confirm: true. Nothing is saved before that.`,
  };
}

/** Step 2 of 2. Saves the account once the user finished the sign-in page and said yes. */
export async function addAccount(app: App, code: string, confirm: boolean) {
  if (confirm !== true) throw new Error("confirm must be true. Nothing was added.");
  const pending = pendingFor(app);
  const p = pending.get(String(code).trim());
  if (!p) throw new Error("Confirmation code does not match or has expired. Call prepare_add_account again. Nothing was added.");
  if (!p.credential) {
    throw new Error(`${p.error ? p.error + " " : ""}The user has not finished the sign-in page for ${p.email} yet. Ask them to open the link and finish, then call add_account again with the same code. Nothing was added.`);
  }
  drop(pending, p); // single use; the page closes too
  const a = app.accounts.add({ email: p.email, provider: p.provider }, p.credential, "mcp");
  return {
    added: true, id: a.id, email: a.email, provider: a.provider,
    note: "Saved and enabled. Its first sync fetches recent mail; call check_accounts with sync: true to start it now. Removing or disabling an account stays on the omnimail command line.",
  };
}

/** Close every open sign-in page (used when the server shuts down and in tests). */
export function closeSignInPages(app: App) {
  const m = pendingByApp.get(app);
  if (m) for (const p of [...m.values()]) drop(m, p);
}
