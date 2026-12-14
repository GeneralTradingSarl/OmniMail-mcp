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
import { applyMailboxAction, listFolders, MAX_BATCH } from "../mailbox.js";
import { syncAll } from "../sync.js";
import { safeError } from "../sync.js";

export const SERVER_INSTRUCTIONS = `OmniMail gives you one view over all of the user's connected mailboxes.
- Every message has a ref like "acc_x:id". Cite refs (and the account they belong to) when you state facts from mail, so the user can check them.
- Fields under "inferred" (category, priority, waiting-on status, opportunity, probable identity) are OmniMail's rule-based guesses. Say so when you rely on them, and read the message when it matters.
- Identity: "confirmed" means same address or confirmed by the user. "probable" is a guess with evidence. Never present a probable match as the same person.
- Never invent mail content, dates, senders or commitments. If a search finds nothing, say what you searched and in which accounts.
- create_draft only saves a draft. Sending needs prepare_send, the user's explicit go-ahead on the full message and recipients, then send_draft with the code. update_draft voids any earlier code.
- Mailbox changes (archive_emails, trash_emails, restore_emails, set_read_status, label_emails, move_emails, delete_draft) change the user's real mailbox. Do them only when the user asked. Before trashing, or before changing more than a few messages, show the user which ones (subject, sender, account) and get their go-ahead. trash_emails moves mail to the provider's Trash, which is recoverable; there is no permanent delete. Every result says how to undo it.
- Which "what needs attention" tool: triage_inbox = new messages one by one; waiting_on_me = threads where you owe a reply; waiting_on_them = threads where you are owed a reply; find_commitments = promises quoted from mail; find_opportunities = leads and deals; intelligence_report = one digest that combines them.
- Memory notes: kind "stated" (written in a message) and "inferred" (your interpretation) must cite message refs; kind "user" is what the user told you.`;

const accountsArg = z.array(z.string()).optional().describe("Limit to these accounts (email or id). Default: all enabled accounts.");

type Json = Record<string, unknown> | unknown[];

export function buildServer(app: App): McpServer {
  const server = new McpServer({ name: "omnimail", version: "0.2.0" }, { instructions: SERVER_INSTRUCTIONS });

  const ok = (data: Json) => ({ content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] });
  const fail = (e: unknown) => ({ isError: true, content: [{ type: "text" as const, text: JSON.stringify({ error: safeError(e) }) }] });
  const wrap = <A>(fn: (a: A) => Promise<Json> | Json) => async (a: A) => {
    try { return ok(await fn(a)); } catch (e) { return fail(e); }
  };
  const scope = (accounts?: string[]) => app.accounts.resolveEnabled(accounts);
  const views = () => app.accountViews();
  const RO = { readOnlyHint: true, openWorldHint: false } as const;

  server.registerTool("list_accounts", {
    title: "List connected mailboxes",
    description: "Connected email accounts with provider, enabled state, message counts, last sync time and any sync error. Credentials are never returned.",
    inputSchema: {},
    annotations: RO,
  }, wrap(() => app.accounts.list().map((a) => {
    const c = app.store.get("SELECT COUNT(*) AS n, MIN(date) AS oldest, MAX(date) AS newest FROM messages WHERE account_id = ?", a.id);
    return {
      id: a.id, email: a.email, provider: a.provider, enabled: a.enabled, aliases: a.aliases,
      messagesIndexed: c?.n ?? 0, oldestIndexed: c?.oldest ?? null, newestIndexed: c?.newest ?? null,
      lastSync: a.lastSyncAt ?? null, syncStatus: a.lastSyncStatus ?? "never", syncError: a.lastError ?? undefined,
    };
  })));

  server.registerTool("sync_accounts", {
    title: "Sync mailboxes now",
    description: "Fetch new mail from the providers into the local index. Runs automatically in the background too; call this when the user wants the very latest.",
    inputSchema: { accounts: accountsArg },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  }, wrap(async (a: { accounts?: string[] }) => ({ results: await syncAll(app, scope(a.accounts)) })));

  server.registerTool("search_emails", {
    title: "Search all mailboxes",
    description: "Full-text and filtered search across every connected account at once. Turn the user's question into keywords (several wordings with match 'any' when unsure) plus filters. Copies of one message received in several accounts are merged, with 'alsoIn'. Each result has a source ref.",
    inputSchema: {
      query: z.string().optional().describe("Keywords. Matches subject, body, names/addresses and attachment names. Accents ignored."),
      match: z.enum(["all", "any"]).optional().describe("all = every keyword (default); any = at least one"),
      accounts: accountsArg,
      from: z.string().optional().describe("Sender address or part of a name"),
      to: z.string().optional().describe("Recipient address or part of one"),
      after: z.string().optional().describe("ISO date, inclusive"),
      before: z.string().optional().describe("ISO date, exclusive"),
      category: z.enum(CATEGORIES).optional().describe("Inferred category filter"),
      priority: z.enum(PRIORITIES).optional(),
      direction: z.enum(["in", "out"]).optional().describe("in = received, out = sent by the user"),
      has_attachment: z.boolean().optional(),
      limit: z.number().int().min(1).max(100).optional(),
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

  server.registerTool("get_email", {
    title: "Read one email",
    description: "Full message by ref: headers, body, attachments list, the accounts holding copies, and OmniMail's inferred labels with their reasons.",
    inputSchema: { ref: z.string(), max_chars: z.number().int().min(500).max(100000).optional() },
    annotations: RO,
  }, wrap((a: { ref: string; max_chars?: number }) => getMessage(app.store, scope(), views(), a.ref, a.max_chars)));

  server.registerTool("get_conversation", {
    title: "Read a whole conversation",
    description: "All messages of a conversation in date order, across accounts (a thread that reached two of the user's mailboxes is one conversation). Quoted history is removed from each message. Also returns who it is waiting on and any memory notes.",
    inputSchema: { conversation: z.string().describe("A conversation id (conv_...) or any message ref in it"), max_chars_per_message: z.number().int().min(200).max(20000).optional() },
    annotations: RO,
  }, wrap((a: { conversation: string; max_chars_per_message?: number }) => getConversation(app.store, scope(), views(), a.conversation, a.max_chars_per_message)));

  server.registerTool("get_attachment", {
    title: "Open an attachment",
    description: "Download an attachment from its provider. Text formats come back as text; images and PDFs up to 5 MB come back as content Claude can read; other files are saved to the user's computer and the path is returned.",
    inputSchema: { attachment_id: z.number().int() },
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

  server.registerTool("lookup_contact", {
    title: "Who is this person to me?",
    description: "Find a person by name or address. Returns every address known for them, which of the user's accounts they wrote to or got mail from, message counts, first and last contact, recent conversations, confirmed identities, probable matches (with evidence, not merged) and memory notes.",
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

  server.registerTool("decide_identity_link", {
    title: "Confirm or reject that two contacts are one person",
    description: "Record the user's decision on a probable match. Only call this when the user has said so. Confirmed contacts are then treated as one person in lookups.",
    inputSchema: { contact_a: z.string(), contact_b: z.string(), decision: z.enum(["confirmed", "rejected"]) },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, wrap((a: { contact_a: string; contact_b: string; decision: "confirmed" | "rejected" }) => {
    decideLink(app.store, a.contact_a, a.contact_b, a.decision);
    return { ok: true, ...a };
  }));

  server.registerTool("waiting_on_me", {
    title: "Who is waiting for my reply?",
    description: "Replies the user owes. Conversation-level: threads where the last message came from a real person (not a newsletter or robot), asks something or concerns business, a job or money, and the user has not answered. Sorted by inferred importance. Use it for \"who is waiting for me?\". For replies the user is owed, use waiting_on_them; for every new message, use triage_inbox.",
    inputSchema: { accounts: accountsArg, min_hours: z.number().min(0).optional(), since_days: z.number().min(1).max(365).optional() },
    annotations: RO,
  }, wrap((a: any) => ({ items: awaitingMyReply(app.store, scope(a.accounts), views(), { minHours: a.min_hours, sinceDays: a.since_days }) })));

  server.registerTool("waiting_on_them", {
    title: "Who has not answered me?",
    description: "Replies the user is owed. Conversation-level: threads where the user wrote last (a question, a proposal, a quote, an invoice) and got no answer after min_days (default 3). Use it to plan follow-ups. For replies the user owes, use waiting_on_me.",
    inputSchema: { accounts: accountsArg, min_days: z.number().min(0).optional(), since_days: z.number().min(1).max(365).optional() },
    annotations: RO,
  }, wrap((a: any) => ({ items: awaitingTheirReply(app.store, scope(a.accounts), views(), { minDays: a.min_days, sinceDays: a.since_days }) })));

  server.registerTool("find_commitments", {
    title: "Promises made in mail",
    description: "Promises, quoted sentence by sentence: what the user promised (\"I will send...\") or what someone promised the user (\"I will pay...\"). Each quote is verbatim from the cited message; whether it is still open is inferred. Unlike waiting_on_me and waiting_on_them, it reads inside messages for deadlines and deliverables, not at who wrote last.",
    inputSchema: { who: z.enum(["you", "them", "both"]).optional(), accounts: accountsArg, since_days: z.number().min(1).max(365).optional() },
    annotations: RO,
  }, wrap((a: any) => ({ items: commitments(app.store, scope(a.accounts), views(), { who: a.who, sinceDays: a.since_days }) })));

  server.registerTool("find_opportunities", {
    title: "Business opportunities",
    description: "Leads and deals only: conversations that look like quotes, pricing questions, work requests or partnerships (and job offers if include_jobs). Each comes with the contact, account(s), dates, who it is waiting on, why it was flagged, a suggested next step and sources. Use it for sales and business follow-up; for all unanswered mail, use waiting_on_me.",
    inputSchema: { accounts: accountsArg, since_days: z.number().min(1).max(365).optional(), include_jobs: z.boolean().optional(), only_unanswered: z.boolean().optional() },
    annotations: RO,
  }, wrap((a: any) => ({ items: opportunities(app.store, scope(a.accounts), views(), { sinceDays: a.since_days, includeJobs: a.include_jobs, onlyUnanswered: a.only_unanswered }) })));

  server.registerTool("triage_inbox", {
    title: "Triage recent mail",
    description: "New mail, message by message: everything received in the last since_hours (default 24) across accounts, with inferred category and priority (critical, important, follow_up, informational, low) and the reasons for each, most important first. Use it for \"what came in?\". It does not look at who owes a reply (waiting_on_me) and does not summarize (intelligence_report).",
    inputSchema: { accounts: accountsArg, since_hours: z.number().min(1).max(24 * 30).optional(), min_priority: z.enum(PRIORITIES).optional(), limit: z.number().int().min(1).max(200).optional() },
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

  server.registerTool("intelligence_report", {
    title: "Daily or weekly email report",
    description: "One digest instead of several calls: sync status, volumes per account, what needs attention, new and moving opportunities, who waits on whom and money-related mail; the weekly one adds new contacts, follow-up rate and trends. Use it for a daily or weekly briefing; use the single-purpose tools (triage_inbox, waiting_on_me, waiting_on_them, find_opportunities) to dig into one part.",
    inputSchema: { kind: z.enum(["daily", "weekly"]), accounts: accountsArg },
    annotations: RO,
  }, wrap((a: { kind: "daily" | "weekly"; accounts?: string[] }) => report(app.store, scope(a.accounts), views(), a.kind)));

  server.registerTool("memory_save", {
    title: "Remember something",
    description: "Save a short note about a contact, a conversation or a topic. kind 'stated' = written in a message, 'inferred' = your interpretation; both must cite message refs. kind 'user' = the user told you.",
    inputSchema: {
      subject_type: z.enum(["contact", "conversation", "topic"]),
      subject_id: z.string().describe("contact id (ct_...), conversation id (conv_...), or a short topic name"),
      text: z.string().min(1).max(2000),
      kind: z.enum(["stated", "inferred", "user"]),
      sources: z.array(z.string()).optional().describe("Message refs the note is based on"),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  }, wrap((a: any) => saveNote(app.store, scope(), { subjectType: a.subject_type, subjectId: a.subject_id, text: a.text, kind: a.kind, sources: a.sources })));

  server.registerTool("memory_list", {
    title: "Show remembered notes",
    description: "List memory notes, optionally for one contact, conversation or topic, or containing some text. Each shows its kind and sources.",
    inputSchema: { subject_type: z.enum(["contact", "conversation", "topic"]).optional(), subject_id: z.string().optional(), text: z.string().optional() },
    annotations: RO,
  }, wrap((a: any) => ({ notes: listNotes(app.store, { subjectType: a.subject_type, subjectId: a.subject_id, text: a.text }) })));

  server.registerTool("memory_update", {
    title: "Correct a note",
    description: "Replace the text of a memory note (for example after the user corrects it).",
    inputSchema: { id: z.number().int(), text: z.string().min(1).max(2000), kind: z.enum(["stated", "inferred", "user"]).optional() },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  }, wrap((a: any) => updateNote(app.store, a.id, a.text, a.kind)));

  server.registerTool("memory_delete", {
    title: "Forget a note",
    description: "Delete one memory note. Only OmniMail's own note is removed; no email is touched.",
    inputSchema: { id: z.number().int() },
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
  }, wrap((a: { id: number }) => deleteNote(app.store, a.id)));

  server.registerTool("create_draft", {
    title: "Save a draft (does not send)",
    description: "Save a draft in the right mailbox. For a reply, pass reply_to_ref: the draft goes to the account that received the message, threads with it, and quotes it. Write the body yourself in the user's voice. Nothing is sent.",
    inputSchema: {
      body: z.string().min(1),
      reply_to_ref: z.string().optional(),
      reply_all: z.boolean().optional(),
      account: z.string().optional().describe("Sending account (email or id). Required for a new message; for a reply it defaults to the receiving account."),
      to: z.array(z.object({ email: z.string().email(), name: z.string().optional() })).optional(),
      cc: z.array(z.object({ email: z.string().email(), name: z.string().optional() })).optional(),
      subject: z.string().optional(),
      quote_original: z.boolean().optional(),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
  }, wrap(async (a: any) => createDraft(app, scope(), {
    body: a.body, replyToRef: a.reply_to_ref, replyAll: a.reply_all, account: a.account,
    to: a.to?.map((x: any) => ({ email: x.email, name: x.name ?? "" })), cc: a.cc?.map((x: any) => ({ email: x.email, name: x.name ?? "" })),
    subject: a.subject, quoteOriginal: a.quote_original,
  })));

  server.registerTool("prepare_send", {
    title: "Prepare to send a draft",
    description: "Step 1 of 2 for sending. Returns the full message and a confirmation code. Fails if sending is turned off for this OmniMail install. Show everything to the user and wait for their explicit go-ahead.",
    inputSchema: { draft_id: z.string() },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  }, wrap((a: { draft_id: string }) => prepareSend(app, scope(), a.draft_id)));

  server.registerTool("send_draft", {
    title: "Send a draft (needs the user's go-ahead)",
    description: "Step 2 of 2. Sends the draft. Requires confirm: true and the code from prepare_send. Only call after the user has seen the full message and recipients and said to send it.",
    inputSchema: { draft_id: z.string(), confirm: z.literal(true), confirmation_code: z.string() },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  }, wrap(async (a: { draft_id: string; confirm: true; confirmation_code: string }) => sendDraft(app, scope(), a.draft_id, a.confirm, a.confirmation_code)));

  // ---------- mailbox management ----------

  const refsArg = z.array(z.string()).min(1).max(MAX_BATCH).describe(`Message refs ("acc_x:id") from search_emails, triage_inbox or get_email. At most ${MAX_BATCH}.`);
  const CHANGE = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true } as const;

  server.registerTool("archive_emails", {
    title: "Archive messages",
    description: "Take messages out of the inbox without deleting them. Gmail removes the Inbox label (the mail stays in All Mail and in OmniMail's search); IMAP mailboxes move it to the Archive folder. Reversible with restore_emails. Use when the user asks to archive or clear their inbox.",
    inputSchema: { refs: refsArg },
    annotations: CHANGE,
  }, wrap(async (a: { refs: string[] }) => applyMailboxAction(app, scope(), a.refs, { kind: "archive" })));

  server.registerTool("trash_emails", {
    title: "Move messages to Trash (recoverable)",
    description: "Delete messages the recoverable way: move them to the provider's Trash. Nothing is deleted permanently (Gmail empties Trash after 30 days; there is no tool to empty it). Trashed mail leaves OmniMail's search. Show the user the subject, sender and account of each message and get their go-ahead first, then call with confirm: true. Each result has a restoreRef for restore_emails.",
    inputSchema: { refs: refsArg, confirm: z.literal(true).describe("Must be true: the user has seen the list and said to delete these.") },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
  }, wrap(async (a: { refs: string[]; confirm: true }) => {
    if (a.confirm !== true) throw new Error("confirm must be true. Nothing was deleted.");
    return applyMailboxAction(app, scope(), a.refs, { kind: "trash" });
  }));

  server.registerTool("restore_emails", {
    title: "Put messages back in the inbox",
    description: "Undo archive, move or Trash: bring messages back to the inbox. Pass the refs from search results, or the restoreRef / newRef returned by trash_emails, archive_emails or move_emails. Restored mail is indexed again.",
    inputSchema: { refs: refsArg },
    annotations: CHANGE,
  }, wrap(async (a: { refs: string[] }) => applyMailboxAction(app, scope(), a.refs, { kind: "restore" })));

  server.registerTool("set_read_status", {
    title: "Mark messages read or unread",
    description: "Mark messages as read (read: true) or unread (read: false) in the mailbox itself, so the user's mail apps show the same state. Reversible.",
    inputSchema: { refs: refsArg, read: z.boolean().describe("true = mark as read, false = mark as unread") },
    annotations: CHANGE,
  }, wrap(async (a: { refs: string[]; read: boolean }) => applyMailboxAction(app, scope(), a.refs, { kind: "read", read: a.read })));

  server.registerTool("label_emails", {
    title: "Add or remove Gmail labels",
    description: "Gmail only: add and/or remove labels by name (see list_folders), for example add [\"Clients\"] or add [\"STARRED\"]. The messages stay where they are. A label that does not exist is refused unless create_missing is true. Trash, Spam, Sent and Draft cannot be set here. For IMAP mailboxes use move_emails. Reversible.",
    inputSchema: {
      refs: refsArg,
      add: z.array(z.string().min(1)).max(10).optional().describe("Label names to add"),
      remove: z.array(z.string().min(1)).max(10).optional().describe("Label names to remove"),
      create_missing: z.boolean().optional().describe("Create labels in add that do not exist yet (default false)"),
    },
    annotations: CHANGE,
  }, wrap(async (a: { refs: string[]; add?: string[]; remove?: string[]; create_missing?: boolean }) => {
    if (!a.add?.length && !a.remove?.length) throw new Error("Give add, remove or both. Nothing was changed.");
    return applyMailboxAction(app, scope(), a.refs, { kind: "label", add: a.add ?? [], remove: a.remove ?? [], createMissing: a.create_missing });
  }));

  server.registerTool("move_emails", {
    title: "Move messages to a folder",
    description: "File messages into an existing folder (IMAP) or label (Gmail), taking them out of the inbox, like a mail app's \"Move to\". Call list_folders for the exact names. On IMAP the message gets a new ref (newRef). Reversible with restore_emails.",
    inputSchema: { refs: refsArg, folder: z.string().min(1).describe("Folder or label name from list_folders") },
    annotations: CHANGE,
  }, wrap(async (a: { refs: string[]; folder: string }) => applyMailboxAction(app, scope(), a.refs, { kind: "move", folder: a.folder })));

  server.registerTool("list_folders", {
    title: "List folders and labels",
    description: "Folders (IMAP) or labels (Gmail) of each account, with their role (inbox, sent, drafts, trash, archive, junk) and whether they are system or user-made. Use it before move_emails or label_emails.",
    inputSchema: { accounts: accountsArg },
    annotations: { readOnlyHint: true, openWorldHint: true },
  }, wrap(async (a: { accounts?: string[] }) => listFolders(app, scope(a.accounts))));

  server.registerTool("list_drafts", {
    title: "List saved drafts",
    description: "Drafts saved through OmniMail (create_draft), newest first, with recipients, subject, body, the message they reply to, and whether a send code is pending. status: draft (default, not sent yet), sent, or all. Drafts written directly in a mail app are not listed.",
    inputSchema: { accounts: accountsArg, status: z.enum(["draft", "sent", "all"]).optional(), limit: z.number().int().min(1).max(200).optional() },
    annotations: RO,
  }, wrap((a: { accounts?: string[]; status?: "draft" | "sent" | "all"; limit?: number }) => listDrafts(app, scope(a.accounts), { status: a.status, limit: a.limit })));

  server.registerTool("update_draft", {
    title: "Edit a saved draft (does not send)",
    description: "Change an unsent draft's recipients, subject or body; fields you leave out stay as they are. The draft keeps its threading. Nothing is sent, and any confirmation code from an earlier prepare_send stops working, so the user always confirms the final text. The previous version is returned.",
    inputSchema: {
      draft_id: z.string(),
      body: z.string().min(1).optional(),
      subject: z.string().optional(),
      to: z.array(z.object({ email: z.string().email(), name: z.string().optional() })).min(1).optional(),
      cc: z.array(z.object({ email: z.string().email(), name: z.string().optional() })).optional(),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  }, wrap(async (a: any) => updateDraft(app, scope(), a.draft_id, {
    body: a.body, subject: a.subject,
    to: a.to?.map((x: any) => ({ email: x.email, name: x.name ?? "" })), cc: a.cc?.map((x: any) => ({ email: x.email, name: x.name ?? "" })),
  })));

  server.registerTool("delete_draft", {
    title: "Discard an unsent draft",
    description: "Discard an unsent draft from the mailbox's Drafts. Requires confirm: true, only after the user said to discard it. Gmail discards drafts permanently, so the full content is returned in deletedContent and can be saved again with create_draft. Sent messages are never touched.",
    inputSchema: { draft_id: z.string(), confirm: z.literal(true).describe("Must be true: the user said to discard this draft.") },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
  }, wrap(async (a: { draft_id: string; confirm: true }) => deleteDraft(app, scope(), a.draft_id, a.confirm)));

  return server;
}
