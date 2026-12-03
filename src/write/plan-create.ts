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
import { AmountError, parseDecimal } from "./amount.js";
import type { Book } from "./book.js";
import type { Operation } from "./operations.js";
import {
  fold,
  isValidDate,
  type Ref,
  refKey,
  type Step,
  type VirtualAccount,
  type VirtualCategory,
  type VirtualPayee,
} from "./plan-types.js";

export function planCreateAccount(
  book: Book,
  step: Step,
  operation: Extract<Operation, { op: "create_account" }>,
  today: string,
): void {
  const accountName = operation.name.trim();
  if (book.accounts.has(fold(accountName))) {
    step.report.push({ code: "NAME_EXISTS", message: `An account named "${accountName}" already exists.` });
  }
  const currency =
    operation.currency === undefined
      ? book.resolver.base
      : book.resolver.all().find((c) => fold(c.symbol) === fold(operation.currency as string));
  if (currency === undefined) {
    step.report.push({
      code: "UNKNOWN_CURRENCY",
      message:
        operation.currency === undefined
          ? "The database has no base currency set; give currency."
          : `No currency with symbol "${operation.currency}" in this database.`,
    });
  }
  if (operation.initialDate !== undefined && !isValidDate(operation.initialDate)) {
    step.report.push({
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
      step.report.push({ code: "INVALID_AMOUNT", message: error.message });
    }
  }
  step.summary = `create ${operation.type} account "${accountName}" (${currency?.symbol ?? "?"})`;
  if (step.report.length === 0 && currency !== undefined) {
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
    book.accounts.set(fold(accountName), account);
    book.balanceAccounts.set(refKey(account.ref), account);
    book.newAccounts.push(accountName);
    step.pending.push({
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
}

export function planCreateCategory(
  book: Book,
  step: Step,
  operation: Extract<Operation, { op: "create_category" }>,
): void {
  const segments = book.splitPath(operation.path);
  step.summary = `create category "${segments.join(book.tree.delimiter)}"`;
  if (segments.some((s) => s === "")) {
    step.report.push({ code: "INVALID_NAME", message: `"${operation.path}" has an empty level.` });
    return;
  }
  let parent = "root";
  let parentRef: Ref | null = null;
  const shown: string[] = [];
  let createdCount = 0;
  for (const segment of segments) {
    shown.push(segment);
    const key = `${parent}\u0000${fold(segment)}`;
    let node = book.categories.get(key);
    if (node === undefined) {
      // Registered immediately: the only error this operation can still
      // raise (the whole path already exists) means nothing was created.
      node = {
        ref: { created: `category:${key}` },
        fullName: shown.join(book.tree.delimiter),
        active: true,
      };
      book.categories.set(key, node);
      book.newCategories.push(node.fullName);
      step.pending.push({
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
    step.report.push({
      code: "NAME_EXISTS",
      message: `Category "${shown.join(book.tree.delimiter)}" already exists.`,
    });
  }
}

export function planCreatePayee(
  book: Book,
  step: Step,
  operation: Extract<Operation, { op: "create_payee" }>,
): void {
  const payeeName = operation.name.trim();
  step.summary = `create payee "${payeeName}"`;
  if (book.payees.has(fold(payeeName))) {
    step.report.push({ code: "NAME_EXISTS", message: `A payee named "${payeeName}" already exists.` });
  }
  let category: VirtualCategory | undefined;
  if (operation.category !== undefined) {
    category = book.findCategory(operation.category);
    if (category === undefined) {
      step.report.push({ code: "UNKNOWN_CATEGORY", message: `No category "${operation.category}".` });
    }
  }
  if (step.report.length === 0) {
    const payee: VirtualPayee = {
      ref: { created: `payee:${fold(payeeName)}` },
      name: payeeName,
      categoryId: null,
    };
    book.payees.set(fold(payeeName), payee);
    book.newPayees.push(payeeName);
    step.pending.push({
      kind: "create_payee",
      key: `payee:${fold(payeeName)}`,
      name: payeeName,
      category: category?.ref ?? null,
    });
  }
}
