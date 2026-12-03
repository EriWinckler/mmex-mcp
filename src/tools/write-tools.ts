/*******************************************************
 Copyright (C) 2026 EriWinckler (efwinckler@gmail.com)

 This program is free software; you can redistribute it and/or modify
 it under the terms of the MIT License. See the LICENSE file in the
 root of this project for the full text.

 This program is distributed in the hope that it will be useful,
 but WITHOUT ANY WARRANTY; without even the implied warranty of
 MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.
 ********************************************************/
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { ServerContext } from "../server/context.js";
import { type CommitContext, commitPreview } from "../write/commit.js";
import {
  MAX_OPERATIONS,
  operationSchema,
  operationsSchema,
  statementLineSchema,
} from "../write/operations.js";
import { type BalanceChange, prepareChanges } from "../write/plan.js";
import { reconcileStatement } from "../write/reconcile.js";
import { PreviewStore } from "../write/store.js";
import {
  amount,
  amountSchema,
  basis,
  basisSchema,
  clampLimit,
  page,
  pageSchema,
  READ_ONLY_TOOL,
  toolResult,
} from "./result.js";

const problemSchema = z.object({ code: z.string(), message: z.string() });

const balanceSchema = z.object({
  account: z.string(),
  currency: z.string(),
  before: amountSchema.describe("Balance now, in the account's own currency."),
  after: amountSchema.describe("Balance once this batch is committed."),
});

function balancesPayload(balances: readonly BalanceChange[]) {
  return balances.map((b) => ({
    account: b.account,
    currency: b.currency,
    before: amount(b.before, b.currency),
    after: amount(b.after, b.currency),
  }));
}

/** Balances are in each account's own currency, so nothing is converted. */
function accountCurrencyBasis(context: ServerContext) {
  const { resolver } = context.current();
  return {
    ...basis(context.db, resolver, { kind: "transaction-date" }, [
      "void transactions",
      "soft-deleted transactions",
    ]),
    rateBasis: "none" as const,
    rateDate: null,
  };
}

export const WRITE_INSTRUCTIONS =
  "\n\nWrite mode is ON. To record anything (statement lines, invoices, corrections): " +
  "1) call mmex_prepare_changes with the whole batch; 2) show the user the preview: every operation, " +
  "new payees/categories/accounts, payee category updates, opening-date moves, possible duplicates and " +
  "balances before/after; 3) call mmex_commit_changes only after the user explicitly agrees to THAT preview. " +
  "To reconcile an account with a bank statement, call mmex_reconcile with every statement line, show the user " +
  "the result, and commit its suggestedOperations (plus the missing lines, and the user's decisions on rows not on " +
  "the statement) through the same prepare and commit steps. Reconciling never locks the period; use lock_statement " +
  "only when the user asks to lock it. " +
  "Never commit a preview the user has not seen. Set allowDuplicate only on rows the user confirmed are " +
  "separate transactions. Amounts are decimal strings in the account's currency. If a commit is refused with " +
  "MMEX_OPEN, ask the user to quit Money Manager EX; with STALE_PREVIEW or PREVIEW_EXPIRED, prepare again and " +
  "show the new preview.";

export function registerWriteTools(server: McpServer, context: ServerContext, dbPath: string): void {
  const store = new PreviewStore();
  const commitContext: CommitContext = {
    dbPath,
    db: context.db,
    current: () => context.current(),
    refresh: () => context.refresh(),
    store,
  };

  // -------------------------------------------------------------------------
  server.registerTool(
    "mmex_prepare_changes",
    {
      title: "Prepare changes (preview, writes nothing)",
      description:
        "Validate a batch of changes to the Money Manager EX database and return a preview. Writes NOTHING. " +
        "Operations: create_account, create_category, create_payee, add_transaction (withdrawal, deposit, transfer, " +
        "optional splits), edit_transaction, delete_transaction (moves it to MMEX's trash). Refer to accounts, " +
        "payees and categories by name (categories by full path); unknown payees are created, unknown accounts and " +
        "categories must be created earlier in the same batch. Show the preview to the user, then call " +
        `mmex_commit_changes with its previewId only after they agree. Up to ${MAX_OPERATIONS} operations.`,
      inputSchema: {
        operations: operationsSchema.describe("The changes, applied in this order."),
      },
      outputSchema: {
        previewId: z.string().describe("Pass to mmex_commit_changes after the user approves this preview."),
        expiresAt: z.string().describe("ISO time after which the preview can no longer be committed."),
        committable: z
          .boolean()
          .describe(
            "False while any operation has an error or an unconfirmed duplicate, or problems is not empty.",
          ),
        problems: z.array(problemSchema).describe("Problems with the whole batch, e.g. MMEX is open."),
        operations: z.array(
          z.object({
            index: z.number().int(),
            op: z.string(),
            status: z
              .enum(["ok", "error", "duplicate", "locked-period"])
              .describe(
                "'duplicate' needs allowDuplicate and 'locked-period' needs allowLockedPeriod, each only after " +
                  "the user confirmed it.",
              ),
            summary: z.string(),
            problems: z.array(problemSchema),
            warnings: z
              .array(problemSchema)
              .describe(
                "Not errors: things the user must confirm, like a date in a statement-locked period.",
              ),
            transactionId: z.number().int().nullable(),
            duplicateOf: z
              .array(z.number().int())
              .describe("Existing transactions with the same account, type and amount within 3 days."),
          }),
        ),
        newAccounts: z.array(z.string()),
        newCategories: z.array(z.string()),
        newPayees: z.array(z.string()),
        payeeCategoryUpdates: z
          .array(z.object({ payee: z.string(), category: z.string() }))
          .describe("Payees whose remembered category changes, as MMEX does when you save a transaction."),
        openingDateMoves: z
          .array(z.object({ account: z.string(), from: z.string(), to: z.string() }))
          .describe("Accounts whose opening date moves back so earlier transactions are valid."),
        balances: z.array(balanceSchema),
        page: pageSchema,
        basis: basisSchema,
      },
      annotations: READ_ONLY_TOOL,
    },
    (args) => {
      const preparedAt = new Date();
      const preview = prepareChanges(context.db, context.current(), args.operations, { preparedAt });
      const entry = store.add(preview, args.operations, preparedAt);
      const count = (status: string) => preview.operations.filter((o) => o.status === status).length;
      return toolResult(
        {
          previewId: entry.id,
          expiresAt: store.expiresAt(entry).toISOString(),
          committable: preview.committable,
          problems: [...preview.problems],
          operations: preview.operations.map((o) => ({
            ...o,
            problems: [...o.problems],
            warnings: [...o.warnings],
            duplicateOf: [...o.duplicateOf],
          })),
          newAccounts: [...preview.newAccounts],
          newCategories: [...preview.newCategories],
          newPayees: [...preview.newPayees],
          payeeCategoryUpdates: [...preview.payeeCategoryUpdates],
          openingDateMoves: [...preview.openingDateMoves],
          balances: balancesPayload(preview.balances),
          page: page({
            returned: preview.operations.length,
            limit: MAX_OPERATIONS,
            offset: 0,
            totalMatching: preview.operations.length,
          }),
          basis: accountCurrencyBasis(context),
        },
        `${preview.operations.length} operations: ${count("ok")} ok, ${count("error")} with errors, ` +
          `${count("duplicate")} possible duplicates; ${preview.problems.length} batch problems. ` +
          `Committable: ${preview.committable ? "yes, after the user approves" : "no"}.`,
      );
    },
  );

  // -------------------------------------------------------------------------
  server.registerTool(
    "mmex_commit_changes",
    {
      title: "Commit a previewed batch",
      description:
        "Write a batch previewed by mmex_prepare_changes, exactly as previewed, in one transaction. Call only after " +
        "the user has seen and approved that preview. Refuses (and writes nothing) if Money Manager EX has the " +
        "file open, the database changed since the preview, or the preview expired; backs the database up first.",
      inputSchema: {
        previewId: z.string().describe("From mmex_prepare_changes."),
      },
      outputSchema: {
        backup: z
          .string()
          .describe(
            "File name of the backup taken before writing, in mmex-mcp-backups/ next to the database.",
          ),
        createdAccounts: z.array(z.object({ name: z.string(), accountId: z.number().int() })),
        createdCategories: z.array(z.object({ name: z.string(), categoryId: z.number().int() })),
        createdPayees: z.array(z.object({ name: z.string(), payeeId: z.number().int() })),
        addedTransactionIds: z
          .array(z.number().int())
          .describe("In the order of the add_transaction operations."),
        editedTransactionIds: z.array(z.number().int()),
        deletedTransactionIds: z.array(z.number().int()),
        balances: z.array(balanceSchema).describe("'after' is re-read from the database after the commit."),
        warnings: z
          .array(z.string())
          .describe("Housekeeping that failed AFTER the commit landed. The data was written."),
        page: pageSchema,
        basis: basisSchema,
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    (args) => {
      // Computed before the commit: nothing that runs after COMMIT may turn a
      // landed commit into a reported failure.
      const basisPayload = accountCurrencyBasis(context);
      const result = commitPreview(commitContext, args.previewId);
      const changed =
        result.addedTransactionIds.length +
        result.editedTransactionIds.length +
        result.deletedTransactionIds.length;
      return toolResult(
        {
          backup: result.backup,
          createdAccounts: [...result.createdAccounts],
          createdCategories: [...result.createdCategories],
          createdPayees: [...result.createdPayees],
          addedTransactionIds: [...result.addedTransactionIds],
          editedTransactionIds: [...result.editedTransactionIds],
          deletedTransactionIds: [...result.deletedTransactionIds],
          balances: balancesPayload(result.balances),
          warnings: [...result.warnings],
          page: page({ returned: changed, limit: MAX_OPERATIONS, offset: 0, totalMatching: changed }),
          basis: basisPayload,
        },
        `Committed: ${result.addedTransactionIds.length} added, ${result.editedTransactionIds.length} edited, ` +
          `${result.deletedTransactionIds.length} moved to trash. Backup ${result.backup}.` +
          (result.warnings.length > 0 ? ` ${result.warnings.length} warnings.` : ""),
      );
    },
  );

  // -------------------------------------------------------------------------
  server.registerTool(
    "mmex_reconcile",
    {
      title: "Reconcile an account with a bank statement",
      description:
        "Compare a bank statement with one account, the way Money Manager EX's reconcile dialog does: the opening " +
        "balance is the account's reconciled balance before the period, and opening plus every statement line must " +
        "equal the closing balance. Pass every line of the statement for the period. Matches by the bank's reference " +
        "first, then date and amount, then the same amount within 3 days, then the same day with a different amount. " +
        "Writes NOTHING. Returns matches, statement lines missing from MMEX, duplicates, MMEX rows not on the " +
        "statement, the balance check, and suggestedOperations (mark reconciled, fix dates and amounts, delete " +
        "duplicates, then record_statement_balance, which is what MMEX's dialog keeps on Done). Show the result to " +
        "the user; add the missing lines with add_transaction (status 'R'); ask the user what to do with rows not on " +
        "the statement; then prepare and commit as usual. Like MMEX's dialog, it never locks the period; " +
        "lock_statement is a separate, explicit step.",
      inputSchema: {
        account: z.string().trim().min(1),
        from: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/)
          .describe("Statement's first day, YYYY-MM-DD."),
        to: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/)
          .describe("Statement's last day."),
        openingBalance: z
          .string()
          .regex(/^-?\d+(\.\d+)?$/)
          .optional()
          .describe("Statement's opening balance, if it shows one."),
        closingBalance: z
          .string()
          .regex(/^-?\d+(\.\d+)?$/)
          .optional()
          .describe("Statement's closing balance, if it shows one."),
        lines: z.array(statementLineSchema).min(1).max(2000),
      },
      outputSchema: {
        account: z.string(),
        currency: z.string(),
        matches: z.array(
          z.object({
            line: z.number().int(),
            transactionId: z.number().int(),
            kind: z.enum(["reference", "exact", "date-differs", "amount-differs"]),
            date: z.string(),
            statementDate: z.string(),
            amount: amountSchema,
            statementAmount: amountSchema,
            payee: z.string(),
            alreadyReconciled: z.boolean(),
          }),
        ),
        missing: z
          .array(
            z.object({
              line: z.number().int(),
              date: z.string(),
              amount: amountSchema,
              reference: z.string(),
              description: z.string(),
            }),
          )
          .describe("On the statement, not in MMEX."),
        duplicates: z.array(
          z.object({
            transactionId: z.number().int(),
            date: z.string(),
            amount: amountSchema,
            payee: z.string(),
            status: z.string(),
            duplicateOf: z.number().int().nullable(),
          }),
        ),
        notOnStatement: z
          .array(
            z.object({
              transactionId: z.number().int(),
              date: z.string(),
              amount: amountSchema,
              payee: z.string(),
              status: z.string(),
              duplicateOf: z.number().int().nullable(),
            }),
          )
          .describe("In MMEX for this period, not on the statement. The user decides."),
        balances: z.object({
          reconciledOpening: amountSchema.describe("MMEX's reconciled balance before the period."),
          statementOpening: amountSchema.nullable(),
          statementNet: amountSchema,
          expectedClosing: amountSchema,
          expectedClosingSource: z.enum(["statement", "statement opening + net", "reconciled opening + net"]),
          projectedReconciled: amountSchema.describe(
            "Reconciled balance once every statement line is reconciled.",
          ),
          difference: amountSchema.describe(
            "projectedReconciled - expectedClosing. 0.00 means the account agrees with the statement.",
          ),
        }),
        suggestedOperations: z.array(operationSchema),
        notes: z.array(z.string()),
        page: pageSchema,
        basis: basisSchema,
      },
      annotations: READ_ONLY_TOOL,
    },
    (args) => {
      const result = reconcileStatement(context.db, context.current(), {
        account: args.account,
        from: args.from,
        to: args.to,
        openingBalance: args.openingBalance,
        closingBalance: args.closingBalance,
        lines: args.lines,
      });
      const money = (m: { units: number; places: number }) => amount(m, result.currency);
      const unmatched = (u: (typeof result.notOnStatement)[number]) => ({ ...u, amount: money(u.amount) });
      const kinds = (kind: string) =>
        result.matches.filter((m) => m.kind === kind || (kind === "exact" && m.kind === "reference")).length;
      return toolResult(
        {
          account: result.account,
          currency: result.currency,
          matches: result.matches.map((m) => ({
            ...m,
            amount: money(m.amount),
            statementAmount: money(m.statementAmount),
          })),
          missing: result.missing.map((m) => ({ ...m, amount: money(m.amount) })),
          duplicates: result.duplicates.map(unmatched),
          notOnStatement: result.notOnStatement.map(unmatched),
          balances: {
            reconciledOpening: money(result.reconciledOpening),
            statementOpening: result.statementOpening === null ? null : money(result.statementOpening),
            statementNet: money(result.statementNet),
            expectedClosing: money(result.expectedClosing),
            expectedClosingSource: result.expectedClosingSource,
            projectedReconciled: money(result.projectedReconciled),
            difference: money(result.difference),
          },
          suggestedOperations: [...result.suggestedOperations],
          notes: [...result.notes],
          page: page({
            returned: args.lines.length,
            limit: 2000,
            offset: 0,
            totalMatching: args.lines.length,
          }),
          basis: accountCurrencyBasis(context),
        },
        `${args.lines.length} statement lines: ${kinds("exact")} matched, ${kinds("date-differs")} with another date, ` +
          `${kinds("amount-differs")} with another amount, ${result.missing.length} missing from MMEX, ` +
          `${result.duplicates.length} duplicates, ${result.notOnStatement.length} not on the statement; ` +
          `difference ${amount(result.difference, result.currency).text} ${result.currency}.`,
      );
    },
  );

  // -------------------------------------------------------------------------
  server.registerTool(
    "mmex_payees",
    {
      title: "Payees",
      description:
        "Payees in the database with the category MMEX remembers for each. Use it to match a statement line to an " +
        "existing payee name before preparing changes, instead of creating a near-duplicate payee.",
      inputSchema: {
        query: z.string().optional().describe("Case-insensitive substring of the payee name."),
        limit: z.number().int().optional().describe("Default 50, max 500."),
        offset: z.number().int().min(0).optional(),
      },
      outputSchema: {
        payees: z.array(
          z.object({
            payeeId: z.number().int(),
            name: z.string(),
            category: z.string().nullable().describe("Remembered category, full path, or null."),
            active: z.boolean(),
          }),
        ),
        page: pageSchema,
      },
      annotations: READ_ONLY_TOOL,
    },
    (args) => {
      const { tree } = context.current();
      const limit = clampLimit(args.limit, 50, 500);
      const offset = Math.max(0, args.offset ?? 0);
      const where = args.query !== undefined ? "WHERE PAYEENAME LIKE @q ESCAPE '\\'" : "";
      const params =
        args.query !== undefined ? { q: `%${args.query.replace(/[\\%_]/g, (c) => `\\${c}`)}%` } : {};
      const total =
        context.db.queryOne<{ n: number }>(`SELECT COUNT(*) n FROM PAYEE_V1 ${where}`, params)?.n ?? 0;
      const rows = context.db.query<{
        PAYEEID: number;
        PAYEENAME: string;
        CATEGID: number | null;
        ACTIVE: number | null;
      }>(
        `SELECT PAYEEID, PAYEENAME, CATEGID, ACTIVE FROM PAYEE_V1 ${where}
          ORDER BY PAYEENAME COLLATE NOCASE LIMIT ${limit} OFFSET ${offset}`,
        params,
      );
      const payees = rows.map((r) => ({
        payeeId: r.PAYEEID,
        name: r.PAYEENAME,
        category: r.CATEGID !== null && r.CATEGID > 0 ? (tree.get(r.CATEGID)?.fullName ?? null) : null,
        active: (r.ACTIVE ?? 1) !== 0,
      }));
      return toolResult(
        { payees, page: page({ returned: payees.length, limit, offset, totalMatching: total }) },
        `${payees.length} of ${total} payees`,
      );
    },
  );
}
