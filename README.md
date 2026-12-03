# mmex-mcp

**TL;DR.** Point this [Model Context Protocol](https://modelcontextprotocol.io)
server at your [Money Manager EX](https://moneymanagerex.org) `.mmb` file and an
assistant can answer questions about your finances. It is read-only by default.
Start it with `--write` and the assistant can also record transactions from your
statements and invoices: always through a preview you approve, never while Money
Manager EX has the file open, and with a backup before every commit. It never
opens a network socket.

A Model Context Protocol server for Money Manager EX. Point it at your `.mmb`
file and ask an assistant about your finances, or, with `--write`, have it enter
them.

Without `--write` it never writes to your database. It never opens a network socket.

## Install

Not published to npm yet, so build it from a clone:

```bash
git clone https://github.com/EriWinckler/mmex-mcp && cd mmex-mcp
npm install && npm run build
```

Register it with Claude Code:

```bash
claude mcp add mmex -- node "$PWD/dist/bin/server.js" --db ~/finances.mmb
```

Once published that becomes `claude mcp add mmex -- npx -y mmex-mcp --db ~/finances.mmb`.

### Try it without your own data

```bash
node dist/bin/fixture.js --out demo.mmb
claude mcp add mmex-demo -- node "$PWD/dist/bin/server.js" --db "$PWD/demo.mmb"
```

That writes a synthetic database with fabricated accounts, payees and 18 months
of transactions. Remove it with `claude mcp remove mmex-demo`.

## Options

```
--db <file>      Path to the MMEX database
--config <file>  Config file (default ./mmex-mcp.config.json, then ~/.config/mmex-mcp/config.json)
--snapshot       Read a temporary copy, for when Money Manager EX is running and holding the file
--redact         Replace payee, account and category names with stable placeholders; amounts unchanged
--write          Enable write mode (see below). Not combinable with --snapshot or --redact
```

Environment equivalents: `MMEX_MCP_DB`, `MMEX_MCP_SNAPSHOT`, `MMEX_MCP_REDACT`,
`MMEX_MCP_WRITE` (`1`/`true`). Write mode can never be turned on from a config
file. Flags beat environment beats config file. Set `MMEX_MCP_LOG=debug` for
diagnostics on stderr.

Full details in [docs/CLAUDE_CODE.md](docs/CLAUDE_CODE.md).

## Tools

| Tool | Answers |
|---|---|
| `mmex_spending_by_category` | Where did my money go? Totals by category, optionally rolled up to top level |
| `mmex_account_balances` | How much do I have? Per account and net worth, with reconciled balances |
| `mmex_income_vs_expense` | Am I saving? Income, expense and net per month, quarter or year |
| `mmex_transactions` | Which transactions make up that total? Paged, filterable, newest first |
| `mmex_categories` | The category tree, for turning a name into an id |
| `mmex_database_info` | What is in this database, is the server actually read-only, and is write mode on |

With `--write`, four more:

| Tool | Does |
|---|---|
| `mmex_prepare_changes` | Validates a batch of changes and returns a preview. Writes nothing |
| `mmex_commit_changes` | Writes a previewed batch, exactly as previewed, in one transaction |
| `mmex_payees` | Lists payees and the category MMEX remembers for each, to match statement lines |
| `mmex_reconcile` | Compares a bank statement with an account and returns the fixes and the lock. Writes nothing |

Every tool returns exact decimal amounts in your base currency, plus a `basis`
block saying how the figure was produced: which rate date was used, and what was
excluded. When a number disagrees with a Money Manager EX report, that block
plus [docs/CONFORMANCE.md](docs/CONFORMANCE.md) is the explanation.

## Write mode

Started with `--write`, the server can record what you hand the assistant:
bank and card statements, invoices, corrections.

1. The assistant calls `mmex_prepare_changes` with the whole batch. Operations:
   add a withdrawal, deposit or transfer (optionally split across categories),
   edit a transaction, move one to MMEX's trash, and create accounts,
   categories and payees. Accounts, payees and categories are named, not
   numbered; amounts are decimal strings in the account's currency.
2. You get a preview: every operation and any problem with it, new payees,
   categories and accounts, possible duplicates of transactions already in the
   database, balances before and after, and the side effects MMEX itself would
   have (a payee's remembered category, an account's opening date moving back
   for an older transaction).
3. Only when you approve does the assistant call `mmex_commit_changes`.

What a commit guarantees:

- **Nothing is written while Money Manager EX has the file open.** MMEX keeps
  every table in memory and does not reload, so it would not see the change
  and could overwrite it. MMEX marks an open file in the database itself
  (`ISUSED`), and the commit refuses while that is set. Quit MMEX first. If
  MMEX crashed with the file open, open it in MMEX once and quit normally.
- **Exactly what you approved, or nothing.** The batch is validated again
  inside one locked transaction and must match the preview; if anything
  changed in between, or the preview is older than 30 minutes, it is refused
  and you prepare again. A failure part-way rolls the whole batch back.
- **A backup first.** Before every commit the database is copied to
  `mmex-mcp-backups/` next to it (owner-only permissions, newest 30 kept).
- **Rows as MMEX writes them.** Ids, dates, empty values and the -1 markers
  follow how Money Manager EX 1.9.4's source writes them, each rule cited in
  `src/write/rows.ts`. Only schema version 21 (MMEX 1.9.2 to 1.9.4) is written
  to.
- **The file it checked is the file it writes.** If the database file is
  replaced while the server runs (a restored backup, a sync client), commits
  are refused with `DB_REPLACED` until the MCP server is restarted.
- **Refused outright:** dates inside a locked statement period (on either side
  of a transfer), stock or asset transactions, closed and share accounts,
  amounts with more decimals than the currency has (never rounded), and
  probable duplicates you have not confirmed.

To restore a backup: quit Money Manager EX, copy the backup over the database
file, then restart the MCP server (in Claude Code, `/mcp` and reconnect), so it
reads the restored file.

### Reconciling with a bank statement

`mmex_reconcile` does what Money Manager EX's reconcile dialog does, from the
statement's lines: the opening balance is the account's reconciled balance before
the period, and opening plus every statement line must equal the closing balance
(when a statement shows no balance, as bank CSV exports often do, the closing
balance is derived from opening plus the statement's net movement). It matches
lines by the bank's reference, then by date and amount, then the same amount
within three days, then the same day with a different amount, and reports
statement lines missing from MMEX, duplicates, and MMEX rows the statement does
not have. Its suggested fixes go through the same preview and approval.

The batch ends with `lock_statement`, which sets MMEX's "statement locked" date to
the statement's last day: nothing dated on or before it can be added, edited or
deleted afterwards, by MMEX's own rules and by this server. It is refused unless
every transaction of the account up to that day is reconciled and the reconciled
balance equals the statement's, and it only moves forward: this server never
unlocks a period. Unlocking is a deliberate act done in MMEX.

Deleting moves a transaction to MMEX's trash; MMEX empties its trash after its
own retention period (30 days by default) the next time it opens the file.
Writing while MMEX is open is not supported; see the roadmap.

## Status

Early, but usable. The foundation, the six analytics tools and opt-in write mode are built and tested; the answer-accuracy suite and encrypted `.emb` support are planned.

| | |
|---|---|
| Read-only connection, schema-version check | Done |
| Exact money arithmetic | Done |
| MMEX semantics (transfers, splits, deletes, currency, categories) | Done |
| Synthetic database generator | Done |
| MCP server, Claude Code integration, configuration | Done |
| Six tools: spending, balances, income vs expense, transactions, categories, database info | Done |
| Opt-in write mode: preview, commit, guards, backups | Done |
| Answer-accuracy regression suite | Planned |
| Encrypted `.emb` support | Planned |

248 tests, run in CI on Linux, macOS and Windows with Node 22 and 24. Typecheck and lint clean.

## Why the queries are not obvious

The reason this is a semantic layer rather than a SQL passthrough is that the
MMEX schema has five traps, and a plausible-looking query falls into all of
them:

| Trap | Where | Effect of getting it wrong |
|---|---|---|
| Transfers are one row, not two | `CHECKINGACCOUNT_V1.TOACCOUNTID`, `TOTRANSAMOUNT` | Moving money to your own savings counts as an expense |
| Splits carry the category, the parent does not | `SPLITTRANSACTIONS_V1.CATEGID` | Split transactions are misfiled or dropped |
| Soft deletes | `DELETEDTIME`, which is `''` *or* `NULL` | Deleted transactions counted as real |
| Historical vs current exchange rates | `CURRENCYHISTORY_V1` vs `BASECONVRATE` | Last year's totals change when today's rate moves |
| Categories are a tree rooted at `-1`, not `NULL` | `CATEGORY_V1.PARENTID` | No rollup; a cyclic parent hangs the query |

Amounts are stored in `numeric` columns, which SQLite returns as floats:
`SELECT 10.10 + 20.20` gives `30.299999999999997`. This server converts to
integer minor units at the SQL boundary and formats back only at output.

### Which semantics

MMEX's two published general reports disagree with each other, so they cannot
serve as the specification:

| | Category report | Income vs Expense report |
|---|---|---|
| Transfers | excluded | mapped to zero |
| Soft deletes | filtered | not filtered |
| Void / Duplicate | both excluded | only void |
| Currency conversion | applied | none |

This server follows the desktop application instead, read from its C++ source
(1.9.4, schema version 21), with a file and line citation for each rule.
The comparison surfaced eight divergences from the published reports, including
two that lose data: `ExpenseAndRevenueByMonth` ignores `DELETEDTIME` entirely,
and `CategoriesStatLast12Months` drops uncategorized non-split transactions
rather than bucketing them.

All eight are in [docs/CONFORMANCE.md](docs/CONFORMANCE.md), which is the answer
to "why does your number differ from my report".

## Safety

- **Read-only by default**, enforced by `readonly: true` at the SQLite handle
  and `PRAGMA query_only = ON` at the SQL layer. In write mode that connection
  stays read-only; a commit opens a separate one for the duration of one
  transaction, and only `mmex_commit_changes` ever does.
- `mmex_database_info` reports the live posture by attempting a write
  (`DELETE ... WHERE 1 = 0`, a no-op even if permitted) and returning the SQLite
  error code that refused it.
- **No network access.** The server opens no sockets.
- **The database path is never exposed.** It contains your account name and
  would otherwise land in transcripts, screen shares and pasted bug reports.
  This is privacy hygiene, not an access control: an assistant with shell access
  can still find the file via `ps`, the client config, or `find`. The defense
  against a raw query is that it gives wrong answers, which is what the semantic
  layer and the conformance document are for.
- `--redact` for screen sharing; `--snapshot` to avoid touching a live file.
- Write mode is enabled only by `--write` or `MMEX_MCP_WRITE`, never by a config
  file, which could be picked up from whatever folder the client starts in.
- API keys are read only from named environment variables, never from a config
  file; an inline key is rejected with an error.
- `.gitignore` refuses `*.mmb` and `*.emb`.
- Three direct dependencies, 97 transitive, mostly from the MCP SDK's bundled
  HTTP transport that this stdio server does not use.

Threat model and limits: [SECURITY.md](SECURITY.md).

## Development

Node 22+ (24 LTS recommended).

```bash
npm install
npm run verify     # typecheck, lint, test
npm run build
```

Architecture and design decisions: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).
Contributing: [CONTRIBUTING.md](CONTRIBUTING.md).

## Roadmap

- An answer-accuracy regression suite: unit tests prove the SQL is right, but
  not that an assistant given these tools answers correctly. Running the same
  questions against raw SQL is the control, showing which semantic rules are
  load-bearing.
- Encrypted `.emb` (SQLCipher) support.
- Writing while Money Manager EX is open. This needs MMEX itself to notice and
  reload changes made by another program, so it is a conversation with the
  MMEX project rather than something this server can do alone.

## Related

Personal finance MCP servers exist for
[MoneyWiz](https://github.com/jcvalerio/moneywiz-mcp-server),
[Monarch Money](https://github.com/felixgalindo/monarch-money-mcp) and others.
None targets Money Manager EX.

## License

MIT, see [LICENSE](LICENSE). Money Manager EX is GPL-2.0 and unaffiliated; the
schema definitions here are written from the documented table and column names
rather than copied from upstream.
