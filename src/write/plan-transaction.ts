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
import { formatMinor, recoverMinor } from "../money/money.js";
import { liveRows } from "../semantics/rules.js";
import type { Book } from "./book.js";
import { normalizeStatus } from "./flows.js";
import { isLinked, isLockedFor, loadTransaction } from "./guards.js";
import type { Operation } from "./operations.js";
import { fold, type Ref, refKey, type Step, shiftDate, type VirtualPayee } from "./plan-types.js";
import { resolveTransaction } from "./resolve-transaction.js";
import { DEFAULT_TIME, TRANSCODE, type TransCode } from "./rows.js";

const CODE_OF = {
  withdrawal: TRANSCODE.withdrawal,
  deposit: TRANSCODE.deposit,
  transfer: TRANSCODE.transfer,
} as const;

/** A payee named in a transaction is created if it does not exist yet. */
function payeeFor(book: Book, step: Step, name: string): VirtualPayee {
  const existing = book.payees.get(fold(name));
  if (existing !== undefined) return existing;
  const created: VirtualPayee = {
    ref: { created: `payee:${fold(name)}` },
    name: name.trim(),
    categoryId: null,
  };
  step.pendingPayees.push(created);
  return created;
}

export function planAddTransaction(
  db: MmexDatabase,
  book: Book,
  step: Step,
  operation: Extract<Operation, { op: "add_transaction" }>,
): void {
  const { report, pending } = step;
  const resolved = resolveTransaction(
    book,
    {
      code: CODE_OF[operation.type],
      account: operation.account,
      toAccount: operation.toAccount,
      date: operation.date,
      time: operation.time,
      amount: operation.amount,
      toAmount: operation.toAmount,
      payee: operation.payee,
      category: operation.category,
      splits: operation.splits,
      number: operation.number,
      notes: operation.notes,
      status: operation.status,
    },
    report,
    (name) => payeeFor(book, step, name),
    step.warnings,
  );
  step.summary = `${operation.type} ${operation.amount ?? "(split total)"} on ${operation.date}, ${operation.account}${
    operation.toAccount !== undefined ? ` -> ${operation.toAccount}` : ""
  }${operation.payee !== undefined ? `, ${operation.payee}` : ""}`;
  if (resolved !== null) {
    const account = book.lookupRef(resolved.account);
    if (account.row !== null) {
      // Same account, same type, same amount, within three days: probably
      // a statement imported twice (D10).
      const candidates = db.query<{ TRANSID: number; TRANSAMOUNT: number }>(
        `SELECT TRANSID, TRANSAMOUNT FROM CHECKINGACCOUNT_V1 t
          WHERE t.ACCOUNTID = ? AND UPPER(IFNULL(t.TRANSCODE, '')) = ? AND ${liveRows("t")}
            AND date(t.TRANSDATE) BETWEEN ? AND ?`,
        [
          account.row.ACCOUNTID,
          resolved.code.toUpperCase(),
          shiftDate(resolved.date, -3),
          shiftDate(resolved.date, 3),
        ],
      );
      step.duplicateOf = candidates
        .filter((c) => recoverMinor(c.TRANSAMOUNT, account.places).units === resolved.amount.units)
        .map((c) => c.TRANSID);
    }
    pending.push({ kind: "add", transaction: resolved });
    book.applyFlows(resolved, 1);
    book.touchDate(account, resolved.date);
    if (resolved.toAccount !== null) book.touchDate(book.lookupRef(resolved.toAccount), resolved.date);
  }
}

export function planEditOrDeleteTransaction(
  db: MmexDatabase,
  book: Book,
  step: Step,
  operation: Extract<Operation, { op: "edit_transaction" | "delete_transaction" }>,
): void {
  const { report, pending } = step;
  step.transactionId = operation.transactionId;
  step.summary = `${operation.op === "edit_transaction" ? "edit" : "delete"} transaction ${operation.transactionId}`;
  if (book.touchedTransactions.has(operation.transactionId)) {
    report.push({
      code: "DUPLICATE_TARGET",
      message: `Transaction ${operation.transactionId} appears in more than one operation of this batch.`,
    });
    return;
  }
  book.touchedTransactions.add(operation.transactionId);
  const row = loadTransaction(db, operation.transactionId);
  if (row === undefined) {
    report.push({ code: "NOT_FOUND", message: `No transaction ${operation.transactionId}.` });
    return;
  }
  if ((row.DELETEDTIME ?? "") !== "") {
    report.push({ code: "DELETED", message: `Transaction ${row.TRANSID} is already in MMEX's trash.` });
    return;
  }
  if (isLinked(db, row)) {
    report.push({
      code: "LINKED_TRANSACTION",
      message: `Transaction ${row.TRANSID} belongs to a stock or asset; change it in Money Manager EX.`,
    });
    return;
  }
  const oldDate = (row.TRANSDATE ?? "").slice(0, 10);
  const oldFrom = book.accountsById.get(row.ACCOUNTID);
  const oldTo =
    row.TRANSCODE.toUpperCase() === "TRANSFER" && row.TOACCOUNTID !== null
      ? book.accountsById.get(row.TOACCOUNTID)
      : undefined;
  for (const account of [oldFrom, oldTo]) {
    if (account?.row && isLockedFor(account.row, oldDate)) {
      report.push({
        code: "STATEMENT_LOCKED",
        message: `"${account.name}" is locked up to ${account.row.STATEMENTDATE}; transaction ${row.TRANSID} (${oldDate}) is inside it.`,
      });
    }
  }
  if (report.length > 0) return;

  // What the stored row is, in words: a person approves this preview, and
  // "edit transaction 1796256468448855" tells them nothing.
  const isTransferRow = row.TRANSCODE.toUpperCase() === "TRANSFER";
  const storedPayee =
    !isTransferRow && row.PAYEEID !== null && row.PAYEEID > 0
      ? book.payeesById.get(row.PAYEEID)?.name
      : undefined;
  const counterpart = isTransferRow ? `-> ${oldTo?.name ?? "?"}` : (storedPayee ?? "(no payee)");
  const storedSplitCount =
    db.queryOne<{ n: number }>("SELECT COUNT(*) n FROM SPLITTRANSACTIONS_V1 WHERE TRANSID = ?", [row.TRANSID])
      ?.n ?? 0;
  const storedCategory =
    storedSplitCount > 0
      ? "(split)"
      : row.CATEGID !== null && row.CATEGID > 0
        ? (book.categoriesById.get(row.CATEGID)?.fullName ?? `(category ${row.CATEGID})`)
        : "(no category)";
  const storedAmountText = oldFrom
    ? formatMinor(recoverMinor(row.TRANSAMOUNT, oldFrom.places))
    : String(row.TRANSAMOUNT);
  const kind = row.TRANSCODE.toLowerCase();

  if (operation.op === "delete_transaction") {
    pending.push({ kind: "delete", id: row.TRANSID });
    book.applyStoredFlows(row, -1);
    step.summary =
      `delete transaction ${row.TRANSID} (${kind} ${storedAmountText} ${oldFrom?.symbol ?? "?"}, ` +
      `${oldFrom?.name ?? "?"}, ${counterpart}, ${storedCategory}, ${oldDate}); ` +
      "MMEX empties its trash after its own retention period";
    return;
  }
  step.summary = `edit transaction ${row.TRANSID} (${kind}, ${oldFrom?.name ?? "?"}, ${counterpart}, ${oldDate})`;

  // Edit: rebuild the whole row from the stored values plus `set`, then
  // validate and encode it exactly like a new one, so derived columns
  // (TOTRANSAMOUNT, the split parent's amount and category) never go stale.
  const set = operation.set;
  const code = (Object.values(TRANSCODE) as string[]).find(
    (c) => c.toUpperCase() === row.TRANSCODE.toUpperCase(),
  ) as TransCode | undefined;
  if (code === undefined || oldFrom === undefined) {
    report.push({
      code: "UNSUPPORTED",
      message: `Transaction ${row.TRANSID} has an unrecognized type or account.`,
    });
    return;
  }
  if (set.category !== undefined && set.splits !== undefined && set.splits !== null) {
    report.push({ code: "NOT_ALLOWED", message: "Give either a category or splits, not both." });
    return;
  }
  const storedSplits = db.query<{
    SPLITTRANSID: number;
    CATEGID: number | null;
    SPLITTRANSAMOUNT: number;
    NOTES: string | null;
  }>(
    "SELECT SPLITTRANSID, CATEGID, SPLITTRANSAMOUNT, NOTES FROM SPLITTRANSACTIONS_V1 WHERE TRANSID = ? ORDER BY SPLITTRANSID",
    [row.TRANSID],
  );
  if (storedSplits.length > 0 && set.category !== undefined && set.splits === undefined) {
    report.push({
      code: "NOT_ALLOWED",
      message: `Transaction ${row.TRANSID} is split; pass splits: null together with category to replace the parts.`,
    });
    return;
  }
  // Fields the edit does not change keep their stored ids (see TransactionInput).
  const keepSplits = set.splits === undefined && storedSplits.length > 0;
  const splitMode =
    set.splits === null ? "none" : set.splits !== undefined ? "new" : keepSplits ? "kept" : "none";
  const storedAmount =
    splitMode !== "none" && set.amount === undefined
      ? undefined
      : formatMinor(recoverMinor(row.TRANSAMOUNT, oldFrom.places));
  const storedToAmount =
    code === TRANSCODE.transfer && oldTo !== undefined
      ? formatMinor(recoverMinor(row.TOTRANSAMOUNT ?? row.TRANSAMOUNT, oldTo.places))
      : undefined;
  const time = (row.TRANSDATE ?? "").slice(11, 19);
  const resolved = resolveTransaction(
    book,
    {
      code,
      account: set.account,
      ...(set.account === undefined ? { accountId: row.ACCOUNTID } : {}),
      toAccount: set.toAccount,
      ...(code === TRANSCODE.transfer && set.toAccount === undefined && row.TOACCOUNTID !== null
        ? { toAccountId: row.TOACCOUNTID }
        : {}),
      date: set.date ?? oldDate,
      time: set.time ?? (/^\d{2}:\d{2}:\d{2}$/.test(time) ? time : undefined),
      amount: set.amount ?? storedAmount,
      toAmount:
        code === TRANSCODE.transfer
          ? (set.toAmount ??
            (set.amount !== undefined || set.toAccount !== undefined ? undefined : storedToAmount))
          : set.toAmount,
      payee: set.payee,
      ...(code !== TRANSCODE.transfer && set.payee === undefined && row.PAYEEID !== null && row.PAYEEID > 0
        ? { payeeId: row.PAYEEID }
        : {}),
      category: set.category,
      ...(splitMode === "none" && set.category === undefined && row.CATEGID !== null && row.CATEGID > 0
        ? { categoryId: row.CATEGID }
        : {}),
      splits: splitMode === "new" ? (set.splits ?? undefined) : undefined,
      ...(splitMode === "kept"
        ? {
            storedSplits: storedSplits.map((part) => ({
              categoryId: part.CATEGID,
              amount: part.SPLITTRANSAMOUNT,
              notes: part.NOTES ?? "",
            })),
          }
        : {}),
      number: set.number ?? row.TRANSACTIONNUMBER ?? "",
      notes: set.notes ?? row.NOTES ?? "",
      status: set.status ?? normalizeStatus(row.STATUS),
    },
    report,
    (name) => payeeFor(book, step, name),
    step.warnings,
  );
  if (resolved !== null) {
    const nameOfPayee = (ref: Ref | null): string =>
      ref === null
        ? "(none)"
        : ([...book.payees.values(), ...step.pendingPayees].find((p) => refKey(p.ref) === refKey(ref))
            ?.name ?? "?");
    const nameOfCategory = (ref: Ref | null): string =>
      ref === null
        ? "(no category)"
        : ([...book.categories.values()].find((c) => refKey(c.ref) === refKey(ref))?.fullName ?? "?");
    const changes: string[] = [];
    const change = (label: string, from: string, to: string): void => {
      if (from !== to) changes.push(`${label} ${from} -> ${to}`);
    };
    const quoted = (text: string): string => JSON.stringify(text);
    const storedTime = /^\d{2}:\d{2}:\d{2}$/.test(time) ? time : DEFAULT_TIME;
    change("date", oldDate, resolved.date);
    change("time", storedTime, resolved.time);
    change("account", oldFrom.name, book.lookupRef(resolved.account).name);
    if (resolved.toAccount !== null)
      change("to account", oldTo?.name ?? "?", book.lookupRef(resolved.toAccount).name);
    change("amount", storedAmountText, formatMinor(resolved.amount));
    if (code === TRANSCODE.transfer && oldTo !== undefined) {
      change(
        "to amount",
        formatMinor(recoverMinor(row.TOTRANSAMOUNT ?? row.TRANSAMOUNT, oldTo.places)),
        formatMinor(resolved.toAmount),
      );
    }
    if (code !== TRANSCODE.transfer) change("payee", storedPayee ?? "(none)", nameOfPayee(resolved.payee));
    if (set.splits !== undefined && resolved.splits.length > 0) {
      changes.push(
        `${storedSplitCount > 0 ? "splits replaced" : `category ${storedCategory} -> split`}: ` +
          resolved.splits
            .map((part) => `${nameOfCategory(part.category)} ${formatMinor(part.amount)}`)
            .join(", "),
      );
    } else if (resolved.splits.length === 0) {
      change("category", storedCategory, nameOfCategory(resolved.category));
    }
    change("number", quoted(row.TRANSACTIONNUMBER ?? ""), quoted(resolved.number));
    change("notes", quoted(row.NOTES ?? ""), quoted(resolved.notes));
    change("status", quoted(normalizeStatus(row.STATUS)), quoted(resolved.status));
    step.summary += changes.length > 0 ? `: ${changes.join("; ")}` : ": no changes";

    // Splits are rewritten only when the edit changes them: rewriting
    // unchanged parts would give them new ids and drop their tags.
    pending.push({
      kind: "edit",
      id: row.TRANSID,
      transaction: resolved,
      replaceSplits: set.splits !== undefined,
    });
    book.applyStoredFlows(row, -1);
    book.applyFlows(resolved, 1);
    book.touchDate(book.lookupRef(resolved.account), resolved.date);
    if (resolved.toAccount !== null) book.touchDate(book.lookupRef(resolved.toAccount), resolved.date);
  }
}
