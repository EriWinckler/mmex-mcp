/*******************************************************
 Copyright (C) 2026 EriWinckler (efwinckler@gmail.com)

 This program is free software; you can redistribute it and/or modify
 it under the terms of the MIT License. See the LICENSE file in the
 root of this project for the full text.

 This program is distributed in the hope that it will be useful,
 but WITHOUT ANY WARRANTY; without even the implied warranty of
 MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.
 ********************************************************/

import type Database from "better-sqlite3";
import {
  type FileIdentity,
  fileIdentityOf,
  type MmexDatabase,
  openWriter,
  VERIFIED_SCHEMA_VERSIONS,
} from "../db/connection.js";
import { log } from "../log/logger.js";
import { accountBalances } from "../semantics/analytics.js";
import { toStored } from "./amount.js";
import { createBackup, pruneBackups } from "./backup.js";
import { MMEX_OPEN_HINT, WriteError } from "./errors.js";
import { batchProblems, isMmexOpen } from "./guards.js";
import { type BalanceChange, type Caches, type PlannedWrite, prepareChanges, type Ref } from "./plan.js";
import {
  createIdGenerator,
  NONE,
  reconcileEndBalanceKey,
  TAG_REFTYPE_SPLIT,
  TRANSCODE,
  utcStamp,
} from "./rows.js";
import type { PreviewStore } from "./store.js";

export interface CommitContext {
  readonly dbPath: string;
  readonly db: MmexDatabase;
  /** Current caches (rebuilt if the file changed). */
  current(): Caches;
  /** Force the caches to rebuild after our own commit. */
  refresh(): void;
  readonly store: PreviewStore;
}

export interface CommitOptions {
  readonly now?: () => Date;
  /** Test hook: runs inside the transaction just before the first write. */
  readonly beforeWrite?: (tx: Database.Database) => void;
  /** Test hook: runs after the backup, before BEGIN IMMEDIATE (the window the in-transaction checks guard). */
  readonly afterBackup?: () => void;
}

export interface CommitResult {
  readonly backup: string;
  readonly createdAccounts: readonly { name: string; accountId: number }[];
  readonly createdCategories: readonly { name: string; categoryId: number }[];
  readonly createdPayees: readonly { name: string; payeeId: number }[];
  readonly addedTransactionIds: readonly number[];
  readonly editedTransactionIds: readonly number[];
  readonly deletedTransactionIds: readonly number[];
  readonly balances: readonly BalanceChange[];
  /** Housekeeping after the commit that failed. The commit itself landed. */
  readonly warnings: readonly string[];
}

/**
 * Commit a preview the user has seen. The order is the safety argument:
 *
 *  1. Cheap checks on the read handle (preview still valid, MMEX closed,
 *     schema 21, nothing changed since the preview), so a refusal costs no
 *     backup.
 *  2. Backup with VACUUM INTO, from the writer and outside any transaction
 *     (SQLite refuses VACUUM inside one, and the read handle cannot run it).
 *  3. BEGIN IMMEDIATE: from here nothing else can write to the file.
 *  4. Every check again, plus prepare re-run with the preview's own clock;
 *     the hash must match, so what is written is exactly what was approved.
 *  5. Write, COMMIT.
 *  6. Use the preview up, then housekeeping, which can only warn.
 *
 * Any failure before COMMIT rolls back and leaves the file byte-identical,
 * with the backup kept.
 */
export function commitPreview(
  ctx: CommitContext,
  previewId: string,
  options: CommitOptions = {},
): CommitResult {
  const now = options.now ?? (() => new Date());
  const stored = ctx.store.get(previewId);
  if (!stored.preview.committable) {
    throw new WriteError(
      "NOT_COMMITTABLE",
      "This preview has errors, unconfirmed possible duplicates, or a database-wide problem.",
      "Fix the operations (mark confirmed duplicates with allowDuplicate) and prepare again.",
    );
  }
  assertStillValid(ctx, stored.preview.dataVersion);

  const startedAt = Date.now();
  let writer: ReturnType<typeof openWriter> | undefined;
  let backup: string | undefined;
  try {
    try {
      writer = openWriter(ctx.dbPath);
    } catch {
      // openWriter's own messages name the full path, which is never exposed.
      throw new WriteError(
        "DB_UNAVAILABLE",
        "The database file could not be opened for writing. Nothing was written.",
        "Check that the file is still where the server was started with, then restart the MCP server.",
      );
    }
    try {
      backup = createBackup(writer, ctx.dbPath, now());
    } catch {
      // The SQLite or filesystem message can contain the database path.
      throw new WriteError(
        "BACKUP_FAILED",
        "Could not back up the database before writing, so nothing was written.",
        "Check free disk space and permissions on the folder that holds the database.",
      );
    }

    options.afterBackup?.();
    let ids: Ids | undefined;
    try {
      ids = writer.transaction((tx) => {
        assertStillValid(ctx, stored.preview.dataVersion);
        // The same facts, read through the connection that is about to write:
        // the read handle could be looking at a file that is no longer at the path.
        assertWriterSeesSameFile(tx);
        const again = prepareChanges(ctx.db, ctx.current(), stored.operations, {
          preparedAt: stored.preparedAt,
        });
        if (!again.committable || again.hash !== stored.preview.hash) {
          throw new WriteError(
            "STALE_PREVIEW",
            "The database no longer matches the preview.",
            "Run mmex_prepare_changes again and show the user the new preview.",
          );
        }
        options.beforeWrite?.(tx);
        return applyWrites(tx, again.writes, utcStamp(now()));
      });
    } catch (error) {
      const code = (error as { code?: string }).code;
      if (code === "SQLITE_BUSY" || code === "SQLITE_LOCKED") {
        throw new WriteError(
          "DB_BUSY",
          "Another program is writing to the database.",
          "Close Money Manager EX or whatever else has the file open, then commit again.",
        );
      }
      throw error;
    }

    // Landed. From here on nothing may turn this into a reported failure.
    ctx.store.markCommitted(previewId);
    const warnings: string[] = [];
    const attempt = (what: string, fn: () => void): void => {
      try {
        fn();
      } catch (error) {
        warnings.push(`${what} failed after the commit: ${(error as Error).name}`);
      }
    };
    attempt("closing the write connection", () => writer?.close());
    attempt("pruning old backups", () => pruneBackups(ctx.dbPath));
    attempt("refreshing caches", () => ctx.refresh());
    let balances: BalanceChange[] = [];
    attempt("reading balances", () => {
      balances = balancesAfter(ctx, stored.preview.balances);
    });
    log.info("commit", {
      ms: Date.now() - startedAt,
      operations: stored.operations.length,
      added: ids.added.length,
      edited: ids.edited.length,
      deleted: ids.deleted.length,
      warnings: warnings.length,
    });
    return {
      backup,
      createdAccounts: ids.accounts,
      createdCategories: ids.categories,
      createdPayees: ids.payees,
      addedTransactionIds: ids.added,
      editedTransactionIds: ids.edited,
      deletedTransactionIds: ids.deleted,
      balances,
      warnings,
    };
  } catch (error) {
    try {
      writer?.close();
    } catch {
      // The original error is the one worth reporting.
    }
    if (backup !== undefined) {
      try {
        pruneBackups(ctx.dbPath);
      } catch {
        // Same.
      }
    }
    log.warn("commit refused", { code: (error as { code?: string }).code ?? (error as Error).name });
    throw error;
  }
}

function assertStillValid(ctx: CommitContext, dataVersion: number): void {
  // First: is the file at the path still the one every check below reads? A
  // restored backup or a sync client can swap it while the server runs, and the
  // read handle keeps reading the old one.
  let current: FileIdentity;
  try {
    current = fileIdentityOf(ctx.dbPath);
  } catch {
    throw new WriteError(
      "DB_UNAVAILABLE",
      "The database file is no longer where the server opened it. Nothing was written.",
      "Restart the MCP server once the file is back in place, then prepare again.",
    );
  }
  if (current.dev !== ctx.db.fileIdentity.dev || current.ino !== ctx.db.fileIdentity.ino) {
    throw new WriteError(
      "DB_REPLACED",
      "The database file was replaced after the server started (a restore, a sync client, or a copy over it). " +
        "Nothing was written.",
      "Restart the MCP server so it reads the file that is there now, then prepare again.",
    );
  }
  for (const problem of batchProblems(ctx.db)) {
    if (problem.code === "MMEX_OPEN") throw new WriteError("MMEX_OPEN", problem.message, MMEX_OPEN_HINT);
    throw new WriteError("SCHEMA_UNVERIFIED", problem.message);
  }
  if (ctx.db.dataVersion() !== dataVersion) {
    throw new WriteError(
      "STALE_PREVIEW",
      "The database changed after this preview was made.",
      "Run mmex_prepare_changes again and show the user the new preview.",
    );
  }
}

/** ISUSED and the schema version as the WRITER sees them, inside its transaction. */
function assertWriterSeesSameFile(tx: Database.Database): void {
  const info = new Map(
    (
      tx.prepare("SELECT INFONAME, INFOVALUE FROM INFOTABLE_V1").all() as {
        INFONAME: string;
        INFOVALUE: string;
      }[]
    ).map((r) => [r.INFONAME.toLowerCase(), r.INFOVALUE] as const),
  );
  if (isMmexOpen(info)) {
    throw new WriteError(
      "MMEX_OPEN",
      "Money Manager EX has this database open, so nothing was written.",
      MMEX_OPEN_HINT,
    );
  }
  const version = String(tx.pragma("user_version", { simple: true }));
  if (!(VERIFIED_SCHEMA_VERSIONS as readonly string[]).includes(version)) {
    throw new WriteError(
      "SCHEMA_UNVERIFIED",
      `The database reports schema version ${version}; nothing was written.`,
    );
  }
}

function balancesAfter(ctx: CommitContext, previewed: readonly BalanceChange[]): BalanceChange[] {
  const { resolver } = ctx.current();
  const now = new Map(
    accountBalances(ctx.db, resolver, { includeClosed: true }).accounts.map((a) => [a.name, a]),
  );
  return previewed.map((b) => ({ ...b, after: now.get(b.account)?.balance ?? b.after }));
}

interface Ids {
  accounts: { name: string; accountId: number }[];
  categories: { name: string; categoryId: number }[];
  payees: { name: string; payeeId: number }[];
  added: number[];
  edited: number[];
  deleted: number[];
}

function maxId(tx: Database.Database, table: string, column: string): number {
  const row = tx.prepare(`SELECT IFNULL(MAX(${column}), 0) m FROM ${table}`).get() as { m: number };
  return row.m;
}

/** Write the planned rows, in order, encoded exactly as MMEX 1.9.4 encodes them (see rows.ts). */
function applyWrites(tx: Database.Database, writes: readonly PlannedWrite[], stampNow: string): Ids {
  const floor = Math.max(
    maxId(tx, "ACCOUNTLIST_V1", "ACCOUNTID"),
    maxId(tx, "CATEGORY_V1", "CATEGID"),
    maxId(tx, "PAYEE_V1", "PAYEEID"),
    maxId(tx, "CHECKINGACCOUNT_V1", "TRANSID"),
    maxId(tx, "SPLITTRANSACTIONS_V1", "SPLITTRANSID"),
    maxId(tx, "INFOTABLE_V1", "INFOID"),
  );
  const nextId = createIdGenerator(floor);
  const createdIds = new Map<string, number>();
  const id = (ref: Ref | null): number => {
    if (ref === null) return NONE;
    if ("existing" in ref) return ref.existing;
    const found = createdIds.get(ref.created);
    if (found === undefined) throw new Error("internal: reference to a row this batch did not create");
    return found;
  };
  const hasTagLinks =
    (
      tx
        .prepare("SELECT COUNT(*) n FROM sqlite_master WHERE type = 'table' AND name = 'TAGLINK_V1'")
        .get() as {
        n: number;
      }
    ).n > 0;
  const ids: Ids = { accounts: [], categories: [], payees: [], added: [], edited: [], deleted: [] };

  const insertSplits = (
    transactionId: number,
    splits: (PlannedWrite & { kind: "add" })["transaction"]["splits"],
  ): void => {
    const insert = tx.prepare(
      "INSERT INTO SPLITTRANSACTIONS_V1 (SPLITTRANSID, TRANSID, CATEGID, SPLITTRANSAMOUNT, NOTES) VALUES (?, ?, ?, ?, ?)",
    );
    for (const split of splits)
      insert.run(nextId(), transactionId, id(split.category), toStored(split.amount), split.notes);
  };

  for (const write of writes) {
    switch (write.kind) {
      case "create_account": {
        const accountId = nextId();
        tx.prepare(
          `INSERT INTO ACCOUNTLIST_V1 (ACCOUNTID, ACCOUNTNAME, ACCOUNTTYPE, ACCOUNTNUM, STATUS, NOTES, HELDAT, WEBSITE,
             CONTACTINFO, ACCESSINFO, INITIALBAL, INITIALDATE, FAVORITEACCT, CURRENCYID, STATEMENTLOCKED, STATEMENTDATE,
             MINIMUMBALANCE, CREDITLIMIT, INTERESTRATE, PAYMENTDUEDATE, MINIMUMPAYMENT)
           VALUES (?, ?, ?, ?, 'Open', ?, '', '', '', '', ?, ?, 'TRUE', ?, 0, ?, 0, 0, 0, ?, 0)`,
        ).run(
          accountId,
          write.name,
          write.type,
          write.accountNumber,
          write.notes,
          toStored(write.initialBalance),
          write.initialDate,
          write.currencyId,
          write.dialogDate,
          write.dialogDate,
        );
        createdIds.set(write.key, accountId);
        ids.accounts.push({ name: write.name, accountId });
        break;
      }
      case "create_category": {
        const categoryId = nextId();
        tx.prepare("INSERT INTO CATEGORY_V1 (CATEGID, CATEGNAME, ACTIVE, PARENTID) VALUES (?, ?, 1, ?)").run(
          categoryId,
          write.name,
          id(write.parent),
        );
        createdIds.set(write.key, categoryId);
        ids.categories.push({ name: write.name, categoryId });
        break;
      }
      case "create_payee": {
        const payeeId = nextId();
        tx.prepare(
          `INSERT INTO PAYEE_V1 (PAYEEID, PAYEENAME, CATEGID, NUMBER, WEBSITE, NOTES, ACTIVE, PATTERN)
           VALUES (?, ?, ?, '', '', '', 1, '')`,
        ).run(payeeId, write.name, id(write.category));
        createdIds.set(write.key, payeeId);
        ids.payees.push({ name: write.name, payeeId });
        break;
      }
      case "add":
      case "edit": {
        const t = write.transaction;
        const isTransfer = t.code === TRANSCODE.transfer;
        const values = {
          account: id(t.account),
          toAccount: isTransfer ? id(t.toAccount) : NONE,
          payee: isTransfer ? NONE : id(t.payee),
          code: t.code,
          amount: toStored(t.amount),
          status: t.status,
          number: t.number,
          notes: t.notes,
          category: t.splits.length > 0 ? NONE : id(t.category),
          date: `${t.date}T${t.time}`,
          updated: stampNow,
          // TOTRANSAMOUNT = TRANSAMOUNT unless it is a transfer (src/dialog/TrxDialog.cpp:1420-1423).
          toAmount: isTransfer ? toStored(t.toAmount) : toStored(t.amount),
        };
        if (write.kind === "add") {
          const transactionId = nextId();
          tx.prepare(
            `INSERT INTO CHECKINGACCOUNT_V1 (TRANSID, ACCOUNTID, TOACCOUNTID, PAYEEID, TRANSCODE, TRANSAMOUNT, STATUS,
               TRANSACTIONNUMBER, NOTES, CATEGID, TRANSDATE, LASTUPDATEDTIME, DELETEDTIME, FOLLOWUPID, TOTRANSAMOUNT, COLOR)
             VALUES (@id, @account, @toAccount, @payee, @code, @amount, @status, @number, @notes, @category, @date,
               @updated, '', -1, @toAmount, -1)`,
          ).run({ id: transactionId, ...values });
          insertSplits(transactionId, t.splits);
          ids.added.push(transactionId);
        } else {
          // FOLLOWUPID, COLOR and DELETEDTIME are kept; attachments, custom
          // fields and the transaction's own tags are keyed by TRANSID and
          // stay attached.
          tx.prepare(
            `UPDATE CHECKINGACCOUNT_V1 SET ACCOUNTID = @account, TOACCOUNTID = @toAccount, PAYEEID = @payee,
               TRANSCODE = @code, TRANSAMOUNT = @amount, STATUS = @status, TRANSACTIONNUMBER = @number, NOTES = @notes,
               CATEGID = @category, TRANSDATE = @date, LASTUPDATEDTIME = @updated, TOTRANSAMOUNT = @toAmount
             WHERE TRANSID = @id`,
          ).run({ id: write.id, ...values });
          if (write.replaceSplits) {
            // As TrxSplitModel::update_trx does: old parts and their tag links
            // go, new parts get new ids (src/model/TrxSplitModel.cpp:51-60, 148-194).
            const old = tx
              .prepare("SELECT SPLITTRANSID FROM SPLITTRANSACTIONS_V1 WHERE TRANSID = ?")
              .all(write.id) as { SPLITTRANSID: number }[];
            if (hasTagLinks) {
              const unlink = tx.prepare("DELETE FROM TAGLINK_V1 WHERE REFTYPE = ? AND REFID = ?");
              for (const split of old) unlink.run(TAG_REFTYPE_SPLIT, split.SPLITTRANSID);
            }
            tx.prepare("DELETE FROM SPLITTRANSACTIONS_V1 WHERE TRANSID = ?").run(write.id);
            insertSplits(write.id, t.splits);
          }
          ids.edited.push(write.id);
        }
        break;
      }
      case "delete": {
        // Soft delete: MMEX's trash. LASTUPDATEDTIME is not touched, as MMEX
        // skips it for deleted rows (src/model/TrxModel.cpp:196-210).
        tx.prepare("UPDATE CHECKINGACCOUNT_V1 SET DELETEDTIME = ? WHERE TRANSID = ?").run(stampNow, write.id);
        ids.deleted.push(write.id);
        break;
      }
      case "set_payee_category":
        tx.prepare("UPDATE PAYEE_V1 SET CATEGID = ? WHERE PAYEEID = ?").run(
          id(write.category),
          id(write.payee),
        );
        break;
      case "lock_statement":
        // MMEX's "statement locked" account setting: nothing dated on or
        // before STATEMENTDATE may change (src/data/AccountData.h:76-80).
        tx.prepare(
          "UPDATE ACCOUNTLIST_V1 SET STATEMENTLOCKED = 1, STATEMENTDATE = ? WHERE ACCOUNTID = ?",
        ).run(write.through, id(write.account));
        break;
      case "record_statement_balance": {
        // What ReconcileDialog::OnClose saves, so MMEX's own dialog starts from this
        // statement next time (InfoModel::saveString: update by name, else insert).
        const name = reconcileEndBalanceKey(id(write.account));
        const updated = tx
          .prepare("UPDATE INFOTABLE_V1 SET INFOVALUE = ? WHERE INFONAME = ? COLLATE NOCASE")
          .run(write.text, name);
        if (updated.changes === 0) {
          tx.prepare("INSERT INTO INFOTABLE_V1 (INFOID, INFONAME, INFOVALUE) VALUES (?, ?, ?)").run(
            nextId(),
            name,
            write.text,
          );
        }
        break;
      }
      case "set_initial_date":
        tx.prepare("UPDATE ACCOUNTLIST_V1 SET INITIALDATE = ? WHERE ACCOUNTID = ?").run(
          write.date,
          id(write.account),
        );
        break;
    }
  }
  return ids;
}
