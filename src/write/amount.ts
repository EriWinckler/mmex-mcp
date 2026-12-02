/*******************************************************
 Copyright (C) 2026 EriWinckler (efwinckler@gmail.com)

 This program is free software; you can redistribute it and/or modify
 it under the terms of the MIT License. See the LICENSE file in the
 root of this project for the full text.

 This program is distributed in the hope that it will be useful,
 but WITHOUT ANY WARRANTY; without even the implied warranty of
 MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.
 ********************************************************/

import { type Minor, MoneyError } from "../money/money.js";

/**
 * Amounts arrive as decimal strings and are parsed exactly.
 *
 * A JSON number would already have been rounded to a double by the time it
 * got here, which is the drift the read side goes to such lengths to avoid.
 * Grouping separators, exponents and a leading '+' are refused rather than
 * guessed at: '1,234' is a thousand-and-something in one locale and one-point-
 * something in another, and the cost of guessing wrong is a wrong amount in
 * someone's books.
 */
const DECIMAL = /^(-?)(\d+)(?:\.(\d+))?$/;

export class AmountError extends Error {
  override readonly name = "AmountError";
}

export function parseDecimal(text: string, places: number, options: { allowNegative?: boolean } = {}): Minor {
  const match = DECIMAL.exec(text.trim());
  if (match === null) {
    throw new AmountError(
      `"${text}" is not a plain decimal amount (expected digits, an optional '.', no separators)`,
    );
  }
  const [, sign, whole = "", fraction = ""] = match;
  if (sign === "-" && options.allowNegative !== true) {
    throw new AmountError(`"${text}" is negative; this amount must be positive`);
  }
  if (fraction.length > places) {
    // Never rounded: inventing or dropping a fraction of a cent changes the books.
    throw new AmountError(
      `"${text}" has ${fraction.length} decimal places but this currency has ${places}; it is not rounded, fix the amount`,
    );
  }
  const digits = `${whole}${fraction.padEnd(places, "0")}`.replace(/^0+(?=\d)/, "");
  const units = Number(digits) * (sign === "-" ? -1 : 1);
  if (!Number.isSafeInteger(units)) {
    throw new AmountError(`"${text}" is too large`);
  }
  return { units: units === 0 ? 0 : units, places };
}

/**
 * The value stored in a numeric column. MMEX stores the double nearest the
 * decimal the user typed; dividing the exact integer gives exactly that
 * double, and the read side's `recoverMinor` gets the integer back.
 */
export function toStored(amount: Minor): number {
  if (!Number.isSafeInteger(amount.units)) throw new MoneyError("amount outside the safe integer range");
  return amount.units / 10 ** amount.places;
}
