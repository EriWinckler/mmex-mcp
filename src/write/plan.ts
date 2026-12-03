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
import { formatMinor, type Minor, recoverMinor } from "../money/money.js";
import { accountBalances } from "../semantics/analytics.js";
import type { CategoryTree } from "../semantics/categories.js";
import type { CurrencyResolver } from "../semantics/currency.js";
import { liveRows } from "../semantics/rules.js";
import { AmountError, parseDecimal } from "./amount.js";
import type { Problem } from "./errors.js";
import {
  type AccountRow,
  accountNotWritable,
  batchProblems,
  isLinked,
  isLockedFor,
  loadTransaction,
  type StoredTransaction,
} from "./guards.js";
import type { Operation, SplitInput } from "./operations.js";
import { currencyText, DEFAULT_TIME, localDate, type StatusKey, TRANSCODE, type TransCode } from "./rows.js";

/**
 * Turn a batch of operations into a preview: every name resolved, every rule
 * checked, every side effect listed, nothing written.
 *
 * The same function runs again at commit time, inside the write transaction,
 * and the commit goes ahead only if it produces the same hash. That is what
 * makes "the user approved exactly this" true: anything that changed in
 * between (a row MMEX edited, a payee someone renamed) changes the hash.
 */

/** A row that exists, or one this batch creates (identified by a stable key until it gets an id). */
export type Ref = { readonly existing: number } | { readonly created: string };

export interface ResolvedSplit {
  readonly category: Ref;
  readonly amount: Minor;
  readonly notes: string;
}

export interface ResolvedTransaction {
  readonly code: TransCode;
  readonly account: Ref;
  readonly toAccount: Ref | null;
  readonly payee: Ref | null;
  readonly category: Ref | null;
  readonly amount: Minor;
  readonly toAmount: Minor;
  readonly splits: readonly ResolvedSplit[];
  readonly date: string;
  readonly time: string;
  readonly number: string;
  readonly notes: string;
  readonly status: StatusKey;
}

export type PlannedWrite =
  | {
      readonly kind: "create_account";
      readonly key: string;
      readonly name: string;
      readonly type: string;
      readonly currencyId: number;
      readonly initialBalance: Minor;
      readonly initialDate: string;
      readonly accountNumber: string;
      readonly notes: string;
      /**
       * STATEMENTDATE and PAYMENTDUEDATE. MMEX's account dialog saves its two
       * date pickers, which default to today, so a new account gets today in
       * both even when nothing is locked (src/dialog/AccountDialog.cpp:695, 699;
       * confirmed in a file MMEX 1.9.4 created).
       */
      readonly dialogDate: string;
    }
  | {
      readonly kind: "create_category";
      readonly key: string;
      readonly name: string;
      readonly parent: Ref | null;
    }
  | {
      readonly kind: "create_payee";
      readonly key: string;
      readonly name: string;
      readonly category: Ref | null;
    }
  | { readonly kind: "add"; readonly transaction: ResolvedTransaction }
  | {
      readonly kind: "edit";
      readonly id: number;
      readonly transaction: ResolvedTransaction;
      readonly replaceSplits: boolean;
    }
  | { readonly kind: "delete"; readonly id: number }
  | {
      readonly kind: "lock_statement";
      readonly account: Ref;
      readonly through: string;
      /** The statement ending balance as MMEX's reconcile dialog stores it, so the dialog pre-fills it. */
      readonly endBalanceText: string;
    }
  | { readonly kind: "set_payee_category"; readonly payee: Ref; readonly category: Ref }
  | { readonly kind: "set_initial_date"; readonly account: Ref; readonly date: string };

export interface OperationResult {
  readonly index: number;
  readonly op: string;
  readonly status: "ok" | "error" | "duplicate";
  readonly summary: string;
  readonly problems: readonly Problem[];
  readonly transactionId: number | null;
  readonly duplicateOf: readonly number[];
}

export interface BalanceChange {
  readonly account: string;
  readonly currency: string;
  readonly before: Minor;
  readonly after: Minor;
}

export interface Preview {
  readonly problems: readonly Problem[];
  readonly operations: readonly OperationResult[];
  readonly newAccounts: readonly string[];
  readonly newCategories: readonly string[];
  readonly newPayees: readonly string[];
  readonly payeeCategoryUpdates: readonly { payee: string; category: string }[];
  readonly openingDateMoves: readonly { account: string; from: string; to: string }[];
  readonly balances: readonly BalanceChange[];
  readonly committable: boolean;
  /** The read handle's PRAGMA data_version when this preview was made. */
  readonly dataVersion: number;
  /** SHA-256 of the canonical plan; a commit requires the same value. */
  readonly hash: string;
  /** What the commit will write, in order. Internal; not sent to the client. */
  readonly writes: readonly PlannedWrite[];
}

export interface Caches {
  readonly resolver: CurrencyResolver;
  readonly tree: CategoryTree;
}

// ---------------------------------------------------------------------------

/**
 * ASCII-only case folding, which is exactly what SQLite's NOCASE does: MMEX's
 * UNIQUE constraints treat 'Cafe' and 'CAFE' as the same name but 'é' and 'É'
 * as different ones. toLowerCase() would merge names the database keeps apart.
 */
export function fold(name: string): string {
  // No trim: NOCASE does not trim either, so "Wallet" and "Wallet " are two
  // rows MMEX allows. Names coming from the tool input are trimmed by its schema.
  return name.replace(/[A-Z]/g, (c) => c.toLowerCase());
}

function refKey(ref: Ref): string {
  return "existing" in ref ? `e:${ref.existing}` : `c:${ref.created}`;
}

function isValidDate(date: string): boolean {
  const [y, m, d] = date.split("-").map(Number);
  if (y === undefined || m === undefined || d === undefined) return false;
  const probe = new Date(Date.UTC(y, m - 1, d));
  return probe.getUTCFullYear() === y && probe.getUTCMonth() === m - 1 && probe.getUTCDate() === d;
}

function shiftDate(date: string, days: number): string {
  const [y, m, d] = date.split("-").map(Number) as [number, number, number];
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}

interface VirtualAccount {
  readonly ref: Ref;
  readonly name: string;
  readonly row: AccountRow | null;
  readonly currencyId: number;
  readonly places: number;
  readonly symbol: string;
  /** For a created account, the date it will get (may still move back). */
  initialDate: string | null;
  readonly explicitInitialDate: boolean;
  readonly initialBalance: Minor;
}

interface VirtualCategory {
  readonly ref: Ref;
  readonly fullName: string;
  readonly active: boolean;
}

interface VirtualPayee {
  readonly ref: Ref;
  readonly name: string;
  categoryId: number | null;
}

interface TransactionInput {
  readonly code: TransCode;
  readonly account: string | undefined;
  readonly toAccount: string | undefined;
  readonly date: string | undefined;
  readonly time: string | undefined;
  readonly amount: string | undefined;
  readonly toAmount: string | undefined;
  readonly payee: string | undefined;
  readonly category: string | undefined;
  readonly splits: readonly SplitInput[] | undefined;
  readonly number: string | undefined;
  readonly notes: string | undefined;
  readonly status: StatusKey | undefined;
  /**
   * Edits only: the stored ids of fields the edit does not change. They are
   * kept as ids, never turned into a name and looked up again: two different
   * rows can share a name once trimmed (NOCASE allows "Wallet" and "Wallet "),
   * and with a user-chosen category delimiter a root "Self-care" and "Self" >
   * "care" print the same path.
   */
  readonly accountId?: number;
  readonly toAccountId?: number;
  readonly payeeId?: number;
  readonly categoryId?: number;
  readonly storedSplits?: readonly { categoryId: number | null; amount: number; notes: string }[];
}

const CODE_OF = {
  withdrawal: TRANSCODE.withdrawal,
  deposit: TRANSCODE.deposit,
  transfer: TRANSCODE.transfer,
} as const;

export function prepareChanges(
  db: MmexDatabase,
  caches: Caches,
  operations: readonly Operation[],
  options: { readonly preparedAt: Date },
): Preview {
  const { resolver, tree } = caches;
  const today = localDate(options.preparedAt);
  const dataVersion = db.dataVersion();
  const problems = batchProblems(db);

  // -- what exists now ------------------------------------------------------
  const accounts = new Map<string, VirtualAccount>();
  const accountsById = new Map<number, VirtualAccount>();
  for (const row of db.query<AccountRow>(
    `SELECT ACCOUNTID, ACCOUNTNAME, ACCOUNTTYPE, STATUS, CURRENCYID, INITIALDATE, INITIALBAL, STATEMENTLOCKED, STATEMENTDATE
       FROM ACCOUNTLIST_V1`,
  )) {
    const currency = resolver.info(row.CURRENCYID);
    const account: VirtualAccount = {
      ref: { existing: row.ACCOUNTID },
      name: row.ACCOUNTNAME,
      row,
      currencyId: row.CURRENCYID,
      places: currency?.places ?? resolver.basePlaces,
      symbol: currency?.symbol ?? "?",
      initialDate: row.INITIALDATE !== null && row.INITIALDATE !== "" ? row.INITIALDATE.slice(0, 10) : null,
      explicitInitialDate: true,
      initialBalance: { units: 0, places: currency?.places ?? resolver.basePlaces },
    };
    accounts.set(fold(row.ACCOUNTNAME), account);
    accountsById.set(row.ACCOUNTID, account);
  }

  const payees = new Map<string, VirtualPayee>();
  const payeesById = new Map<number, VirtualPayee>();
  for (const row of db.query<{ PAYEEID: number; PAYEENAME: string; CATEGID: number | null }>(
    "SELECT PAYEEID, PAYEENAME, CATEGID FROM PAYEE_V1",
  )) {
    const payee: VirtualPayee = {
      ref: { existing: row.PAYEEID },
      name: row.PAYEENAME,
      categoryId: row.CATEGID,
    };
    payees.set(fold(row.PAYEENAME), payee);
    payeesById.set(row.PAYEEID, payee);
  }

  // Categories are keyed by (parent, folded name), mirroring UNIQUE(CATEGNAME, PARENTID).
  const categories = new Map<string, VirtualCategory>();
  for (const node of tree.all()) {
    const parent = node.parentId > 0 ? `e:${node.parentId}` : "root";
    categories.set(`${parent}\u0000${fold(node.name)}`, {
      ref: { existing: node.id },
      fullName: node.fullName,
      active: node.active,
    });
  }
  const categoriesById = new Map<number, VirtualCategory>();
  for (const category of categories.values()) {
    if ("existing" in category.ref) categoriesById.set(category.ref.existing, category);
  }
  const splitPath = (path: string): string[] => {
    const separators = tree.delimiter === ":" ? [":"] : [tree.delimiter, ":"];
    let parts = [path];
    for (const sep of separators) parts = parts.flatMap((p) => p.split(sep));
    return parts.map((p) => p.trim());
  };
  const findCategory = (path: string): VirtualCategory | undefined => {
    const segments = splitPath(path);
    if (segments.some((s) => s === "")) return undefined;
    let parent = "root";
    let found: VirtualCategory | undefined;
    for (const segment of segments) {
      found = categories.get(`${parent}\u0000${fold(segment)}`);
      if (found === undefined) return undefined;
      parent = refKey(found.ref);
    }
    return found;
  };

  // -- accumulated plan -----------------------------------------------------
  const writes: PlannedWrite[] = [];
  const results: OperationResult[] = [];
  const newAccounts: string[] = [];
  const newCategories: string[] = [];
  const newPayees: string[] = [];
  const payeeMemory = new Map<string, { payee: VirtualPayee; category: VirtualCategory }>();
  const touchedDates = new Map<string, string>(); // account ref key -> earliest transaction date
  const deltas = new Map<string, Minor>(); // account ref key -> net change
  const touchedTransactions = new Set<number>();
  const balanceAccounts = new Map<string, VirtualAccount>();

  const addDelta = (account: VirtualAccount, units: number): void => {
    const key = refKey(account.ref);
    balanceAccounts.set(key, account);
    const current = deltas.get(key) ?? { units: 0, places: account.places };
    deltas.set(key, { units: current.units + units, places: account.places });
  };
  const touchDate = (account: VirtualAccount, date: string): void => {
    const key = refKey(account.ref);
    const current = touchedDates.get(key);
    if (current === undefined || date < current) touchedDates.set(key, date);
  };

  const resolveTransaction = (
    input: TransactionInput,
    report: Problem[],
    existingPayeeAllowed: (name: string) => VirtualPayee | undefined,
  ): ResolvedTransaction | null => {
    const before = report.length;
    const isTransfer = input.code === TRANSCODE.transfer;

    const account =
      input.accountId !== undefined
        ? accountsById.get(input.accountId)
        : input.account === undefined
          ? undefined
          : accounts.get(fold(input.account));
    if (account === undefined) {
      report.push({
        code: "UNKNOWN_ACCOUNT",
        message:
          input.accountId !== undefined
            ? `The transaction's account ${input.accountId} no longer exists.`
            : `No account named "${input.account ?? ""}".`,
      });
    } else if (account.row !== null) {
      const why = accountNotWritable(account.row);
      if (why !== null)
        report.push({ code: "ACCOUNT_NOT_WRITABLE", message: `Account "${account.name}" ${why}.` });
    }

    let toAccount: VirtualAccount | undefined;
    if (isTransfer) {
      toAccount =
        input.toAccountId !== undefined
          ? accountsById.get(input.toAccountId)
          : input.toAccount === undefined
            ? undefined
            : accounts.get(fold(input.toAccount));
      if (input.toAccount === undefined && input.toAccountId === undefined) {
        report.push({ code: "MISSING_FIELD", message: "A transfer needs toAccount." });
      } else if (toAccount === undefined) {
        report.push({
          code: "UNKNOWN_ACCOUNT",
          message:
            input.toAccountId !== undefined
              ? `The transaction's destination account ${input.toAccountId} no longer exists.`
              : `No account named "${input.toAccount}".`,
        });
      } else if (account !== undefined && refKey(toAccount.ref) === refKey(account.ref)) {
        // MMEX's dialog requires a different account (src/dialog/TrxDialog.cpp:878-886).
        report.push({ code: "SAME_ACCOUNT", message: "A transfer must go to a different account." });
      } else if (toAccount.row !== null) {
        const why = accountNotWritable(toAccount.row);
        if (why !== null)
          report.push({ code: "ACCOUNT_NOT_WRITABLE", message: `Account "${toAccount.name}" ${why}.` });
      }
      if (input.payee !== undefined) {
        report.push({ code: "NOT_ALLOWED", message: "A transfer has no payee (MMEX stores -1)." });
      }
      if (input.splits !== undefined && input.splits.length > 0) {
        // The split button is disabled for transfers (src/dialog/TrxDialog.cpp:727).
        report.push({ code: "NOT_ALLOWED", message: "A transfer cannot be split." });
      }
    } else {
      if (input.toAccount !== undefined || input.toAmount !== undefined) {
        report.push({ code: "NOT_ALLOWED", message: "toAccount and toAmount are only for transfers." });
      }
      if (input.payee === undefined && input.payeeId === undefined) {
        // MMEX rejects an empty payee on withdrawals and deposits (src/dialog/TrxDialog.cpp:832-837).
        report.push({ code: "MISSING_FIELD", message: "A withdrawal or deposit needs a payee." });
      }
    }

    const date = input.date;
    if (date === undefined || !isValidDate(date)) {
      report.push({ code: "INVALID_DATE", message: `"${date ?? ""}" is not a real calendar date.` });
    }

    const hasSplits =
      (input.splits !== undefined && input.splits.length > 0) ||
      (input.storedSplits !== undefined && input.storedSplits.length > 0);
    let category: VirtualCategory | undefined;
    if (hasSplits && input.category !== undefined) {
      report.push({ code: "NOT_ALLOWED", message: "Give either a category or splits, not both." });
    } else if (!hasSplits) {
      if (input.categoryId !== undefined) {
        category = categoriesById.get(input.categoryId);
        if (category === undefined) {
          report.push({
            code: "UNKNOWN_CATEGORY",
            message: `The transaction's category ${input.categoryId} is not in the category tree; set category.`,
          });
        }
      } else if (input.category === undefined) {
        // Every non-split transaction needs a category, transfers included
        // (src/dialog/TrxDialog.cpp:819-829).
        report.push({ code: "MISSING_FIELD", message: "A category is required (or splits)." });
      } else {
        category = findCategory(input.category);
        if (category === undefined) {
          report.push({
            code: "UNKNOWN_CATEGORY",
            message: `No category "${input.category}". Create it first with create_category in this batch.`,
          });
        }
      }
    }

    const splits: ResolvedSplit[] = [];
    let amount: Minor | undefined;
    if (account !== undefined) {
      try {
        if (hasSplits) {
          let total = 0;
          for (const part of input.storedSplits ?? []) {
            // Unchanged parts keep their category id; the amount is recovered
            // at the account's precision.
            const value = recoverMinor(part.amount, account.places);
            const partCategory = part.categoryId !== null ? categoriesById.get(part.categoryId) : undefined;
            if (partCategory === undefined) {
              report.push({
                code: "UNKNOWN_CATEGORY",
                message: `A split part's category ${part.categoryId ?? "(none)"} is not in the category tree; give splits.`,
              });
            } else {
              splits.push({ category: partCategory.ref, amount: value, notes: part.notes });
            }
            total += value.units;
          }
          for (const part of input.splits ?? []) {
            const value = parseDecimal(part.amount, account.places, { allowNegative: true });
            if (value.units === 0) {
              report.push({ code: "INVALID_AMOUNT", message: "A split part cannot be zero." });
            }
            const partCategory = findCategory(part.category);
            if (partCategory === undefined) {
              report.push({ code: "UNKNOWN_CATEGORY", message: `No category "${part.category}" (split).` });
            } else {
              splits.push({ category: partCategory.ref, amount: value, notes: part.notes ?? "" });
            }
            total += value.units;
          }
          if (total <= 0) {
            // The split total must be positive (src/dialog/SplitDialog.cpp:417-424).
            report.push({ code: "INVALID_AMOUNT", message: "Split parts must add up to a positive total." });
          }
          if (input.amount !== undefined) {
            const stated = parseDecimal(input.amount, account.places);
            if (stated.units !== total) {
              report.push({
                code: "SPLIT_MISMATCH",
                message: `Split parts add up to ${formatMinor({ units: total, places: account.places })}, not ${input.amount}.`,
              });
            }
          }
          // The parent amount is the split total (src/dialog/TrxDialog.cpp:691-697).
          amount = { units: total, places: account.places };
        } else if (input.amount === undefined) {
          report.push({ code: "MISSING_FIELD", message: "An amount is required." });
        } else {
          amount = parseDecimal(input.amount, account.places);
          if (amount.units === 0)
            report.push({ code: "INVALID_AMOUNT", message: "The amount cannot be zero." });
        }
      } catch (error) {
        if (!(error instanceof AmountError)) throw error;
        report.push({ code: "INVALID_AMOUNT", message: error.message });
      }
    }

    let toAmount: Minor | undefined = amount;
    if (isTransfer && account !== undefined && toAccount !== undefined && amount !== undefined) {
      try {
        if (input.toAmount !== undefined) {
          toAmount = parseDecimal(input.toAmount, toAccount.places);
          if (toAmount.units === 0)
            report.push({ code: "INVALID_AMOUNT", message: "toAmount cannot be zero." });
        } else if (toAccount.currencyId !== account.currencyId) {
          // MMEX only warns here and copies the amount across currencies
          // (src/dialog/TrxDialog.cpp:1417-1430); write mode refuses instead.
          report.push({
            code: "MISSING_FIELD",
            message: `"${account.name}" (${account.symbol}) and "${toAccount.name}" (${toAccount.symbol}) differ in currency; give toAmount.`,
          });
        } else {
          toAmount = { units: amount.units, places: toAccount.places };
        }
      } catch (error) {
        if (!(error instanceof AmountError)) throw error;
        report.push({ code: "INVALID_AMOUNT", message: error.message });
      }
    }

    let payee: VirtualPayee | undefined;
    if (!isTransfer && input.payeeId !== undefined) {
      payee = payeesById.get(input.payeeId);
      if (payee === undefined) {
        report.push({
          code: "UNKNOWN_PAYEE",
          message: `The transaction's payee ${input.payeeId} no longer exists; set payee.`,
        });
      }
    } else if (!isTransfer && input.payee !== undefined) {
      payee = existingPayeeAllowed(input.payee);
    }

    if (
      date !== undefined &&
      account?.row !== null &&
      account !== undefined &&
      isLockedFor(account.row, date)
    ) {
      report.push({
        code: "STATEMENT_LOCKED",
        message: `"${account.name}" is locked up to its statement date ${account.row.STATEMENTDATE}; ${date} is inside it.`,
      });
    }
    if (
      date !== undefined &&
      toAccount?.row !== null &&
      toAccount !== undefined &&
      isLockedFor(toAccount.row, date)
    ) {
      report.push({
        code: "STATEMENT_LOCKED",
        message: `"${toAccount.name}" is locked up to its statement date ${toAccount.row.STATEMENTDATE}; ${date} is inside it.`,
      });
    }

    if (report.length > before || account === undefined || amount === undefined || date === undefined)
      return null;
    if (isTransfer && (toAccount === undefined || toAmount === undefined)) return null;

    return {
      code: input.code,
      account: account.ref,
      toAccount: isTransfer && toAccount !== undefined ? toAccount.ref : null,
      payee: payee?.ref ?? null,
      category: category?.ref ?? null,
      amount,
      toAmount: toAmount ?? amount,
      splits,
      date,
      time: input.time ?? DEFAULT_TIME,
      number: input.number ?? "",
      notes: input.notes ?? "",
      status: input.status ?? "",
    };
  };

  /** Flow of a resolved transaction per account; void rows move nothing (liveRows). */
  const applyFlows = (t: ResolvedTransaction, sign: 1 | -1): void => {
    if (t.status === "V") return;
    const from = lookupRef(t.account);
    if (t.code === TRANSCODE.deposit) addDelta(from, sign * t.amount.units);
    else addDelta(from, -sign * t.amount.units);
    if (t.code === TRANSCODE.transfer && t.toAccount !== null)
      addDelta(lookupRef(t.toAccount), sign * t.toAmount.units);
  };
  const lookupRef = (ref: Ref): VirtualAccount => {
    if ("existing" in ref) {
      const found = accountsById.get(ref.existing);
      if (found !== undefined) return found;
    } else {
      for (const account of accounts.values()) if (refKey(account.ref) === refKey(ref)) return account;
    }
    throw new Error("internal: unresolved account reference");
  };

  /** Old flow of a stored row (edit/delete), in each account's own currency. */
  const applyStoredFlows = (row: StoredTransaction, sign: 1 | -1): void => {
    if (row.live !== 1) return;
    const from = accountsById.get(row.ACCOUNTID);
    if (from === undefined) return;
    const code = row.TRANSCODE.toUpperCase();
    const amount = recoverMinor(row.TRANSAMOUNT, from.places).units;
    if (code === "TRANSFER") {
      if (row.ACCOUNTID === row.TOACCOUNTID) return;
      addDelta(from, -sign * amount);
      const to = row.TOACCOUNTID !== null ? accountsById.get(row.TOACCOUNTID) : undefined;
      if (to !== undefined) addDelta(to, sign * recoverMinor(row.TOTRANSAMOUNT ?? 0, to.places).units);
    } else if (code === "DEPOSIT") {
      addDelta(from, sign * amount);
    } else {
      addDelta(from, -sign * amount);
    }
  };

  const rememberPayeeCategory = (t: ResolvedTransaction): void => {
    // MMEX's default (TRANSACTION_CATEGORY_NONE = LASTUSED): saving a
    // non-transfer, non-split transaction with an active category makes it the
    // payee's remembered category (src/dialog/TrxDialog.cpp:866-874).
    if (t.code === TRANSCODE.transfer || t.splits.length > 0 || t.payee === null || t.category === null)
      return;
    const category = [...categories.values()].find((c) => refKey(c.ref) === refKey(t.category as Ref));
    const payee = [...payees.values()].find((p) => refKey(p.ref) === refKey(t.payee as Ref));
    if (category === undefined || payee === undefined || !category.active) return;
    payeeMemory.set(refKey(payee.ref), { payee, category });
  };

  // -- operations, in order ---------------------------------------------------
  operations.forEach((operation, index) => {
    const report: Problem[] = [];
    let summary = "";
    let transactionId: number | null = null;
    let duplicateOf: number[] = [];
    const pending: PlannedWrite[] = [];
    const pendingPayees: VirtualPayee[] = [];

    // A payee named in a transaction is created if it does not exist yet.
    const payeeFor = (name: string): VirtualPayee => {
      const existing = payees.get(fold(name));
      if (existing !== undefined) return existing;
      const created: VirtualPayee = {
        ref: { created: `payee:${fold(name)}` },
        name: name.trim(),
        categoryId: null,
      };
      pendingPayees.push(created);
      return created;
    };

    switch (operation.op) {
      case "create_account": {
        const accountName = operation.name.trim();
        if (accounts.has(fold(accountName))) {
          report.push({ code: "NAME_EXISTS", message: `An account named "${accountName}" already exists.` });
        }
        const currency =
          operation.currency === undefined
            ? resolver.base
            : resolver.all().find((c) => fold(c.symbol) === fold(operation.currency as string));
        if (currency === undefined) {
          report.push({
            code: "UNKNOWN_CURRENCY",
            message:
              operation.currency === undefined
                ? "The database has no base currency set; give currency."
                : `No currency with symbol "${operation.currency}" in this database.`,
          });
        }
        if (operation.initialDate !== undefined && !isValidDate(operation.initialDate)) {
          report.push({
            code: "INVALID_DATE",
            message: `"${operation.initialDate}" is not a real calendar date.`,
          });
        }
        let initialBalance: Minor = { units: 0, places: currency?.places ?? 2 };
        if (currency !== undefined && operation.initialBalance !== undefined) {
          try {
            initialBalance = parseDecimal(operation.initialBalance, currency.places, { allowNegative: true });
          } catch (error) {
            if (!(error instanceof AmountError)) throw error;
            report.push({ code: "INVALID_AMOUNT", message: error.message });
          }
        }
        summary = `create ${operation.type} account "${accountName}" (${currency?.symbol ?? "?"})`;
        if (report.length === 0 && currency !== undefined) {
          const account: VirtualAccount = {
            ref: { created: `account:${fold(accountName)}` },
            name: accountName,
            row: null,
            currencyId: currency.id,
            places: currency.places,
            symbol: currency.symbol,
            initialDate: operation.initialDate ?? null,
            explicitInitialDate: operation.initialDate !== undefined,
            initialBalance,
          };
          accounts.set(fold(accountName), account);
          balanceAccounts.set(refKey(account.ref), account);
          newAccounts.push(accountName);
          pending.push({
            kind: "create_account",
            key: `account:${fold(accountName)}`,
            name: accountName,
            type: operation.type,
            currencyId: currency.id,
            initialBalance,
            initialDate: "", // filled in once every transaction date is known
            accountNumber: operation.accountNumber ?? "",
            notes: operation.notes ?? "",
            dialogDate: today,
          });
        }
        break;
      }

      case "create_category": {
        const segments = splitPath(operation.path);
        summary = `create category "${segments.join(tree.delimiter)}"`;
        if (segments.some((s) => s === "")) {
          report.push({ code: "INVALID_NAME", message: `"${operation.path}" has an empty level.` });
          break;
        }
        let parent = "root";
        let parentRef: Ref | null = null;
        const shown: string[] = [];
        let createdCount = 0;
        for (const segment of segments) {
          shown.push(segment);
          const key = `${parent}\u0000${fold(segment)}`;
          let node = categories.get(key);
          if (node === undefined) {
            // Registered immediately: the only error this operation can still
            // raise (the whole path already exists) means nothing was created.
            node = {
              ref: { created: `category:${key}` },
              fullName: shown.join(tree.delimiter),
              active: true,
            };
            categories.set(key, node);
            newCategories.push(node.fullName);
            pending.push({
              kind: "create_category",
              key: `category:${key}`,
              name: segment,
              parent: parentRef,
            });
            createdCount++;
          }
          parent = refKey(node.ref);
          parentRef = node.ref;
        }
        if (createdCount === 0) {
          report.push({
            code: "NAME_EXISTS",
            message: `Category "${shown.join(tree.delimiter)}" already exists.`,
          });
        }
        break;
      }

      case "create_payee": {
        const payeeName = operation.name.trim();
        summary = `create payee "${payeeName}"`;
        if (payees.has(fold(payeeName))) {
          report.push({ code: "NAME_EXISTS", message: `A payee named "${payeeName}" already exists.` });
        }
        let category: VirtualCategory | undefined;
        if (operation.category !== undefined) {
          category = findCategory(operation.category);
          if (category === undefined) {
            report.push({ code: "UNKNOWN_CATEGORY", message: `No category "${operation.category}".` });
          }
        }
        if (report.length === 0) {
          const payee: VirtualPayee = {
            ref: { created: `payee:${fold(payeeName)}` },
            name: payeeName,
            categoryId: null,
          };
          payees.set(fold(payeeName), payee);
          newPayees.push(payeeName);
          pending.push({
            kind: "create_payee",
            key: `payee:${fold(payeeName)}`,
            name: payeeName,
            category: category?.ref ?? null,
          });
        }
        break;
      }

      case "add_transaction": {
        const resolved = resolveTransaction(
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
          payeeFor,
        );
        summary = `${operation.type} ${operation.amount ?? "(split total)"} on ${operation.date}, ${operation.account}${
          operation.toAccount !== undefined ? ` -> ${operation.toAccount}` : ""
        }${operation.payee !== undefined ? `, ${operation.payee}` : ""}`;
        if (resolved !== null) {
          const account = lookupRef(resolved.account);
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
            duplicateOf = candidates
              .filter((c) => recoverMinor(c.TRANSAMOUNT, account.places).units === resolved.amount.units)
              .map((c) => c.TRANSID);
          }
          pending.push({ kind: "add", transaction: resolved });
          applyFlows(resolved, 1);
          touchDate(account, resolved.date);
          if (resolved.toAccount !== null) touchDate(lookupRef(resolved.toAccount), resolved.date);
        }
        break;
      }

      case "lock_statement": {
        summary = `lock "${operation.account}" through ${operation.through}`;
        if (operations.slice(index + 1).some((later) => later.op !== "lock_statement")) {
          report.push({
            code: "LOCK_NOT_LAST",
            message: "lock_statement must come after every other operation in the batch.",
          });
          break;
        }
        const account = accounts.get(fold(operation.account));
        if (account === undefined) {
          report.push({ code: "UNKNOWN_ACCOUNT", message: `No account named "${operation.account}".` });
          break;
        }
        if (!isValidDate(operation.through)) {
          report.push({
            code: "INVALID_DATE",
            message: `"${operation.through}" is not a real calendar date.`,
          });
          break;
        }
        const lockedThrough = (account.row?.STATEMENTDATE ?? "").slice(0, 10);
        if (
          (account.row?.STATEMENTLOCKED ?? 0) > 0 &&
          lockedThrough !== "" &&
          operation.through <= lockedThrough
        ) {
          // A lock only ever moves forward. Unlocking is a human decision, made in MMEX.
          report.push({
            code: "ALREADY_LOCKED",
            message: `"${account.name}" is already locked through ${lockedThrough}; a lock can only move forward.`,
          });
          break;
        }
        let expected: Minor | undefined;
        try {
          expected = parseDecimal(operation.reconciledBalance, account.places, { allowNegative: true });
        } catch (error) {
          if (!(error instanceof AmountError)) throw error;
          report.push({ code: "INVALID_AMOUNT", message: error.message });
          break;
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
          break;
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
          break;
        }
        summary =
          `lock "${account.name}" through ${operation.through}: ${entries.size} reconciled transaction(s), ` +
          `reconciled balance ${formatMinor(expected)} ${account.symbol}`;
        const format = db.queryOne<{
          PFX_SYMBOL: string | null;
          SFX_SYMBOL: string | null;
          DECIMAL_POINT: string | null;
          GROUP_SEPARATOR: string | null;
        }>(
          "SELECT PFX_SYMBOL, SFX_SYMBOL, DECIMAL_POINT, GROUP_SEPARATOR FROM CURRENCYFORMATS_V1 WHERE CURRENCYID = ?",
          [account.currencyId],
        );
        const endBalanceText = currencyText(
          expected,
          {
            prefix: format?.PFX_SYMBOL ?? "",
            suffix: format?.SFX_SYMBOL ?? "",
            decimalPoint: format?.DECIMAL_POINT ?? ".",
            groupSeparator: format?.GROUP_SEPARATOR ?? "",
          },
          db.liveInfo().get("locale"),
        );
        pending.push({
          kind: "lock_statement",
          account: account.ref,
          through: operation.through,
          endBalanceText,
        });
        break;
      }

      case "edit_transaction":
      case "delete_transaction": {
        transactionId = operation.transactionId;
        summary = `${operation.op === "edit_transaction" ? "edit" : "delete"} transaction ${operation.transactionId}`;
        if (touchedTransactions.has(operation.transactionId)) {
          report.push({
            code: "DUPLICATE_TARGET",
            message: `Transaction ${operation.transactionId} appears in more than one operation of this batch.`,
          });
          break;
        }
        touchedTransactions.add(operation.transactionId);
        const row = loadTransaction(db, operation.transactionId);
        if (row === undefined) {
          report.push({ code: "NOT_FOUND", message: `No transaction ${operation.transactionId}.` });
          break;
        }
        if ((row.DELETEDTIME ?? "") !== "") {
          report.push({ code: "DELETED", message: `Transaction ${row.TRANSID} is already in MMEX's trash.` });
          break;
        }
        if (isLinked(db, row)) {
          report.push({
            code: "LINKED_TRANSACTION",
            message: `Transaction ${row.TRANSID} belongs to a stock or asset; change it in Money Manager EX.`,
          });
          break;
        }
        const oldDate = (row.TRANSDATE ?? "").slice(0, 10);
        const oldFrom = accountsById.get(row.ACCOUNTID);
        const oldTo =
          row.TRANSCODE.toUpperCase() === "TRANSFER" && row.TOACCOUNTID !== null
            ? accountsById.get(row.TOACCOUNTID)
            : undefined;
        for (const account of [oldFrom, oldTo]) {
          if (account?.row && isLockedFor(account.row, oldDate)) {
            report.push({
              code: "STATEMENT_LOCKED",
              message: `"${account.name}" is locked up to ${account.row.STATEMENTDATE}; transaction ${row.TRANSID} (${oldDate}) is inside it.`,
            });
          }
        }
        if (report.length > 0) break;

        // What the stored row is, in words: a person approves this preview, and
        // "edit transaction 1796256468448855" tells them nothing.
        const isTransferRow = row.TRANSCODE.toUpperCase() === "TRANSFER";
        const storedPayee =
          !isTransferRow && row.PAYEEID !== null && row.PAYEEID > 0
            ? payeesById.get(row.PAYEEID)?.name
            : undefined;
        const counterpart = isTransferRow ? `-> ${oldTo?.name ?? "?"}` : (storedPayee ?? "(no payee)");
        const storedSplitCount =
          db.queryOne<{ n: number }>("SELECT COUNT(*) n FROM SPLITTRANSACTIONS_V1 WHERE TRANSID = ?", [
            row.TRANSID,
          ])?.n ?? 0;
        const storedCategory =
          storedSplitCount > 0
            ? "(split)"
            : row.CATEGID !== null && row.CATEGID > 0
              ? (categoriesById.get(row.CATEGID)?.fullName ?? `(category ${row.CATEGID})`)
              : "(no category)";
        const storedAmountText = oldFrom
          ? formatMinor(recoverMinor(row.TRANSAMOUNT, oldFrom.places))
          : String(row.TRANSAMOUNT);
        const kind = row.TRANSCODE.toLowerCase();

        if (operation.op === "delete_transaction") {
          pending.push({ kind: "delete", id: row.TRANSID });
          applyStoredFlows(row, -1);
          summary =
            `delete transaction ${row.TRANSID} (${kind} ${storedAmountText} ${oldFrom?.symbol ?? "?"}, ` +
            `${oldFrom?.name ?? "?"}, ${counterpart}, ${storedCategory}, ${oldDate}); ` +
            "MMEX empties its trash after its own retention period";
          break;
        }
        summary = `edit transaction ${row.TRANSID} (${kind}, ${oldFrom?.name ?? "?"}, ${counterpart}, ${oldDate})`;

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
          break;
        }
        if (set.category !== undefined && set.splits !== undefined && set.splits !== null) {
          report.push({ code: "NOT_ALLOWED", message: "Give either a category or splits, not both." });
          break;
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
          break;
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
            ...(code !== TRANSCODE.transfer &&
            set.payee === undefined &&
            row.PAYEEID !== null &&
            row.PAYEEID > 0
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
          payeeFor,
        );
        if (resolved !== null) {
          const nameOfPayee = (ref: Ref | null): string =>
            ref === null
              ? "(none)"
              : ([...payees.values(), ...pendingPayees].find((p) => refKey(p.ref) === refKey(ref))?.name ??
                "?");
          const nameOfCategory = (ref: Ref | null): string =>
            ref === null
              ? "(no category)"
              : ([...categories.values()].find((c) => refKey(c.ref) === refKey(ref))?.fullName ?? "?");
          const changes: string[] = [];
          const change = (label: string, from: string, to: string): void => {
            if (from !== to) changes.push(`${label} ${from} -> ${to}`);
          };
          const quoted = (text: string): string => JSON.stringify(text);
          const storedTime = /^\d{2}:\d{2}:\d{2}$/.test(time) ? time : DEFAULT_TIME;
          change("date", oldDate, resolved.date);
          change("time", storedTime, resolved.time);
          change("account", oldFrom.name, lookupRef(resolved.account).name);
          if (resolved.toAccount !== null)
            change("to account", oldTo?.name ?? "?", lookupRef(resolved.toAccount).name);
          change("amount", storedAmountText, formatMinor(resolved.amount));
          if (code === TRANSCODE.transfer && oldTo !== undefined) {
            change(
              "to amount",
              formatMinor(recoverMinor(row.TOTRANSAMOUNT ?? row.TRANSAMOUNT, oldTo.places)),
              formatMinor(resolved.toAmount),
            );
          }
          if (code !== TRANSCODE.transfer)
            change("payee", storedPayee ?? "(none)", nameOfPayee(resolved.payee));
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
          summary += changes.length > 0 ? `: ${changes.join("; ")}` : ": no changes";

          // Splits are rewritten only when the edit changes them: rewriting
          // unchanged parts would give them new ids and drop their tags.
          pending.push({
            kind: "edit",
            id: row.TRANSID,
            transaction: resolved,
            replaceSplits: set.splits !== undefined,
          });
          applyStoredFlows(row, -1);
          applyFlows(resolved, 1);
          touchDate(lookupRef(resolved.account), resolved.date);
          if (resolved.toAccount !== null) touchDate(lookupRef(resolved.toAccount), resolved.date);
        }
        break;
      }
    }

    if (report.length === 0) {
      for (const payee of pendingPayees) {
        if (payees.has(fold(payee.name))) continue;
        payees.set(fold(payee.name), payee);
        newPayees.push(payee.name);
        writes.push({
          kind: "create_payee",
          key: refKey(payee.ref).slice(2),
          name: payee.name,
          category: null,
        });
      }
      writes.push(...pending);
      for (const write of pending) {
        if (write.kind === "add" || write.kind === "edit") rememberPayeeCategory(write.transaction);
      }
    }
    const isDuplicate = duplicateOf.length > 0;
    const allowed = operation.op === "add_transaction" && operation.allowDuplicate === true;
    results.push({
      index,
      op: operation.op,
      status: report.length > 0 ? "error" : isDuplicate && !allowed ? "duplicate" : "ok",
      summary,
      problems: report,
      transactionId,
      duplicateOf,
    });
  });

  // -- side effects known only after every operation ----------------------------
  const openingDateMoves: { account: string; from: string; to: string }[] = [];
  for (const account of accounts.values()) {
    const earliest = touchedDates.get(refKey(account.ref));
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
      ? { ...write, initialDate: lookupRef({ created: write.key }).initialDate ?? today }
      : write,
  );

  const payeeCategoryUpdates: { payee: string; category: string }[] = [];
  for (const { payee, category } of payeeMemory.values()) {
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
  const balances: BalanceChange[] = [...balanceAccounts.values()]
    .map((account) => {
      const before: Minor =
        account.row !== null
          ? (current.get(account.row.ACCOUNTID) ?? { units: 0, places: account.places })
          : { units: 0, places: account.places };
      const delta = deltas.get(refKey(account.ref))?.units ?? 0;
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
    newAccounts,
    newCategories,
    newPayees,
    payeeCategoryUpdates,
    openingDateMoves,
    balances,
    committable,
    dataVersion,
    hash: createHash("sha256").update(JSON.stringify(finalWrites)).digest("hex"),
    writes: finalWrites,
  };
}

/** This account's side of a stored row (same rule as reconcile.ts flowFor and TrxData::account_flow). */
export function flowOfStored(
  row: Pick<StoredTransaction, "TRANSCODE" | "ACCOUNTID" | "TOACCOUNTID" | "TRANSAMOUNT" | "TOTRANSAMOUNT">,
  accountId: number,
  places: number,
): number {
  const code = row.TRANSCODE.toUpperCase();
  if (code === "TRANSFER") {
    if (row.ACCOUNTID === row.TOACCOUNTID) return 0;
    if (row.TOACCOUNTID === accountId)
      return recoverMinor(row.TOTRANSAMOUNT ?? row.TRANSAMOUNT, places).units;
    return row.ACCOUNTID === accountId ? -recoverMinor(row.TRANSAMOUNT, places).units : 0;
  }
  if (row.ACCOUNTID !== accountId) return 0;
  const amount = recoverMinor(row.TRANSAMOUNT, places).units;
  return code === "DEPOSIT" ? amount : -amount;
}

function normalizeStatus(status: string | null): StatusKey {
  const upper = (status ?? "").trim().toUpperCase();
  return (["", "R", "V", "F", "D"] as const).find((s) => s === upper) ?? "";
}
