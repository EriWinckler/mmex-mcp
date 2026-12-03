# Changelog

All notable changes to this project are documented here.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.2.0] - 2026-12-02

### Added

- Opt-in write mode, enabled only by `--write` or `MMEX_MCP_WRITE=1`, never by a
  config file. Three tools appear with it: `mmex_prepare_changes` validates a
  batch and returns a preview without writing; `mmex_commit_changes` writes
  exactly that preview in one transaction; `mmex_payees` lists payees with their
  remembered category. Operations: add withdrawals, deposits and transfers
  (optionally split), edit, move to MMEX's trash, and create accounts,
  categories and payees.
- `mmex_reconcile` compares a bank statement with an account the way Money
  Manager EX's reconcile dialog does and suggests the fixes; like the dialog, it
  marks transactions Reconciled and remembers the statement ending balance
  (`record_statement_balance`), and never locks.
- `lock_statement` sets MMEX's statement lock when the user asks for it, only when
  every transaction up to that day is reconciled and the reconciled balance
  equals the statement's. Locks only move forward.
- Every commit backs the database up first (`mmex-mcp-backups/` beside it,
  0600, newest 30 kept) and refuses, writing nothing, while Money Manager EX has
  the file open, on a schema other than 21, when the database changed since the
  preview or the preview expired, for edits and deletes inside locked statement
  periods, for stock and asset transactions, closed and share accounts, amounts
  with too many decimals, and unconfirmed probable duplicates or additions into a
  locked period (MMEX's own warning, confirmed by the user).
- Rows are written as Money Manager EX 1.9.4 writes them (ids, date formats,
  empty values, -1 markers, split parents, payee category memory, opening dates),
  each rule cited to the MMEX source.

- Read-only MCP server over Money Manager EX databases, speaking stdio.
- `mmex_database_info` tool reporting schema version, base currency, date range,
  account and transaction counts, and the live safety posture.
- Semantic layer implementing MMEX's financial rules, transcribed from the
  application's source with citations: transfer signing, split attribution,
  the live-row filter, the six-step currency fallback, and the category tree.
- Exact money arithmetic using integer minor units, avoiding the float error
  that SQLite's `numeric` columns otherwise introduce.
- `mmex-fixture` command generating a deterministic synthetic database, so the
  server can be run without pointing it at real finances.
- Configuration via flags, environment variables, or a config file, with API
  keys read only from named environment variables.
- Configurable LLM providers (Claude Code CLI, or the Anthropic API) for the
  planned answer-accuracy suite.
- Schema-version compatibility check, warning when a database reports a version
  the semantics were not verified against.
- `--redact` mode replacing names and reducing the database path to a basename.
- `--snapshot` mode reading a temporary copy, for when MMEX holds the database.
- Diagnostics to stderr, off by default, enabled with `MMEX_MCP_LOG`.

### Security

- `cross-spawn` (pulled in by the MCP SDK) updated from 7.0.6 to 7.1.2 for
  GHSA-ghv9-86vm-4v8m, a command-injection advisory on Windows.

- Updated `@modelcontextprotocol/sdk` to 1.32.2 and `zod` to 4.6.7, and
  refreshed the transitive `body-parser`, `qs` and `fast-uri`, clearing the
  high-severity advisories that `npm audit --omit=dev` reported against them.

### Changed

- `mmex_database_info` reports `safety.writeMode`.
- The currency and category caches are rebuilt when the database file changes,
  so a category or account added while the server runs (by write mode or by
  Money Manager EX) is visible without a restart.
- The `database` section of a config file is now strict: an unknown key is an
  error instead of being ignored, and `database.write` is refused outright.
- The semantics now cite the Money Manager EX 1.9.4 release rather than its
  RC1. Nothing in `src/` changed between the two, so no rule changed.

### Fixed

- `mmex_database_info` reports its date range as dates. Money Manager EX stores
  a time with every transaction (`2026-11-30T12:00:00`), which leaked into
  `earliestDate` and `latestDate`.
- Asset and share movements are recognized by MMEX's real AS_TRANSFER marker,
  32702, instead of -998, a value MMEX never writes. Rows left with the marker by
  older MMEX versions were counted as ordinary spending.

- The schema-version check read `INFOTABLE_V1.DATAVERSION`, which MMEX writes
  as `'3'` and is not the schema version, against an expected `19`. Every real
  database was therefore reported as unverified. It now reads
  `PRAGMA user_version`, where MMEX keeps the schema version, and expects 21,
  the version of MMEX 1.9.2 through 1.9.4. The fixture writes both values the
  way MMEX does.
- `mmex-fixture` overwrote an existing file without warning. It now refuses
  unless `--force` is given, and refuses a real Money Manager EX database even
  then.
- `--snapshot` copied only the main database file, so on a WAL-mode database it
  silently omitted every transaction not yet checkpointed. It now uses SQLite's
  `VACUUM INTO`, which is WAL-aware.
- `--snapshot` left its temporary copy behind when the client detached by
  closing stdin, which is the normal way an MCP session ends. Cleanup now runs
  on every exit path, and the copy is written with owner-only permissions.
- `isForeignAsTransfer` could never match the asset-transfer sentinel, and
  returned NULL rather than false for ordinary transactions, which would have
  filtered out nearly every row for any caller using it.
- `placesFromScale` rejected the eight-decimal currencies MMEX ships, and threw
  on an unusable value instead of falling back, taking down every other currency
  with it.

- `--redact` was documented but inert: the redaction helpers were never called
  by any tool.
- A failed `--snapshot` copy left a partial copy of the database in the temp
  directory.
- Duplicate (`STATUS = 'D'`) transactions were excluded from counts. The Money
  Manager EX application treats them as real money; only void and soft-deleted
  rows are excluded.
