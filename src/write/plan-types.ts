/*******************************************************
 Copyright (C) 2026 EriWinckler (efwinckler@gmail.com)

 This program is free software; you can redistribute it and/or modify
 it under the terms of the MIT License. See the LICENSE file in the
 root of this project for the full text.

 This program is distributed in the hope that it will be useful,
 but WITHOUT ANY WARRANTY; without even the implied warranty of
 MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.
 ********************************************************/

import type { Minor } from "../money/money.js";
import type { CategoryTree } from "../semantics/categories.js";
import type { CurrencyResolver } from "../semantics/currency.js";
import type { Problem } from "./errors.js";
import type { AccountRow } from "./guards.js";
import type { StatusKey, TransCode } from "./rows.js";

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
    }
  | {
      readonly kind: "record_statement_balance";
      readonly account: Ref;
      /** The ending balance as MMEX's reconcile dialog stores it, so the dialog pre-fills it. */
      readonly text: string;
    }
  | { readonly kind: "set_payee_category"; readonly payee: Ref; readonly category: Ref }
  | { readonly kind: "set_initial_date"; readonly account: Ref; readonly date: string };

export interface OperationResult {
  readonly index: number;
  readonly op: string;
  /**
   * "duplicate" and "locked-period" each need the user's confirmation
   * (allowDuplicate / allowLockedPeriod) before the batch can be committed.
   */
  readonly status: "ok" | "error" | "duplicate" | "locked-period";
  readonly summary: string;
  readonly problems: readonly Problem[];
  /** Things the user must confirm, not errors: a statement-locked date. */
  readonly warnings: readonly Problem[];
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

export function refKey(ref: Ref): string {
  return "existing" in ref ? `e:${ref.existing}` : `c:${ref.created}`;
}

export function isValidDate(date: string): boolean {
  const [y, m, d] = date.split("-").map(Number);
  if (y === undefined || m === undefined || d === undefined) return false;
  const probe = new Date(Date.UTC(y, m - 1, d));
  return probe.getUTCFullYear() === y && probe.getUTCMonth() === m - 1 && probe.getUTCDate() === d;
}

export function shiftDate(date: string, days: number): string {
  const [y, m, d] = date.split("-").map(Number) as [number, number, number];
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}

export interface VirtualAccount {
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

export interface VirtualCategory {
  readonly ref: Ref;
  readonly fullName: string;
  readonly active: boolean;
}

export interface VirtualPayee {
  readonly ref: Ref;
  readonly name: string;
  categoryId: number | null;
}

/** The state of one operation while its handler runs; the orchestrator turns it into an OperationResult. */
export interface Step {
  readonly report: Problem[];
  readonly warnings: Problem[];
  summary: string;
  transactionId: number | null;
  duplicateOf: number[];
  readonly pending: PlannedWrite[];
  readonly pendingPayees: VirtualPayee[];
}
