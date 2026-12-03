/*******************************************************
 Copyright (C) 2026 EriWinckler (efwinckler@gmail.com)

 This program is free software; you can redistribute it and/or modify
 it under the terms of the MIT License. See the LICENSE file in the
 root of this project for the full text.

 This program is distributed in the hope that it will be useful,
 but WITHOUT ANY WARRANTY; without even the implied warranty of
 MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.
 ********************************************************/

import { formatMinor, type Minor, recoverMinor } from "../money/money.js";
import { AmountError, parseDecimal } from "./amount.js";
import type { Book } from "./book.js";
import type { Problem } from "./errors.js";
import { accountNotWritable, isLockedFor } from "./guards.js";
import type { SplitInput } from "./operations.js";
import {
  fold,
  isValidDate,
  type ResolvedSplit,
  type ResolvedTransaction,
  refKey,
  type VirtualAccount,
  type VirtualCategory,
  type VirtualPayee,
} from "./plan-types.js";
import { DEFAULT_TIME, type StatusKey, TRANSCODE, type TransCode } from "./rows.js";

export interface TransactionInput {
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

export function resolveTransaction(
  book: Book,
  input: TransactionInput,
  report: Problem[],
  existingPayeeAllowed: (name: string) => VirtualPayee | undefined,
  warnings: Problem[],
): ResolvedTransaction | null {
  const before = report.length;
  const isTransfer = input.code === TRANSCODE.transfer;

  const account =
    input.accountId !== undefined
      ? book.accountsById.get(input.accountId)
      : input.account === undefined
        ? undefined
        : book.accounts.get(fold(input.account));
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
        ? book.accountsById.get(input.toAccountId)
        : input.toAccount === undefined
          ? undefined
          : book.accounts.get(fold(input.toAccount));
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
      category = book.categoriesById.get(input.categoryId);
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
      category = book.findCategory(input.category);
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
          const partCategory =
            part.categoryId !== null ? book.categoriesById.get(part.categoryId) : undefined;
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
          const partCategory = book.findCategory(part.category);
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
    payee = book.payeesById.get(input.payeeId);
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
    // MMEX only warns here and lets the user continue (src/dialog/TrxDialog.cpp:904-913).
    warnings.push({
      code: "LOCKED_PERIOD",
      message: `"${account.name}" is statement-locked up to ${account.row.STATEMENTDATE}; ${date} is inside it. Confirm with allowLockedPeriod.`,
    });
  }
  if (
    date !== undefined &&
    toAccount?.row !== null &&
    toAccount !== undefined &&
    isLockedFor(toAccount.row, date)
  ) {
    warnings.push({
      code: "LOCKED_PERIOD",
      message: `"${toAccount.name}" is statement-locked up to ${toAccount.row.STATEMENTDATE}; ${date} is inside it. Confirm with allowLockedPeriod.`,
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
}
