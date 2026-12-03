# mmex-mcp

[![CI](https://github.com/EriWinckler/mmex-mcp/actions/workflows/ci.yml/badge.svg)](https://github.com/EriWinckler/mmex-mcp/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

**TL;DR.** An optional companion for [Money Manager EX](https://moneymanagerex.org)
users who want AI-powered assistance. mmex-mcp is a
[Model Context Protocol](https://modelcontextprotocol.io) server: point it at your
`.mmb` file and an AI assistant can answer questions about your finances. It is
read-only by default. Started with `--write`, the assistant can also record
transactions from your statements and invoices and reconcile accounts, always
through a preview you approve, never while Money Manager EX has the file open, and
with a backup before every commit. It runs locally and opens no network socket.

Money Manager EX is complete on its own. Nothing here is required to use it, and
nothing in your database depends on this project; you can stop using it at any time.
mmex-mcp is an independent project, not affiliated with the Money Manager EX team.

## Who it is for

Anyone who keeps their finances in Money Manager EX and would like to work with them
in plain language through an AI assistant that supports MCP, for example:

- *"Where did my money go last quarter, and how does that compare to the one before?"*
- *"Add this card statement to the Visa account."* (write mode)
- *"Reconcile my checking account with this month's bank statement."* (write mode)

## Requirements

- A Money Manager EX database (`.mmb`, unencrypted) from MMEX 1.9.2 to 1.9.4
  (schema version 21). Other versions are read with a warning; write mode refuses them.
- Node.js 22 or newer.
- An MCP client that can launch a local stdio server. The documentation uses
  [Claude Code](docs/CLAUDE_CODE.md); any MCP-compatible client works the same way.

## Quick start

Not yet published to npm, so build it from a clone:

```bash
git clone https://github.com/EriWinckler/mmex-mcp && cd mmex-mcp
npm install && npm run build
```

Register it with Claude Code, read-only:

```bash
claude mcp add mmex -- node "$PWD/dist/bin/server.js" --db ~/finances.mmb
```

Add `--write` to that command to enable write mode (see [Write mode](#write-mode)).
Once published, the command becomes `claude mcp add mmex -- npx -y mmex-mcp --db ~/finances.mmb`.

Other MCP clients take the same command in their server configuration, for example:

```json
{
  "mcpServers": {
    "mmex": {
      "command": "node",
      "args": ["/path/to/mmex-mcp/dist/bin/server.js", "--db", "/path/to/finances.mmb"]
    }
  }
}
```

### Try it without your own data

```bash
node dist/bin/fixture.js --out demo.mmb
claude mcp add mmex-demo -- node "$PWD/dist/bin/server.js" --db "$PWD/demo.mmb"
```

This generates a synthetic database with fabricated accounts, payees and 18 months of
transactions. Remove it with `claude mcp remove mmex-demo`.

## Tools

Always available:

| Tool | Answers |
|---|---|
| `mmex_spending_by_category` | Where did my money go? Totals by category, optionally rolled up to the top level |
| `mmex_account_balances` | How much do I have? Per account and net worth, with reconciled balances |
| `mmex_income_vs_expense` | Am I saving? Income, expense and net per month, quarter or year |
| `mmex_transactions` | Which transactions make up that total? Paged, filterable, newest first |
| `mmex_categories` | The category tree, for turning a name into an id |
| `mmex_database_info` | What is in this database, is the server read-only, and is write mode on |

With `--write`:

| Tool | Does |
|---|---|
| `mmex_prepare_changes` | Validates a batch of changes and returns a preview. Writes nothing |
| `mmex_commit_changes` | Writes a previewed batch, exactly as previewed, in one transaction |
| `mmex_reconcile` | Compares a bank statement with an account and proposes the fixes. Writes nothing |
| `mmex_payees` | Lists payees and the category MMEX remembers for each, to match statement lines |

Amounts are exact decimals, never floating point. Every figure comes with a `basis`
block stating how it was produced (which exchange-rate date, what was excluded), and
[docs/CONFORMANCE.md](docs/CONFORMANCE.md) explains where a figure can differ from a
Money Manager EX report and why.

## Write mode

Write mode is off unless the server is started with `--write` (or
`MMEX_MCP_WRITE=1`). It can never be enabled from a configuration file.

Every change follows the same three steps:

1. The assistant calls `mmex_prepare_changes` with the whole batch: add withdrawals,
   deposits and transfers (optionally split across categories), edit or delete
   transactions, and create accounts, categories and payees. Accounts, payees and
   categories are referred to by name; amounts are decimal strings in the account's
   currency.
2. You review the preview: every operation and what it changes, new payees,
   categories and accounts, probable duplicates of existing transactions, balances
   before and after, and the side effects Money Manager EX itself would apply (a
   payee's remembered category, an account's opening date moving back).
3. Only after you approve does the assistant call `mmex_commit_changes`.

What a commit guarantees:

- **Nothing is written while Money Manager EX has the file open.** MMEX keeps its data
  in memory and does not reload it, so a change made underneath it would be invisible
  or overwritten. The commit refuses while MMEX's own "in use" flag is set. If MMEX
  crashed with the file open, open the file in MMEX once and quit normally.
- **Exactly what you approved, or nothing.** The batch is validated again inside one
  locked database transaction and must match the preview. If anything changed in
  between, or the preview is older than 30 minutes, the commit is refused and the
  assistant prepares a new preview. A failure part-way rolls the whole batch back.
- **A backup first.** Before every commit the database is copied to
  `mmex-mcp-backups/` beside it (owner-only permissions, newest 30 kept).
- **Rows written as Money Manager EX writes them.** Ids, dates, empty values and
  markers follow MMEX 1.9.4's source, each rule cited in `src/write/rows.ts`.
- **Refused outright:** editing or deleting a transaction inside a statement-locked
  period (as MMEX refuses it), stock and asset transactions, closed and share
  accounts, amounts with more decimals than the currency allows (never rounded), and
  a database file replaced since the server started.
- **Confirmed by you first:** probable duplicates, and adding a transaction into a
  statement-locked period (MMEX's own "Do you want to continue?" warning).

To restore a backup: quit Money Manager EX, copy the backup over the database file,
and restart the MCP server so it reads the restored file.

Deleting moves a transaction to MMEX's trash, which MMEX empties after its own
retention period (30 days by default) the next time it opens the file.

### Reconciliation

`mmex_reconcile` follows Money Manager EX's reconcile dialog. The opening balance is
the account's reconciled balance before the statement period, and the opening balance
plus every statement line must equal the closing balance. When a statement does not
show balances, as bank CSV exports often do not, the closing balance is derived from
the opening balance plus the statement's net movement, and the result says so.

Statement lines are matched by the bank's reference, then by date and amount, then
by the same amount within three days, then by a different amount on the same day when
that pairing is unambiguous; a line is never matched to a transaction going the other
way, nor to one already reconciled in another period. The result lists the lines
missing from MMEX, possible duplicates, and MMEX transactions that are not on the
statement, and suggests only the changes that are certain: marking matched
transactions Reconciled and correcting their date or amount. Missing lines, possible
duplicates, and anything that needs a judgement (a split whose parts must change, a
stock or asset transaction) are left for you to decide, and everything goes through
the same preview and approval.

Like MMEX's dialog, a reconciliation marks the matched transactions Reconciled and
remembers the statement's ending balance where MMEX's own reconcile dialog looks for
it, so the next reconciliation in MMEX starts from it. It does not lock anything.

Locking a period is a separate step, taken only when you ask for it: `lock_statement`
sets the same "statement locked" account setting MMEX offers in its account dialog.
As a safeguard of this server, it is refused unless every transaction of the account
up to that day is reconciled and the reconciled balance equals the statement's, and it
only moves a lock forward; unlocking stays a decision made in Money Manager EX.

## Configuration

```
--db <file>      Path to the Money Manager EX database
--config <file>  Config file (default ./mmex-mcp.config.json, then ~/.config/mmex-mcp/config.json)
--snapshot       Read a temporary copy, for when Money Manager EX is running and holding the file
--redact         Replace payee, account and category names with stable placeholders; amounts unchanged
--write          Enable write mode. Cannot be combined with --snapshot or --redact
```

Environment equivalents: `MMEX_MCP_DB`, `MMEX_MCP_SNAPSHOT`, `MMEX_MCP_REDACT` and
`MMEX_MCP_WRITE` (`1` or `true`). Flags take precedence over the environment, which
takes precedence over the config file. Set `MMEX_MCP_LOG=debug` for diagnostics on
stderr. Full details: [docs/CLAUDE_CODE.md](docs/CLAUDE_CODE.md).

## Safety and privacy

- **Local only.** The server reads one SQLite file and speaks MCP over stdio. It opens
  no network socket.
- **Read-only by default**, enforced at the SQLite handle (`readonly`) and at the SQL
  layer (`PRAGMA query_only`). `mmex_database_info` proves it at runtime by attempting
  a harmless write and reporting the error that refused it. In write mode that
  connection stays read-only; only `mmex_commit_changes` opens a separate connection,
  for the duration of one transaction.
- **The database path is never exposed** in tool results or tool errors.
- **Logs carry counts and error codes only**: no amounts, names, notes or paths.
- **Secrets stay out of config files**: API keys (used only by the evaluation
  harness, never by the server) are read from named environment variables.
- `--redact` for screen sharing and bug reports; `--snapshot` to avoid touching a live file.
- `.gitignore` refuses `*.mmb` and `*.emb`.

Once registered, the assistant you connect can read your financial history; that is
the purpose of the tool and a decision you make when you register it. The full threat
model and its limits are in [SECURITY.md](SECURITY.md).

## How figures are computed

mmex-mcp is a semantic layer rather than a SQL passthrough, because the Money Manager
EX schema has traps that a plausible-looking query falls into:

| Trap | Where | Effect of getting it wrong |
|---|---|---|
| Transfers are one row, not two | `CHECKINGACCOUNT_V1.TOACCOUNTID`, `TOTRANSAMOUNT` | Moving money to your own savings counts as an expense |
| Splits carry the category, the parent does not | `SPLITTRANSACTIONS_V1.CATEGID` | Split transactions are misfiled or dropped |
| Soft deletes | `DELETEDTIME`, which is `''` *or* `NULL` | Deleted transactions counted as real |
| Historical vs current exchange rates | `CURRENCYHISTORY_V1` vs `BASECONVRATE` | Last year's totals change when today's rate moves |
| Categories are a tree rooted at `-1`, not `NULL` | `CATEGORY_V1.PARENTID` | No rollup; a cyclic parent hangs the query |

Amounts are stored as SQLite `numeric` values, which come back as floating point
(`10.10 + 20.20` is `30.299999999999997`); the server converts to integer minor units
at the boundary and formats them back only for output.

MMEX's published general reports disagree with each other and with the desktop
application, so the server follows the application itself, read from its C++ source
(1.9.4, schema 21) with a file and line citation for every rule. The eight divergences
from the published reports, including two that lose data, are documented in
[docs/CONFORMANCE.md](docs/CONFORMANCE.md).

## Status

Pre-1.0 and usable. The analytics tools, write mode and reconciliation are built and
tested: 262 tests, run in CI on Linux, macOS and Windows with Node 22 and 24.

| | |
|---|---|
| Read-only analytics with MMEX's semantics | Done |
| Exact money arithmetic | Done |
| Synthetic database generator | Done |
| Write mode: preview, commit, guards, backups | Done |
| Reconciliation, statement lock on request | Done |
| Answer-accuracy regression suite | Planned |
| Encrypted `.emb` support | Planned |

## Roadmap

- An answer-accuracy regression suite: unit tests prove the queries are right, not
  that an assistant using them answers correctly.
- Encrypted `.emb` (SQLCipher) support.
- Tags, attachments and scheduled transactions in write mode.
- Writing while Money Manager EX is open. This needs MMEX to reload changes made by
  another program, so it belongs in a conversation with the MMEX project.

## Development

```bash
npm install
npm run verify     # typecheck, lint, test
npm run build
```

Architecture and design decisions: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).
Contributing: [CONTRIBUTING.md](CONTRIBUTING.md). Security reports:
[SECURITY.md](SECURITY.md).

## Related projects

MCP servers exist for other personal finance tools, such as
[MoneyWiz](https://github.com/jcvalerio/moneywiz-mcp-server) and
[Monarch Money](https://github.com/felixgalindo/monarch-money-mcp). mmex-mcp is the
one for Money Manager EX.

## License

MIT, see [LICENSE](LICENSE). Money Manager EX is a separate, GPL-2.0 project by its
own authors; this project is not affiliated with it. The schema definitions here are
written from the documented table and column names rather than copied from upstream.
