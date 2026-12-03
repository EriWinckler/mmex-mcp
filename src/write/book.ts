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
import { type Minor, recoverMinor } from "../money/money.js";
import type { CategoryTree } from "../semantics/categories.js";
import type { CurrencyResolver } from "../semantics/currency.js";
import type { AccountRow, StoredTransaction } from "./guards.js";
import {
  type Caches,
  fold,
  type Ref,
  type ResolvedTransaction,
  refKey,
  type VirtualAccount,
  type VirtualCategory,
  type VirtualPayee,
} from "./plan-types.js";
import { TRANSCODE } from "./rows.js";

/**
 * The virtual state a batch is planned against: what exists now, plus what
 * the operations before this one create, and the side effects they pile up.
 */
export class Book {
  readonly resolver: CurrencyResolver;
  readonly tree: CategoryTree;

  // -- what exists now ------------------------------------------------------
  readonly accounts = new Map<string, VirtualAccount>();
  readonly accountsById = new Map<number, VirtualAccount>();
  readonly payees = new Map<string, VirtualPayee>();
  readonly payeesById = new Map<number, VirtualPayee>();
  // Categories are keyed by (parent, folded name), mirroring UNIQUE(CATEGNAME, PARENTID).
  readonly categories = new Map<string, VirtualCategory>();
  readonly categoriesById = new Map<number, VirtualCategory>();

  // -- accumulated plan -----------------------------------------------------
  readonly newAccounts: string[] = [];
  readonly newCategories: string[] = [];
  readonly newPayees: string[] = [];
  readonly payeeMemory = new Map<string, { payee: VirtualPayee; category: VirtualCategory }>();
  readonly touchedDates = new Map<string, string>(); // account ref key -> earliest transaction date
  readonly deltas = new Map<string, Minor>(); // account ref key -> net change
  readonly touchedTransactions = new Set<number>();
  readonly balanceAccounts = new Map<string, VirtualAccount>();

  constructor(db: MmexDatabase, caches: Caches) {
    const { resolver, tree } = caches;
    this.resolver = resolver;
    this.tree = tree;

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
      this.accounts.set(fold(row.ACCOUNTNAME), account);
      this.accountsById.set(row.ACCOUNTID, account);
    }

    for (const row of db.query<{ PAYEEID: number; PAYEENAME: string; CATEGID: number | null }>(
      "SELECT PAYEEID, PAYEENAME, CATEGID FROM PAYEE_V1",
    )) {
      const payee: VirtualPayee = {
        ref: { existing: row.PAYEEID },
        name: row.PAYEENAME,
        categoryId: row.CATEGID,
      };
      this.payees.set(fold(row.PAYEENAME), payee);
      this.payeesById.set(row.PAYEEID, payee);
    }

    for (const node of tree.all()) {
      const parent = node.parentId > 0 ? `e:${node.parentId}` : "root";
      this.categories.set(`${parent}\u0000${fold(node.name)}`, {
        ref: { existing: node.id },
        fullName: node.fullName,
        active: node.active,
      });
    }
    for (const category of this.categories.values()) {
      if ("existing" in category.ref) this.categoriesById.set(category.ref.existing, category);
    }
  }

  splitPath(path: string): string[] {
    const separators = this.tree.delimiter === ":" ? [":"] : [this.tree.delimiter, ":"];
    let parts = [path];
    for (const sep of separators) parts = parts.flatMap((p) => p.split(sep));
    return parts.map((p) => p.trim());
  }

  findCategory(path: string): VirtualCategory | undefined {
    const segments = this.splitPath(path);
    if (segments.some((s) => s === "")) return undefined;
    let parent = "root";
    let found: VirtualCategory | undefined;
    for (const segment of segments) {
      found = this.categories.get(`${parent}\u0000${fold(segment)}`);
      if (found === undefined) return undefined;
      parent = refKey(found.ref);
    }
    return found;
  }

  addDelta(account: VirtualAccount, units: number): void {
    const key = refKey(account.ref);
    this.balanceAccounts.set(key, account);
    const current = this.deltas.get(key) ?? { units: 0, places: account.places };
    this.deltas.set(key, { units: current.units + units, places: account.places });
  }

  touchDate(account: VirtualAccount, date: string): void {
    const key = refKey(account.ref);
    const current = this.touchedDates.get(key);
    if (current === undefined || date < current) this.touchedDates.set(key, date);
  }

  /** Flow of a resolved transaction per account; void rows move nothing (liveRows). */
  applyFlows(t: ResolvedTransaction, sign: 1 | -1): void {
    if (t.status === "V") return;
    const from = this.lookupRef(t.account);
    if (t.code === TRANSCODE.deposit) this.addDelta(from, sign * t.amount.units);
    else this.addDelta(from, -sign * t.amount.units);
    if (t.code === TRANSCODE.transfer && t.toAccount !== null)
      this.addDelta(this.lookupRef(t.toAccount), sign * t.toAmount.units);
  }

  lookupRef(ref: Ref): VirtualAccount {
    if ("existing" in ref) {
      const found = this.accountsById.get(ref.existing);
      if (found !== undefined) return found;
    } else {
      for (const account of this.accounts.values()) if (refKey(account.ref) === refKey(ref)) return account;
    }
    throw new Error("internal: unresolved account reference");
  }

  /** Old flow of a stored row (edit/delete), in each account's own currency. */
  applyStoredFlows(row: StoredTransaction, sign: 1 | -1): void {
    if (row.live !== 1) return;
    const from = this.accountsById.get(row.ACCOUNTID);
    if (from === undefined) return;
    const code = row.TRANSCODE.toUpperCase();
    const amount = recoverMinor(row.TRANSAMOUNT, from.places).units;
    if (code === "TRANSFER") {
      if (row.ACCOUNTID === row.TOACCOUNTID) return;
      this.addDelta(from, -sign * amount);
      const to = row.TOACCOUNTID !== null ? this.accountsById.get(row.TOACCOUNTID) : undefined;
      if (to !== undefined) this.addDelta(to, sign * recoverMinor(row.TOTRANSAMOUNT ?? 0, to.places).units);
    } else if (code === "DEPOSIT") {
      this.addDelta(from, sign * amount);
    } else {
      this.addDelta(from, -sign * amount);
    }
  }

  rememberPayeeCategory(t: ResolvedTransaction): void {
    // MMEX's default (TRANSACTION_CATEGORY_NONE = LASTUSED): saving a
    // non-transfer, non-split transaction with an active category makes it the
    // payee's remembered category (src/dialog/TrxDialog.cpp:866-874).
    if (t.code === TRANSCODE.transfer || t.splits.length > 0 || t.payee === null || t.category === null)
      return;
    const category = [...this.categories.values()].find((c) => refKey(c.ref) === refKey(t.category as Ref));
    const payee = [...this.payees.values()].find((p) => refKey(p.ref) === refKey(t.payee as Ref));
    if (category === undefined || payee === undefined || !category.active) return;
    this.payeeMemory.set(refKey(payee.ref), { payee, category });
  }
}
