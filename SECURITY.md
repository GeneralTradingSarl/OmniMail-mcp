# Security policy

OmniMail handles mailbox credentials and mail content, so security reports are taken seriously.

Please report a vulnerability privately through GitHub's "Report a vulnerability" button on the Security tab of this repository, not in a public issue. Include the steps to reproduce and the version or commit you tested.

Never include real email content, addresses, OAuth tokens, app passwords or your master key in a report.

## Design summary

- Credentials are encrypted at rest with AES-256-GCM, with a separate key per account derived from your master key.
- No MCP tool takes or returns credentials, and errors are scrubbed of tokens and passwords. When an account is added from a client, the password or Google sign-in is entered on a one-time page served on 127.0.0.1, behind a random link that expires after 15 minutes; the account is saved only with a one-time code and `confirm: true`. Disabling and removing accounts are command line only.
- Sending is off by default and needs a local setting, a one-time code and an explicit confirm.
- Mailbox changes (archive, move, labels, read status, Trash) can all be undone, can be switched off locally, and are audit-logged. The one permanent action is emptying Trash: `prepare_empty_trash` lists the messages and returns a one-time code, and `empty_trash` deletes exactly those messages only with that code and `confirm: true`. Gmail's full-access scope, which Google requires for that, is requested only when the user runs `account reconnect --allow-empty-trash` themselves. There is no forward tool.
