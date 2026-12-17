# Changelog

## Unreleased

### Added

- `organize_emails` with `action: "create_folder"` creates an empty folder (IMAP) or label (Gmail) without moving any mail, so an assistant can set up a filing structure before it files messages. Pass `folder` and, when more than one account is enabled, `accounts`. An existing folder is matched without regard to letter case and reported instead of being made twice. The change is audit-logged and respects `omnimail config mailbox-changes off`. Before this, folders could only be created as a side effect of `move` or `label` with `create_missing: true`.
- Emptying Trash, in two steps like sending. `prepare_empty_trash` lists the newest messages in each account's Trash (at most 100 per account) and returns a one-time code, valid 10 minutes, bound to exactly those messages; it deletes nothing. `empty_trash` with that code and `confirm: true` permanently deletes them and nothing trashed after the list. The code works once, the change is audit-logged, and `omnimail config mailbox-changes off` turns it off with every other mailbox change. IMAP accounts work as they are. Gmail only allows permanent deletion with full mailbox access, so a Gmail account first needs `omnimail account reconnect <email> --allow-empty-trash` on the user's own computer; until then `empty_trash` says so and deletes nothing.
- Adding a mailbox from an MCP client, in two steps. `prepare_add_account` checks the address and IMAP server (Yahoo, iCloud and Zoho are known, others take `host`), opens a one-time sign-in page on 127.0.0.1 and returns its link and a code. The user types the app password there, or signs in with Google, so the credential never passes through the assistant; OmniMail checks the login before anything is saved. `add_account` with the code and `confirm: true` then saves the account. The link and code expire after 15 minutes, the code works once, and both steps are audit-logged with actor `mcp`. The first Gmail account still needs `account add-gmail`, which sets up the Google OAuth client. Disabling and removing accounts stay command line only.
- CONTRIBUTING.md with setup, project layout and the safety rules every change keeps, plus issue forms (bug report, feature request) and a pull request template.

### Fixed

- `omnimail --version` (also `-v` and `version`) prints the installed version. A mistyped command now prints the help and exits with code 1 instead of opening the vault and asking for the master key.

## 0.3.0 (2026-12-14)

The tool surface goes from 31 tools to 17, with no feature removed. Fewer, clearer tools are easier for an AI assistant to choose between, and every argument now has a description.

### Changed (breaking: tool names)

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
| `move_emails` | `organize_emails` with `action: "move"` |

Unchanged: `search_emails`, `get_attachment`, `lookup_contact`, `triage_inbox`, `list_drafts`, `delete_draft`, `prepare_send`, `send_draft`, `trash_emails`.

There are no aliases for the old names. MCP clients read the tool list at the start of each session, so an assistant picks up the new names by itself; only prompts or scripts that name 0.2.0 tools need the table above.

### Added

- `organize_emails` with `action: "move"` and `create_missing: true` creates the folder (IMAP) or label (Gmail) first. Results list `createdFolders`. OmniMail still never deletes folders.
- `track_followups` with `owed_by: "them"` for leads: opportunities waiting on the other side.
- The server version is now read from one place (`src/version.ts`), checked against `package.json` by a test.

### Unchanged safety design

- Credentials stay in the encrypted vault; no tool returns them. Accounts are still added and removed only from the command line.
- Sending is still off by default and still needs `prepare_send`, its 6-digit code and `confirm: true` on `send_draft`. Editing a draft voids the code.
- No permanent delete, no forward tool. Trash stays recoverable and every mailbox change returns how to undo it.
- Sending, Trash, draft deletion and note deletion are annotated as destructive; mailbox reorganizing is not; every reading tool is read-only.

### Tests

62 tests (up from 54), including one parity test per 0.2.0 insight tool that checks `track_followups` returns the same items, a check that every tool argument has a description, and folder creation on Gmail, IMAP and the demo provider.

## 0.2.0

Mailbox management (archive, Trash, restore, read status, labels, folders) and draft management (list, edit, delete), with undo on every change.

## 0.1.0

First release: multi-account search, triage, follow-ups, contacts, memory notes, drafts and the send gate.
