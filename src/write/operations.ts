/*******************************************************
 Copyright (C) 2026 EriWinckler (efwinckler@gmail.com)

 This program is free software; you can redistribute it and/or modify
 it under the terms of the MIT License. See the LICENSE file in the
 root of this project for the full text.

 This program is distributed in the hope that it will be useful,
 but WITHOUT ANY WARRANTY; without even the implied warranty of
 MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.
 ********************************************************/

import { z } from "zod";
import { STATUS_KEYS, WRITABLE_ACCOUNT_TYPES } from "./rows.js";

/**
 * The operations write mode accepts, as the tool's input schema.
 *
 * Accounts, payees and categories are referred to by NAME, because that is
 * what a statement or invoice carries. Names match case-insensitively, like
 * MMEX's own UNIQUE ... COLLATE NOCASE constraints. Amounts are decimal
 * strings in the account's currency, parsed exactly (see amount.ts).
 */

export const MAX_OPERATIONS = 500;

const name = z.string().trim().min(1).max(200);
const isoDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "expected YYYY-MM-DD")
  .describe("Date, YYYY-MM-DD");
const time = z
  .string()
  .regex(/^([01]\d|2[0-3]):[0-5]\d:[0-5]\d$/, "expected HH:MM:SS")
  .describe("Optional time of day, HH:MM:SS. Omit for a date-only transaction.");
const positiveAmount = z
  .string()
  .regex(/^\d+(\.\d+)?$/, 'expected a positive decimal string such as "12.50"')
  .describe('Positive decimal string in the account\'s currency, e.g. "12.50". Never a number.');
const signedAmount = z
  .string()
  .regex(/^-?\d+(\.\d+)?$/, 'expected a decimal string such as "-3.20"')
  .describe('Decimal string, may be negative, e.g. "-3.20".');
const categoryPath = z
  .string()
  .trim()
  .min(1)
  .describe("Category full path, e.g. \"Food:Groceries\" (the database's own delimiter, or ':').");
const status = z
  .enum(STATUS_KEYS)
  .describe("'' unreconciled (default), 'R' reconciled, 'F' follow up, 'D' duplicate, 'V' void.");

const allowLockedPeriod = z
  .boolean()
  .optional()
  .describe(
    "Set only after the user confirmed writing into a statement-locked period, as MMEX's own " +
      "'Lock transaction to date ... Do you want to continue?' warning asks.",
  );

const split = z
  .object({
    category: categoryPath,
    amount: signedAmount.describe(
      "This part's amount. Rows may be negative (a refund inside a receipt) but the total must be positive.",
    ),
    notes: z.string().optional(),
  })
  .strict();

const splits = z
  .array(split)
  .min(2)
  .describe("Two or more parts of one transaction, each with its own category. Not allowed on transfers.");

export const createAccountOp = z
  .object({
    op: z.literal("create_account"),
    name,
    type: z.enum(WRITABLE_ACCOUNT_TYPES),
    currency: z
      .string()
      .trim()
      .min(1)
      .optional()
      .describe('Currency symbol, e.g. "BRL". Default: base currency.'),
    initialBalance: signedAmount.optional().describe('Opening balance. Default "0".'),
    initialDate: isoDate
      .optional()
      .describe("Opening date. Default: the earliest transaction for this account in the batch, else today."),
    accountNumber: z.string().optional(),
    notes: z.string().optional(),
  })
  .strict();

export const createCategoryOp = z
  .object({
    op: z.literal("create_category"),
    path: categoryPath.describe('Full path; every missing level is created, e.g. "Home:Repairs".'),
  })
  .strict();

export const createPayeeOp = z
  .object({
    op: z.literal("create_payee"),
    name,
    category: categoryPath.optional().describe("Category MMEX pre-fills for this payee."),
  })
  .strict();

export const addTransactionOp = z
  .object({
    op: z.literal("add_transaction"),
    type: z.enum(["withdrawal", "deposit", "transfer"]),
    account: name.describe("Account the money leaves (withdrawal, transfer) or enters (deposit)."),
    toAccount: name.optional().describe("Transfers only: the receiving account."),
    date: isoDate,
    time: time.optional(),
    amount: positiveAmount
      .optional()
      .describe("Positive decimal string. Required unless splits are given, which then sum to it."),
    toAmount: positiveAmount
      .optional()
      .describe(
        "Transfers only: amount received, in the receiving account's currency. Required when currencies differ.",
      ),
    payee: name
      .optional()
      .describe("Required for withdrawals and deposits; created if new. Not allowed on transfers."),
    category: categoryPath
      .optional()
      .describe("Required unless splits are given (transfers too, as in MMEX)."),
    splits: splits.optional(),
    number: z.string().optional().describe("Cheque or reference number."),
    notes: z.string().optional(),
    status: status.optional(),
    allowDuplicate: z
      .boolean()
      .optional()
      .describe("Set only after the user confirmed this really is a second, separate transaction."),
    allowLockedPeriod: allowLockedPeriod,
  })
  .strict();

export const editTransactionOp = z
  .object({
    op: z.literal("edit_transaction"),
    transactionId: z.number().int().describe("From mmex_transactions."),
    set: z
      .object({
        date: isoDate.optional(),
        time: time.optional(),
        account: name.optional(),
        toAccount: name.optional(),
        amount: positiveAmount.optional(),
        toAmount: positiveAmount.optional(),
        payee: name.optional(),
        category: categoryPath.optional(),
        splits: splits
          .nullable()
          .optional()
          .describe("Replaces all parts. null removes the split (then give category)."),
        number: z.string().optional(),
        notes: z.string().optional(),
        status: status.optional(),
      })
      .strict()
      .describe("Only the fields to change. The type (withdrawal/deposit/transfer) cannot change."),
    allowLockedPeriod: allowLockedPeriod,
  })
  .strict();

export const deleteTransactionOp = z
  .object({
    op: z.literal("delete_transaction"),
    transactionId: z.number().int().describe("From mmex_transactions. Moves it to MMEX's trash."),
  })
  .strict();

export const lockStatementOp = z
  .object({
    op: z.literal("lock_statement"),
    account: name,
    through: isoDate.describe("Statement's last day. Nothing dated on or before it can change afterwards."),
    reconciledBalance: signedAmount.describe(
      "The statement's closing balance. The account's reconciled balance through that day must equal it exactly.",
    ),
  })
  .strict()
  .describe(
    "Only when the user asks to lock: set MMEX's 'statement locked' account setting through a date. Reconciling " +
      "never locks by itself (MMEX's reconcile dialog does not either). Must come after every other " +
      "operation. Refused unless every transaction of the account up to that day is reconciled (or void) and the " +
      "reconciled balance equals reconciledBalance. Can only move a lock forward; write mode never unlocks.",
  );

export const recordStatementBalanceOp = z
  .object({
    op: z.literal("record_statement_balance"),
    account: name,
    endingBalance: signedAmount.describe("The statement's ending balance."),
  })
  .strict()
  .describe(
    "Remember a statement's ending balance for the account, as MMEX's reconcile dialog does when you press " +
      "Done, so MMEX's own dialog starts from it next time. Changes no transaction.",
  );

export const operationSchema = z.discriminatedUnion("op", [
  createAccountOp,
  createCategoryOp,
  createPayeeOp,
  addTransactionOp,
  editTransactionOp,
  deleteTransactionOp,
  lockStatementOp,
  recordStatementBalanceOp,
]);

export const operationsSchema = z.array(operationSchema).min(1).max(MAX_OPERATIONS);

export type Operation = z.infer<typeof operationSchema>;
export type AddTransactionOp = z.infer<typeof addTransactionOp>;
export type EditTransactionOp = z.infer<typeof editTransactionOp>;
export type SplitInput = z.infer<typeof split>;

export const statementLineSchema = z
  .object({
    date: isoDate,
    amount: signedAmount.describe("Signed, as on the statement: negative = money out of the account."),
    reference: z.string().optional().describe("The bank's id for the line, if the statement has one."),
    description: z.string().optional(),
  })
  .strict();
