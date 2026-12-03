# Security

## Reporting a vulnerability

Please report privately through
[GitHub's private vulnerability reporting](https://github.com/EriWinckler/mmex-mcp/security/advisories/new)
rather than opening a public issue.

**Never attach your `.mmb` file to a report.** If you need to share the shape of
your data, run the server with `--redact`, which replaces payee, account and
category names with stable placeholders and reduces the database path to its
basename, while leaving every amount intact.

## Threat model

This is a local, single-user tool. It runs on your machine, reads one SQLite
file (and, only in write mode, writes to it), and speaks MCP over stdio to a
client you started. There is no server, no
listening port, and no multi-tenancy.

The risks worth designing against are therefore:

1. **Corrupting or locking your database.** It is your real financial history
   and it may not be backed up.
2. **Leaking financial data** somewhere you did not intend, such as a log file,
   a screenshot, a bug report, or a third party.
3. **Returning a confidently wrong number**, which in a finance tool is a
   security-adjacent failure: you may act on it.
4. **In write mode, writing something you did not approve**, or writing it in a
   way Money Manager EX does not expect.

## What the design does about each

**Never writes, unless you start it with `--write`.** The database is opened
`readonly` and with `PRAGMA query_only = ON`. Both layers are asserted by tests.
`mmex_database_info` proves it at runtime by attempting a real write and
reporting the SQLite error code that refused it, so you can check rather than
trust. The write probe is `DELETE ... WHERE 1 = 0`, which changes nothing even if
it were permitted. Without `--write` the write tools are not registered at all.

**Write mode is opt-in and narrow.** It is enabled only by the `--write` flag or
`MMEX_MCP_WRITE`, never by a config file (one can be discovered from whatever
folder the client starts in). Even then the long-lived connection stays
read-only, and `mmex_database_info` reports `writeMode`. Only
`mmex_commit_changes` writes, on a separate connection opened for one
transaction, and only a batch the assistant previewed with
`mmex_prepare_changes`. It refuses, writing nothing:

- while Money Manager EX has the file open (`INFOTABLE_V1.ISUSED`), because MMEX
  holds the data in memory and would not see, and could overwrite, the change;
- when the schema version is not 21 (MMEX 1.9.2 to 1.9.4);
- when the database changed after the preview, or the preview is older than 30
  minutes, so what is written is exactly what was shown;
- editing or deleting anything inside a locked statement period, stock or asset
  transactions, closed and share accounts, amounts with more decimals than the
  currency has, and, until the user confirms them, probable duplicates and
  additions into a locked period (MMEX itself asks for the same confirmation).

- when the file at the database path is no longer the file the server opened
  (`DB_REPLACED`: a restored backup, a sync client), so it never validates one
  file and writes another; restart the server to pick up the new file.

All checks run again inside `BEGIN IMMEDIATE`, so nothing can change between the
check and the write, and a failure part-way rolls the whole batch back. Rows are
written as Money Manager EX 1.9.4 writes them, with each rule cited to its source.

One residual window: if Money Manager EX is started while a commit is running,
its own `ISUSED` write waits for the commit (MMEX's busy timeout is two seconds).
A commit is short, but a very large batch could make MMEX report the file as busy;
open it again once the commit finishes.

A deleted transaction goes to MMEX's trash, which MMEX empties after its own
retention period (30 days by default) the next time it opens the file.

**Never opens a network socket.** The server performs no network I/O of any
kind. The only outbound request in this repository is in the eval harness, a
separate tool you run deliberately, never the server.

**Never copies your data elsewhere on disk.** No caching, no temp files, except
two deliberate copies. The optional `--snapshot` copy is created in the system
temp directory and removed on close; a failed copy is cleaned up rather than left
behind. In write mode, every commit first backs the database up into
`mmex-mcp-backups/` in the same folder as the database: the same disk, the same
protection, owner-only permissions (0600, directory 0700), newest 30 kept. A
failed backup is removed and nothing is written. The commit result names the
backup file, never its full path.

**Logging is off by default** and goes to stderr, never stdout. Log lines carry
counts, durations and error classes, never amounts, payee names or notes.

**Secrets are never read from config files.** The config file holds the *name*
of an environment variable. An inline `apiKey`, `token` or `secret` field is
rejected with an explicit error rather than ignored.

**`.gitignore` refuses `*.mmb` and `*.emb`** so a real database cannot be
committed by accident.

**Correctness is treated as a safety property.** The financial rules are
transcribed from the Money Manager EX application source with citations, and
where this server disagrees with MMEX's own published reports, the divergence is
documented in [docs/CONFORMANCE.md](docs/CONFORMANCE.md) rather than left for you
to discover.

## What it does not protect against

- **Your MCP client.** Once you register this server, whatever assistant you
  connect can read your entire financial history. That is the point of the tool,
  and it is a decision you make when you register it. Use `--redact` when sharing
  a session.
- **A compromised dependency.** Three direct dependencies pull in 97 packages
  transitively. `npm audit --omit=dev` runs in CI, but that is a floor, not a
  guarantee.
- **Encrypted databases.** `.emb` (SQLCipher) files are detected and refused,
  not decrypted. Your passphrase is never requested or handled.

## Supported versions

Pre-1.0. Fixes land on `main`.
