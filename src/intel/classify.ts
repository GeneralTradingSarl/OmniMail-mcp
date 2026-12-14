import { domainOf, isAutomatedAddress } from "../util/addr.js";
import { stripQuoted } from "../util/text.js";

/**
 * Rule-based classification and priority. Deterministic, bilingual (English and
 * French), and always returns the reasons behind each label so that Claude (or the
 * user) can check it. These labels are marked "inferred" in every tool response:
 * they are hints for Claude, not facts.
 */

export const CATEGORIES = [
  "business_opportunity",
  "potential_client",
  "collaboration",
  "financial",
  "invoice_receipt",
  "technical",
  "job_opportunity",
  "personal",
  "administrative",
  "urgent_request",
  "marketing_newsletter",
  "spam_suspicious",
] as const;
export type Category = (typeof CATEGORIES)[number];

export const PRIORITIES = ["critical", "important", "follow_up", "informational", "low"] as const;
export type Priority = (typeof PRIORITIES)[number];

export interface ClassifyInput {
  direction: "in" | "out";
  fromEmail: string;
  fromName: string;
  replyTo: { email: string }[];
  subject: string;
  body: string;
  listUnsubscribe: boolean;
  hasAttachments: boolean;
  attachmentNames: string[];
  /** Was the owner a direct recipient (To) rather than Cc? */
  ownerInTo: boolean;
  /** How many messages the owner has sent to this sender before (relationship strength). */
  priorOutgoingToSender: number;
}

export interface ClassifyResult {
  category: Category;
  categories: Category[];
  priority: Priority;
  priorityScore: number;
  reasons: string[];
  isRequest: boolean;
}

type Rule = { cat: Category; weight: number; re: RegExp; why: string };

const RULES: Rule[] = [
  { cat: "business_opportunity", weight: 3, re: /\b(request(ing)? (a |for )?(quote|quotation)|quotation|quote for|devis|pricing|price list|tarif|how much (would|do|does|will)|combien (co[uû]te|pour)|budget (is|of|de)|interested in (your|buying|hiring)|int[ée]ress[ée] par)\b/i, why: "asks about price, a quote or a budget" },
  { cat: "potential_client", weight: 3, re: /\b(hire you|work with you|travailler avec vous|need (a|an) (developer|indicator|bot|expert|ea|website|app)|besoin d'un|looking for (a|an) (developer|freelancer|expert)|custom (mt[45] |mql[45] )?(indicator|ea|expert advisor|bot|script)|can you (build|develop|create|code)|pouvez-vous (d[ée]velopper|cr[ée]er|coder))\b/i, why: "describes work they want done" },
  { cat: "collaboration", weight: 2, re: /\b(partnership|partenariat|collaborat(e|ion|ing)|joint venture|co-?develop|work together|travailler ensemble|r[ée]f[ée]rral|affiliate|affiliation)\b/i, why: "proposes a partnership or collaboration" },
  { cat: "financial", weight: 2, re: /\b(payment|paiement|paid|pay(ing)? you|i will pay|i'll pay|je vais payer|milestone|acompte|transfer|virement|wire|usdt|btc|paypal|payout|refund|rembours|deposit|d[ée]p[ôo]t|withdraw(al)?|retrait|balance|solde|mobile money|momo)\b/i, why: "mentions payment or money movement" },
  { cat: "invoice_receipt", weight: 3, re: /\b(invoice|facture|receipt|re[çc]u|order confirmation|confirmation de commande|billing statement|your bill)\b/i, why: "looks like an invoice or receipt" },
  { cat: "technical", weight: 1, re: /\b(api|bug|error|erreur|stack ?trace|deploy|server|serveur|gpu|github|pull request|repository|mql[45]|mt[45]|metatrader|pine ?script|webhook|database|docker|node\.?js|typescript|python|backtest)\b/i, why: "technical vocabulary" },
  { cat: "job_opportunity", weight: 3, re: /\b(job (offer|opportunity)|position|role at|we are hiring|recruit(er|ing)|interview|entretien|candidature|offre d'emploi|poste de|your application|votre candidature|contract role|full[- ]time|part[- ]time)\b/i, why: "about a job or recruiting" },
  { cat: "urgent_request", weight: 3, re: /\b(urgent|asap|as soon as possible|immediately|imm[ée]diatement|today|aujourd'hui|by tomorrow|d'ici demain|deadline|[ée]ch[ée]ance|right away|time[- ]sensitive)\b/i, why: "urgency wording" },
  { cat: "administrative", weight: 1, re: /\b(security alert|alerte de s[ée]curit[ée]|password|mot de passe|verify your email|verification code|code de v[ée]rification|sign[- ]in|connexion|account (update|notice)|terms of service|policy update|subscription renew)/i, why: "account or service notice" },
];

const SPAM_SIGNS: { re: RegExp; why: string }[] = [
  { re: /\b(verify your account|account (will be )?suspended|confirm your (password|identity)|unusual sign-?in.*click|you have won|lottery|inheritance|h[ée]ritage|gagnant|claim your (prize|reward)|crypto (giveaway|doubling)|seed phrase|recovery phrase)\b/i, why: "classic phishing or scam wording" },
  { re: /\b(gift card|carte cadeau|western union|wire the fee|processing fee)\b/i, why: "asks for unusual payment" },
];

const REQUEST_RE = /(\?|\b(please|could you|can you|would you|let me know|kindly|merci de|pourriez-vous|pouvez-vous|pourrais-tu|peux-tu|j'attends|waiting for your|send me|envoyez-moi|confirm)\b)/i;

export function classify(m: ClassifyInput): ClassifyResult {
  const fresh = stripQuoted(m.body);
  const text = `${m.subject}\n${fresh}\n${m.attachmentNames.join(" ")}`;
  const scores = new Map<Category, number>();
  const reasons: string[] = [];
  const add = (c: Category, w: number, why: string) => {
    scores.set(c, (scores.get(c) ?? 0) + w);
    reasons.push(`${c}: ${why}`);
  };

  const automated = isAutomatedAddress(m.fromEmail);

  for (const r of RULES) if (r.re.test(text)) add(r.cat, r.weight, r.why);

  if (m.listUnsubscribe || /\bunsubscribe|se d[ée]sabonner|d[ée]sinscri/i.test(fresh)) add("marketing_newsletter", 4, "has an unsubscribe link or List-Unsubscribe header");
  if (automated && m.direction === "in") add("administrative", 1, "sent from an automated address");

  let spamHits = 0;
  for (const s of SPAM_SIGNS) if (s.re.test(text)) { spamHits++; add("spam_suspicious", 4, s.why); }
  const replyDomains = m.replyTo.map((r) => domainOf(r.email)).filter((d) => d && d !== domainOf(m.fromEmail));
  if (replyDomains.length) { spamHits++; add("spam_suspicious", 2, `Reply-To goes to another domain (${replyDomains[0]})`); }
  const brand = m.fromName.match(/(paypal|apple|microsoft|google|amazon|binance|metaquotes)/i)?.[1]?.toLowerCase();
  if (brand && !domainOf(m.fromEmail).includes(brand)) {
    spamHits++; add("spam_suspicious", 3, `display name says ${brand} but the sending domain does not match`);
  }
  if (m.hasAttachments && m.attachmentNames.some((n) => /\.(exe|scr|js|vbs|bat|iso|zip\.exe)$/i.test(n))) { spamHits++; add("spam_suspicious", 4, "executable attachment"); }

  // Newsletters about "pricing" should not become opportunities.
  if ((scores.get("marketing_newsletter") ?? 0) >= 4) {
    for (const c of ["business_opportunity", "potential_client", "collaboration"] as Category[]) if (scores.has(c)) scores.set(c, (scores.get(c) ?? 0) - 3);
  }
  if (automated) for (const c of ["business_opportunity", "potential_client", "collaboration"] as Category[]) if (scores.has(c)) scores.set(c, (scores.get(c) ?? 0) - 2);

  if (scores.size === 0 || [...scores.values()].every((v) => v <= 0)) {
    if (!automated && m.direction === "in") add("personal", 1, "a person wrote without business or service markers");
    else add("administrative", 1, "no strong signal; treated as a notice");
  }

  const ranked = [...scores.entries()].filter(([, v]) => v > 0).sort((a, b) => b[1] - a[1]);
  const categories = ranked.map(([c]) => c);
  const category = categories[0] ?? "administrative";
  const isRequest = REQUEST_RE.test(fresh) || REQUEST_RE.test(m.subject);

  // Priority: built from relationship and context, not keywords alone.
  let p = 0;
  const pr: string[] = [];
  const bump = (v: number, why: string) => { p += v; pr.push(`priority ${v >= 0 ? "+" : ""}${v}: ${why}`); };
  if (m.direction === "out") bump(-5, "sent by you");
  if (spamHits) bump(-6, "suspicious");
  if (category === "marketing_newsletter") bump(-4, "newsletter");
  if (automated) bump(-2, "automated sender");
  if (scores.has("urgent_request") && !spamHits && !automated) bump(3, "urgency from a real sender");
  if (categories.some((c) => c === "business_opportunity" || c === "potential_client")) bump(3, "possible business");
  if (categories.includes("collaboration")) bump(2, "collaboration");
  if (categories.includes("job_opportunity")) bump(2, "job");
  if (categories.includes("financial") || categories.includes("invoice_receipt")) bump(1, "money involved");
  if (isRequest && !automated) bump(2, "asks you something");
  if (m.ownerInTo && !automated) bump(1, "addressed to you directly");
  if (m.priorOutgoingToSender > 0) bump(Math.min(3, m.priorOutgoingToSender), "someone you have written to before");

  const priority: Priority =
    m.direction === "out" ? "informational"
    : spamHits ? "low"
    : p >= 8 ? "critical"
    : p >= 5 ? "important"
    : p >= 3 ? "follow_up"
    : p >= 0 ? "informational"
    : "low";

  return { category, categories, priority, priorityScore: p, reasons: [...reasons, ...pr], isRequest };
}
