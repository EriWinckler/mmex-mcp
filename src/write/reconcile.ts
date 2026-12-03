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
import { parseDecimal } from "./amount.js";
import { type AccountRow, isLinked } from "./guards.js";
import type { Operation } from "./operations.js";
import { type Caches, flowOfStored, fold } from "./plan.js";

/**
 * Bank reconciliation, the way Money Manager EX's own reconcile dialog does it
 * (src/dialog/ReconcileDialog.cpp): the statement's opening balance is the
 * account's previous reconciled balance; opening + every cleared item must
 * equal the statement's ending balance; cleared items are marked Reconciled.
 *
 * This module only analyses. It matches the statement lines a bank gave to the
 * rows in MMEX, and returns what differs and the operations that would fix it,
 * ending with record_statement_balance. Writing goes through prepare/commit like any
 * other change, so the user sees and approves it first.
 */

export interface StatementLine {
  readonly date: string;
  /** Signed decimal string: negative = money out of the account. */
  readonly amount: string;
  /** The bank's own id for the line, matched against MMEX notes and number. */
  readonly reference?: string | undefined;
  readonly description?: string | undefined;
}

export interface ReconcileInput {
  readonly account: string;
  readonly from: string;
  readonly to: string;
  readonly openingBalance?: string | undefined;
  readonly closingBalance?: string | undefined;
  readonly lines: readonly StatementLine[];
}

export type MatchKind = "reference" | "exact" | "date-differs" | "amount-differs";

export interface Match {
  readonly line: number;
  readonly transactionId: number;
  readonly kind: MatchKind;
  readonly date: string;
  readonly statementDate: string;
  readonly amount: Minor;
  readonly statementAmount: Minor;
  readonly payee: string;
  readonly alreadyReconciled: boolean;
}

export interface Unmatched {
  readonly transactionId: number;
  readonly date: string;
  readonly amount: Minor;
  readonly payee: string;
  readonly status: string;
  readonly duplicateOf: number | null;
}

export interface ReconcileResult {
  readonly account: string;
  readonly currency: string;
  readonly matches: readonly Match[];
  readonly missing: readonly {
    line: number;
    date: string;
    amount: Minor;
    reference: string;
    description: string;
  }[];
  readonly duplicates: readonly Unmatched[];
  readonly notOnStatement: readonly Unmatched[];
  /** MMEX's reconciled balance before the period: what MMEX's dialog calls the statement opening balance. */
  readonly reconciledOpening: Minor;
  readonly statementOpening: Minor | null;
  readonly statementNet: Minor;
  readonly expectedClosing: Minor;
  readonly expectedClosingSource: "statement" | "statement opening + net" | "reconciled opening + net";
  /** Reconciled balance at `to` once every statement line is reconciled at its statement amount. */
  readonly projectedReconciled: Minor;
  readonly difference: Minor;
  readonly suggestedOperations: readonly Operation[];
  readonly notes: readonly string[];
}

export class ReconcileError extends Error {
  override readonly name = "ReconcileError";
}

interface Row {
  readonly TRANSID: number;
  readonly day: string;
  readonly TRANSCODE: string;
  readonly STATUS: string | null;
  readonly NOTES: string | null;
  readonly TRANSACTIONNUMBER: string | null;
  readonly ACCOUNTID: number;
  readonly TOACCOUNTID: number | null;
  readonly TRANSAMOUNT: number;
  readonly TOTRANSAMOUNT: number | null;
  readonly PAYEENAME: string | null;
  readonly TOACCOUNTNAME: string | null;
  readonly FROMACCOUNTNAME: string | null;
  readonly SPLITCOUNT: number;
}

const DAY = 86_400_000;
/** Shorter references are only matched exactly against the transaction number. */
const MIN_REFERENCE_LENGTH = 6;
const days = (a: string, b: string): number => Math.abs(Date.parse(a) - Date.parse(b)) / DAY;
const shift = (date: string, n: number): string =>
  new Date(Date.parse(date) + n * DAY).toISOString().slice(0, 10);

export function reconcileStatement(db: MmexDatabase, caches: Caches, input: ReconcileInput): ReconcileResult {
  const account = db
    .query<AccountRow>(
      "SELECT ACCOUNTID, ACCOUNTNAME, ACCOUNTTYPE, STATUS, CURRENCYID, INITIALDATE, INITIALBAL, STATEMENTLOCKED, STATEMENTDATE FROM ACCOUNTLIST_V1",
    )
    .find((a) => fold(a.ACCOUNTNAME) === fold(input.account.trim()));
  if (account === undefined)
    throw new ReconcileError(`UNKNOWN_ACCOUNT: No account named "${input.account}".`);
  if (input.from > input.to)
    throw new ReconcileError(`INVALID_PERIOD: from ${input.from} is after to ${input.to}.`);
  const currency = caches.resolver.info(account.CURRENCYID);
  const places = currency?.places ?? caches.resolver.basePlaces;
  const symbol = currency?.symbol ?? "?";
  const minor = (units: number): Minor => ({ units, places });

  const lines = input.lines.map((line, index) => {
    if (line.date < input.from || line.date > input.to) {
      throw new ReconcileError(
        `LINE_OUTSIDE_PERIOD: line ${index} (${line.date}) is outside ${input.from}..${input.to}.`,
      );
    }
    try {
      return { index, ...line, cents: parseDecimal(line.amount, places, { allowNegative: true }).units };
    } catch (error) {
      throw new ReconcileError(`INVALID_AMOUNT: line ${index}: ${(error as Error).message}`);
    }
  });

  // Rows of this account around the period; ±3 days so a date typed wrong is still found.
  const rows = db
    .query<Row>(
      `SELECT t.TRANSID, date(t.TRANSDATE) day, t.TRANSCODE, t.STATUS, t.NOTES, t.TRANSACTIONNUMBER, t.ACCOUNTID,
              t.TOACCOUNTID, t.TRANSAMOUNT, t.TOTRANSAMOUNT, p.PAYEENAME, ta.ACCOUNTNAME AS TOACCOUNTNAME,
              fa.ACCOUNTNAME AS FROMACCOUNTNAME,
              (SELECT COUNT(*) FROM SPLITTRANSACTIONS_V1 s WHERE s.TRANSID = t.TRANSID) AS SPLITCOUNT
         FROM CHECKINGACCOUNT_V1 t
         LEFT JOIN PAYEE_V1 p ON p.PAYEEID = t.PAYEEID
         LEFT JOIN ACCOUNTLIST_V1 ta ON ta.ACCOUNTID = t.TOACCOUNTID
         LEFT JOIN ACCOUNTLIST_V1 fa ON fa.ACCOUNTID = t.ACCOUNTID
        WHERE (t.ACCOUNTID = @id OR (UPPER(t.TRANSCODE) = 'TRANSFER' AND t.TOACCOUNTID = @id))
          AND ${liveRows("t")} AND date(t.TRANSDATE) BETWEEN @lo AND @hi
        ORDER BY date(t.TRANSDATE), t.TRANSID`,
      { id: account.ACCOUNTID, lo: shift(input.from, -3), hi: shift(input.to, 3) },
    )
    .map((row) => {
      const cents = flowOfStored(row, account.ACCOUNTID, places);
      const isTransfer = row.TRANSCODE.toUpperCase() === "TRANSFER";
      const other = row.ACCOUNTID === account.ACCOUNTID ? row.TOACCOUNTNAME : row.FROMACCOUNTNAME;
      return {
        ...row,
        cents,
        label: isTransfer
          ? `transfer ${cents < 0 ? "to" : "from"} ${other ?? "?"}`
          : (row.PAYEENAME ?? "(no payee)"),
      };
    });

  const inPeriod = (day: string): boolean => day >= input.from && day <= input.to;
  const used = new Set<number>();
  const matchOf = new Map<number, { row: (typeof rows)[number]; kind: MatchKind }>();
  const pass = (
    kind: MatchKind,
    accept: (line: (typeof lines)[number], row: (typeof rows)[number]) => boolean,
  ): void => {
    for (const line of lines) {
      if (matchOf.has(line.index)) continue;
      // A row already reconciled in another period belongs to that period's
      // statement: matching it here would move it and break that reconciliation.
      const candidate = rows
        .filter(
          (row) =>
            !used.has(row.TRANSID) &&
            (inPeriod(row.day) || (row.STATUS ?? "").toUpperCase() !== "R") &&
            Math.sign(row.cents) === Math.sign(line.cents) &&
            accept(line, row),
        )
        .sort((a, b) => days(a.day, line.date) - days(b.day, line.date) || a.TRANSID - b.TRANSID)[0];
      if (candidate !== undefined) {
        used.add(candidate.TRANSID);
        matchOf.set(line.index, { row: candidate, kind });
      }
    }
  };
  pass("reference", (line, row) => {
    // A reference is searched for inside notes only when it is long enough to
    // be an identifier: "1" is inside half the notes in any database.
    const ref = line.reference?.trim() ?? "";
    if (ref === "" || days(row.day, line.date) > 3) return false;
    return (
      (row.TRANSACTIONNUMBER ?? "") === ref ||
      (ref.length >= MIN_REFERENCE_LENGTH && (row.NOTES ?? "").includes(ref))
    );
  });
  pass("exact", (line, row) => row.cents === line.cents && row.day === line.date);
  pass("date-differs", (line, row) => row.cents === line.cents && days(row.day, line.date) <= 3);
  // Same day, different amount: only when it is the one unmatched line and the
  // one unmatched row of that sign that day. With two candidates, a guess would
  // propose editing the amount of the wrong transaction.
  const unmatchedLines = (date: string, sign: number) =>
    lines.filter((l) => !matchOf.has(l.index) && l.date === date && Math.sign(l.cents) === sign).length;
  // Identical rows (same amount and payee) are one candidate: picking either is the same edit,
  // and the other is then reported as its duplicate.
  const unmatchedRows = (date: string, sign: number) =>
    new Set(
      rows
        .filter((r) => !used.has(r.TRANSID) && r.day === date && Math.sign(r.cents) === sign)
        .map((r) => `${r.cents}|${r.label}`),
    ).size;
  pass("amount-differs", (line, row) => {
    const sign = Math.sign(line.cents);
    return (
      row.day === line.date &&
      Math.sign(row.cents) === sign &&
      Math.abs(row.cents - line.cents) <= Math.max(10 * 10 ** places, Math.abs(line.cents) / 10) &&
      unmatchedLines(line.date, sign) === 1 &&
      unmatchedRows(row.day, sign) === 1
    );
  });

  const matches: Match[] = [...matchOf.entries()]
    .sort(([a], [b]) => a - b)
    .map(([index, { row, kind }]) => {
      const line = lines[index] as (typeof lines)[number];
      return {
        line: index,
        transactionId: row.TRANSID,
        kind:
          kind === "reference" || kind === "exact"
            ? row.day !== line.date
              ? "date-differs"
              : row.cents !== line.cents
                ? "amount-differs"
                : kind
            : kind,
        date: row.day,
        statementDate: line.date,
        amount: minor(row.cents),
        statementAmount: minor(line.cents),
        payee: row.label,
        alreadyReconciled: (row.STATUS ?? "").toUpperCase() === "R",
      };
    });
  const missing = lines
    .filter((line) => !matchOf.has(line.index))
    .map((line) => ({
      line: line.index,
      date: line.date,
      amount: minor(line.cents),
      reference: line.reference ?? "",
      description: line.description ?? "",
    }));

  const duplicates: Unmatched[] = [];
  const notOnStatement: Unmatched[] = [];
  for (const row of rows) {
    if (used.has(row.TRANSID) || row.day < input.from || row.day > input.to) continue;
    const twin = matches.find(
      (m) => m.amount.units === row.cents && m.payee === row.label && days(m.date, row.day) <= 3,
    );
    const entry: Unmatched = {
      transactionId: row.TRANSID,
      date: row.day,
      amount: minor(row.cents),
      payee: row.label,
      status: row.STATUS ?? "",
      duplicateOf: twin?.transactionId ?? null,
    };
    (twin ? duplicates : notOnStatement).push(entry);
  }

  // Balances, as MMEX's dialog: opening = reconciled balance before the period.
  const initial = recoverMinor(account.INITIALBAL ?? 0, places).units;
  const reconciledBefore = db
    .query<Row>(
      `SELECT t.TRANSCODE, t.ACCOUNTID, t.TOACCOUNTID, t.TRANSAMOUNT, t.TOTRANSAMOUNT FROM CHECKINGACCOUNT_V1 t
        WHERE (t.ACCOUNTID = @id OR (UPPER(t.TRANSCODE) = 'TRANSFER' AND t.TOACCOUNTID = @id))
          AND ${liveRows("t")} AND UPPER(IFNULL(t.STATUS, '')) = 'R' AND date(t.TRANSDATE) < @from`,
      { id: account.ACCOUNTID, from: input.from },
    )
    .reduce((sum, row) => sum + flowOfStored(row, account.ACCOUNTID, places), 0);
  const reconciledOpening = initial + reconciledBefore;
  const statementNet = lines.reduce((sum, line) => sum + line.cents, 0);
  const statementOpening =
    input.openingBalance !== undefined
      ? parseDecimal(input.openingBalance, places, { allowNegative: true }).units
      : null;
  const [expectedClosing, expectedClosingSource] =
    input.closingBalance !== undefined
      ? [parseDecimal(input.closingBalance, places, { allowNegative: true }).units, "statement" as const]
      : statementOpening !== null
        ? [statementOpening + statementNet, "statement opening + net" as const]
        : [reconciledOpening + statementNet, "reconciled opening + net" as const];
  // Rows already reconciled in the period that the statement does not list stay reconciled.
  const strayReconciled = [...duplicates, ...notOnStatement]
    .filter((u) => u.status.toUpperCase() === "R")
    .reduce((sum, u) => sum + u.amount.units, 0);
  const projectedReconciled = reconciledOpening + statementNet + strayReconciled;

  const notes: string[] = [];
  if (statementOpening !== null && statementOpening !== reconciledOpening) {
    notes.push(
      `The statement opens at ${formatMinor(minor(statementOpening))} but MMEX's reconciled balance before ${input.from} is ` +
        `${formatMinor(minor(reconciledOpening))}: an earlier period is not fully reconciled, or the opening balance is wrong.`,
    );
  }
  if (expectedClosingSource !== "statement") {
    notes.push(
      "The statement gave no closing balance, so the expected closing balance is derived: opening + the statement's net movement.",
    );
  }
  if (missing.length > 0) {
    notes.push(
      "Missing lines are not in suggestedOperations: add each with add_transaction (payee and category) and status 'R', before the record_statement_balance.",
    );
  }
  if (notOnStatement.length > 0) {
    notes.push(
      "Rows not on the statement are the user's call: move them, delete them, or leave them unreconciled.",
    );
  }

  // Only edits that are certain and that prepare cleanly. Everything else is a
  // note for the user: nothing is ever deleted or guessed on their behalf.
  const suggestedOperations: Operation[] = [];
  for (const match of matches) {
    const row = rows.find((r) => r.TRANSID === match.transactionId);
    if (row === undefined) continue;
    if (isLinked(db, row)) {
      notes.push(
        `Transaction ${row.TRANSID} is tied to a stock or asset; reconcile it in Money Manager EX (write mode does not edit those).`,
      );
      continue;
    }
    const amountDiffers = match.amount.units !== match.statementAmount.units;
    if (amountDiffers && row.SPLITCOUNT > 0) {
      notes.push(
        `Transaction ${row.TRANSID} is split and the statement shows ${formatMinor(match.statementAmount)}: ` +
          "adjust its parts (edit_transaction with splits) before marking it reconciled.",
      );
      continue;
    }
    const set: { status: "R"; date?: string; amount?: string; toAmount?: string } = { status: "R" };
    if (match.date !== match.statementDate) set.date = match.statementDate;
    if (amountDiffers) {
      const corrected = formatMinor(minor(Math.abs(match.statementAmount.units)));
      // A transfer INTO this account is recorded on its TOTRANSAMOUNT side.
      const incoming = row.TRANSCODE.toUpperCase() === "TRANSFER" && row.TOACCOUNTID === account.ACCOUNTID;
      if (incoming) set.toAmount = corrected;
      else set.amount = corrected;
    }
    if (match.alreadyReconciled && set.date === undefined && !amountDiffers) continue;
    suggestedOperations.push({ op: "edit_transaction", transactionId: match.transactionId, set });
  }
  if (duplicates.length > 0) {
    notes.push(
      "Possible duplicates are listed for the user to check (a purchase the bank posted after the period looks the " +
        "same); nothing is deleted automatically.",
    );
  }
  // MMEX's dialog, on Done: statuses become Reconciled and the ending balance is
  // remembered. It never locks the period; that is a separate account setting.
  suggestedOperations.push({
    op: "record_statement_balance",
    account: account.ACCOUNTNAME,
    endingBalance: formatMinor(minor(expectedClosing)),
  });

  return {
    account: account.ACCOUNTNAME,
    currency: symbol,
    matches,
    missing,
    duplicates,
    notOnStatement,
    reconciledOpening: minor(reconciledOpening),
    statementOpening: statementOpening === null ? null : minor(statementOpening),
    statementNet: minor(statementNet),
    expectedClosing: minor(expectedClosing),
    expectedClosingSource,
    projectedReconciled: minor(projectedReconciled),
    difference: minor(projectedReconciled - expectedClosing),
    suggestedOperations,
    notes,
  };
}
