/*******************************************************
 Copyright (C) 2026 EriWinckler (efwinckler@gmail.com)

 This program is free software; you can redistribute it and/or modify
 it under the terms of the MIT License. See the LICENSE file in the
 root of this project for the full text.

 This program is distributed in the hope that it will be useful,
 but WITHOUT ANY WARRANTY; without even the implied warranty of
 MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.
 ********************************************************/

import type { MmexDatabase } from "../db/connection.js";
import { formatMinor, type Minor, recoverMinor } from "../money/money.js";
import { liveRows } from "../semantics/rules.js";
import { AmountError, parseDecimal } from "./amount.js";
import type { Book } from "./book.js";
import { flowOfStored, normalizeStatus } from "./flows.js";
import type { StoredTransaction } from "./guards.js";
import type { Operation } from "./operations.js";
import {
  fold,
  isValidDate,
  type PlannedWrite,
  type ResolvedTransaction,
  refKey,
  type Step,
} from "./plan-types.js";
import { currencyText, TRANSCODE } from "./rows.js";

export function planLockStatement(
  db: MmexDatabase,
  book: Book,
  step: Step,
  operation: Extract<Operation, { op: "lock_statement" }>,
  operations: readonly Operation[],
  index: number,
  writes: readonly PlannedWrite[],
): void {
  const { report, pending } = step;
  step.summary = `lock "${operation.account}" through ${operation.through}`;
  if (operations.slice(index + 1).some((later) => later.op !== "lock_statement")) {
    report.push({
      code: "LOCK_NOT_LAST",
      message: "lock_statement must come after every other operation in the batch.",
    });
    return;
  }
  const account = book.accounts.get(fold(operation.account));
  if (account === undefined) {
    report.push({ code: "UNKNOWN_ACCOUNT", message: `No account named "${operation.account}".` });
    return;
  }
  if (!isValidDate(operation.through)) {
    report.push({
      code: "INVALID_DATE",
      message: `"${operation.through}" is not a real calendar date.`,
    });
    return;
  }
  // The lock in force: the stored one, or a later one earlier in this same batch.
  const stored =
    (account.row?.STATEMENTLOCKED ?? 0) > 0 ? (account.row?.STATEMENTDATE ?? "").slice(0, 10) : "";
  const lockedThrough = writes.reduce(
    (latest, write) =>
      write.kind === "lock_statement" &&
      refKey(write.account) === refKey(account.ref) &&
      write.through > latest
        ? write.through
        : latest,
    stored,
  );
  if (lockedThrough !== "" && operation.through <= lockedThrough) {
    // A lock only ever moves forward. Unlocking is a human decision, made in MMEX.
    report.push({
      code: "ALREADY_LOCKED",
      message: `"${account.name}" is already locked through ${lockedThrough}; a lock can only move forward.`,
    });
    return;
  }
  let expected: Minor | undefined;
  try {
    expected = parseDecimal(operation.reconciledBalance, account.places, { allowNegative: true });
  } catch (error) {
    if (!(error instanceof AmountError)) throw error;
    report.push({ code: "INVALID_AMOUNT", message: error.message });
    return;
  }

  // Every live transaction of this account up to the lock date, as it
  // will be once the earlier operations of this batch are applied.
  const accountKey = refKey(account.ref);
  type Entry = { readonly label: string; readonly status: string; readonly flow: number };
  const entries = new Map<string, Entry>();
  if (account.row !== null) {
    const accountId = account.row.ACCOUNTID;
    for (const row of db.query<StoredTransaction & { day: string }>(
      `SELECT t.*, date(t.TRANSDATE) day, 1 AS live FROM CHECKINGACCOUNT_V1 t
        WHERE (t.ACCOUNTID = @id OR (UPPER(t.TRANSCODE) = 'TRANSFER' AND t.TOACCOUNTID = @id))
          AND ${liveRows("t")} AND date(t.TRANSDATE) <= @through`,
      { id: accountId, through: operation.through },
    )) {
      entries.set(`e:${row.TRANSID}`, {
        label: `${row.day} transaction ${row.TRANSID}`,
        status: normalizeStatus(row.STATUS),
        flow: flowOfStored(row, accountId, account.places),
      });
    }
  }
  const flowOfResolved = (t: ResolvedTransaction): number => {
    if (t.code === TRANSCODE.transfer) {
      if (t.toAccount !== null && refKey(t.toAccount) === accountKey) return t.toAmount.units;
      return refKey(t.account) === accountKey ? -t.amount.units : 0;
    }
    if (refKey(t.account) !== accountKey) return 0;
    return t.code === TRANSCODE.deposit ? t.amount.units : -t.amount.units;
  };
  const touches = (t: ResolvedTransaction): boolean =>
    refKey(t.account) === accountKey || (t.toAccount !== null && refKey(t.toAccount) === accountKey);
  writes.forEach((write, position) => {
    if (write.kind === "delete") entries.delete(`e:${write.id}`);
    if (write.kind !== "add" && write.kind !== "edit") return;
    const key = write.kind === "edit" ? `e:${write.id}` : `a:${position}`;
    const t = write.transaction;
    if (!touches(t) || t.date > operation.through || t.status === "V") {
      entries.delete(key);
      return;
    }
    entries.set(key, {
      label: `${t.date} ${write.kind === "edit" ? `transaction ${write.id}` : "new transaction"}`,
      status: t.status,
      flow: flowOfResolved(t),
    });
  });

  const open = [...entries.values()].filter((e) => e.status !== "R");
  if (open.length > 0) {
    report.push({
      code: "NOT_RECONCILED",
      message:
        `${open.length} transaction(s) of "${account.name}" up to ${operation.through} would not be reconciled, ` +
        `so the period cannot be closed: ${open
          .slice(0, 5)
          .map((e) => e.label)
          .join(", ")}${open.length > 5 ? ", ..." : ""}.`,
    });
    return;
  }
  const initial =
    account.row !== null
      ? recoverMinor(account.row.INITIALBAL ?? 0, account.places).units
      : account.initialBalance.units;
  const reconciled = [...entries.values()].reduce((sum, e) => sum + e.flow, initial);
  if (reconciled !== expected.units) {
    report.push({
      code: "BALANCE_MISMATCH",
      message:
        `The reconciled balance of "${account.name}" through ${operation.through} would be ` +
        `${formatMinor({ units: reconciled, places: account.places })}, not ${operation.reconciledBalance}.`,
    });
    return;
  }
  step.summary =
    `lock "${account.name}" through ${operation.through}: ${entries.size} reconciled transaction(s), ` +
    `reconciled balance ${formatMinor(expected)} ${account.symbol}`;
  pending.push({
    kind: "lock_statement",
    account: account.ref,
    through: operation.through,
  });
}

/**
 * What MMEX's reconcile dialog keeps when you press Done or Finish later: the
 * statement's ending balance, as text in the currency's format, so the dialog
 * starts from it next time (src/dialog/ReconcileDialog.cpp:939-942).
 */
export function planRecordStatementBalance(
  db: MmexDatabase,
  book: Book,
  step: Step,
  operation: Extract<Operation, { op: "record_statement_balance" }>,
): void {
  const { report, pending } = step;
  step.summary = `remember ${operation.endingBalance} as the last statement ending balance of "${operation.account}"`;
  const account = book.accounts.get(fold(operation.account));
  if (account === undefined) {
    report.push({ code: "UNKNOWN_ACCOUNT", message: `No account named "${operation.account}".` });
    return;
  }
  let ending: Minor;
  try {
    ending = parseDecimal(operation.endingBalance, account.places, { allowNegative: true });
  } catch (error) {
    if (!(error instanceof AmountError)) throw error;
    report.push({ code: "INVALID_AMOUNT", message: error.message });
    return;
  }
  const format = db.queryOne<{
    PFX_SYMBOL: string | null;
    SFX_SYMBOL: string | null;
    DECIMAL_POINT: string | null;
    GROUP_SEPARATOR: string | null;
  }>(
    "SELECT PFX_SYMBOL, SFX_SYMBOL, DECIMAL_POINT, GROUP_SEPARATOR FROM CURRENCYFORMATS_V1 WHERE CURRENCYID = ?",
    [account.currencyId],
  );
  const text = currencyText(
    ending,
    {
      prefix: format?.PFX_SYMBOL ?? "",
      suffix: format?.SFX_SYMBOL ?? "",
      decimalPoint: format?.DECIMAL_POINT ?? ".",
      groupSeparator: format?.GROUP_SEPARATOR ?? "",
    },
    db.liveInfo().get("locale"),
  );
  step.summary = `remember ${text} as the last statement ending balance of "${account.name}" (MMEX's reconcile dialog starts from it)`;
  pending.push({ kind: "record_statement_balance", account: account.ref, text });
}
