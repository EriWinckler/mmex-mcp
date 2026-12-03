/*******************************************************
 Copyright (C) 2026 EriWinckler (efwinckler@gmail.com)

 This program is free software; you can redistribute it and/or modify
 it under the terms of the MIT License. See the LICENSE file in the
 root of this project for the full text.

 This program is distributed in the hope that it will be useful,
 but WITHOUT ANY WARRANTY; without even the implied warranty of
 MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.
 ********************************************************/

import { createHash } from "node:crypto";
import type { MmexDatabase } from "../db/connection.js";
import type { Minor } from "../money/money.js";
import { accountBalances } from "../semantics/analytics.js";
import { Book } from "./book.js";
import { batchProblems } from "./guards.js";
import type { Operation } from "./operations.js";
import { planCreateAccount, planCreateCategory, planCreatePayee } from "./plan-create.js";
import { planLockStatement, planRecordStatementBalance } from "./plan-lock.js";
import { planAddTransaction, planEditOrDeleteTransaction } from "./plan-transaction.js";
import {
  type BalanceChange,
  type Caches,
  fold,
  type OperationResult,
  type PlannedWrite,
  type Preview,
  refKey,
  type Step,
} from "./plan-types.js";
import { localDate } from "./rows.js";

// What other modules and tests import from here.
export { flowOfStored } from "./flows.js";
export type {
  BalanceChange,
  Caches,
  OperationResult,
  PlannedWrite,
  Preview,
  Ref,
  ResolvedSplit,
  ResolvedTransaction,
} from "./plan-types.js";
export { fold } from "./plan-types.js";

/**
 * Turn a batch of operations into a preview: every name resolved, every rule
 * checked, every side effect listed, nothing written.
 *
 * The same function runs again at commit time, inside the write transaction,
 * and the commit goes ahead only if it produces the same hash. That is what
 * makes "the user approved exactly this" true: anything that changed in
 * between (a row MMEX edited, a payee someone renamed) changes the hash.
 */
export function prepareChanges(
  db: MmexDatabase,
  caches: Caches,
  operations: readonly Operation[],
  options: { readonly preparedAt: Date },
): Preview {
  const { resolver } = caches;
  const today = localDate(options.preparedAt);
  const dataVersion = db.dataVersion();
  const problems = batchProblems(db);

  const book = new Book(db, caches);
  const writes: PlannedWrite[] = [];
  const results: OperationResult[] = [];

  // -- operations, in order ---------------------------------------------------
  operations.forEach((operation, index) => {
    const step: Step = {
      report: [],
      warnings: [],
      summary: "",
      transactionId: null,
      duplicateOf: [],
      pending: [],
      pendingPayees: [],
    };

    switch (operation.op) {
      case "create_account":
        planCreateAccount(book, step, operation, today);
        break;
      case "create_category":
        planCreateCategory(book, step, operation);
        break;
      case "create_payee":
        planCreatePayee(book, step, operation);
        break;
      case "add_transaction":
        planAddTransaction(db, book, step, operation);
        break;
      case "lock_statement":
        planLockStatement(db, book, step, operation, operations, index, writes);
        break;
      case "record_statement_balance":
        planRecordStatementBalance(db, book, step, operation);
        break;
      case "edit_transaction":
      case "delete_transaction":
        planEditOrDeleteTransaction(db, book, step, operation);
        break;
    }

    const { report, pending, pendingPayees } = step;
    if (report.length === 0) {
      for (const payee of pendingPayees) {
        if (book.payees.has(fold(payee.name))) continue;
        book.payees.set(fold(payee.name), payee);
        book.newPayees.push(payee.name);
        writes.push({
          kind: "create_payee",
          key: refKey(payee.ref).slice(2),
          name: payee.name,
          category: null,
        });
      }
      writes.push(...pending);
      // MMEX remembers a payee's category when a transaction is saved from its dialog
      // (TrxDialog.cpp:866-874), never when only the status changes: its reconcile
      // dialog and "mark as" save the status alone (ReconcileDialog.cpp:920-936).
      const statusOnly =
        operation.op === "edit_transaction" && Object.keys(operation.set).every((key) => key === "status");
      for (const write of pending) {
        if ((write.kind === "add" || write.kind === "edit") && !statusOnly) {
          book.rememberPayeeCategory(write.transaction);
        }
      }
    }
    const isDuplicate = step.duplicateOf.length > 0;
    const allowed = operation.op === "add_transaction" && operation.allowDuplicate === true;
    const inLockedPeriod = step.warnings.some((w) => w.code === "LOCKED_PERIOD");
    const lockedAllowed =
      (operation.op === "add_transaction" || operation.op === "edit_transaction") &&
      operation.allowLockedPeriod === true;
    results.push({
      index,
      op: operation.op,
      status:
        report.length > 0
          ? "error"
          : isDuplicate && !allowed
            ? "duplicate"
            : inLockedPeriod && !lockedAllowed
              ? "locked-period"
              : "ok",
      summary: step.summary,
      problems: report,
      warnings: step.warnings,
      transactionId: step.transactionId,
      duplicateOf: step.duplicateOf,
    });
  });

  // -- side effects known only after every operation ----------------------------
  const openingDateMoves: { account: string; from: string; to: string }[] = [];
  for (const account of book.accounts.values()) {
    const earliest = book.touchedDates.get(refKey(account.ref));
    if (account.row === null) {
      // A created account opens on the given date, or on its earliest
      // transaction in this batch, or today; never after one of its rows.
      const given = account.initialDate;
      const chosen = given ?? earliest ?? today;
      const final = earliest !== undefined && earliest < chosen ? earliest : chosen;
      if (given !== null && final !== given)
        openingDateMoves.push({ account: account.name, from: given, to: final });
      account.initialDate = final;
      continue;
    }
    // MMEX refuses rows dated before an account's opening date. Its QIF import
    // moves the date back instead, but only in memory (FIXME, "account is
    // changed but not saved", src/import_export/qif_import_gui.cpp:1162-1170);
    // write mode saves the move. An account with no opening date is left alone.
    if (earliest !== undefined && account.initialDate !== null && earliest < account.initialDate) {
      openingDateMoves.push({ account: account.name, from: account.initialDate, to: earliest });
      writes.push({ kind: "set_initial_date", account: account.ref, date: earliest });
    }
  }
  const finalWrites = writes.map((write) =>
    write.kind === "create_account"
      ? { ...write, initialDate: book.lookupRef({ created: write.key }).initialDate ?? today }
      : write,
  );

  const payeeCategoryUpdates: { payee: string; category: string }[] = [];
  for (const { payee, category } of book.payeeMemory.values()) {
    // Unchanged only when an existing payee already remembers this existing category.
    if ("existing" in category.ref && "existing" in payee.ref && payee.categoryId === category.ref.existing)
      continue;
    payeeCategoryUpdates.push({ payee: payee.name, category: category.fullName });
    finalWrites.push({ kind: "set_payee_category", payee: payee.ref, category: category.ref });
  }

  // -- balances -------------------------------------------------------------------
  const current = new Map(
    accountBalances(db, resolver, { includeClosed: true }).accounts.map((a) => [a.accountId, a.balance]),
  );
  const balances: BalanceChange[] = [...book.balanceAccounts.values()]
    .map((account) => {
      const before: Minor =
        account.row !== null
          ? (current.get(account.row.ACCOUNTID) ?? { units: 0, places: account.places })
          : { units: 0, places: account.places };
      const delta = book.deltas.get(refKey(account.ref))?.units ?? 0;
      const opening = account.row === null ? account.initialBalance.units : 0;
      return {
        account: account.name,
        currency: account.symbol,
        before,
        after: { units: before.units + opening + delta, places: account.places },
      };
    })
    .sort((a, b) => a.account.localeCompare(b.account));

  const committable = problems.length === 0 && results.length > 0 && results.every((r) => r.status === "ok");

  return {
    problems,
    operations: results,
    newAccounts: book.newAccounts,
    newCategories: book.newCategories,
    newPayees: book.newPayees,
    payeeCategoryUpdates,
    openingDateMoves,
    balances,
    committable,
    dataVersion,
    hash: createHash("sha256").update(JSON.stringify(finalWrites)).digest("hex"),
    writes: finalWrites,
  };
}
