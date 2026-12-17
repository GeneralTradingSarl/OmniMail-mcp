import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import type { App } from "../app.js";
import { j } from "../store/db.js";
import { getConversation, getMessage, inList, searchMessages, sourceRef } from "../query.js";
import { contactAddresses, confirmedGroup, decideLink, findContacts, probableMatches } from "../intel/identity.js";
import { awaitingMyReply, awaitingTheirReply, commitments, opportunities, report } from "../intel/insights.js";
import { CATEGORIES, PRIORITIES } from "../intel/classify.js";
import { deleteNote, listNotes, saveNote, updateNote } from "../memory.js";
import { createDraft, deleteDraft, listDrafts, prepareSend, sendDraft, updateDraft } from "../drafts.js";
import { applyMailboxAction, createFolder, emptyTrash, EMPTY_TRASH_CODE_MINUTES, listFolders, MAX_BATCH, MAX_FOLDER_NAME, prepareEmptyTrash } from "../mailbox.js";
import type { MailboxAction } from "../types.js";
import { syncAll } from "../sync.js";
import { safeError } from "../sync.js";
import { VERSION } from "../version.js";
import { addAccount, ADD_ACCOUNT_MINUTES, prepareAddAccount } from "../connect.js";

export const SERVER_INSTRUCTIONS = `OmniMail gives you one view over all of the user's connected mailboxes.
- Every message has a ref like "acc_x:id". Cite refs (and the account they belong to) when you state facts from mail, so the user can check them.
- Fields under "inferred" (category, priority, waiting-on status, opportunity, probable identity) are OmniMail's rule-based guesses. Say so when you rely on them, and read the message when it matters.
- Identity: "confirmed" means same address or confirmed by the user. "probable" is a guess with evidence. Never present a probable match as the same person.
- Never invent mail content, dates, senders or commitments. If a search finds nothing, say what you searched and in which accounts.
- save_draft only saves a draft. Sending needs prepare_send, the user's explicit go-ahead on the full message and recipients, then send_draft with the code. Editing a draft with save_draft voids any earlier code.
- Mailbox changes (organize_emails, trash_emails, delete_draft) change the user's real mailbox. Do them only when the user asked. Before trashing, or before changing more than a few messages, show the user which ones (subject, sender, account) and get their go-ahead. trash_emails moves mail to the provider's Trash, which is recoverable. Every result says how to undo it.
- Emptying Trash is the one permanent action. Call prepare_empty_trash, show the user every account and message it lists, and call empty_trash with its code and confirm: true only after the user explicitly says to delete them for good.
- Three tools answer "what needs attention", each from one angle: triage_inbox = what came in (message by message); track_followups = what is owed (unanswered replies, promises quoted from mail, or leads and deals); summarize_inbox = one daily or weekly digest that combines them.
- Adding an account takes two steps: prepare_add_account returns a sign-in link for the user to open on their computer (they type the password or sign in with Google there, never in the chat), then add_account with its code and confirm: true once they are done and say yes. Never ask the user for a password. Removing or disabling accounts is command line only. check_accounts shows them.
- Notes (manage_notes): kind "stated" (written in a message) and "inferred" (your interpretation) must cite message refs; kind "user" is what the user told you.`;

const accountsArg = z.array(z.string()).optional().describe("Limit to these accounts (email or id). Default: all enabled accounts.");
const sinceDaysArg = z.number().min(1).max(365).optional().describe("Only look at conversations active in the last this many days.");
const recipientArg = z.object({
  email: z.string().email().describe("Email address"),
  name: z.string().optional().describe("Display name (optional)"),
});

type Json = Record<string, unknown> | unknown[];

export function buildServer(app: App): McpServer {
  const server = new McpServer({ name: "omnimail", version: VERSION }, { instructions: SERVER_INSTRUCTIONS });

  const ok = (data: Json) => ({ content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] });
  const fail = (e: unknown) => ({ isError: true, content: [{ type: "text" as const, text: JSON.stringify({ error: safeError(e) }) }] });
  const wrap = <A>(fn: (a: A) => Promise<Json> | Json) => async (a: A) => {
    try { return ok(await fn(a)); } catch (e) { return fail(e); }
  };
  const scope = (accounts?: string[]) => app.accounts.resolveEnabled(accounts);
  const views = () => app.accountViews();
  const RO = { readOnlyHint: true, openWorldHint: false } as const;

  // ---------- accounts ----------

  server.registerTool("check_accounts", {
    title: "Check connected mailboxes",
    description: "Show the connected email accounts: provider, enabled state, how much mail is indexed, last sync time and any sync error. Optionally sync first (sync: true) to fetch the newest mail, and list each account's folders or Gmail labels (include_folders: true) before organize_emails. Credentials are never returned. To add an account use prepare_add_account then add_account; removing or disabling one is command line only.",
    inputSchema: {
      accounts: accountsArg,
      sync: z.boolean().optional().describe("Fetch new mail from the providers into the local index first (default false). Background sync runs anyway; use this when the user wants the very latest."),
      include_folders: z.boolean().optional().describe("Also list each enabled account's folders (IMAP) or labels (Gmail), with their role and whether the user made them (default false)."),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  }, wrap(async (a: { accounts?: string[]; sync?: boolean; include_folders?: boolean }) => {
    const chosen = a.accounts?.length ? scope(a.accounts) : null;
    const synced = a.sync ? await syncAll(app, chosen ?? scope()) : undefined;
    const folders = a.include_folders ? (await listFolders(app, chosen ?? scope())).accounts : [];
    const accounts = app.accounts.list().filter((acc) => !chosen || chosen.includes(acc.id)).map((acc) => {
      const c = app.store.get("SELECT COUNT(*) AS n, MIN(date) AS oldest, MAX(date) AS newest FROM messages WHERE account_id = ?", acc.id);
      const f = folders.find((x: any) => x.account === acc.email);
      return {
        id: acc.id, email: acc.email, provider: acc.provider, enabled: acc.enabled, aliases: acc.aliases,
        messagesIndexed: c?.n ?? 0, oldestIndexed: c?.oldest ?? null, newestIndexed: c?.newest ?? null,
        lastSync: acc.lastSyncAt ?? null, syncStatus: acc.lastSyncStatus ?? "never", syncError: acc.lastError ?? undefined,
        ...(f ? (f.error ? { foldersError: f.error } : { folderKind: f.kind, folders: f.folders }) : {}),
      };
    });
    return { accounts, ...(synced ? { sync: synced } : {}) };
  }));

  server.registerTool("prepare_add_account", {
    title: "Start adding a mailbox (step 1 of 2)",
    description: `Step 1 of 2 to connect a new mailbox. Checks the address and server, then opens a one-time sign-in page on the computer that runs OmniMail and returns its link and a confirmation code, valid ${ADD_ACCOUNT_MINUTES} minutes. The user opens the link and types the app password there (IMAP: Yahoo, iCloud, Zoho, any IMAP) or signs in with Google (Gmail); the credential never passes through you, so never ask for a password in the chat. Saves nothing. Show the user the address, provider and server, give them the link, and once they say they finished and want it added, call add_account with the code.`,
    inputSchema: {
      email: z.string().email().describe("The mailbox address to connect"),
      provider: z.enum(["gmail", "imap"]).optional().describe("gmail for Gmail or Google Workspace, imap for anything else. Default: gmail for gmail.com addresses, imap otherwise. A Google Workspace address on its own domain needs provider gmail."),
      host: z.string().min(3).max(253).optional().describe("IMAP only: the IMAP server, when OmniMail does not know it for this domain (known: Yahoo, iCloud, Zoho)"),
      port: z.number().int().min(1).max(65535).optional().describe("IMAP only: port (default 993, TLS)"),
      smtp_host: z.string().min(3).max(253).optional().describe("IMAP only: the SMTP server used to send, when it is not the usual one"),
      smtp_port: z.number().int().min(1).max(65535).optional().describe("IMAP only: SMTP port (default 465)"),
      user: z.string().min(1).max(320).optional().describe("IMAP only: login name, when it is not the email address"),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  }, wrap(async (a: { email: string; provider?: "gmail" | "imap"; host?: string; port?: number; smtp_host?: string; smtp_port?: number; user?: string }) => {
    if (a.provider === "gmail" && (a.host || a.port || a.smtp_host || a.smtp_port || a.user)) throw new Error("host, port, smtp_host, smtp_port and user are only used with IMAP accounts. Nothing was added.");
    return prepareAddAccount(app, { email: a.email, provider: a.provider, host: a.host, port: a.port, smtpHost: a.smtp_host, smtpPort: a.smtp_port, user: a.user });
  }));

  server.registerTool("add_account", {
    title: "Save the new mailbox (step 2 of 2)",
    description: "Step 2 of 2. Saves the mailbox that prepare_add_account started, after the user finished its sign-in page (OmniMail has already checked the login) and explicitly said to add it. Needs the code from prepare_add_account and confirm: true. The code works once. If the user has not finished the page yet, nothing is saved and the same code can be used again until it expires.",
    inputSchema: {
      confirmation_code: z.string().min(6).max(12).describe("The code from prepare_add_account"),
      confirm: z.literal(true).describe("Must be true: the user finished the sign-in page and said to add this account."),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  }, wrap(async (a: { confirmation_code: string; confirm: true }) => addAccount(app, a.confirmation_code, a.confirm)));

  // ---------- reading ----------

  server.registerTool("search_emails", {
    title: "Search all mailboxes",
    description: "Full-text and filtered search across every connected account at once. Turn the user's question into keywords (several wordings with match 'any' when unsure) plus filters. Copies of one message received in several accounts are merged, with 'alsoIn'. Each result has a source ref; open one with read_email.",
    inputSchema: {
      query: z.string().optional().describe("Keywords. Matches subject, body, names/addresses and attachment names. Accents ignored."),
      match: z.enum(["all", "any"]).optional().describe("all = every keyword (default); any = at least one"),
      accounts: accountsArg,
      from: z.string().optional().describe("Sender address or part of a name"),
      to: z.string().optional().describe("Recipient address or part of one"),
      after: z.string().optional().describe("ISO date, inclusive"),
      before: z.string().optional().describe("ISO date, exclusive"),
      category: z.enum(CATEGORIES).optional().describe("Inferred category filter"),
      priority: z.enum(PRIORITIES).optional().describe("Inferred priority filter"),
      direction: z.enum(["in", "out"]).optional().describe("in = received, out = sent by the user"),
      has_attachment: z.boolean().optional().describe("true = only messages with attachments"),
      limit: z.number().int().min(1).max(100).optional().describe("Maximum results (default 20)"),
    },
    annotations: RO,
  }, wrap((a: any) => {
    const ids = scope(a.accounts);
    const results = searchMessages(app.store, ids, views(), {
      text: a.query, match: a.match, from: a.from, to: a.to, after: a.after, before: a.before,
      category: a.category, priority: a.priority, direction: a.direction, hasAttachment: a.has_attachment, limit: a.limit,
    });
    return { searchedAccounts: ids.map((i) => views().get(i)?.email), count: results.length, results };
  }));

  server.registerTool("read_email", {
    title: "Read an email or its whole conversation",
    description: "Read one message in full (headers, body, attachment list, accounts holding copies, inferred labels with their reasons), or with thread: true the whole conversation in date order across accounts, with quoted history removed, who it is waiting on and any notes. A conversation id (conv_...) always returns the whole conversation. Open an attachment with get_attachment.",
    inputSchema: {
      ref: z.string().min(1).describe("A message ref (acc_x:id) from search or triage, or a conversation id (conv_...)"),
      thread: z.boolean().optional().describe("true = return the whole conversation this message belongs to (default false)"),
      max_chars: z.number().int().min(200).max(100000).optional().describe("Body length limit: for one message (default 20000), or per message in a conversation (default 4000, at most 20000)"),
    },
    annotations: RO,
  }, wrap((a: { ref: string; thread?: boolean; max_chars?: number }) => {
    const whole = a.thread === true || a.ref.startsWith("conv_");
    if (whole) return getConversation(app.store, scope(), views(), a.ref, a.max_chars === undefined ? undefined : Math.min(a.max_chars, 20000));
    return getMessage(app.store, scope(), views(), a.ref, a.max_chars);
  }));

  server.registerTool("get_attachment", {
    title: "Open an attachment",
    description: "Open an attachment listed by read_email: download it from its provider. Text formats come back as text; images and PDFs up to 5 MB come back as content Claude can read; other files are saved to the user's computer and the path is returned.",
    inputSchema: { attachment_id: z.number().int().describe("Attachment id from read_email's attachment list") },
    annotations: { readOnlyHint: true, openWorldHint: true },
  }, async (a: { attachment_id: number }) => {
    try {
      const ids = scope();
      const row = app.store.get(`SELECT * FROM attachments WHERE id = ? AND account_id IN (${inList(ids)})`, a.attachment_id, ...ids);
      if (!row) throw new Error(`Attachment ${a.attachment_id} was not found in the accounts you can access.`);
      const buf = await app.adapter(row.account_id).getAttachment(row.provider_ref);
      const meta = { attachmentId: row.id, filename: row.filename, mimeType: row.mime_type, size: buf.length, message: row.message_ref };
      const mime = String(row.mime_type).toLowerCase();
      if (/^text\/|json|csv|xml|yaml/.test(mime) && buf.length <= 200_000) {
        return { content: [{ type: "text" as const, text: JSON.stringify(meta) }, { type: "text" as const, text: buf.toString("utf8") }] };
      }
      if (/^image\/(png|jpe?g|gif|webp)$/.test(mime) && buf.length <= 5_000_000) {
        return { content: [{ type: "text" as const, text: JSON.stringify(meta) }, { type: "image" as const, data: buf.toString("base64"), mimeType: mime }] };
      }
      if (mime === "application/pdf" && buf.length <= 5_000_000) {
        return { content: [{ type: "text" as const, text: JSON.stringify(meta) }, { type: "resource" as const, resource: { uri: `omnimail://attachment/${row.id}`, mimeType: mime, blob: buf.toString("base64") } }] };
      }
      const dir = join(process.env.OMNIMAIL_HOME ?? join(homedir(), ".omnimail"), "attachments", row.account_id);
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const path = join(dir, `${row.id}-${String(row.filename).replace(/[^\w.-]+/g, "_")}`);
      writeFileSync(path, buf, { mode: 0o600 });
      return ok({ ...meta, savedTo: path, note: "This format is not read inline in this version; the file is saved on the user's computer." });
    } catch (e) { return fail(e); }
  });

  // ---------- people ----------

  server.registerTool("lookup_contact", {
    title: "Who is this person to me?",
    description: "Find a person by name or address. Returns every address known for them, which of the user's accounts they wrote to or got mail from, message counts, first and last contact, recent conversations, confirmed identities, probable matches (with evidence, not merged; resolve_contact_match records the user's decision) and notes.",
    inputSchema: { query: z.string().describe("Name or email address") },
    annotations: RO,
  }, wrap((a: { query: string }) => {
    const ids = scope();
    const v = views();
    const found = findContacts(app.store, a.query);
    if (!found.length) return { query: a.query, found: 0, note: "No contact with this name or address in the synced mail." };
    const done = new Set<string>();
    const people: any[] = [];
    for (const cid of found) {
      if (done.has(cid)) continue;
      const group = confirmedGroup(app.store, cid);
      group.forEach((g) => done.add(g));
      const addrs = contactAddresses(app.store, group);
      const ph = inList(addrs);
      const stats = app.store.all(
        `SELECT account_id, SUM(direction='in' AND from_norm IN (${ph})) AS from_them,
                SUM(direction='out' AND EXISTS (SELECT 1 FROM message_recipients r WHERE r.message_ref = messages.ref AND r.email_norm IN (${ph}))) AS to_them,
                MIN(date) AS first, MAX(date) AS last
         FROM messages WHERE account_id IN (${inList(ids)}) AND (from_norm IN (${ph}) OR EXISTS (SELECT 1 FROM message_recipients r WHERE r.message_ref = messages.ref AND r.email_norm IN (${ph})))
         GROUP BY account_id`, ...addrs, ...addrs, ...ids, ...addrs, ...addrs);
      const convs = app.store.all(
        `SELECT conversation_id, MAX(date) AS last, subject FROM messages WHERE account_id IN (${inList(ids)})
           AND (from_norm IN (${ph}) OR EXISTS (SELECT 1 FROM message_recipients r WHERE r.message_ref = messages.ref AND r.email_norm IN (${ph})))
         GROUP BY conversation_id ORDER BY last DESC LIMIT 10`, ...ids, ...addrs, ...addrs);
      const c = app.store.get("SELECT * FROM contacts WHERE id = ?", cid);
      people.push({
        contactId: cid,
        name: c?.display_name,
        addresses: addrs,
        confirmedSameAs: group.filter((g) => g !== cid),
        perAccount: stats.map((s) => ({ account: v.get(s.account_id)?.email, messagesFromThem: s.from_them, messagesToThem: s.to_them, first: s.first, last: s.last })),
        reachedSeveralOfYourAccounts: stats.length > 1,
        recentConversations: convs.map((x) => {
          const last = app.store.get("SELECT * FROM messages WHERE conversation_id = ? ORDER BY date DESC LIMIT 1", x.conversation_id)!;
          return { conversationId: x.conversation_id, subject: x.subject, lastActivity: x.last, waitingOn: last.direction === "in" ? "you" : "them", lastMessage: sourceRef(last, v) };
        }),
        probableMatches: group.flatMap((g) => probableMatches(app.store, g)).filter((m) => !group.includes(m.contactId)),
        notes: group.flatMap((g) => listNotes(app.store, { subjectType: "contact", subjectId: g })),
      });
    }
    return { query: a.query, found: people.length, people };
  }));

  server.registerTool("resolve_contact_match", {
    title: "Confirm or reject that two contacts are one person",
    description: "Record the user's decision on a probable match shown by lookup_contact. Only call this when the user has said so. Confirmed contacts are then treated as one person in lookups; rejected ones stop being suggested.",
    inputSchema: {
      contact_a: z.string().describe("First contact id (ct_...)"),
      contact_b: z.string().describe("Second contact id (ct_...)"),
      decision: z.enum(["confirmed", "rejected"]).describe("confirmed = same person; rejected = different people"),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, wrap((a: { contact_a: string; contact_b: string; decision: "confirmed" | "rejected" }) => {
    decideLink(app.store, a.contact_a, a.contact_b, a.decision);
    return { ok: true, ...a };
  }));

  // ---------- what needs attention ----------

  server.registerTool("triage_inbox", {
    title: "Triage new mail",
    description: "What came in: every message received in the last since_hours (default 24) across accounts, one by one, with inferred category and priority (critical, important, follow_up, informational, low) and the reasons for each, most important first. Use it for \"what's new?\". For what is owed (replies, promises, leads) use track_followups; for a digest use summarize_inbox.",
    inputSchema: {
      accounts: accountsArg,
      since_hours: z.number().min(1).max(24 * 30).optional().describe("How far back to look, in hours (default 24, at most 720)"),
      min_priority: z.enum(PRIORITIES).optional().describe("Only this priority and higher"),
      limit: z.number().int().min(1).max(200).optional().describe("Maximum messages (default 50)"),
    },
    annotations: RO,
  }, wrap((a: any) => {
    const ids = scope(a.accounts);
    const since = new Date(Date.now() - (a.since_hours ?? 24) * 3_600_000).toISOString();
    const levels = [...PRIORITIES];
    const allowed = a.min_priority ? levels.slice(0, levels.indexOf(a.min_priority) + 1) : levels;
    const rows = app.store.all(
      `SELECT * FROM messages WHERE account_id IN (${inList(ids)}) AND direction = 'in' AND date >= ? AND priority IN (${inList(allowed)})
       ORDER BY priority_score DESC, date DESC LIMIT ?`, ...ids, since, ...allowed, a.limit ?? 50);
    const v = views();
    return {
      since,
      count: rows.length,
      items: rows.map((r) => ({
        ref: r.ref, account: v.get(r.account_id)?.email, date: r.date, from: r.from_name ? `${r.from_name} <${r.from_email}>` : r.from_email,
        subject: r.subject, snippet: r.snippet,
        inferred: { priority: r.priority, category: r.category, categories: j(r.categories, []), reasons: j(r.intel_reasons, []) },
      })),
    };
  }));

  server.registerTool("track_followups", {
    title: "Track what is owed",
    description: [
      "What is owed, conversation by conversation, in one of three kinds:",
      "kind \"replies\": threads where the last message is unanswered. owed_by me = a real person (not a newsletter or robot) wrote last and asks something or concerns business, a job or money; owed_by them = the user wrote last (a question, proposal, quote or invoice) and got no answer.",
      "kind \"promises\": sentences quoted verbatim from mail where the user promised something (owed_by me) or someone promised the user (owed_by them); whether each is still open is inferred.",
      "kind \"leads\": conversations that look like quotes, pricing questions, work requests or partnerships (job offers with include_jobs), with a suggested next step; owed_by me = the user must answer, them = waiting on the other side.",
      "Every item cites its source messages. For new mail use triage_inbox; for a digest use summarize_inbox.",
    ].join(" "),
    inputSchema: {
      kind: z.enum(["replies", "promises", "leads"]).describe("replies = unanswered threads; promises = commitments quoted from mail; leads = business opportunities"),
      owed_by: z.enum(["me", "them", "both"]).optional().describe("me = the user owes it; them = someone owes the user; both = all (default)"),
      accounts: accountsArg,
      since_days: sinceDaysArg,
      min_age_hours: z.number().min(0).optional().describe("replies only: how long a thread must have waited (default 0 for owed_by me, 72 for owed_by them)"),
      include_jobs: z.boolean().optional().describe("leads only: also include job offers (default false)"),
    },
    annotations: RO,
  }, wrap((a: { kind: "replies" | "promises" | "leads"; owed_by?: "me" | "them" | "both"; accounts?: string[]; since_days?: number; min_age_hours?: number; include_jobs?: boolean }) => {
    const ids = scope(a.accounts);
    const v = views();
    const owedBy = a.owed_by ?? "both";
    if (a.kind === "replies") {
      const items: any[] = [];
      if (owedBy !== "them") items.push(...awaitingMyReply(app.store, ids, v, { minHours: a.min_age_hours, sinceDays: a.since_days }).map((x: any) => ({ owedBy: "me", ...x })));
      if (owedBy !== "me") items.push(...awaitingTheirReply(app.store, ids, v, { minDays: a.min_age_hours === undefined ? undefined : a.min_age_hours / 24, sinceDays: a.since_days }).map((x: any) => ({ owedBy: "them", ...x })));
      return { kind: a.kind, owedBy, count: items.length, items };
    }
    if (a.kind === "promises") {
      const who = owedBy === "me" ? "you" : owedBy;
      const items = commitments(app.store, ids, v, { who, sinceDays: a.since_days });
      return { kind: a.kind, owedBy, count: items.length, items };
    }
    const items = opportunities(app.store, ids, v, { sinceDays: a.since_days, includeJobs: a.include_jobs })
      .filter((o: any) => owedBy === "both" || o.waitingOn === (owedBy === "me" ? "you" : "them"));
    return { kind: a.kind, owedBy, count: items.length, items };
  }));

  server.registerTool("summarize_inbox", {
    title: "Daily or weekly email digest",
    description: "One digest instead of several calls: sync status, volumes per account, important new mail, new and moving leads, who waits on whom and money-related mail; the weekly one adds new contacts, reply rate and trends. Use it for a daily or weekly briefing. To dig into one part, use triage_inbox (new mail) or track_followups (replies, promises, leads).",
    inputSchema: {
      period: z.enum(["daily", "weekly"]).describe("daily = the last 24 hours; weekly = the last 7 days, compared with the 7 before"),
      accounts: accountsArg,
    },
    annotations: RO,
  }, wrap((a: { period: "daily" | "weekly"; accounts?: string[] }) => report(app.store, scope(a.accounts), views(), a.period)));

  // ---------- notes ----------

  server.registerTool("manage_notes", {
    title: "Remember, list, correct or forget notes",
    description: [
      "OmniMail's own notes about a contact, a conversation or a topic; no email is touched.",
      "action \"list\": notes, optionally filtered by subject_type, subject_id or text they contain.",
      "action \"save\": a new note; needs subject_type, subject_id, text and kind. kind \"stated\" (written in a message) and \"inferred\" (your interpretation) must cite message refs in sources; kind \"user\" is what the user told you.",
      "action \"update\": replace the text (and optionally kind) of note id, for example after the user corrects it.",
      "action \"delete\": forget note id.",
    ].join(" "),
    inputSchema: {
      action: z.enum(["list", "save", "update", "delete"]).describe("What to do"),
      id: z.number().int().optional().describe("update, delete: the note id"),
      subject_type: z.enum(["contact", "conversation", "topic"]).optional().describe("save: what the note is about; list: filter"),
      subject_id: z.string().optional().describe("save, list: contact id (ct_...), conversation id (conv_...) or a short topic name"),
      text: z.string().min(1).max(2000).optional().describe("save, update: the note text; list: only notes containing this"),
      kind: z.enum(["stated", "inferred", "user"]).optional().describe("save (required), update (optional): where the note comes from"),
      sources: z.array(z.string()).optional().describe("save: message refs the note is based on (required for stated and inferred)"),
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  }, wrap((a: any) => {
    const need = (...keys: string[]) => {
      const missing = keys.filter((k) => a[k] === undefined || a[k] === "");
      if (missing.length) throw new Error(`action "${a.action}" needs ${missing.join(", ")}. Nothing was changed.`);
    };
    switch (a.action) {
      case "list":
        return { notes: listNotes(app.store, { subjectType: a.subject_type, subjectId: a.subject_id, text: a.text }) };
      case "save":
        need("subject_type", "subject_id", "text", "kind");
        return saveNote(app.store, scope(), { subjectType: a.subject_type, subjectId: a.subject_id, text: a.text, kind: a.kind, sources: a.sources });
      case "update":
        need("id", "text");
        return updateNote(app.store, a.id, a.text, a.kind);
      case "delete":
        need("id");
        return deleteNote(app.store, a.id);
    }
    throw new Error(`Unknown action ${a.action}.`);
  }));

  // ---------- drafts and sending ----------

  server.registerTool("save_draft", {
    title: "Save or edit a draft (does not send)",
    description: "Without draft_id: save a new draft in the right mailbox. For a reply, pass reply_to_ref: the draft goes to the account that received the message, threads with it and quotes it. With draft_id: edit that unsent draft's recipients, subject or body; fields you leave out stay as they are, the previous version is returned, and any confirmation code from an earlier prepare_send stops working, so the user always confirms the final text. Write the body yourself in the user's voice. Nothing is ever sent by this tool.",
    inputSchema: {
      draft_id: z.string().optional().describe("Edit this existing draft (from save_draft or list_drafts). Leave out to create a new draft."),
      body: z.string().min(1).optional().describe("Plain-text body. Required for a new draft."),
      reply_to_ref: z.string().optional().describe("New drafts only: the message ref being answered"),
      reply_all: z.boolean().optional().describe("New replies only: also address everyone on the original (default false)"),
      account: z.string().optional().describe("New drafts only: sending account (email or id). Required for a new message; for a reply it defaults to the receiving account."),
      to: z.array(recipientArg).min(1).optional().describe("Recipients. Required for a new message that is not a reply."),
      cc: z.array(recipientArg).optional().describe("Cc recipients"),
      subject: z.string().optional().describe("Subject. For a reply it defaults to Re: the original subject."),
      quote_original: z.boolean().optional().describe("New replies only: quote the original message below the body (default true)"),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  }, wrap(async (a: any) => {
    const to = a.to?.map((x: any) => ({ email: x.email, name: x.name ?? "" }));
    const cc = a.cc?.map((x: any) => ({ email: x.email, name: x.name ?? "" }));
    if (a.draft_id) {
      const fixed = ["reply_to_ref", "reply_all", "account", "quote_original"].filter((k) => a[k] !== undefined);
      if (fixed.length) throw new Error(`${fixed.join(", ")} cannot change on an existing draft. Nothing was changed.`);
      return updateDraft(app, scope(), a.draft_id, { body: a.body, subject: a.subject, to, cc });
    }
    if (!a.body) throw new Error("A new draft needs a body. Nothing was saved.");
    return createDraft(app, scope(), {
      body: a.body, replyToRef: a.reply_to_ref, replyAll: a.reply_all, account: a.account,
      to, cc, subject: a.subject, quoteOriginal: a.quote_original,
    });
  }));

  server.registerTool("list_drafts", {
    title: "List saved drafts",
    description: "Drafts saved through OmniMail (save_draft), newest first, with recipients, subject, body, the message they reply to, and whether a send code is pending. Drafts written directly in a mail app are not listed.",
    inputSchema: {
      accounts: accountsArg,
      status: z.enum(["draft", "sent", "all"]).optional().describe("draft = not sent yet (default), sent, or all"),
      limit: z.number().int().min(1).max(200).optional().describe("Maximum drafts (default 50)"),
    },
    annotations: RO,
  }, wrap((a: { accounts?: string[]; status?: "draft" | "sent" | "all"; limit?: number }) => listDrafts(app, scope(a.accounts), { status: a.status, limit: a.limit })));

  server.registerTool("delete_draft", {
    title: "Discard an unsent draft",
    description: "Discard an unsent draft from the mailbox's Drafts. Requires confirm: true, only after the user said to discard it. Gmail discards drafts permanently, so the full content is returned in deletedContent and can be saved again with save_draft. Sent messages are never touched.",
    inputSchema: {
      draft_id: z.string().describe("The draft to discard (from save_draft or list_drafts)"),
      confirm: z.literal(true).describe("Must be true: the user said to discard this draft."),
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
  }, wrap(async (a: { draft_id: string; confirm: true }) => deleteDraft(app, scope(), a.draft_id, a.confirm)));

  server.registerTool("prepare_send", {
    title: "Prepare to send a draft",
    description: "Step 1 of 2 for sending. Returns the full message and a 6-digit confirmation code for that exact text, valid 10 minutes. Fails if sending is turned off for this OmniMail install (it is off by default). Show everything to the user and wait for their explicit go-ahead before send_draft.",
    inputSchema: { draft_id: z.string().describe("The draft to send (from save_draft or list_drafts)") },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  }, wrap((a: { draft_id: string }) => prepareSend(app, scope(), a.draft_id)));

  server.registerTool("send_draft", {
    title: "Send a draft (needs the user's go-ahead)",
    description: "Step 2 of 2. Sends the draft. Requires confirm: true and the code from prepare_send. Only call after the user has seen the full message and recipients and said to send it. Editing the draft after prepare_send voids the code.",
    inputSchema: {
      draft_id: z.string().describe("The draft prepared with prepare_send"),
      confirm: z.literal(true).describe("Must be true: the user said to send this exact message."),
      confirmation_code: z.string().describe("The 6-digit code returned by prepare_send"),
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  }, wrap(async (a: { draft_id: string; confirm: true; confirmation_code: string }) => sendDraft(app, scope(), a.draft_id, a.confirm, a.confirmation_code)));

  // ---------- mailbox changes ----------

  const refsArg = z.array(z.string()).min(1).max(MAX_BATCH).describe(`Message refs ("acc_x:id") from search_emails, triage_inbox or read_email. At most ${MAX_BATCH}.`);

  server.registerTool("organize_emails", {
    title: "Archive, restore, move, label or mark messages; create folders",
    description: [
      "Reversible mailbox changes, like a mail app's buttons. Every result says how to undo it.",
      "action \"archive\": out of the inbox, not deleted (Gmail removes the Inbox label; IMAP moves to Archive).",
      "\"restore\": back to the inbox, also from Trash (pass the restoreRef or newRef returned earlier).",
      "\"move\": file into folder (IMAP folder or Gmail label), out of the inbox; on IMAP the message gets a newRef.",
      "\"label\": Gmail only, add and/or remove labels; the messages stay where they are.",
      "\"mark_read\" / \"mark_unread\": read status, shown the same in the user's mail apps.",
      "\"create_folder\": make an empty folder (IMAP) or label (Gmail) named folder in the given accounts, without moving mail; takes no refs, and an existing one is reported, not made twice.",
      "A folder or label that does not exist is refused by move and label unless create_missing is true. Folder names come from check_accounts with include_folders. To delete, use trash_emails. OmniMail never deletes folders.",
    ].join(" "),
    inputSchema: {
      refs: refsArg.optional().describe(`Message refs ("acc_x:id") from search_emails, triage_inbox or read_email. At most ${MAX_BATCH}. Needed by every action except create_folder.`),
      action: z.enum(["archive", "restore", "move", "label", "mark_read", "mark_unread", "create_folder"]).describe("The change to make"),
      folder: z.string().min(1).max(MAX_FOLDER_NAME).optional().describe("move: folder or label to file into. create_folder: name of the folder or label to create (use / for a subfolder on most IMAP servers)."),
      add: z.array(z.string().min(1)).max(10).optional().describe("label only: label names to add"),
      remove: z.array(z.string().min(1)).max(10).optional().describe("label only: label names to remove"),
      create_missing: z.boolean().optional().describe("move, label: create the folder or label if it does not exist yet (default false)"),
      accounts: z.array(z.string()).optional().describe("create_folder only: the accounts (email or id) to create it in. May be left out when only one account is enabled."),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  }, wrap(async (a: { refs?: string[]; action: string; folder?: string; add?: string[]; remove?: string[]; create_missing?: boolean; accounts?: string[] }) => {
    if (a.accounts !== undefined && a.action !== "create_folder") throw new Error("accounts is only used with action create_folder; message refs already name their account. Nothing was changed.");
    if (a.action === "create_folder") {
      if (a.refs?.length) throw new Error("create_folder takes no refs: it makes an empty folder. To file messages, call action move with create_missing: true. Nothing was changed.");
      if (a.create_missing || a.add?.length || a.remove?.length) throw new Error("create_folder takes only folder and accounts. Nothing was changed.");
      if (!a.folder) throw new Error("action create_folder needs folder. Nothing was changed.");
      const enabled = scope();
      if (!a.accounts?.length && enabled.length > 1) throw new Error("Several accounts are enabled: say which ones get the folder with accounts. Nothing was changed.");
      return createFolder(app, a.accounts?.length ? scope(a.accounts) : enabled, a.folder);
    }
    if (!a.refs?.length) throw new Error(`action ${a.action} needs refs. Nothing was changed.`);
    if (a.folder !== undefined && a.action !== "move") throw new Error("folder is only used with action move or create_folder. Nothing was changed.");
    if ((a.add?.length || a.remove?.length) && a.action !== "label") throw new Error("add and remove are only used with action label. Nothing was changed.");
    if (a.create_missing && a.action !== "move" && a.action !== "label") throw new Error("create_missing is only used with action move or label. Nothing was changed.");
    let action: MailboxAction;
    switch (a.action) {
      case "archive": action = { kind: "archive" }; break;
      case "restore": action = { kind: "restore" }; break;
      case "mark_read": action = { kind: "read", read: true }; break;
      case "mark_unread": action = { kind: "read", read: false }; break;
      case "move":
        if (!a.folder) throw new Error("action move needs folder. Nothing was changed.");
        action = { kind: "move", folder: a.folder, createMissing: a.create_missing };
        break;
      case "label":
        if (!a.add?.length && !a.remove?.length) throw new Error("action label needs add, remove or both. Nothing was changed.");
        action = { kind: "label", add: a.add ?? [], remove: a.remove ?? [], createMissing: a.create_missing };
        break;
      default: throw new Error(`Unknown action ${a.action}. Nothing was changed.`);
    }
    return applyMailboxAction(app, scope(), a.refs, action);
  }));

  server.registerTool("trash_emails", {
    title: "Move messages to Trash (recoverable)",
    description: "Delete messages the recoverable way: move them to the provider's Trash. Nothing is deleted permanently (Gmail empties Trash after 30 days; to empty it sooner, use prepare_empty_trash then empty_trash). Trashed mail leaves OmniMail's search. Show the user the subject, sender and account of each message and get their go-ahead first, then call with confirm: true. Each result has a restoreRef; organize_emails with action restore brings it back.",
    inputSchema: { refs: refsArg, confirm: z.literal(true).describe("Must be true: the user has seen the list and said to delete these.") },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
  }, wrap(async (a: { refs: string[]; confirm: true }) => {
    if (a.confirm !== true) throw new Error("confirm must be true. Nothing was deleted.");
    return applyMailboxAction(app, scope(), a.refs, { kind: "trash" });
  }));

  server.registerTool("prepare_empty_trash", {
    title: "List Trash before emptying it (step 1 of 2)",
    description: `Step 1 of 2 to empty Trash. Lists the newest messages (at most ${MAX_BATCH} per account) in each account's Trash and returns a confirmation code bound to exactly those messages, valid ${EMPTY_TRASH_CODE_MINUTES} minutes. Deletes nothing. Show the user every account and message it lists, say that this cannot be undone, and only after they explicitly say to delete them for good, call empty_trash with the code. Gmail accounts need full mailbox access first (the user runs omnimail account reconnect <email> --allow-empty-trash on their computer).`,
    inputSchema: { accounts: z.array(z.string()).optional().describe("The accounts (email or id) whose Trash to empty. May be left out when only one account is enabled.") },
    annotations: { readOnlyHint: true, openWorldHint: true },
  }, wrap(async (a: { accounts?: string[] }) => {
    const enabled = scope();
    if (!a.accounts?.length && enabled.length > 1) throw new Error("Several accounts are enabled: say whose Trash to empty with accounts. Nothing was deleted.");
    return prepareEmptyTrash(app, a.accounts?.length ? scope(a.accounts) : enabled);
  }));

  server.registerTool("empty_trash", {
    title: "Permanently delete the listed Trash (step 2 of 2)",
    description: "Step 2 of 2. Permanently deletes exactly the messages that prepare_empty_trash listed under this code; mail trashed after that list is not touched. This cannot be undone. Call it only after the user has seen the list and explicitly said to delete those messages for good. The code works once.",
    inputSchema: {
      confirmation_code: z.string().min(6).max(12).describe("The code from prepare_empty_trash"),
      confirm: z.literal(true).describe("Must be true: the user has seen the list and said to delete these permanently."),
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  }, wrap(async (a: { confirmation_code: string; confirm: true }) => emptyTrash(app, scope(), a.confirm, a.confirmation_code)));

  return server;
}
