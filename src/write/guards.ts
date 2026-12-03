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
import { VERIFIED_SCHEMA_VERSIONS } from "../db/connection.js";
import { liveRows } from "../semantics/rules.js";
import type { Problem } from "./errors.js";
import { NON_TRANSACTION_ACCOUNT_TYPES } from "./rows.js";

/**
 * Checks that decide whether a write may happen at all, or touch one row.
 *
 * All of them read the database as it is NOW. The values captured when the
 * server opened the file (db.info, db.schema) describe a moment that may be
 * hours old, and Money Manager EX may have opened and closed the file since.
 */

/**
 * MMEX writes INFOTABLE_V1 ISUSED = 'TRUE' when it opens a database and
 * 'FALSE' when it shuts down cleanly (src/app/mmFrame.cpp:2659 and 477), and
 * reads it with getBool, which accepts '1' or 'true' in any case
 * (src/model/InfoModel.cpp:115-127). A missing row means not in use.
 *
 * While MMEX has the file open it holds every table in memory and never
 * reloads, so a row written underneath it is invisible until it reopens the
 * file, and a payee it creates from its stale cache can collide with ours.
 */
export function isMmexOpen(info: ReadonlyMap<string, string>): boolean {
  const value = info.get("isused");
  return value !== undefined && /^(1|true)$/i.test(value.trim());
}

export function batchProblems(db: MmexDatabase): Problem[] {
  const problems: Problem[] = [];
  if (isMmexOpen(db.liveInfo())) {
    problems.push({
      code: "MMEX_OPEN",
      message:
        "Money Manager EX has this database open (INFOTABLE ISUSED is set), so nothing can be written.",
    });
  }
  const version = String(db.liveSchemaVersion());
  if (!(VERIFIED_SCHEMA_VERSIONS as readonly string[]).includes(version)) {
    problems.push({
      code: "SCHEMA_UNVERIFIED",
      message:
        `The database reports schema version ${version}; write mode only writes to version ` +
        `${VERIFIED_SCHEMA_VERSIONS.join(", ")} (Money Manager EX 1.9.2 to 1.9.4).`,
    });
  }
  return problems;
}

export interface AccountRow {
  readonly ACCOUNTID: number;
  readonly ACCOUNTNAME: string;
  readonly ACCOUNTTYPE: string;
  readonly STATUS: string | null;
  readonly CURRENCYID: number;
  readonly INITIALDATE: string | null;
  readonly INITIALBAL: number | null;
  readonly STATEMENTLOCKED: number | null;
  readonly STATEMENTDATE: string | null;
}

/**
 * Statement lock: `STATEMENTLOCKED && STATEMENTDATE set && date <= STATEMENTDATE`,
 * inclusive (AccountData::is_locked_for, src/data/AccountData.h:76-80).
 *
 * Compared on the first ten characters: a stored TRANSDATE carries a time, and
 * in SQLite (and JavaScript) '2026-01-05T12:00:00' <= '2026-01-05' is false,
 * which would let a write through on the statement date itself.
 *
 * Stricter than MMEX in one way, on purpose: MMEX's add dialog only warns, and
 * it never checks the destination of a transfer (a FIXME in TrxModel::is_locked).
 * Write mode refuses both, because it must never write into a reconciled period.
 */
export function isLockedFor(
  account: Pick<AccountRow, "STATEMENTLOCKED" | "STATEMENTDATE">,
  date: string,
): boolean {
  const statementDate = (account.STATEMENTDATE ?? "").slice(0, 10);
  return (account.STATEMENTLOCKED ?? 0) > 0 && statementDate !== "" && date.slice(0, 10) <= statementDate;
}

/** Accounts MMEX's transaction dialog never offers (src/model/AccountModel.cpp:332-347), or closed ones. */
export function accountNotWritable(account: Pick<AccountRow, "ACCOUNTTYPE" | "STATUS">): string | null {
  if ((account.STATUS ?? "").toLowerCase() === "closed") return "is closed";
  if ((NON_TRANSACTION_ACCOUNT_TYPES as readonly string[]).includes(account.ACCOUNTTYPE)) {
    return `is a ${account.ACCOUNTTYPE} account, which holds stock or asset transactions that write mode does not handle`;
  }
  return null;
}

export function tableExists(db: MmexDatabase, name: string): boolean {
  return (
    (db.queryOne<{ n: number }>("SELECT COUNT(*) n FROM sqlite_master WHERE type = 'table' AND name = ?", [
      name,
    ])?.n ?? 0) > 0
  );
}

/**
 * A transaction tied to a stock or an asset. MMEX edits those only through
 * its share and asset dialogs, which also recompute positions
 * (src/panel/JournalList.cpp:1966-1982; src/model/TrxModel.cpp:150-178).
 * Either link table may be absent from a database that never used them.
 */
export function isLinked(
  db: MmexDatabase,
  row: { TRANSID: number; TRANSCODE: string; TOACCOUNTID: number | null },
): boolean {
  for (const table of ["TRANSLINK_V1", "SHAREINFO_V1"]) {
    if (
      tableExists(db, table) &&
      (db.queryOne<{ n: number }>(`SELECT COUNT(*) n FROM ${table} WHERE CHECKINGACCOUNTID = ?`, [
        row.TRANSID,
      ])?.n ?? 0) > 0
    ) {
      return true;
    }
  }
  // The older marker: a non-transfer with a positive TOACCOUNTID (is_foreign,
  // src/model/TrxModel.cpp:114-117). 1.9.4 no longer sets it, older files may.
  return row.TRANSCODE.toUpperCase() !== "TRANSFER" && (row.TOACCOUNTID ?? 0) > 0;
}

export interface StoredTransaction {
  readonly TRANSID: number;
  readonly ACCOUNTID: number;
  readonly TOACCOUNTID: number | null;
  readonly PAYEEID: number | null;
  readonly TRANSCODE: string;
  readonly TRANSAMOUNT: number;
  readonly STATUS: string | null;
  readonly TRANSACTIONNUMBER: string | null;
  readonly NOTES: string | null;
  readonly CATEGID: number | null;
  readonly TRANSDATE: string | null;
  readonly DELETEDTIME: string | null;
  readonly TOTRANSAMOUNT: number | null;
  readonly live: number;
}

export function loadTransaction(db: MmexDatabase, id: number): StoredTransaction | undefined {
  return db.queryOne<StoredTransaction>(
    `SELECT TRANSID, ACCOUNTID, TOACCOUNTID, PAYEEID, TRANSCODE, TRANSAMOUNT, STATUS, TRANSACTIONNUMBER, NOTES,
            CATEGID, TRANSDATE, DELETEDTIME, TOTRANSAMOUNT, (${liveRows("t")}) AS live
       FROM CHECKINGACCOUNT_V1 t WHERE TRANSID = ?`,
    [id],
  );
}
