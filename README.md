# OmniMail: multi-account email MCP server for Claude (Gmail, IMAP, inbox triage)

[![CI](https://github.com/GeneralTradingSarl/omnimail-mcp/actions/workflows/ci.yml/badge.svg)](https://github.com/GeneralTradingSarl/omnimail-mcp/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/omnimail-mcp?color=cb3837&logo=npm)](https://www.npmjs.com/package/omnimail-mcp)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
![Node 22.13+](https://img.shields.io/badge/node-%3E%3D22.13-339933)
![MCP](https://img.shields.io/badge/Model%20Context%20Protocol-server-6E56CF)
[![Glama MCP server score](https://glama.ai/mcp/servers/GeneralTradingSarl/OmniMail-mcp/badges/score.svg)](https://glama.ai/mcp/servers/GeneralTradingSarl/OmniMail-mcp)
[![OmniMail MCP server](https://mcprush.com/badge/omnimail-mcp/card.svg)](https://mcprush.com/to/omnimail-mcp?ref=badge)

**OmniMail is an open source Model Context Protocol (MCP) server that gives Claude, Claude Desktop, Claude Code and other MCP clients one secure, local-first inbox across all your email accounts.** Connect several Gmail, Google Workspace, Yahoo, iCloud, Zoho or any IMAP accounts, then ask your AI assistant to search every inbox at once, find what is waiting on you, track follow-ups and commitments, spot client opportunities and write reply drafts in the right account.

It cannot send email unless you switch sending on yourself, and even then each message needs a one-time code and an explicit confirm. It can tidy your mailboxes when you ask (archive, move, label, mark read, move to Trash), and every one of those changes can be undone. The one permanent action, emptying Trash, takes two steps: Claude lists what is in Trash, and deletes exactly those messages only with a one-time code after you say yes. There is no forward tool.

Built by [Ismaël Ladjohounlou](#author), full-stack engineer.

**Status:** 0.3.0. Gmail / Google Workspace and any IMAP mailbox are supported. Outlook / Microsoft 365 through Microsoft Graph is next on the roadmap.

**Would you rather not install anything?** A hosted version is being considered. [Join the waitlist](https://omnimail-waitlist.vercel.app) to say you want it.

![An MCP client asks OmniMail what needs attention across three demo inboxes; triage_inbox returns six messages sorted by priority, from a critical client request to a low-priority phishing email](docs/images/demo-triage.png)

<sub>Real output of `triage_inbox` on the built-in demo mailboxes (`npx -y omnimail-mcp serve --demo`). All names and addresses are invented. More in [See it in action](#see-it-in-action).</sub>

## Features

- **Multi-account email in one place:** any number of Gmail and IMAP accounts, each with isolated, encrypted credentials.
- **Unified search across inboxes:** full-text search (SQLite FTS5, accent aware, English and French) with filters for account, sender, dates, category, priority and attachments. Every result cites its source message.
- **Inbox triage and follow-up tracking:** 12 categories, 5 priority levels, replies you owe and replies you are owed, commitments quoted word for word, leads with a next step, and daily or weekly email digests.
- **Contact identity across addresses:** confirmed links only for the same address or your own decision; probable matches are shown with evidence and never merged on their own.
- **Safe AI email drafts:** drafts are saved in the right mailbox and threaded with the original. Sending is off by default and gated three ways.
- **Privacy first:** runs on your own computer, uses your own Google OAuth client, AES-256-GCM encrypted vault, no credentials ever returned to the AI.
- **Mailbox management you can undo:** archive, move to Trash and restore, mark read or unread, Gmail labels, move between folders, and list, edit or delete OmniMail's drafts. Emptying Trash is the only permanent delete, and it needs a one-time code.
- **21 focused MCP tools** (consolidated from 31 in 0.3.0, with no feature lost), a stdio transport for Claude Desktop and Claude Code, and a local HTTP transport with a bearer token.

## Example prompts

Once OmniMail is connected, ask your assistant things like:

- "What emails are waiting on my reply across all my accounts, most urgent first?"
- "Find every message about the GPU server quote, in any mailbox."
- "Who have I been waiting on for more than five days?"
- "List the client opportunities from this week and suggest the next step for each."
- "Draft a reply to Marc from the account he wrote to."
- "Give me my weekly email report."
- "Archive the newsletters I read this week, and mark the rest as read."

## See it in action

These are real tool calls against the built-in demo, which runs three invented mailboxes (`dev@`, `bots@` and `perso@omni-demo.example`) with no real account. Each picture is the tool's actual JSON response, laid out for reading. The pictures were taken with 0.2.0, so two of them show the old tool names; the responses are the same in 0.3.0.

**Who is waiting on my reply?** `track_followups` with `kind: "replies", owed_by: "me"` (pictured under its 0.2.0 name, `waiting_on_me`) lists the conversations you owe a reply in every account, with how long each has waited and the source message it is based on.

![track_followups (named waiting_on_me in 0.2.0) returns six conversations across three demo accounts, each with an inferred priority, the days it has waited and its source message ref](docs/images/demo-waiting-on-me.png)

**Search every inbox at once, and see who is who.** `search_emails` covers all accounts in one query. `lookup_contact` finds two addresses for the same name and shows them as a probable match with its evidence, without merging them.

![search_emails finds two messages about a quote in two different demo accounts; lookup_contact shows two Kofi Mensah addresses as a probable match, not merged](docs/images/demo-search.png)

**Tidy the inbox safely.** `organize_emails` with `action: "archive"` (pictured under its 0.2.0 name, `archive_emails`) takes a newsletter out of the inbox and says how to undo it. `trash_emails` refuses to run without `confirm: true`, and when confirmed it moves the message to the provider's Trash with a ref to restore it.

![organize_emails (archive_emails in 0.2.0) archives a newsletter; trash_emails is refused without confirm, then moves a phishing email to Trash with a restoreRef](docs/images/demo-mailbox-actions.png)

## How it works

OmniMail runs on your own computer. Your AI client talks to it over the Model Context Protocol, and OmniMail keeps a local, searchable copy of your mail next to an encrypted vault for your account credentials.

![OmniMail architecture: MCP clients, the OmniMail MCP server with 21 tools, the core engine, local storage and the Gmail and IMAP adapters](docs/images/architecture.svg)

A background sync pulls new mail from each account, removes duplicates, links conversations across accounts, classifies each message and indexes it for full-text search. Every answer points back to its source messages.

![How mail flows through OmniMail: fetch, parse, deduplicate, link conversations, classify, index and answer](docs/images/sync-flow.svg)

The AI can always write drafts, but it can never send on its own. Sending needs your local switch, a one-time code and an explicit confirm.

![The send gate: you switch sending on, the AI calls prepare_send for a one-time code, then send_draft with the code and confirm](docs/images/send-gate.svg)

## Why this stack

- **TypeScript on Node 22.13+**: the official MCP SDK is TypeScript first, and Node has mature IMAP, MIME and SMTP libraries (imapflow, mailparser, nodemailer).
- **Built-in `node:sqlite` with FTS5** for the local index: one file, full-text search with accent folding, no native build step and no database server.
- **No Google SDK**: the Gmail adapter calls the REST API with `fetch`, which keeps the dependency list short and easy to audit.

## What it does

| Area | In this version |
| --- | --- |
| Accounts | Any number of Gmail and IMAP accounts. Each has its own encrypted credentials, sync cursor and status. Add from the command line, or from Claude with a sign-in link you open on your own computer (Claude never sees the password). Disable and remove only from the command line. |
| Sync | Incremental (Gmail history API, IMAP UIDs per folder), background loop, one failing account never blocks the others. Duplicates are skipped; the same message received in two accounts is kept once per account and shown once in search with `alsoIn`. |
| Search | Full-text plus filters (account, sender, recipient, dates, category, priority, direction, attachments) across all accounts. Every result carries a source ref. |
| Conversations | Threads are linked across accounts through Message-ID, In-Reply-To and References. Quoted history is stripped. |
| People | Contacts with every known address. Confirmed links only for the same address or your own decision; other matches are shown as "probable" with evidence and never merged on their own. |
| Intelligence | 12 categories and 5 priority levels from transparent rules (English and French), each with its reasons, always labelled as inferred. Waiting on me, waiting on them, commitments (verbatim quotes), opportunities with next step, daily and weekly reports. |
| Memory | Notes on a contact, conversation or topic. "stated" and "inferred" notes must cite messages; you can list, correct and delete them. |
| Mailbox changes | Archive, move to Trash and restore, mark read or unread, add or remove Gmail labels, move to a folder. Only when you ask, at most 100 messages per call, every change audit-logged and undoable. See [Mailbox changes](#mailbox-changes). |
| Drafts | Saved in the right mailbox, threaded with the original. OmniMail's own drafts can be listed, edited and deleted. |
| Sending | Off by default. See [the send gate](#the-send-gate). There is no forward tool. |

## MCP tools (21)

| Group | Tool | What it does |
| --- | --- | --- |
| Accounts | `check_accounts` | Connected accounts and sync status; optionally syncs now and lists folders or labels. |
| Accounts | `prepare_add_account` | Step 1 of adding a mailbox: a one-time sign-in link on your computer and a code. Saves nothing. |
| Accounts | `add_account` | Step 2: saves the mailbox once you finished the link, with the code and `confirm: true`. |
| Read | `search_emails` | Full-text and filtered search across every account. |
| Read | `read_email` | One message, or its whole conversation across accounts. |
| Read | `get_attachment` | Opens an attachment (text, images and PDFs inline). |
| People | `lookup_contact` | Every address, account and recent conversation for a person. |
| People | `resolve_contact_match` | Records your decision on a probable match. |
| Attention | `triage_inbox` | What came in, message by message, by priority. |
| Attention | `track_followups` | What is owed: `replies`, `promises` or `leads`, by you or to you. |
| Attention | `summarize_inbox` | The daily or weekly digest. |
| Notes | `manage_notes` | Save, list, correct or forget notes, each with its source. |
| Drafts | `save_draft` | Saves a new draft, or edits one (voids any send code). |
| Drafts | `list_drafts` | OmniMail's drafts and their status. |
| Drafts | `delete_draft` | Discards an unsent draft. Needs `confirm: true`. |
| Sending | `prepare_send` | Step 1 of the send gate: full message and a one-time code. |
| Sending | `send_draft` | Step 2: sends with the code and `confirm: true`. |
| Mailbox | `organize_emails` | Archive, restore, move, label, mark read or unread, create a folder. Reversible. |
| Mailbox | `trash_emails` | Moves to the provider's Trash (recoverable). Needs `confirm: true`. |
| Mailbox | `prepare_empty_trash` | Step 1 of emptying Trash: lists the messages and returns a one-time code. Deletes nothing. |
| Mailbox | `empty_trash` | Step 2: permanently deletes exactly the listed messages, with the code and `confirm: true`. |

Mailbox-changing and sending tools are separate from reading tools, and every destructive one is annotated as such, so your MCP client can ask before each call.

### Upgrading from 0.2.0

0.3.0 merges 31 tools into 17. Nothing was removed: every 0.2.0 call has a 0.3.0 equivalent. Your assistant reads the new tool list on its own; you only need this table if you wrote prompts or scripts that name tools.

| 0.2.0 tool | 0.3.0 call |
| --- | --- |
| `list_accounts` | `check_accounts` |
| `sync_accounts` | `check_accounts` with `sync: true` |
| `list_folders` | `check_accounts` with `include_folders: true` |
| `get_email` | `read_email` |
| `get_conversation` | `read_email` with `thread: true` (or a `conv_...` id) |
| `decide_identity_link` | `resolve_contact_match` (same arguments) |
| `waiting_on_me` | `track_followups` with `kind: "replies", owed_by: "me"` (`min_hours` becomes `min_age_hours`) |
| `waiting_on_them` | `track_followups` with `kind: "replies", owed_by: "them"` (`min_days` becomes `min_age_hours`, in hours) |
| `find_commitments` | `track_followups` with `kind: "promises"` (`who: you / them / both` becomes `owed_by: me / them / both`) |
| `find_opportunities` | `track_followups` with `kind: "leads"` (`only_unanswered: true` becomes `owed_by: "me"`) |
| `intelligence_report` | `summarize_inbox` (`kind` becomes `period`) |
| `memory_save`, `memory_list`, `memory_update`, `memory_delete` | `manage_notes` with `action: save / list / update / delete` |
| `create_draft` | `save_draft` |
| `update_draft` | `save_draft` with `draft_id` |
| `archive_emails` | `organize_emails` with `action: "archive"` |
| `restore_emails` | `organize_emails` with `action: "restore"` |
| `set_read_status` | `organize_emails` with `action: "mark_read"` or `"mark_unread"` |
| `label_emails` | `organize_emails` with `action: "label"` |
| `move_emails` | `organize_emails` with `action: "move"` (now with `create_missing`) |
| `search_emails`, `get_attachment`, `lookup_contact`, `triage_inbox`, `list_drafts`, `delete_draft`, `prepare_send`, `send_draft`, `trash_emails` | unchanged |

## Quick start with npm (npx)

```bash
npx -y omnimail-mcp key              # prints a random 64-character master key
npx -y omnimail-mcp serve --demo     # three invented mailboxes, no real account needed
```

Then add it to Claude Desktop (`claude_desktop_config.json`):

```json
{
  "mcpServers": {
    "omnimail": {
      "command": "npx",
      "args": ["-y", "omnimail-mcp", "serve", "--sync-minutes", "10"],
      "env": { "OMNIMAIL_MASTER_KEY": "<your key>" }
    }
  }
}
```

or to Claude Code:

```bash
claude mcp add omnimail --env OMNIMAIL_MASTER_KEY=<your key> -- npx -y omnimail-mcp serve
```

Connect your real accounts with the same commands as below, run through npx (for example `npx -y omnimail-mcp account add-imap --email you@yahoo.com`). To work on the code, set it up from source instead.

## Try it on Glama

OmniMail is listed on [Glama](https://glama.ai/mcp/servers/GeneralTradingSarl/OmniMail-mcp). There you can browse its tools, check its quality score and test it online in the MCP Inspector before installing it.

[![GeneralTradingSarl/OmniMail-mcp MCP server](https://glama.ai/mcp/servers/GeneralTradingSarl/OmniMail-mcp/badges/card.svg)](https://glama.ai/mcp/servers/GeneralTradingSarl/OmniMail-mcp)

## Setup

```bash
git clone https://github.com/GeneralTradingSarl/omnimail-mcp.git
cd omnimail-mcp
npm install
npm run build
npm test                       # 54 tests on invented mailboxes, no network
node dist/src/cli.js key       # prints a random 64-character master key
```

Keep that key in a password manager and set it in your environment:

```bash
export OMNIMAIL_MASTER_KEY=<the key>
# optional: where data lives (default ~/.omnimail)
export OMNIMAIL_HOME=~/.omnimail
```

Without the key nobody (including OmniMail) can read the stored credentials. A passphrase also works (`OMNIMAIL_PASSPHRASE`), and is stretched with scrypt.

### Try it with the demo mailboxes first

```bash
node --disable-warning=ExperimentalWarning dist/src/cli.js serve --demo
```

This starts the server with three invented mailboxes, so you can connect Claude and try the tools without touching a real account.

### Gmail / Google Workspace: create your own OAuth client

OmniMail uses an OAuth client that **you** own, so your mail never goes through anyone else's app.

1. Go to the Google Cloud console and create a project (for example "OmniMail").
2. APIs and Services > Library: enable the **Gmail API**.
3. APIs and Services > OAuth consent screen: choose **External**, leave it in **Testing**, and add your own Google addresses as test users. In testing mode only those addresses can sign in.
4. Add these three scopes: `https://www.googleapis.com/auth/gmail.readonly`, `https://www.googleapis.com/auth/gmail.compose` and `https://www.googleapis.com/auth/gmail.modify` (archive, labels, read status and Trash; it cannot permanently delete mail).
5. Credentials > Create credentials > OAuth client ID > Application type **Desktop app**. Copy the client ID and secret.
6. Connect each Gmail account:

```bash
export GOOGLE_CLIENT_ID=...
export GOOGLE_CLIENT_SECRET=...
node dist/src/cli.js account add-gmail --email you@gmail.com
```

A browser window opens; sign in with that account. OmniMail listens on `127.0.0.1` only, checks the `state` value and uses PKCE. The refresh token goes straight into the encrypted vault.

The command checks that the account you signed in with is the one you named, and saves nothing if it is not.

Note: in Testing mode Google expires the sign-in after 7 days. Renew it with `node dist/src/cli.js account reconnect you@gmail.com`; the indexed mail is kept. Publishing the consent screen avoids the weekly renewal, but Gmail scopes then need Google's verification.

### Yahoo, iCloud, Zoho and other IMAP mailboxes

Create an **app password** in the provider's security settings (Yahoo and iCloud require one; your normal password will not work), then:

```bash
node dist/src/cli.js account add-imap --email you@yahoo.com
# known hosts are filled in for yahoo, icloud and zoho; otherwise pass
#   --host imap.example.com --port 993 --smtp-host smtp.example.com --smtp-port 465 --user login
```

The app password is asked for without echo and stored encrypted.

### Adding a mailbox from Claude

You can also ask Claude to connect a mailbox. `prepare_add_account` opens a one-time page on `127.0.0.1` on the computer that runs OmniMail and gives Claude its link and a code. You open the link and type the app password there (IMAP) or sign in with Google (Gmail); the password and tokens never pass through Claude. OmniMail checks the login, and only when you tell Claude to go ahead does `add_account` save the account. The link and code expire after 15 minutes, and the code works once. The first Gmail account still has to be added with `account add-gmail`, because that is where your Google OAuth client is set up; later ones can be added from Claude. Disabling and removing accounts stay command line only.

### Outlook / Microsoft 365 (phase 2)

Not in this version. When it is added you will register an app in Microsoft Entra ID (App registrations > New registration, "Accounts in any organizational directory and personal Microsoft accounts", redirect URI `http://localhost` as a public client) with delegated permissions `Mail.Read`, `Mail.ReadWrite` (drafts), `offline_access` and, only if you want sending, `Mail.Send`. Until then, an Outlook.com mailbox can be added through IMAP if the account allows it.

### Manage accounts

```bash
node dist/src/cli.js account list
node dist/src/cli.js account disable you@yahoo.com   # hidden from Claude, not synced
node dist/src/cli.js account enable  you@yahoo.com
node dist/src/cli.js account remove  you@yahoo.com   # asks you to type "yes"
node dist/src/cli.js sync
```

`remove` deletes the credentials, every message, index entry, attachment record, draft and sync cursor for that account, contacts only seen there, and memory notes whose sources were all in it.

## Connect it to Claude Desktop, Claude Code and other MCP clients

### Claude Desktop

Add this to `claude_desktop_config.json` (Settings > Developer > Edit config) and restart Claude Desktop:

```json
{
  "mcpServers": {
    "omnimail": {
      "command": "node",
      "args": ["--disable-warning=ExperimentalWarning", "/full/path/to/omnimail/dist/src/cli.js", "serve", "--sync-minutes", "10"],
      "env": { "OMNIMAIL_MASTER_KEY": "<your key>" }
    }
  }
}
```

### Claude Code

```bash
claude mcp add omnimail --env OMNIMAIL_MASTER_KEY=<your key> -- node --disable-warning=ExperimentalWarning /full/path/to/omnimail/dist/src/cli.js serve
```

### claude.ai (custom connector)

claude.ai connects to remote servers over HTTPS, so this needs the server to be reachable from the internet:

```bash
export OMNIMAIL_HTTP_TOKEN=<a random string of 24+ characters>
node --disable-warning=ExperimentalWarning dist/src/cli.js serve --http --port 8787
```

The HTTP mode binds to `127.0.0.1` and requires `Authorization: Bearer <token>`. To use it from claude.ai you would put it behind an HTTPS endpoint (a tunnel or a small cloud server) and add OAuth for the connector. Remote hosting is on the roadmap.

## Hosted version (waitlist)

OmniMail runs on your computer today. A hosted version would let you connect your mailboxes from a web page and use OmniMail from claude.ai and your phone, with nothing to install.

It does not exist yet, and it will be built only if enough people ask for it. The planned price is about $10 a month. It would keep a copy of your mail on a server, which the local version never does.

The local version stays free and open source.

**[Join the waitlist](https://omnimail-waitlist.vercel.app)**: it is free and commits you to nothing.

## The send gate

Sending needs all three, and fails closed otherwise:

1. You turn it on locally: `node dist/src/cli.js config allow-send on` (Claude cannot change this setting).
2. Claude calls `prepare_send`, which returns the full message, every recipient and a 6-digit code valid for 10 minutes.
3. Claude calls `send_draft` with that code and `confirm: true`, after you have said to send it.

Every draft and send is written to the audit log.

## Mailbox changes

OmniMail can change your mailboxes when you ask, and every change but emptying Trash can be undone:

| Call | What it does | How to undo it |
| --- | --- | --- |
| `organize_emails` `archive` | Gmail: removes the Inbox label. IMAP: moves to the Archive folder. | `organize_emails` `restore` |
| `trash_emails` | Moves to the provider's Trash. Needs `confirm: true`. | `organize_emails` `restore` with the ref it returns |
| `organize_emails` `restore` | Takes messages out of Trash or a folder, back to the Inbox. | `organize_emails` `archive` or `move`, or `trash_emails` |
| `organize_emails` `mark_read` / `mark_unread` | Marks read or unread. | the other action |
| `organize_emails` `label` | Gmail only: adds or removes labels. | the same action with add and remove swapped |
| `organize_emails` `move` | Moves to a folder (IMAP) or label (Gmail, leaving the Inbox). | `organize_emails` `restore` |
| `organize_emails` `create_folder` | Creates an empty folder (IMAP) or label (Gmail) in the accounts you name. Moves no mail. | Remove the folder in your mail app (OmniMail never deletes folders) |
| `save_draft` with `draft_id` | Edits a draft OmniMail made. Voids any send code. | `save_draft` again (the old text is returned) |
| `delete_draft` | Deletes a draft OmniMail made. Needs `confirm: true`. | `save_draft` with the returned text |
| `prepare_empty_trash`, then `empty_trash` | Permanently deletes the messages that step 1 listed (at most 100 per account, newest first), with its one-time code and `confirm: true`. The code works once and expires after 10 minutes. Mail trashed after the list is not touched. | Cannot be undone |

`move` and `label` refuse a folder or label that does not exist, unless you pass `create_missing: true`. To set up an empty folder before filing anything, use `create_folder`. A folder created either way stays in your mailbox; OmniMail never deletes folders.

- Only `empty_trash` deletes permanently. Otherwise Gmail Trash empties itself after 30 days; on IMAP that depends on your provider.
- **Emptying a Gmail Trash** needs full mailbox access, which OmniMail does not ask for by default. To allow it for one account, add `https://mail.google.com/` to your consent screen and run `node dist/src/cli.js account reconnect you@gmail.com --allow-empty-trash`. IMAP accounts need nothing extra.
- At most 100 messages per call, and every change is written to the audit log.
- On IMAP a move gives the message a new ref; the result tells you the new one and OmniMail keeps conversations and memory notes linked.
- Turn all of this off with `node dist/src/cli.js config mailbox-changes off` (on again with `on`). Claude cannot change this setting.
- **Upgrading from 0.1.0 with Gmail:** the new tools need the `gmail.modify` scope. Add it to your consent screen, then run `node dist/src/cli.js account reconnect you@gmail.com` once for each Gmail account. Until then reading keeps working and the new tools say what to do.

## Security model

- Credentials are encrypted with AES-256-GCM. Each account has its own key (HKDF from the master key and the account id), and the account id is bound into the ciphertext, so one account's secret cannot be read as another's. The vault file is written with mode 600.
- No tool returns credentials. Tools receive provider adapters, never secrets. Errors are scrubbed of tokens and passwords before they are stored or shown.
- Every query is scoped to enabled accounts. Disabled accounts are invisible.
- Gmail access is limited to read, compose and modify. OmniMail asks for the full-access scope that allows permanent deletion only when you run `account reconnect --allow-empty-trash` yourself, and even then the only permanent delete is `empty_trash`, which needs a one-time code for the exact messages you were shown.
- Mailbox changes can be switched off entirely with `omnimail config mailbox-changes off`.
- The index (`omnimail.db`) holds mail text in plain form on your disk, like a mail client's cache. Use full-disk encryption on the machine that runs it.

## Limitations (honest list)

- Outlook / Microsoft Graph is not built yet.
- Categories and priorities come from rules, not a language model. They are fast and explainable but will miss nuance; Claude does the deeper reading when you ask.
- Attachments: text, images and PDFs are passed to Claude to read; other formats are saved to disk. No PDF or Office text is indexed for search yet (only file names).
- The Gmail and IMAP code is tested against mocked APIs and a fake IMAP server, not against live Google or Yahoo servers. The first real connection is the real test.
- `node:sqlite` is marked experimental by Node; it prints a warning unless you pass `--disable-warning=ExperimentalWarning`.

## Roadmap

- Outlook / Microsoft 365 through Microsoft Graph
- PDF and Office text in the search index
- Optional language-model classification alongside the rules
- Remote hosting with OAuth for the claude.ai custom connector ([waitlist](https://omnimail-waitlist.vercel.app))

## Contributing

Issues and pull requests are welcome. [CONTRIBUTING.md](CONTRIBUTING.md) covers setup, the project layout and the safety rules every change keeps. Please run `npm test` before opening a pull request, and never put real email content, addresses or tokens in tests or issues: the test suite uses invented mailboxes only. Security issues: see [SECURITY.md](SECURITY.md).

## Author

OmniMail is built and maintained by **Ismaël Ladjohounlou**, a full-stack engineer working on AI agents, MCP servers and automation.

- GitHub: [@GeneralTradingSarl](https://github.com/GeneralTradingSarl)
- LinkedIn: [Ismaël Ladjohounlou](https://www.linkedin.com/in/isma%C3%ABl-ladjohounlou-aa4457232)
- Portfolio: [ismael-portfolio-liard.vercel.app](https://ismael-portfolio-liard.vercel.app/en)

## License

[MIT](LICENSE)
