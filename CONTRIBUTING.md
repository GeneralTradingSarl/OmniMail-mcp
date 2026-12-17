# Contributing to OmniMail

Thanks for helping. OmniMail reads people's mail and can change their mailboxes, so the bar is a little higher than usual: every change should keep the user in control.

## Set up

You need Node 22.13 or newer.

```bash
npm ci
npm test            # builds, then runs the whole suite (no network, no real accounts)
npm run build && node --disable-warning=ExperimentalWarning dist/src/cli.js serve --demo
```

`serve --demo` starts the MCP server with three invented mailboxes, so you can connect Claude Desktop or the MCP Inspector and try every tool without touching a real account.

## Where things live

| Path | What it does |
| --- | --- |
| `src/mcp/server.ts` | The 21 MCP tools: names, descriptions, argument schemas and annotations. |
| `src/providers/` | Gmail (REST API) and IMAP adapters, plus the in-memory mock used by tests and the demo. |
| `src/mailbox.ts`, `src/drafts.ts` | Mailbox changes and the gated send path. |
| `src/connect.ts` | Adding an account from a client: the one-time local sign-in page and its two steps. |
| `src/intel/` | Rule-based triage, follow-up tracking and identity matching. |
| `src/store/db.ts` | The local SQLite index (`node:sqlite`) and the audit log. |
| `test/` | `node:test` suites. Providers are tested against fakes, never live servers. |

## Rules that keep OmniMail safe

These are covered by tests, and a pull request that changes one needs to say how the user stays in control:

- No tool deletes folders or forwards mail. The one permanent action is emptying Trash, and it takes two calls: `prepare_empty_trash` lists the messages and returns a code, then `empty_trash` with that code and `confirm: true` deletes exactly those messages and nothing trashed later. Gmail also needs the user's own opt-in on the command line.
- Credentials never pass through a tool. Adding an account from a client takes two calls: `prepare_add_account` opens a one-time sign-in page on 127.0.0.1 where the user types the password or signs in with Google, and `add_account` with its code and `confirm: true` saves it. Disabling and removing accounts stay command line only. No tool returns a credential, and errors are scrubbed.
- Sending needs the local `allow-send` setting, `prepare_send`, a one-time code and `confirm: true`.
- Every other mailbox change is reversible, audit-logged, limited to 100 messages per call, and its result says how to undo it.
- Inferred values (category, priority, probable identity) are labelled as inferred.

## Pull requests

- Keep each pull request to one change, and say what changes for the user (before and after).
- Add or update tests. Use invented addresses on `.example` domains only: never real email content, addresses or tokens, in tests or in issues.
- Every new tool argument needs a description; the test suite checks this.
- Update the README when behavior changes, and add a line under **Unreleased** in `CHANGELOG.md`.
- CI runs `npm test` on Ubuntu, Windows and macOS, and checks what `npm publish` would ship.

## Security

Report vulnerabilities privately, as [SECURITY.md](SECURITY.md) describes, not in an issue.
