/*******************************************************
 Copyright (C) 2026 EriWinckler (efwinckler@gmail.com)

 This program is free software; you can redistribute it and/or modify
 it under the terms of the MIT License. See the LICENSE file in the
 root of this project for the full text.

 This program is distributed in the hope that it will be useful,
 but WITHOUT ANY WARRANTY; without even the implied warranty of
 MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.
 ********************************************************/

import { recoverMinor } from "../money/money.js";
import type { StoredTransaction } from "./guards.js";
import type { StatusKey } from "./rows.js";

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

export function normalizeStatus(status: string | null): StatusKey {
  const upper = (status ?? "").trim().toUpperCase();
  return (["", "R", "V", "F", "D"] as const).find((s) => s === upper) ?? "";
}
