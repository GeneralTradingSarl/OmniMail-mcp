import type { NormalizedMessage } from "../types.js";

/**
 * Synthetic mailboxes used by the tests and by `omnimail serve --demo`.
 * Every person, company and address here is invented (example domains).
 * No real email content is used anywhere.
 */

export const DEMO_ACCOUNTS = {
  dev: "dev@omni-demo.example",
  bots: "bots@omni-demo.example",
  perso: "perso@omni-demo.example",
} as const;

export interface DemoMailbox { email: string; messages: NormalizedMessage[]; files: Record<string, Buffer> }

const H = 3_600_000;

export function demoMailboxes(now: Date = new Date()): Record<keyof typeof DEMO_ACCOUNTS, DemoMailbox> {
  const at = (hoursAgo: number) => new Date(now.getTime() - hoursAgo * H).toISOString();
  const base = (p: Partial<NormalizedMessage> & Pick<NormalizedMessage, "providerId" | "from" | "subject" | "bodyText" | "date">): NormalizedMessage => ({
    references: [], to: [], cc: [], labels: ["INBOX"], attachments: [], ...p,
  });
  const me = (k: keyof typeof DEMO_ACCOUNTS) => ({ name: "Owner", email: DEMO_ACCOUNTS[k] });

  const dev: NormalizedMessage[] = [
    base({
      providerId: "d1", providerThreadId: "t-kofi", rfcMessageId: "kofi-1@mensah-trading.example",
      from: { name: "Kofi Mensah", email: "kofi@mensah-trading.example" }, to: [me("dev")],
      date: at(48), subject: "Custom MT5 indicator for our desk",
      bodyText: "Hello,\n\nWe need a custom MT5 indicator that marks order blocks and sends alerts to Telegram. Could you send me a quote and a delivery estimate? Our budget is around 600 USD.\n\nBest,\nKofi",
    }),
    base({
      providerId: "d2", providerThreadId: "t-gpu", rfcMessageId: "lina-1@gpuhost.example",
      from: { name: "Lina Duarte", email: "lina@gpuhost.example" }, to: [me("dev")],
      date: at(24 * 9), subject: "GPU server for backtesting",
      bodyText: "Hi, following our call, here is the offer for a dedicated GPU server (2x RTX cards). Results of our own test are attached.",
      attachments: [{ providerRef: "att-results", filename: "results.csv", mimeType: "text/csv", size: 42 }],
    }),
    base({
      providerId: "d3", providerThreadId: "t-gpu", rfcMessageId: "me-gpu-1@omni-demo.example", inReplyTo: "lina-1@gpuhost.example", references: ["lina-1@gpuhost.example"],
      from: me("dev"), to: [{ name: "Lina Duarte", email: "lina@gpuhost.example" }], labels: ["SENT"], sentByOwner: true,
      date: at(24 * 6), subject: "Re: GPU server for backtesting",
      bodyText: "Thanks Lina. I will send you the benchmark results by Friday. Can you confirm the monthly price for a 12-month term?\n\nOn Monday, Lina wrote:\n> Hi, following our call...",
    }),
    base({
      providerId: "d4", rfcMessageId: "marc-1@studio-aubert.example",
      from: { name: "Marc Aubert", email: "marc@studio-aubert.example" }, to: [me("dev")], cc: [me("bots")],
      date: at(24 * 4), subject: "Partenariat: bots de trading pour nos clients",
      bodyText: "Bonjour,\n\nNous aimerions proposer un partenariat: vous développez les bots, nous les vendons à nos clients. Seriez-vous intéressé par une collaboration ?\n\nMarc",
    }),
    base({
      providerId: "d5", rfcMessageId: "news-77@saas.example", from: { name: "SaaS Weekly", email: "news@saas.example" }, to: [me("dev")],
      date: at(10), subject: "Our new pricing plans are here", listUnsubscribe: true,
      bodyText: "Check out our pricing. How much would you save? Unsubscribe here.",
    }),
    base({
      providerId: "d6", rfcMessageId: "inv-114@cloudhost.example", from: { name: "CloudHost Billing", email: "billing@cloudhost.example" }, to: [me("dev")],
      date: at(20), subject: "Invoice #2026-114",
      bodyText: "Your invoice for December is attached. Amount due: 39.00 USD. Payment will be taken from your card on file.",
      attachments: [{ providerRef: "att-invoice", filename: "invoice-2026-114.pdf", mimeType: "application/pdf", size: 18000 }],
    }),
    base({
      providerId: "d7", rfcMessageId: "phish-1@paypa1-secure.example", from: { name: "PayPal Security", email: "alert@paypa1-secure.example" }, to: [me("dev")],
      replyTo: [{ name: "", email: "help@other-domain.example" }],
      date: at(5), subject: "Action required: your account will be suspended",
      bodyText: "We noticed unusual activity. Verify your account within 24 hours or your account will be suspended. URGENT.",
    }),
  ];

  const bots: NormalizedMessage[] = [
    // Same message as d4, delivered as a cc copy into the second account.
    base({
      providerId: "b1", rfcMessageId: "marc-1@studio-aubert.example",
      from: { name: "Marc Aubert", email: "marc@studio-aubert.example" }, to: [me("dev")], cc: [me("bots")],
      date: at(24 * 4), subject: "Partenariat: bots de trading pour nos clients",
      bodyText: "Bonjour,\n\nNous aimerions proposer un partenariat: vous développez les bots, nous les vendons à nos clients. Seriez-vous intéressé par une collaboration ?\n\nMarc",
    }),
    // The owner answered Marc from the other account.
    base({
      providerId: "b2", rfcMessageId: "me-marc-1@omni-demo.example", inReplyTo: "marc-1@studio-aubert.example", references: ["marc-1@studio-aubert.example"],
      from: me("bots"), to: [{ name: "Marc Aubert", email: "marc@studio-aubert.example" }], labels: ["SENT"], sentByOwner: true,
      date: at(24 * 3), subject: "Re: Partenariat: bots de trading pour nos clients",
      bodyText: "Bonjour Marc, oui, je suis intéressé. Je vais vous envoyer une proposition de tarifs cette semaine.",
    }),
    base({
      providerId: "b3", rfcMessageId: "marc-2@studio-aubert.example", inReplyTo: "me-marc-1@omni-demo.example",
      references: ["marc-1@studio-aubert.example", "me-marc-1@omni-demo.example"],
      from: { name: "Marc Aubert", email: "marc@studio-aubert.example" }, to: [me("bots")],
      date: at(30), subject: "Re: Partenariat: bots de trading pour nos clients",
      bodyText: "Parfait. Je vais payer l'acompte dès réception de la proposition. Quand pouvez-vous commencer ?",
    }),
    // Same person as d1 (Kofi), writing from another address to the other account.
    base({
      providerId: "b4", rfcMessageId: "kofi-2@mailbox.example",
      from: { name: "Kofi Mensah", email: "kofi.mensah@mailbox.example" }, to: [me("bots")],
      date: at(20), subject: "Indicator request",
      bodyText: "Hi again, I wrote to your other address two days ago about the MT5 indicator. Any news on the quote?",
    }),
    base({
      providerId: "b5", rfcMessageId: "me-tomas-1@omni-demo.example",
      from: me("bots"), to: [{ name: "Tomas Varga", email: "tomas@vargafx.example" }], labels: ["SENT"], sentByOwner: true,
      date: at(24 * 12), subject: "Your EA is live",
      bodyText: "Hi Tomas, the expert advisor is deployed on your VPS. Payment of the second milestone is due on delivery.",
    }),
    base({
      providerId: "b6", rfcMessageId: "tomas-2@vargafx.example",
      from: { name: "Tomas Varga", email: "tomas@vargafx.example" }, to: [me("bots")],
      date: at(3), subject: "URGENT: EA stopped trading",
      bodyText: "The EA stopped opening trades since this morning, error 4756 in the journal. Can you look at it today? I will pay the second milestone as soon as it runs again.",
    }),
  ];

  const perso: NormalizedMessage[] = [
    base({
      providerId: "p1", rfcMessageId: "amina-1@talentbridge.example",
      from: { name: "Amina Diallo", email: "amina@talentbridge.example" }, to: [me("perso")],
      date: at(26), subject: "Remote full-stack position: interview?",
      bodyText: "Hello, I am a recruiter at TalentBridge. We have a remote full-stack role (TypeScript, AI tooling). Would you be available for an interview this week?",
    }),
    base({
      providerId: "p2", rfcMessageId: "sena-1@mailbox.example",
      from: { name: "Sena Houngbo", email: "sena.h@mailbox.example" }, to: [me("perso")],
      date: at(8), subject: "Dimanche",
      bodyText: "Salut ! On se voit toujours dimanche ?",
    }),
  ];

  return {
    dev: { email: DEMO_ACCOUNTS.dev, messages: dev, files: { "att-results": Buffer.from("run,profit_factor\n1,1.42\n2,1.38\n"), "att-invoice": Buffer.from("%PDF-1.4 demo") } },
    bots: { email: DEMO_ACCOUNTS.bots, messages: bots, files: {} },
    perso: { email: DEMO_ACCOUNTS.perso, messages: perso, files: {} },
  };
}
