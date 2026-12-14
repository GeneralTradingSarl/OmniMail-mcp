import type { Address } from "../types.js";

const GMAIL_DOMAINS = new Set(["gmail.com", "googlemail.com"]);

export const FREEMAIL_DOMAINS = new Set([
  "gmail.com", "googlemail.com", "outlook.com", "hotmail.com", "hotmail.fr", "live.com",
  "msn.com", "yahoo.com", "yahoo.fr", "ymail.com", "icloud.com", "me.com", "aol.com",
  "proton.me", "protonmail.com", "gmx.com", "gmx.fr", "zoho.com", "mail.com", "orange.fr",
]);

/** Lowercase, trim, and canonicalise provider quirks (Gmail ignores dots and +tags). */
export function normalizeEmail(email: string): string {
  const e = email.trim().toLowerCase();
  const at = e.lastIndexOf("@");
  if (at < 0) return e;
  let local = e.slice(0, at);
  let domain = e.slice(at + 1);
  if (domain === "googlemail.com") domain = "gmail.com";
  const plus = local.indexOf("+");
  if (plus >= 0) local = local.slice(0, plus);
  if (GMAIL_DOMAINS.has(domain)) local = local.replace(/\./g, "");
  return `${local}@${domain}`;
}

export function domainOf(email: string): string {
  const at = email.lastIndexOf("@");
  return at < 0 ? "" : email.slice(at + 1).toLowerCase();
}

export function localPart(email: string): string {
  const at = email.lastIndexOf("@");
  return at < 0 ? email.toLowerCase() : email.slice(0, at).toLowerCase();
}

/** Strip accents and punctuation, collapse whitespace, lowercase. "Dr. Ama  Kossi" -> "ama kossi". */
export function normalizeName(name: string): string {
  const titles = /\b(mr|mrs|ms|dr|prof|m|mme|mlle)\b\.?/g;
  return name
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/["'()<>]/g, " ")
    .replace(titles, " ")
    .replace(/[^a-z0-9 ]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

const AUTOMATED = /^(no-?reply|do-?not-?reply|notifications?|mailer-daemon|postmaster|bounce|alerts?|news(letter)?|info|support|billing|marketing|hello|team)([+.-].*)?$/i;

export function isAutomatedAddress(email: string): boolean {
  return AUTOMATED.test(localPart(email));
}

export function formatAddress(a: Address): string {
  return a.name ? `${a.name} <${a.email}>` : a.email;
}

/** Parse "Name <a@b>, c@d" header values. Good enough for headers already decoded by the provider. */
export function parseAddressList(value: string | undefined | null): Address[] {
  if (!value) return [];
  const out: Address[] = [];
  // split on commas that are not inside quotes or angle brackets
  let depthQ = false, depthA = 0, cur = "";
  for (const ch of value) {
    if (ch === '"') depthQ = !depthQ;
    if (!depthQ && ch === "<") depthA++;
    if (!depthQ && ch === ">") depthA = Math.max(0, depthA - 1);
    if (ch === "," && !depthQ && depthA === 0) { out.push(parseOne(cur)); cur = ""; continue; }
    cur += ch;
  }
  if (cur.trim()) out.push(parseOne(cur));
  return out.filter((a) => a.email.includes("@"));
}

function parseOne(s: string): Address {
  const m = s.match(/^\s*"?([^"<]*?)"?\s*<([^>]+)>\s*$/);
  if (m) return { name: m[1].trim(), email: m[2].trim() };
  return { name: "", email: s.trim() };
}

export function stripAngle(id: string | undefined | null): string | undefined {
  if (!id) return undefined;
  const t = id.trim().replace(/^<|>$/g, "");
  return t || undefined;
}

export function splitReferences(value: string | undefined | null): string[] {
  if (!value) return [];
  return (value.match(/<[^>]+>/g) ?? value.split(/\s+/)).map((r) => stripAngle(r)!).filter(Boolean);
}
