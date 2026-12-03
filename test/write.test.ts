/*******************************************************
 Copyright (C) 2026 EriWinckler (efwinckler@gmail.com)

 This program is free software; you can redistribute it and/or modify
 it under the terms of the MIT License. See the LICENSE file in the
 root of this project for the full text.

 This program is distributed in the hope that it will be useful,
 but WITHOUT ANY WARRANTY; without even the implied warranty of
 MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.
 ********************************************************/
import {
  copyFileSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { openReadOnly } from "../src/db/connection.js";
import { MMEX_LINK_TABLES_DDL, MMEX_SCHEMA_DDL, MMEX_SCHEMA_VERSION } from "../src/fixture/schema.js";
import { accountBalances, spendingByCategory } from "../src/semantics/analytics.js";
import { createContext } from "../src/server/context.js";
import { buildServer } from "../src/server/server.js";
import { BACKUP_DIR_NAME } from "../src/write/backup.js";
import { commitPreview } from "../src/write/commit.js";
import type { Operation } from "../src/write/operations.js";
import { prepareChanges } from "../src/write/plan.js";
import { localDate } from "../src/write/rows.js";
import { PreviewStore } from "../src/write/store.js";

/**
 * Write mode against hand-built databases shaped like Money Manager EX 1.9.4's
 * own rows (not the generated fixture, whose rows are deliberately not
 * MMEX-shaped). Every refusal also proves the file did not change by a byte.
 */

const SEED = `
INSERT INTO INFOTABLE_V1 (INFONAME, INFOVALUE) VALUES ('DataVersion','3'),('BaseCurrencyID','1');
INSERT INTO CURRENCYFORMATS_V1 (CURRENCYID, CURRENCYNAME, CURRENCY_SYMBOL, CURRENCY_TYPE, SCALE, BASECONVRATE) VALUES
  (1,'US Dollar','USD','Fiat',100,1.0), (2,'Euro','EUR','Fiat',100,1.1), (3,'Yen','JPY','Fiat',1,0.007);
INSERT INTO ACCOUNTLIST_V1 (ACCOUNTID, ACCOUNTNAME, ACCOUNTTYPE, STATUS, FAVORITEACCT, CURRENCYID, INITIALBAL, INITIALDATE,
    STATEMENTLOCKED, STATEMENTDATE) VALUES
  (1,'Checking','Checking','Open','TRUE',1,100.00,'2026-01-01',0,''),
  (2,'Savings','Checking','Open','TRUE',1,0,'2026-01-01',0,''),
  (3,'Euro','Checking','Open','TRUE',2,0,'2026-01-01',0,''),
  (4,'Locked','Checking','Open','TRUE',1,0,'2026-01-01',1,'2026-01-31'),
  (5,'Old','Checking','Closed','FALSE',1,0,'2026-01-01',0,''),
  (6,'Broker','Shares','Open','FALSE',1,0,'2026-01-01',0,''),
  (7,'Yen','Cash','Open','FALSE',3,0,'2026-01-01',0,'');
INSERT INTO CATEGORY_V1 (CATEGID, CATEGNAME, ACTIVE, PARENTID) VALUES
  (1,'Food',1,-1), (2,'Groceries',1,1), (3,'Salary',1,-1), (4,'Transfer',1,-1), (5,'Retired',0,-1);
INSERT INTO PAYEE_V1 (PAYEEID, PAYEENAME, CATEGID, NUMBER, WEBSITE, NOTES, ACTIVE, PATTERN) VALUES
  (1,'Market',2,'','','',1,''), (2,'Employer',-1,'','','',1,'');
INSERT INTO CHECKINGACCOUNT_V1 (TRANSID,ACCOUNTID,TOACCOUNTID,PAYEEID,TRANSCODE,TRANSAMOUNT,STATUS,TRANSACTIONNUMBER,NOTES,
    CATEGID,TRANSDATE,LASTUPDATEDTIME,DELETEDTIME,FOLLOWUPID,TOTRANSAMOUNT,COLOR) VALUES
  (10,1,-1,1,'Withdrawal',25.00,'','','',2,'2026-02-10T12:00:00','2026-02-10T15:00:00','',-1,25.00,-1),
  (11,1,-1,1,'Withdrawal',30.00,'','','',-1,'2026-02-12T12:00:00','2026-02-12T15:00:00','',-1,30.00,3),
  (12,4,-1,1,'Withdrawal',5.00,'','','',2,'2026-01-15T12:00:00','2026-01-15T15:00:00','',-1,5.00,-1),
  (13,1,-1,1,'Withdrawal',7.00,'','','',2,'2026-02-14T12:00:00','2026-02-14T15:00:00','',-1,7.00,-1);
INSERT INTO SPLITTRANSACTIONS_V1 (SPLITTRANSID, TRANSID, CATEGID, SPLITTRANSAMOUNT, NOTES) VALUES
  (100,11,2,20.00,''), (101,11,1,10.00,'');
INSERT INTO TAG_V1 (TAGID, TAGNAME, ACTIVE) VALUES (1,'work',1);
INSERT INTO TAGLINK_V1 (TAGLINKID, REFTYPE, REFID, TAGID) VALUES (1,'TransactionSplit',100,1), (2,'Transaction',11,1);
INSERT INTO TRANSLINK_V1 (TRANSLINKID, CHECKINGACCOUNTID, LINKTYPE, LINKRECORDID) VALUES (1,13,'Asset',1);
`;

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeDb(extra = "", version = MMEX_SCHEMA_VERSION): string {
  const dir = mkdtempSync(join(tmpdir(), "mmex-write-"));
  dirs.push(dir);
  const path = join(dir, "books.mmb");
  const db = new Database(path);
  for (const ddl of [...MMEX_SCHEMA_DDL, ...MMEX_LINK_TABLES_DDL]) db.exec(ddl);
  db.pragma(`user_version = ${version}`);
  db.exec(SEED + extra);
  db.close();
  return path;
}

function raw(path: string, sql: string): void {
  const db = new Database(path);
  db.exec(sql);
  db.close();
}

function rows<T>(path: string, sql: string, ...params: unknown[]): T[] {
  const db = new Database(path, { readonly: true });
  const result = db.prepare(sql).all(...params) as T[];
  db.close();
  return result;
}

function harness(path: string, store = new PreviewStore()) {
  const db = openReadOnly(path);
  const context = createContext(db);
  const commitContext = {
    dbPath: path,
    db,
    current: () => context.current(),
    refresh: () => context.refresh(),
    store,
  };
  return {
    db,
    context,
    prepare(operations: Operation[], preparedAt = new Date()) {
      const preview = prepareChanges(db, context.current(), operations, { preparedAt });
      return { preview, id: store.add(preview, operations, preparedAt).id };
    },
    commit(id: string, options?: Parameters<typeof commitPreview>[2]) {
      return commitPreview(commitContext, id, options);
    },
    close: () => db.close(),
  };
}

function backups(path: string): string[] {
  const dir = join(path, "..", BACKUP_DIR_NAME);
  return existsSync(dir) ? readdirSync(dir) : [];
}

/** Assert `fn` throws a WriteError with `code` and leaves the database byte-identical. */
function expectRefusal(path: string, code: string, fn: () => unknown): void {
  const before = readFileSync(path);
  expect(fn).toThrow(new RegExp(`^${code}:`));
  expect(readFileSync(path).equals(before), "database bytes changed").toBe(true);
}

const statement: Operation[] = [
  {
    op: "add_transaction",
    type: "deposit",
    account: "Checking",
    date: "2026-03-01",
    amount: "1000.00",
    payee: "Employer",
    category: "Salary",
  },
  {
    op: "add_transaction",
    type: "withdrawal",
    account: "checking",
    date: "2026-03-02",
    amount: "12.34",
    payee: "Bakery",
    category: "food:groceries",
  },
  {
    op: "add_transaction",
    type: "transfer",
    account: "Checking",
    toAccount: "Savings",
    date: "2026-03-03",
    amount: "50",
    category: "Transfer",
  },
  {
    op: "add_transaction",
    type: "withdrawal",
    account: "Checking",
    date: "2026-03-04",
    time: "18:30:00",
    payee: "Market",
    splits: [
      { category: "Food:Groceries", amount: "40.00" },
      { category: "Food", amount: "-5.00", notes: "returned bottle" },
    ],
  },
];

describe("prepare", () => {
  it("writes nothing", () => {
    const path = makeDb();
    const before = readFileSync(path);
    const h = harness(path);
    const { preview } = h.prepare(statement);
    h.close();
    expect(preview.committable).toBe(true);
    expect(readFileSync(path).equals(before)).toBe(true);
    expect(backups(path)).toEqual([]);
  });

  it("lists new payees, payee category memory and balances before/after", () => {
    const path = makeDb();
    const h = harness(path);
    const { preview } = h.prepare(statement);
    h.close();
    expect(preview.newPayees).toEqual(["Bakery"]);
    // In operation order. Market already remembers Groceries, and the split
    // never updates a payee, so Market is not listed.
    expect(preview.payeeCategoryUpdates).toEqual([
      { payee: "Employer", category: "Salary" },
      { payee: "Bakery", category: "Food:Groceries" },
    ]);
    const checking = preview.balances.find((b) => b.account === "Checking");
    // 100 initial - 25 - 30 - 7 = 38; + 1000 - 12.34 - 50 - 35 = 940.66
    expect(checking?.before.units).toBe(3800);
    expect(checking?.after.units).toBe(94066);
    expect(preview.balances.find((b) => b.account === "Savings")?.after.units).toBe(5000);
  });
});

describe("commit", () => {
  it("writes rows exactly as MMEX 1.9.4 does, and the read side agrees with the preview", () => {
    const path = makeDb();
    const h = harness(path);
    const { preview, id } = h.prepare(statement);
    const result = h.commit(id);

    expect(result.addedTransactionIds).toHaveLength(4);
    const [deposit, withdrawal, transfer, split] = result.addedTransactionIds as [
      number,
      number,
      number,
      number,
    ];
    expect(deposit).toBeGreaterThan(101);
    expect(withdrawal).toBeGreaterThan(deposit);
    expect(transfer).toBeGreaterThan(withdrawal);
    expect(split).toBeGreaterThan(transfer);
    expect(deposit).toBeGreaterThan(1_700_000_000_000_000); // epoch-ms * 1000 + random, like TableBase::newId

    type Row = Record<string, unknown>;
    const byId = new Map(
      rows<Row>(
        path,
        "SELECT *, typeof(DELETEDTIME) dt, typeof(TOACCOUNTID) ta FROM CHECKINGACCOUNT_V1 WHERE TRANSID > 100",
      ).map((r) => [r.TRANSID as number, r]),
    );
    const w = byId.get(withdrawal) as Row;
    expect(w).toMatchObject({
      TRANSCODE: "Withdrawal",
      TOACCOUNTID: -1,
      TRANSAMOUNT: 12.34,
      TOTRANSAMOUNT: 12.34,
    });
    expect(w).toMatchObject({ TRANSDATE: "2026-03-02T12:00:00", DELETEDTIME: "", dt: "text", STATUS: "" });
    expect(w).toMatchObject({ FOLLOWUPID: -1, COLOR: -1, TRANSACTIONNUMBER: "", NOTES: "" });
    expect(String(w.LASTUPDATEDTIME)).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/);
    const t = byId.get(transfer) as Row;
    expect(t).toMatchObject({
      TRANSCODE: "Transfer",
      PAYEEID: -1,
      ACCOUNTID: 1,
      TOACCOUNTID: 2,
      TOTRANSAMOUNT: 50,
      CATEGID: 4,
    });
    const s = byId.get(split) as Row;
    expect(s).toMatchObject({ CATEGID: -1, TRANSAMOUNT: 35, TRANSDATE: "2026-03-04T18:30:00" });
    expect(
      rows(
        path,
        "SELECT CATEGID, SPLITTRANSAMOUNT, NOTES FROM SPLITTRANSACTIONS_V1 WHERE TRANSID = ? ORDER BY SPLITTRANSID",
        split,
      ),
    ).toEqual([
      { CATEGID: 2, SPLITTRANSAMOUNT: 40, NOTES: "" },
      { CATEGID: 1, SPLITTRANSAMOUNT: -5, NOTES: "returned bottle" },
    ]);
    expect(
      rows(
        path,
        "SELECT PAYEENAME, CATEGID, NUMBER, ACTIVE, PATTERN FROM PAYEE_V1 WHERE PAYEENAME = 'Bakery'",
      ),
    ).toEqual([{ PAYEENAME: "Bakery", CATEGID: 2, NUMBER: "", ACTIVE: 1, PATTERN: "" }]);
    expect(rows(path, "SELECT CATEGID FROM PAYEE_V1 WHERE PAYEEID = 2")).toEqual([{ CATEGID: 3 }]);

    // Read side, with the caches the server would use now.
    const { resolver, tree } = h.context.current();
    const balances = accountBalances(h.db, resolver, { includeClosed: true }).accounts;
    for (const previewed of preview.balances) {
      const actual = balances.find((b) => b.name === previewed.account)?.balance.units;
      expect(actual, previewed.account).toBe(previewed.after.units);
      expect(result.balances.find((b) => b.account === previewed.account)?.after.units).toBe(
        previewed.after.units,
      );
    }
    const spending = spendingByCategory(h.db, resolver, tree, {
      from: "2026-03-01",
      to: "2026-03-31",
      direction: "expense",
      rollup: "leaf",
      limit: 50,
    });
    // Groceries 12.34 + 40.00. The -5.00 Food part is money coming back, not
    // spending, and the transfer is not spending either.
    expect(spending.totalBase.units).toBe(1234 + 4000);
    expect(spending.transfersExcluded).toBe(1);
    h.close();

    expect(result.backup).toMatch(/^books-\d{8}T\d{6}Z\.mmb$/);
    expect(backups(path)).toEqual([result.backup]);
    if (process.platform !== "win32") {
      expect(statSync(join(path, "..", BACKUP_DIR_NAME, result.backup)).mode & 0o777).toBe(0o600);
    }
  });

  it("creates accounts, categories and payees used later in the same batch", () => {
    const path = makeDb();
    const h = harness(path);
    const { preview, id } = h.prepare([
      { op: "create_account", name: "Wallet", type: "Cash", initialBalance: "20.00" },
      { op: "create_category", path: "Home:Repairs:Plumbing" },
      { op: "create_payee", name: "Plumber Co", category: "Home:Repairs" },
      {
        op: "add_transaction",
        type: "withdrawal",
        account: "Wallet",
        date: "2026-02-20",
        amount: "15.50",
        payee: "Plumber Co",
        category: "Home:Repairs:Plumbing",
      },
    ]);
    expect(preview.newCategories).toEqual(["Home", "Home:Repairs", "Home:Repairs:Plumbing"]);
    expect(preview.committable).toBe(true);
    const result = h.commit(id);
    h.close();
    const wallet = rows<Record<string, unknown>>(
      path,
      "SELECT * FROM ACCOUNTLIST_V1 WHERE ACCOUNTNAME = 'Wallet'",
    )[0];
    expect(wallet).toMatchObject({
      ACCOUNTTYPE: "Cash",
      STATUS: "Open",
      FAVORITEACCT: "TRUE",
      CURRENCYID: 1,
      INITIALBAL: 20,
      INITIALDATE: "2026-02-20", // its earliest transaction in the batch
      STATEMENTLOCKED: 0,
      // Today, as MMEX's account dialog saves it (seen in a file MMEX created).
      STATEMENTDATE: localDate(new Date()),
      PAYMENTDUEDATE: localDate(new Date()),
    });
    const plumbing = rows<{ CATEGID: number; PARENTID: number }>(
      path,
      "SELECT c.CATEGID, c.PARENTID FROM CATEGORY_V1 c WHERE c.CATEGNAME = 'Plumbing'",
    )[0];
    const repairs = rows<{ CATEGID: number; PARENTID: number }>(
      path,
      "SELECT CATEGID, PARENTID FROM CATEGORY_V1 WHERE CATEGNAME = 'Repairs'",
    )[0];
    const home = rows<{ CATEGID: number; PARENTID: number }>(
      path,
      "SELECT CATEGID, PARENTID FROM CATEGORY_V1 WHERE CATEGNAME = 'Home'",
    )[0];
    expect(home?.PARENTID).toBe(-1);
    expect(repairs?.PARENTID).toBe(home?.CATEGID);
    expect(plumbing?.PARENTID).toBe(repairs?.CATEGID);
    expect(result.createdPayees.map((p) => p.name)).toEqual(["Plumber Co"]);
  });

  it("moves an opening date back for an older transaction, and says so", () => {
    const path = makeDb();
    const h = harness(path);
    const { preview, id } = h.prepare([
      {
        op: "add_transaction",
        type: "withdrawal",
        account: "Checking",
        date: "2025-12-15",
        amount: "1.00",
        payee: "Market",
        category: "Food",
      },
    ]);
    expect(preview.openingDateMoves).toEqual([{ account: "Checking", from: "2026-01-01", to: "2025-12-15" }]);
    h.commit(id);
    h.close();
    expect(rows(path, "SELECT INITIALDATE FROM ACCOUNTLIST_V1 WHERE ACCOUNTID = 1")).toEqual([
      { INITIALDATE: "2025-12-15" },
    ]);
  });

  it("edits by rewriting the whole row, replacing splits and their tag links only when asked", () => {
    const path = makeDb();
    const h = harness(path);
    const keep = h.prepare([{ op: "edit_transaction", transactionId: 11, set: { notes: "weekly shop" } }]);
    h.commit(keep.id);
    expect(rows(path, "SELECT SPLITTRANSID FROM SPLITTRANSACTIONS_V1 WHERE TRANSID = 11 ORDER BY 1")).toEqual(
      [{ SPLITTRANSID: 100 }, { SPLITTRANSID: 101 }],
    );
    expect(rows(path, "SELECT COUNT(*) n FROM TAGLINK_V1 WHERE REFTYPE = 'TransactionSplit'")).toEqual([
      { n: 1 },
    ]);

    const replace = h.prepare([
      {
        op: "edit_transaction",
        transactionId: 11,
        set: {
          splits: [
            { category: "Food:Groceries", amount: "22.00" },
            { category: "Food", amount: "3.00" },
          ],
        },
      },
    ]);
    expect(replace.preview.committable).toBe(true);
    h.commit(replace.id);
    h.close();
    const parent = rows<Record<string, unknown>>(
      path,
      "SELECT * FROM CHECKINGACCOUNT_V1 WHERE TRANSID = 11",
    )[0];
    expect(parent).toMatchObject({
      TRANSAMOUNT: 25,
      TOTRANSAMOUNT: 25,
      CATEGID: -1,
      NOTES: "weekly shop",
      COLOR: 3,
    });
    expect(parent?.LASTUPDATEDTIME).not.toBe("2026-02-12T15:00:00");
    expect(
      rows(path, "SELECT COUNT(*) n FROM SPLITTRANSACTIONS_V1 WHERE SPLITTRANSID IN (100, 101)"),
    ).toEqual([{ n: 0 }]);
    expect(rows(path, "SELECT COUNT(*) n FROM SPLITTRANSACTIONS_V1 WHERE TRANSID = 11")).toEqual([{ n: 2 }]);
    // The split's tag link went with it; the transaction's own tag stays.
    expect(rows(path, "SELECT REFTYPE, REFID FROM TAGLINK_V1 ORDER BY TAGLINKID")).toEqual([
      { REFTYPE: "Transaction", REFID: 11 },
    ]);
  });

  it("deletes by moving to MMEX's trash, without touching LASTUPDATEDTIME", () => {
    const path = makeDb();
    const h = harness(path);
    const { id } = h.prepare([{ op: "delete_transaction", transactionId: 10 }]);
    h.commit(id);
    h.close();
    const row = rows<Record<string, unknown>>(
      path,
      "SELECT DELETEDTIME, LASTUPDATEDTIME FROM CHECKINGACCOUNT_V1 WHERE TRANSID = 10",
    )[0];
    expect(String(row?.DELETEDTIME)).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/);
    expect(row?.LASTUPDATEDTIME).toBe("2026-02-10T15:00:00");
  });

  it("converts a cross-currency transfer only with an explicit destination amount", () => {
    const path = makeDb();
    const h = harness(path);
    const missing = h.prepare([
      {
        op: "add_transaction",
        type: "transfer",
        account: "Checking",
        toAccount: "Euro",
        date: "2026-03-01",
        amount: "110",
        category: "Transfer",
      },
    ]);
    expect(missing.preview.operations[0]?.problems.map((p) => p.code)).toEqual(["MISSING_FIELD"]);
    const given = h.prepare([
      {
        op: "add_transaction",
        type: "transfer",
        account: "Checking",
        toAccount: "Euro",
        date: "2026-03-01",
        amount: "110",
        toAmount: "100",
        category: "Transfer",
      },
    ]);
    h.commit(given.id);
    h.close();
    expect(
      rows(path, "SELECT TRANSAMOUNT, TOTRANSAMOUNT FROM CHECKINGACCOUNT_V1 WHERE TRANSCODE = 'Transfer'"),
    ).toEqual([{ TRANSAMOUNT: 110, TOTRANSAMOUNT: 100 }]);
  });

  it("follows a custom category delimiter, and still accepts ':'", () => {
    const path = makeDb("INSERT INTO INFOTABLE_V1 (INFONAME, INFOVALUE) VALUES ('CATEG_DELIMITER', ' / ');");
    const h = harness(path);
    const { preview } = h.prepare([
      {
        op: "add_transaction",
        type: "withdrawal",
        account: "Checking",
        date: "2026-03-01",
        amount: "1",
        payee: "Market",
        category: "Food / Groceries",
      },
      {
        op: "add_transaction",
        type: "withdrawal",
        account: "Checking",
        date: "2026-03-02",
        amount: "2",
        payee: "Market",
        category: "Food:Groceries",
      },
    ]);
    h.close();
    expect(preview.operations.map((o) => o.status)).toEqual(["ok", "ok"]);
  });
});

describe("guards: every refusal leaves the file untouched", () => {
  it.each(["TRUE", "1", "true"])("refuses while MMEX has the file open (ISUSED = %s)", (value) => {
    const path = makeDb(`INSERT INTO INFOTABLE_V1 (INFONAME, INFOVALUE) VALUES ('ISUSED', '${value}');`);
    const h = harness(path);
    const { preview, id } = h.prepare(statement);
    expect(preview.problems.map((p) => p.code)).toEqual(["MMEX_OPEN"]);
    expect(preview.committable).toBe(false);
    expectRefusal(path, "NOT_COMMITTABLE", () => h.commit(id));
    h.close();
  });

  it("refuses when MMEX opened the file after the preview, before any backup", () => {
    const path = makeDb("INSERT INTO INFOTABLE_V1 (INFONAME, INFOVALUE) VALUES ('ISUSED', 'FALSE');");
    const h = harness(path);
    const { id } = h.prepare(statement);
    raw(path, "UPDATE INFOTABLE_V1 SET INFOVALUE = 'TRUE' WHERE INFONAME = 'ISUSED'");
    expectRefusal(path, "MMEX_OPEN", () => h.commit(id));
    h.close();
    expect(backups(path)).toEqual([]);
  });

  it("refuses a schema version other than 21", () => {
    const path = makeDb("", 22);
    const h = harness(path);
    const { preview, id } = h.prepare(statement);
    expect(preview.problems.map((p) => p.code)).toEqual(["SCHEMA_UNVERIFIED"]);
    expectRefusal(path, "NOT_COMMITTABLE", () => h.commit(id));
    h.close();
  });

  it("refuses statement-locked dates: source, destination, old date and new date", () => {
    const path = makeDb();
    const h = harness(path);
    const codes = (op: Operation) => h.prepare([op]).preview.operations[0]?.problems.map((p) => p.code);
    expect(
      codes({
        op: "add_transaction",
        type: "withdrawal",
        account: "Locked",
        date: "2026-01-31",
        amount: "1",
        payee: "Market",
        category: "Food",
      }),
    ).toEqual([]);
    // Adding into a locked period is MMEX's Yes/No warning (src/dialog/TrxDialog.cpp:904-913):
    // the preview asks for confirmation instead of refusing.
    const lockedAdd = {
      op: "add_transaction",
      type: "transfer",
      account: "Checking",
      toAccount: "Locked",
      date: "2026-01-20",
      amount: "1",
      category: "Transfer",
    } as const;
    const pending = h.prepare([lockedAdd]).preview;
    expect(pending.operations[0]).toMatchObject({ status: "locked-period", problems: [] });
    expect(pending.operations[0]?.warnings.map((w) => w.code)).toEqual(["LOCKED_PERIOD"]);
    expect(pending.committable).toBe(false);
    const confirmed = h.prepare([{ ...lockedAdd, allowLockedPeriod: true }]).preview;
    expect(confirmed.operations[0]?.status).toBe("ok");
    expect(confirmed.committable).toBe(true);
    expect(codes({ op: "edit_transaction", transactionId: 12, set: { notes: "x" } })).toEqual([
      "STATEMENT_LOCKED",
    ]);
    expect(codes({ op: "delete_transaction", transactionId: 12 })).toEqual(["STATEMENT_LOCKED"]);
    // Moving an unlocked transaction INTO a locked period is the same warning; editing one
    // already inside it stays refused, as MMEX refuses to open it.
    expect(
      codes({ op: "edit_transaction", transactionId: 10, set: { account: "Locked", date: "2026-01-20" } }),
    ).toEqual([]);
    expect(
      h.prepare([
        { op: "edit_transaction", transactionId: 10, set: { account: "Locked", date: "2026-01-20" } },
      ]).preview.operations[0]?.status,
    ).toBe("locked-period");
    expect(
      codes({
        op: "add_transaction",
        type: "withdrawal",
        account: "Locked",
        date: "2026-02-01",
        amount: "1",
        payee: "Market",
        category: "Food",
      }),
    ).toEqual([]);
    h.close();
  });

  it("refuses stock/asset-linked transactions, closed and share accounts", () => {
    const path = makeDb();
    const h = harness(path);
    const codes = (op: Operation) => h.prepare([op]).preview.operations[0]?.problems.map((p) => p.code);
    expect(codes({ op: "edit_transaction", transactionId: 13, set: { notes: "x" } })).toEqual([
      "LINKED_TRANSACTION",
    ]);
    expect(codes({ op: "delete_transaction", transactionId: 13 })).toEqual(["LINKED_TRANSACTION"]);
    expect(
      codes({
        op: "add_transaction",
        type: "deposit",
        account: "Old",
        date: "2026-03-01",
        amount: "1",
        payee: "Market",
        category: "Food",
      }),
    ).toEqual(["ACCOUNT_NOT_WRITABLE"]);
    expect(
      codes({
        op: "add_transaction",
        type: "deposit",
        account: "Broker",
        date: "2026-03-01",
        amount: "1",
        payee: "Market",
        category: "Food",
      }),
    ).toEqual(["ACCOUNT_NOT_WRITABLE"]);
    h.close();
  });

  it("requires what MMEX's dialog requires", () => {
    const path = makeDb();
    const h = harness(path);
    const codes = (op: Operation) => h.prepare([op]).preview.operations[0]?.problems.map((p) => p.code);
    expect(
      codes({
        op: "add_transaction",
        type: "withdrawal",
        account: "Checking",
        date: "2026-03-01",
        amount: "1",
        category: "Food",
      }),
    ).toEqual(["MISSING_FIELD"]);
    expect(
      codes({
        op: "add_transaction",
        type: "withdrawal",
        account: "Checking",
        date: "2026-03-01",
        amount: "1",
        payee: "Market",
      }),
    ).toEqual(["MISSING_FIELD"]);
    expect(
      codes({
        op: "add_transaction",
        type: "transfer",
        account: "Checking",
        toAccount: "Savings",
        date: "2026-03-01",
        amount: "1",
      }),
    ).toEqual(["MISSING_FIELD"]);
    expect(
      codes({
        op: "add_transaction",
        type: "transfer",
        account: "Checking",
        toAccount: "Savings",
        date: "2026-03-01",
        amount: "1",
        payee: "Market",
        category: "Transfer",
      }),
    ).toEqual(["NOT_ALLOWED"]);
    expect(
      codes({
        op: "add_transaction",
        type: "transfer",
        account: "Checking",
        toAccount: "Checking",
        date: "2026-03-01",
        amount: "1",
        category: "Transfer",
      }),
    ).toEqual(["SAME_ACCOUNT"]);
    expect(
      codes({
        op: "add_transaction",
        type: "withdrawal",
        account: "Checking",
        date: "2026-02-30",
        amount: "1",
        payee: "Market",
        category: "Food",
      }),
    ).toEqual(["INVALID_DATE"]);
    expect(
      codes({
        op: "add_transaction",
        type: "withdrawal",
        account: "Checking",
        date: "2026-03-01",
        amount: "1",
        payee: "Market",
        category: "Nope",
      }),
    ).toEqual(["UNKNOWN_CATEGORY"]);
    expect(
      codes({
        op: "add_transaction",
        type: "withdrawal",
        account: "Nope",
        date: "2026-03-01",
        amount: "1",
        payee: "Market",
        category: "Food",
      }),
    ).toEqual(["UNKNOWN_ACCOUNT"]);
    expect(codes({ op: "create_payee", name: "MARKET" })).toEqual(["NAME_EXISTS"]);
    expect(codes({ op: "create_category", path: "food:groceries" })).toEqual(["NAME_EXISTS"]);
    h.close();
  });

  it("refuses extra precision instead of rounding", () => {
    const path = makeDb();
    const h = harness(path);
    const codes = (op: Operation) => h.prepare([op]).preview.operations[0]?.problems.map((p) => p.code);
    expect(
      codes({
        op: "add_transaction",
        type: "withdrawal",
        account: "Checking",
        date: "2026-03-01",
        amount: "12.345",
        payee: "Market",
        category: "Food",
      }),
    ).toEqual(["INVALID_AMOUNT"]);
    expect(
      codes({
        op: "add_transaction",
        type: "withdrawal",
        account: "Yen",
        date: "2026-03-01",
        amount: "1.5",
        payee: "Market",
        category: "Food",
      }),
    ).toEqual(["INVALID_AMOUNT"]);
    h.close();
  });

  it("flags a probable duplicate and commits it only when confirmed", () => {
    const path = makeDb();
    const h = harness(path);
    const again = {
      op: "add_transaction",
      type: "withdrawal",
      account: "Checking",
      date: "2026-02-12",
      amount: "25",
      payee: "Market",
      category: "Food",
    } as const;
    const flagged = h.prepare([again]);
    expect(flagged.preview.operations[0]).toMatchObject({ status: "duplicate", duplicateOf: [10] });
    expectRefusal(path, "NOT_COMMITTABLE", () => h.commit(flagged.id));
    const confirmed = h.prepare([{ ...again, allowDuplicate: true }]);
    expect(confirmed.preview.committable).toBe(true);
    h.commit(confirmed.id);
    h.close();
  });

  it("refuses a preview the database moved away from, with no backup", () => {
    const path = makeDb();
    const h = harness(path);
    const { id } = h.prepare(statement);
    raw(path, "UPDATE CHECKINGACCOUNT_V1 SET NOTES = 'edited in MMEX' WHERE TRANSID = 10");
    expectRefusal(path, "STALE_PREVIEW", () => h.commit(id));
    h.close();
    expect(backups(path)).toEqual([]);
  });

  it("makes every other preview stale once one is committed", () => {
    const path = makeDb();
    const h = harness(path);
    const first = h.prepare([statement[0] as Operation]);
    const second = h.prepare([statement[1] as Operation]);
    h.commit(first.id);
    expectRefusal(path, "STALE_PREVIEW", () => h.commit(second.id));
    expectRefusal(path, "PREVIEW_NOT_FOUND", () => h.commit(first.id));
    h.close();
  });

  it("expires previews after 30 minutes", () => {
    const path = makeDb();
    let now = 0;
    const h = harness(path, new PreviewStore({ clock: () => now }));
    const { id } = h.prepare(statement);
    now = 30 * 60 * 1000 + 1;
    expectRefusal(path, "PREVIEW_EXPIRED", () => h.commit(id));
    h.close();
  });

  it("rolls back a commit that fails midway, keeping the backup", () => {
    const path = makeDb();
    const h = harness(path);
    const { id } = h.prepare(statement);
    const before = readFileSync(path);
    expect(() =>
      h.commit(id, {
        beforeWrite: (tx) => {
          tx.prepare("UPDATE CHECKINGACCOUNT_V1 SET NOTES = 'half-way' WHERE TRANSID = 10").run();
          throw new Error("disk on fire");
        },
      }),
    ).toThrow("disk on fire");
    h.close();
    expect(readFileSync(path).equals(before)).toBe(true);
    expect(backups(path)).toHaveLength(1);
  });

  it("re-runs with the preview's own clock, so midnight does not make it stale", () => {
    const path = makeDb();
    const h = harness(path);
    const beforeMidnight = new Date(2026, 2, 1, 23, 59, 59);
    const { id } = h.prepare([{ op: "create_account", name: "Late", type: "Cash" }], beforeMidnight);
    const result = h.commit(id, { now: () => new Date(2026, 2, 2, 0, 0, 5) });
    h.close();
    expect(result.createdAccounts.map((a) => a.name)).toEqual(["Late"]);
    expect(rows(path, "SELECT INITIALDATE FROM ACCOUNTLIST_V1 WHERE ACCOUNTNAME = 'Late'")).toEqual([
      { INITIALDATE: "2026-03-01" },
    ]);
  });
});

describe("over MCP", () => {
  it("surfaces the refusal code to the client", async () => {
    const path = makeDb("INSERT INTO INFOTABLE_V1 (INFONAME, INFOVALUE) VALUES ('ISUSED', 'FALSE');");
    const db = openReadOnly(path);
    const { server } = buildServer({ db, write: { dbPath: path } });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test", version: "1.0.0" });
    await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);

    const prepared = await client.callTool({
      name: "mmex_prepare_changes",
      arguments: { operations: statement },
    });
    const { previewId, committable } = prepared.structuredContent as {
      previewId: string;
      committable: boolean;
    };
    expect(committable).toBe(true);
    raw(path, "UPDATE INFOTABLE_V1 SET INFOVALUE = 'TRUE' WHERE INFONAME = 'ISUSED'");
    const refused = await client.callTool({ name: "mmex_commit_changes", arguments: { previewId } });
    expect(refused.isError).toBe(true);
    expect((refused.content as { text: string }[])[0]?.text).toMatch(/MMEX_OPEN: .*Quit Money Manager EX/s);

    raw(path, "UPDATE INFOTABLE_V1 SET INFOVALUE = 'FALSE' WHERE INFONAME = 'ISUSED'");
    const again = await client.callTool({
      name: "mmex_prepare_changes",
      arguments: { operations: statement },
    });
    const id2 = (again.structuredContent as { previewId: string }).previewId;
    const committed = await client.callTool({ name: "mmex_commit_changes", arguments: { previewId: id2 } });
    expect(committed.isError).toBeFalsy();
    expect(
      (committed.structuredContent as { addedTransactionIds: number[] }).addedTransactionIds,
    ).toHaveLength(4);

    const listed = await client.callTool({
      name: "mmex_transactions",
      arguments: { from: "2026-03-01", limit: 10, includeTransfers: true },
    });
    expect((listed.structuredContent as { transactions: unknown[] }).transactions).toHaveLength(4);
    await client.close();
    db.close();
  });
});

describe("review findings (2026-12-02)", () => {
  it.skipIf(process.platform === "win32")(
    "refuses when the file was replaced at the same path (validated one file, would write another)",
    () => {
      const path = makeDb("INSERT INTO INFOTABLE_V1 (INFONAME, INFOVALUE) VALUES ('ISUSED', 'FALSE');");
      const h = harness(path);
      const { id } = h.prepare([statement[0] as Operation]);
      // A sync client or a restored backup swaps a different file in; this one is open in MMEX.
      const other = `${path}.incoming`;
      copyFileSync(path, other);
      raw(other, "UPDATE INFOTABLE_V1 SET INFOVALUE = 'TRUE' WHERE INFONAME = 'ISUSED'");
      renameSync(other, path);
      expectRefusal(path, "DB_REPLACED", () => h.commit(id));
      h.close();
    },
  );

  // Renaming a file that is open is refused on Windows, as in the test above.
  it.skipIf(process.platform === "win32")("never puts the database path in an error", () => {
    const path = makeDb();
    const h = harness(path);
    const { id } = h.prepare([statement[0] as Operation]);
    renameSync(path, `${path}.moved`);
    let message = "";
    try {
      h.commit(id);
    } catch (error) {
      message = (error as Error).message;
    }
    h.close();
    expect(message).toMatch(/^DB_/);
    expect(message).not.toContain(join(path, ".."));
  });

  it("keeps an edited transaction's untouched account, payee and category by id, not by name", () => {
    // MMEX lets a user pick '-' as the category delimiter; then "Self-care" (a
    // root) and "Self" > "care" have the same path text.
    const path = makeDb(`
      INSERT INTO INFOTABLE_V1 (INFONAME, INFOVALUE) VALUES ('CATEG_DELIMITER', '-');
      INSERT INTO CATEGORY_V1 (CATEGID, CATEGNAME, ACTIVE, PARENTID) VALUES (30,'Self-care',1,-1), (31,'Self',1,-1), (32,'care',1,31);
      INSERT INTO ACCOUNTLIST_V1 (ACCOUNTID, ACCOUNTNAME, ACCOUNTTYPE, STATUS, FAVORITEACCT, CURRENCYID, INITIALBAL, INITIALDATE, STATEMENTLOCKED, STATEMENTDATE)
        VALUES (8,'Wallet','Cash','Open','TRUE',1,0,'2026-01-01',0,''), (9,'Wallet ','Cash','Open','TRUE',1,0,'2026-01-01',0,'');
      INSERT INTO CHECKINGACCOUNT_V1 (TRANSID,ACCOUNTID,TOACCOUNTID,PAYEEID,TRANSCODE,TRANSAMOUNT,STATUS,TRANSACTIONNUMBER,NOTES,
          CATEGID,TRANSDATE,LASTUPDATEDTIME,DELETEDTIME,FOLLOWUPID,TOTRANSAMOUNT,COLOR) VALUES
        (40,8,-1,1,'Withdrawal',9.00,'','','',30,'2026-02-20T12:00:00','2026-02-20T15:00:00','',-1,9.00,-1);
    `);
    const h = harness(path);
    const { preview, id } = h.prepare([
      { op: "edit_transaction", transactionId: 40, set: { notes: "massage" } },
    ]);
    expect(preview.operations[0]?.problems).toEqual([]);
    h.commit(id);
    h.close();
    expect(
      rows(path, "SELECT ACCOUNTID, CATEGID, PAYEEID, NOTES FROM CHECKINGACCOUNT_V1 WHERE TRANSID = 40"),
    ).toEqual([{ ACCOUNTID: 8, CATEGID: 30, PAYEEID: 1, NOTES: "massage" }]);
  });
});

describe("checks repeated inside the write transaction", () => {
  it.each([
    [
      "MMEX opens the file",
      "UPDATE INFOTABLE_V1 SET INFOVALUE = 'TRUE' WHERE INFONAME = 'ISUSED'",
      "MMEX_OPEN",
    ],
    ["a row changes", "UPDATE CHECKINGACCOUNT_V1 SET NOTES = 'x' WHERE TRANSID = 10", "STALE_PREVIEW"],
    ["the schema is upgraded", "PRAGMA user_version = 22", "SCHEMA_UNVERIFIED"],
  ])("refuses when %s between the backup and the transaction", (_what, sql, code) => {
    const path = makeDb("INSERT INTO INFOTABLE_V1 (INFONAME, INFOVALUE) VALUES ('ISUSED', 'FALSE');");
    const h = harness(path);
    const { id } = h.prepare(statement);
    let afterChange: Buffer | undefined;
    expect(() =>
      h.commit(id, {
        afterBackup: () => {
          raw(path, sql);
          afterChange = readFileSync(path);
        },
      }),
    ).toThrow(new RegExp(`^${code}:`));
    h.close();
    expect(afterChange !== undefined && readFileSync(path).equals(afterChange)).toBe(true);
    expect(backups(path)).toHaveLength(1);
  });
});

describe("more guards", () => {
  it("refuses transactions linked through SHAREINFO_V1 or the legacy TOACCOUNTID marker", () => {
    const path = makeDb(`
      INSERT INTO CHECKINGACCOUNT_V1 (TRANSID,ACCOUNTID,TOACCOUNTID,PAYEEID,TRANSCODE,TRANSAMOUNT,STATUS,TRANSACTIONNUMBER,NOTES,
          CATEGID,TRANSDATE,LASTUPDATEDTIME,DELETEDTIME,FOLLOWUPID,TOTRANSAMOUNT,COLOR) VALUES
        (14,1,-1,1,'Withdrawal',8.00,'','','',2,'2026-02-15T12:00:00','','',-1,8.00,-1),
        (15,1,1,1,'Withdrawal',9.00,'','','',2,'2026-02-16T12:00:00','','',-1,9.00,-1);
      INSERT INTO SHAREINFO_V1 (SHAREINFOID, CHECKINGACCOUNTID, SHARENUMBER, SHAREPRICE, SHARECOMMISSION, SHARELOT) VALUES (1,14,1,8,0,'');
    `);
    const h = harness(path);
    const codes = (op: Operation) => h.prepare([op]).preview.operations[0]?.problems.map((p) => p.code);
    expect(codes({ op: "delete_transaction", transactionId: 14 })).toEqual(["LINKED_TRANSACTION"]);
    expect(codes({ op: "edit_transaction", transactionId: 15, set: { notes: "x" } })).toEqual([
      "LINKED_TRANSACTION",
    ]);
    h.close();
  });

  it("refuses splits that do not add up, or add up to nothing", () => {
    const path = makeDb();
    const h = harness(path);
    const codes = (op: Operation) => h.prepare([op]).preview.operations[0]?.problems.map((p) => p.code);
    const base = {
      op: "add_transaction",
      type: "withdrawal",
      account: "Checking",
      date: "2026-03-01",
      payee: "Market",
    } as const;
    expect(
      codes({
        ...base,
        amount: "50.00",
        splits: [
          { category: "Food", amount: "20" },
          { category: "Food:Groceries", amount: "20" },
        ],
      }),
    ).toEqual(["SPLIT_MISMATCH"]);
    expect(
      codes({
        ...base,
        splits: [
          { category: "Food", amount: "5" },
          { category: "Food:Groceries", amount: "-5" },
        ],
      }),
    ).toEqual(["INVALID_AMOUNT"]);
    h.close();
  });

  it("refuses two operations on the same transaction in one batch", () => {
    const path = makeDb();
    const h = harness(path);
    const { preview } = h.prepare([
      { op: "edit_transaction", transactionId: 10, set: { notes: "a" } },
      { op: "delete_transaction", transactionId: 10 },
    ]);
    h.close();
    expect(preview.operations.map((o) => o.problems.map((p) => p.code))).toEqual([[], ["DUPLICATE_TARGET"]]);
  });
});

describe("edits and deletes, committed end to end", () => {
  const TRANSFERS = `
    INSERT INTO CHECKINGACCOUNT_V1 (TRANSID,ACCOUNTID,TOACCOUNTID,PAYEEID,TRANSCODE,TRANSAMOUNT,STATUS,TRANSACTIONNUMBER,NOTES,
        CATEGID,TRANSDATE,LASTUPDATEDTIME,DELETEDTIME,FOLLOWUPID,TOTRANSAMOUNT,COLOR) VALUES
      (20,1,2,-1,'Transfer',15.00,'','','',4,'2026-02-20T12:00:00','2026-02-20T15:00:00','',-1,15.00,-1),
      (21,1,3,-1,'Transfer',110.00,'','','',4,'2026-02-21T12:00:00','2026-02-21T15:00:00','',-1,100.00,-1),
      (22,1,-1,1,'Withdrawal',7.00,'','','',2,'2026-02-22T12:00:00','2026-02-22T15:00:00','',-1,7.00,-1);
  `;
  type Row = Record<string, unknown>;
  const one = (path: string, id: number) =>
    rows<Row>(path, "SELECT * FROM CHECKINGACCOUNT_V1 WHERE TRANSID = ?", id)[0];

  it("a notes-only edit of a transfer keeps both sides and the -1 payee", () => {
    const path = makeDb(TRANSFERS);
    const h = harness(path);
    h.commit(h.prepare([{ op: "edit_transaction", transactionId: 21, set: { notes: "rent share" } }]).id);
    h.close();
    expect(one(path, 21)).toMatchObject({
      ACCOUNTID: 1,
      TOACCOUNTID: 3,
      PAYEEID: -1,
      TRANSAMOUNT: 110,
      TOTRANSAMOUNT: 100,
      CATEGID: 4,
      NOTES: "rent share",
    });
  });

  it("an edit that changes amount, account, payee and category rewrites them, and nothing else", () => {
    const path = makeDb();
    const h = harness(path);
    const { preview, id } = h.prepare([
      {
        op: "edit_transaction",
        transactionId: 10,
        set: {
          amount: "26.50",
          account: "Savings",
          payee: "Corner Shop",
          category: "Food",
          date: "2026-02-11",
        },
      },
    ]);
    expect(preview.newPayees).toEqual(["Corner Shop"]);
    h.commit(id);
    h.close();
    const corner = rows<{ PAYEEID: number }>(
      path,
      "SELECT PAYEEID FROM PAYEE_V1 WHERE PAYEENAME = 'Corner Shop'",
    )[0];
    expect(one(path, 10)).toMatchObject({
      ACCOUNTID: 2,
      TOACCOUNTID: -1,
      PAYEEID: corner?.PAYEEID,
      CATEGID: 1,
      TRANSAMOUNT: 26.5,
      TOTRANSAMOUNT: 26.5,
      TRANSDATE: "2026-02-11T12:00:00",
      TRANSCODE: "Withdrawal",
      DELETEDTIME: "",
    });
  });

  it("refuses moving a transfer's amount across currencies without a destination amount", () => {
    const path = makeDb(TRANSFERS);
    const h = harness(path);
    const codes = (op: Operation) => h.prepare([op]).preview.operations[0]?.problems.map((p) => p.code);
    expect(codes({ op: "edit_transaction", transactionId: 21, set: { amount: "120" } })).toEqual([
      "MISSING_FIELD",
    ]);
    expect(codes({ op: "edit_transaction", transactionId: 20, set: { toAccount: "Euro" } })).toEqual([
      "MISSING_FIELD",
    ]);
    expect(
      codes({ op: "edit_transaction", transactionId: 21, set: { amount: "120", toAmount: "109" } }),
    ).toEqual([]);
    h.close();
  });

  it("previews the balances an edit-and-delete batch really produces", () => {
    const path = makeDb(TRANSFERS);
    const h = harness(path);
    const { preview, id } = h.prepare([
      { op: "edit_transaction", transactionId: 10, set: { amount: "30.00" } },
      { op: "edit_transaction", transactionId: 20, set: { amount: "40.00" } },
      { op: "delete_transaction", transactionId: 22 },
      { op: "edit_transaction", transactionId: 11, set: { status: "V" } },
      { op: "delete_transaction", transactionId: 21 },
    ]);
    expect(preview.committable).toBe(true);
    const result = h.commit(id);
    const { resolver } = h.context.current();
    const actual = new Map(
      accountBalances(h.db, resolver, { includeClosed: true }).accounts.map((a) => [a.name, a.balance.units]),
    );
    h.close();
    expect(preview.balances.map((b) => b.account).sort()).toEqual(["Checking", "Euro", "Savings"]);
    for (const b of preview.balances) {
      expect(actual.get(b.account), b.account).toBe(b.after.units);
      expect(result.balances.find((r) => r.account === b.account)?.after.units).toBe(b.after.units);
    }
    // Checking before: 100 - 25 - 30 - 7 - 15 - 110 - 7 = -94. After: 10 now 30 (-5), 11 void (+30),
    // 22 deleted (+7), transfer 20 now 40 (-25), transfer 21 deleted (+110) => -94 - 5 + 30 + 7 - 25 + 110 = 23.
    expect(preview.balances.find((b) => b.account === "Checking")).toMatchObject({
      before: { units: -9400 },
      after: { units: 2300 },
    });
  });
});

describe("mmex_database_info with MMEX-shaped dates", () => {
  it("reports the date range as dates, though MMEX stores a time with each", async () => {
    const path = makeDb();
    const db = openReadOnly(path);
    const { server } = buildServer({ db });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test", version: "1.0.0" });
    await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
    const result = await client.callTool({ name: "mmex_database_info", arguments: {} });
    const contents = (result.structuredContent as { contents: { earliestDate: string; latestDate: string } })
      .contents;
    expect(contents).toMatchObject({ earliestDate: "2026-01-15", latestDate: "2026-02-14" });
    await client.close();
    db.close();
  });
});

describe("previews a person can approve", () => {
  it("spells out what an edit changes", () => {
    const path = makeDb();
    const h = harness(path);
    const { preview } = h.prepare([
      {
        op: "edit_transaction",
        transactionId: 10,
        set: { amount: "26.50", notes: "fixed", category: "Food" },
      },
    ]);
    h.close();
    expect(preview.operations[0]?.summary).toBe(
      'edit transaction 10 (withdrawal, Checking, Market, 2026-02-10): amount 25.00 -> 26.50; category Food:Groceries -> Food; notes "" -> "fixed"',
    );
  });

  it("describes a delete by what it is", () => {
    const path = makeDb();
    const h = harness(path);
    const { preview } = h.prepare([{ op: "delete_transaction", transactionId: 10 }]);
    h.close();
    expect(preview.operations[0]?.summary).toBe(
      "delete transaction 10 (withdrawal 25.00 USD, Checking, Market, Food:Groceries, 2026-02-10); MMEX empties its trash after its own retention period",
    );
  });
});

describe("reconciliation and statement lock", () => {
  // A month typed by hand into Savings, with the bank statement it should match.
  const MONTH = `
    INSERT INTO CHECKINGACCOUNT_V1 (TRANSID,ACCOUNTID,TOACCOUNTID,PAYEEID,TRANSCODE,TRANSAMOUNT,STATUS,TRANSACTIONNUMBER,NOTES,
        CATEGID,TRANSDATE,LASTUPDATEDTIME,DELETEDTIME,FOLLOWUPID,TOTRANSAMOUNT,COLOR) VALUES
      (50,2,-1,2,'Deposit',1000.00,'','','bank:ref-salary',3,'2026-03-01T12:00:00','','',-1,1000.00,-1),
      (51,2,-1,1,'Withdrawal',120.00,'','','',2,'2026-03-03T12:00:00','','',-1,120.00,-1),
      (52,2,-1,1,'Withdrawal',45.90,'','','',2,'2026-03-08T12:00:00','','',-1,45.90,-1),
      (53,2,-1,1,'Withdrawal',33.00,'','','',2,'2026-03-10T12:00:00','','',-1,33.00,-1),
      (54,2,-1,1,'Withdrawal',33.00,'','','',2,'2026-03-10T12:00:00','','',-1,33.00,-1),
      (55,2,-1,1,'Withdrawal',15.00,'','','',1,'2026-03-12T12:00:00','','',-1,15.00,-1),
      (56,1,2,-1,'Transfer',200.00,'','','',4,'2026-03-15T12:00:00','','',-1,200.00,-1);
  `;
  const statement = {
    account: "Savings",
    from: "2026-03-01",
    to: "2026-03-31",
    lines: [
      { date: "2026-03-01", amount: "1000.00", reference: "ref-salary" }, // matched by reference
      { date: "2026-03-03", amount: "-120.00" }, // exact
      { date: "2026-03-06", amount: "-45.90" }, // typed on the 8th
      { date: "2026-03-10", amount: "-30.00" }, // typed as 33.00 (and twice)
      { date: "2026-03-15", amount: "200.00" }, // transfer in from Checking
      { date: "2026-03-20", amount: "-9.99", reference: "ref-fee", description: "Bank fee" }, // never typed
    ],
  };

  it("finds every kind of difference, blind, and balances like MMEX's reconcile dialog", async () => {
    const { reconcileStatement } = await import("../src/write/reconcile.js");
    const path = makeDb(MONTH);
    const h = harness(path);
    const result = reconcileStatement(h.db, h.context.current(), statement);
    h.close();
    expect(result.matches.map((m) => [m.line, m.transactionId, m.kind])).toEqual([
      [0, 50, "reference"],
      [1, 51, "exact"],
      [2, 52, "date-differs"],
      [3, 53, "amount-differs"],
      [4, 56, "exact"],
    ]);
    expect(result.missing.map((m) => [m.line, m.amount.units])).toEqual([[5, -999]]);
    // 54 is the same 33.00 typed twice: a duplicate of 53, which matched the statement's 30.00 line.
    expect(result.duplicates.map((u) => [u.transactionId, u.duplicateOf])).toEqual([[54, 53]]);
    expect(result.notOnStatement.map((u) => u.transactionId)).toEqual([55]);
    // Savings opens with INITIALBAL 0 and nothing reconciled; the statement nets 1000-120-45.90-30+200-9.99.
    expect(result.reconciledOpening.units).toBe(0);
    expect(result.statementNet.units).toBe(99411);
    expect(result.expectedClosingSource).toBe("reconciled opening + net");
    expect(result.difference.units).toBe(0);
    expect(result.suggestedOperations).toEqual([
      { op: "edit_transaction", transactionId: 50, set: { status: "R" } },
      { op: "edit_transaction", transactionId: 51, set: { status: "R" } },
      { op: "edit_transaction", transactionId: 52, set: { status: "R", date: "2026-03-06" } },
      { op: "edit_transaction", transactionId: 53, set: { status: "R", amount: "30.00" } },
      { op: "edit_transaction", transactionId: 56, set: { status: "R" } },
      // 54 is reported as a possible duplicate, never deleted automatically.
      // What MMEX's reconcile dialog keeps on Done; it never locks anything.
      { op: "record_statement_balance", account: "Savings", endingBalance: "994.11" },
    ]);
  });

  it("locks only a clean, balanced period, and only forwards", async () => {
    const { reconcileStatement } = await import("../src/write/reconcile.js");
    const path = makeDb(MONTH);
    const h = harness(path);
    const result = reconcileStatement(h.db, h.context.current(), statement);
    // Locking is never suggested; it is the explicit equivalent of MMEX's account setting.
    expect(result.suggestedOperations.some((o) => o.op === "lock_statement")).toBe(false);
    const lock: Operation = {
      op: "lock_statement",
      account: "Savings",
      through: "2026-03-31",
      reconciledBalance: "994.11",
    };
    const fixes = [...result.suggestedOperations];
    const addFee: Operation = {
      op: "add_transaction",
      type: "withdrawal",
      account: "Savings",
      date: "2026-03-20",
      amount: "9.99",
      payee: "Bank",
      category: "Food",
      status: "R",
      notes: "bank:ref-fee",
    };
    const codes = (ops: Operation[]) =>
      h.prepare(ops).preview.operations.flatMap((o) => o.problems.map((p) => p.code));

    // Row 55 (not on the statement) is still open: the period cannot close.
    expect(codes([...fixes, addFee, lock])).toEqual(["NOT_RECONCILED"]);
    // Resolving them, but with the wrong closing balance.
    // The user's decisions: 54 really is a duplicate, 55 belongs to April.
    const resolve: Operation[] = [
      { op: "delete_transaction", transactionId: 54 },
      { op: "edit_transaction", transactionId: 55, set: { date: "2026-04-02" } },
    ];
    expect(
      codes([...fixes, addFee, ...resolve, { ...lock, reconciledBalance: "990.00" } as Operation]),
    ).toEqual(["BALANCE_MISMATCH"]);
    // The lock must come last.
    expect(codes([lock, ...fixes])).toContain("LOCK_NOT_LAST");

    const clean = h.prepare([...fixes, addFee, ...resolve, lock]);
    expect(clean.preview.committable).toBe(true);
    expect(clean.preview.operations.at(-1)?.summary).toBe(
      'lock "Savings" through 2026-03-31: 6 reconciled transaction(s), reconciled balance 994.11 USD',
    );
    h.commit(clean.id);
    expect(
      rows(path, "SELECT STATEMENTLOCKED, STATEMENTDATE FROM ACCOUNTLIST_V1 WHERE ACCOUNTID = 2"),
    ).toEqual([{ STATEMENTLOCKED: 1, STATEMENTDATE: "2026-03-31" }]);
    const { resolver } = h.context.current();
    const savings = accountBalances(h.db, resolver, { includeClosed: true }).accounts.find(
      (a) => a.name === "Savings",
    );
    expect(savings?.reconciledBalance.units).toBe(99411);

    // Closed: nothing on or before the 31st can change; April can.
    expect(codes([{ op: "edit_transaction", transactionId: 51, set: { notes: "x" } }])).toEqual([
      "STATEMENT_LOCKED",
    ]);
    expect(
      h.prepare([
        {
          op: "add_transaction",
          type: "deposit",
          account: "Savings",
          date: "2026-03-31",
          amount: "1",
          payee: "Market",
          category: "Food",
        },
      ]).preview.operations[0]?.status,
    ).toBe("locked-period");
    expect(
      codes([
        {
          op: "add_transaction",
          type: "deposit",
          account: "Savings",
          date: "2026-04-01",
          amount: "1",
          payee: "Market",
          category: "Food",
        },
      ]),
    ).toEqual([]);
    // And the lock never moves back.
    expect(
      codes([{ op: "lock_statement", account: "Savings", through: "2026-03-15", reconciledBalance: "0" }]),
    ).toEqual(["ALREADY_LOCKED"]);
    h.close();
  });

  it("reconciles over MCP", async () => {
    const path = makeDb(MONTH);
    const db = openReadOnly(path);
    const { server } = buildServer({ db, write: { dbPath: path } });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test", version: "1.0.0" });
    await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
    const result = await client.callTool({ name: "mmex_reconcile", arguments: statement });
    expect(result.isError).toBeFalsy();
    expect((result.content as { text: string }[])[0]?.text).toBe(
      "6 statement lines: 3 matched, 1 with another date, 1 with another amount, 1 missing from MMEX, 1 duplicates, 1 not on the statement; difference 0.00 USD.",
    );
    await client.close();
    db.close();
  });
});

describe("reconciliation never guesses", () => {
  const DAY = `
    INSERT INTO CHECKINGACCOUNT_V1 (TRANSID,ACCOUNTID,TOACCOUNTID,PAYEEID,TRANSCODE,TRANSAMOUNT,STATUS,TRANSACTIONNUMBER,NOTES,
        CATEGID,TRANSDATE,LASTUPDATEDTIME,DELETEDTIME,FOLLOWUPID,TOTRANSAMOUNT,COLOR) VALUES
      (60,2,-1,1,'Withdrawal',100.00,'','','invoice 2021-11',2,'2026-05-10T12:00:00','','',-1,100.00,-1),
      (61,2,-1,1,'Withdrawal',95.00,'','','',2,'2026-05-10T12:00:00','','',-1,95.00,-1);
  `;
  it("does not treat a short reference as found inside unrelated notes", async () => {
    const { reconcileStatement } = await import("../src/write/reconcile.js");
    const path = makeDb(DAY);
    const h = harness(path);
    const result = reconcileStatement(h.db, h.context.current(), {
      account: "Savings",
      from: "2026-05-01",
      to: "2026-05-31",
      lines: [{ date: "2026-05-12", amount: "-40.00", reference: "1" }],
    });
    h.close();
    expect(result.matches).toEqual([]);
    expect(result.missing.map((m) => m.line)).toEqual([0]);
  });

  it("pairs a same-day amount difference only when the pairing is unambiguous", async () => {
    const { reconcileStatement } = await import("../src/write/reconcile.js");
    const path = makeDb(DAY);
    const h = harness(path);
    // Two MMEX rows on the 10th (100.00 and 95.00), one statement line of 97.00: no way to know which.
    const ambiguous = reconcileStatement(h.db, h.context.current(), {
      account: "Savings",
      from: "2026-05-01",
      to: "2026-05-31",
      lines: [{ date: "2026-05-10", amount: "-97.00" }],
    });
    expect(ambiguous.matches).toEqual([]);
    expect(ambiguous.notOnStatement.map((u) => u.transactionId)).toEqual([60, 61]);
    // One of them matches exactly; the other is then the only candidate left.
    const clear = reconcileStatement(h.db, h.context.current(), {
      account: "Savings",
      from: "2026-05-01",
      to: "2026-05-31",
      lines: [
        { date: "2026-05-10", amount: "-95.00" },
        { date: "2026-05-10", amount: "-101.00" },
      ],
    });
    h.close();
    expect(clear.matches.map((m) => [m.transactionId, m.kind])).toEqual([
      [61, "exact"],
      [60, "amount-differs"],
    ]);
  });
});

describe("the reconcile dialog's remembered ending balance", () => {
  it("is saved when a period is locked, the way MMEX's reconcile dialog saves it", async () => {
    const { reconcileStatement } = await import("../src/write/reconcile.js");
    const path = makeDb(
      "UPDATE CURRENCYFORMATS_V1 SET PFX_SYMBOL = '$', SFX_SYMBOL = '', DECIMAL_POINT = '.', GROUP_SEPARATOR = ',' WHERE CURRENCYID = 1;" +
        `INSERT INTO CHECKINGACCOUNT_V1 (TRANSID,ACCOUNTID,TOACCOUNTID,PAYEEID,TRANSCODE,TRANSAMOUNT,STATUS,TRANSACTIONNUMBER,NOTES,
           CATEGID,TRANSDATE,LASTUPDATEDTIME,DELETEDTIME,FOLLOWUPID,TOTRANSAMOUNT,COLOR) VALUES
         (70,2,-1,2,'Deposit',1234.50,'','','',3,'2026-06-02T12:00:00','','',-1,1234.50,-1);`,
    );
    const h = harness(path);
    const result = reconcileStatement(h.db, h.context.current(), {
      account: "Savings",
      from: "2026-06-01",
      to: "2026-06-30",
      lines: [{ date: "2026-06-02", amount: "1234.50" }],
    });
    h.commit(h.prepare([...result.suggestedOperations]).id);
    h.close();
    // INFOTABLE key and value as ReconcileDialog::OnClose writes them (src/dialog/ReconcileDialog.cpp:939-942).
    expect(
      rows(path, "SELECT INFOVALUE FROM INFOTABLE_V1 WHERE INFONAME = 'RECONCILE_ACCOUNT_2_END_BALANCE'"),
    ).toEqual([{ INFOVALUE: "$1,234.50" }]);
  });
});

describe("final review: reconciliation suggests only what is certain", () => {
  const seed = (rowsSql: string) =>
    makeDb(
      "INSERT INTO CHECKINGACCOUNT_V1 (TRANSID,ACCOUNTID,TOACCOUNTID,PAYEEID,TRANSCODE,TRANSAMOUNT,STATUS,TRANSACTIONNUMBER,NOTES," +
        "CATEGID,TRANSDATE,LASTUPDATEDTIME,DELETEDTIME,FOLLOWUPID,TOTRANSAMOUNT,COLOR) VALUES " +
        rowsSql +
        ";",
    );
  const run = async (path: string, lines: { date: string; amount: string; reference?: string }[]) => {
    const { reconcileStatement } = await import("../src/write/reconcile.js");
    const h = harness(path);
    const result = reconcileStatement(h.db, h.context.current(), {
      account: "Savings",
      from: "2026-03-01",
      to: "2026-03-31",
      lines,
    });
    return { h, result };
  };

  it("never matches a reference to a row going the other way", async () => {
    const path = seed(
      "(80,2,-1,1,'Withdrawal',50.00,'','','paid REF123456',2,'2026-03-05T12:00:00','','',-1,50.00,-1)",
    );
    const { h, result } = await run(path, [{ date: "2026-03-05", amount: "50.00", reference: "REF123456" }]);
    h.close();
    expect(result.matches).toEqual([]);
    expect(result.missing.map((m) => m.line)).toEqual([0]);
    expect(result.notOnStatement.map((u) => u.transactionId)).toEqual([80]);
  });

  it("never moves a row reconciled in an earlier period", async () => {
    const path = seed("(81,2,-1,1,'Withdrawal',5.00,'R','','',2,'2026-02-27T12:00:00','','',-1,5.00,-1)");
    const { h, result } = await run(path, [{ date: "2026-03-01", amount: "-5.00" }]);
    h.close();
    expect(result.matches).toEqual([]);
    expect(result.missing.map((m) => m.line)).toEqual([0]);
    expect(result.reconciledOpening.units).toBe(-500);
  });

  it("reports a possible duplicate but never suggests deleting it", async () => {
    const path = seed(
      "(82,2,-1,1,'Withdrawal',5.00,'','','',2,'2026-03-28T12:00:00','','',-1,5.00,-1)," +
        "(83,2,-1,1,'Withdrawal',5.00,'','','',2,'2026-03-31T12:00:00','','',-1,5.00,-1)",
    );
    const { h, result } = await run(path, [{ date: "2026-03-28", amount: "-5.00" }]);
    h.close();
    expect(result.duplicates.map((u) => [u.transactionId, u.duplicateOf])).toEqual([[83, 82]]);
    expect(result.suggestedOperations.some((o) => o.op === "delete_transaction")).toBe(false);
  });

  it("suggests only edits that can be applied: incoming transfers, splits, linked rows", async () => {
    const path = seed(
      "(84,3,2,-1,'Transfer',100.00,'','','',4,'2026-03-10T12:00:00','','',-1,110.00,-1)," + // EUR -> Savings (USD), 110 in
        "(85,2,-1,1,'Withdrawal',30.00,'','','',-1,'2026-03-12T12:00:00','','',-1,30.00,-1)," + // split parent
        "(86,2,-1,1,'Withdrawal',7.00,'','','',2,'2026-03-14T12:00:00','','',-1,7.00,-1)",
    );
    raw(
      path,
      `INSERT INTO SPLITTRANSACTIONS_V1 (SPLITTRANSID, TRANSID, CATEGID, SPLITTRANSAMOUNT, NOTES) VALUES (120,85,2,20,''),(121,85,1,10,'');
               INSERT INTO TRANSLINK_V1 (TRANSLINKID, CHECKINGACCOUNTID, LINKTYPE, LINKRECORDID) VALUES (9,86,'Asset',1);`,
    );
    const { h, result } = await run(path, [
      { date: "2026-03-10", amount: "112.00" }, // incoming transfer, bank says 112.00
      { date: "2026-03-12", amount: "-31.00" }, // split, bank says 31.00
      { date: "2026-03-14", amount: "-7.00" }, // linked to an asset
    ]);
    const edits = result.suggestedOperations.filter((o) => o.op === "edit_transaction");
    expect(edits).toEqual([
      { op: "edit_transaction", transactionId: 84, set: { status: "R", toAmount: "112.00" } },
    ]);
    expect(result.notes.join(" ")).toMatch(/85.*split/);
    expect(result.notes.join(" ")).toMatch(/86.*stock or asset/);
    // And what it does suggest prepares cleanly.
    expect(h.prepare([...result.suggestedOperations]).preview.committable).toBe(true);
    h.close();
  });

  it("does not touch payees' remembered categories when only the status changes", () => {
    const path = makeDb("UPDATE PAYEE_V1 SET CATEGID = 1 WHERE PAYEEID = 1;");
    const h = harness(path);
    const { preview } = h.prepare([{ op: "edit_transaction", transactionId: 10, set: { status: "R" } }]);
    h.close();
    // MMEX's reconcile dialog and 'mark as' save the status only (src/dialog/ReconcileDialog.cpp:920-936).
    expect(preview.payeeCategoryUpdates).toEqual([]);
  });

  it("never lets two locks in one batch move a lock backward", () => {
    const path = makeDb();
    const h = harness(path);
    const { preview } = h.prepare([
      { op: "lock_statement", account: "Old", through: "2026-03-31", reconciledBalance: "0" },
      { op: "lock_statement", account: "Old", through: "2026-03-01", reconciledBalance: "0" },
    ]);
    h.close();
    expect(preview.operations[1]?.problems.map((p) => p.code)).toEqual(["ALREADY_LOCKED"]);
  });
});
