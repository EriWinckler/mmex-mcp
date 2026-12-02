/*******************************************************
 Copyright (C) 2026 EriWinckler (efwinckler@gmail.com)

 This program is free software; you can redistribute it and/or modify
 it under the terms of the MIT License. See the LICENSE file in the
 root of this project for the full text.

 This program is distributed in the hope that it will be useful,
 but WITHOUT ANY WARRANTY; without even the implied warranty of
 MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.
 ********************************************************/
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { MmexDatabaseError, openReadOnly, openWriter } from "../src/db/connection.js";
import { makeGarbageFile, makeNonMmexDb, makeTinyMmexDb } from "./helpers/tiny-db.js";

const cleanup: string[] = [];
afterEach(() => {
  while (cleanup.length > 0) {
    const dir = cleanup.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("read-only guarantee", () => {
  it("sets PRAGMA query_only", () => {
    const { path, dir } = makeTinyMmexDb();
    cleanup.push(dir);
    const db = openReadOnly(path);
    expect(db.query<{ query_only: number }>("PRAGMA query_only")[0]?.query_only).toBe(1);
    db.close();
  });

  it("proves the write refusal by actually attempting one", () => {
    const { path, dir } = makeTinyMmexDb();
    cleanup.push(dir);
    const db = openReadOnly(path);
    const proof = db.verifyReadOnly();
    expect(proof.queryOnly).toBe(true);
    expect(proof.writeRejectedWith).toBe("SQLITE_READONLY");
    db.close();
  });

  it("refuses writes through the public query API too", () => {
    const { path, dir } = makeTinyMmexDb();
    cleanup.push(dir);
    const db = openReadOnly(path);
    // The public API only exposes row-returning reads, so a write is refused
    // before SQLite is even reached. Both layers matter; both are asserted.
    expect(() => db.query("INSERT INTO CATEGORY_V1 VALUES (99, 'X', -1)")).toThrow();
    db.close();
  });

  it("rejects DDL as well as DML", () => {
    const { path, dir } = makeTinyMmexDb();
    cleanup.push(dir);
    const db = openReadOnly(path);
    expect(() => db.query("DROP TABLE CATEGORY_V1")).toThrow();
    expect(() => db.query("UPDATE CATEGORY_V1 SET CATEGNAME = 'x'")).toThrow();
    expect(() => db.query("DELETE FROM CATEGORY_V1")).toThrow();
    db.close();
  });

  it("leaves the source file byte-identical after a session", () => {
    const { path, dir } = makeTinyMmexDb();
    cleanup.push(dir);
    const before = readFileSync(path);
    const db = openReadOnly(path);
    db.query("SELECT * FROM CATEGORY_V1");
    db.close();
    expect(readFileSync(path).equals(before)).toBe(true);
  });
});

describe("input validation", () => {
  it("gives an actionable error for a missing file", () => {
    const missing = join(tmpdir(), "definitely-not-here-9f3a.mmb");
    expect(() => openReadOnly(missing)).toThrow(MmexDatabaseError);
    expect(() => openReadOnly(missing)).toThrow(/No such database file/);
  });

  it("rejects a directory", () => {
    const dir = mkdtempSync(join(tmpdir(), "mmex-test-"));
    cleanup.push(dir);
    expect(() => openReadOnly(dir)).toThrow(/is a directory/);
  });

  it("rejects a file that is not a SQLite database", () => {
    const { path, dir } = makeGarbageFile("junk.mmb");
    cleanup.push(dir);
    expect(() => openReadOnly(path)).toThrow(/Not an unencrypted SQLite database/);
  });

  it("explains encryption when the file is named .emb", () => {
    const { path, dir } = makeGarbageFile("secret.emb");
    cleanup.push(dir);
    expect(() => openReadOnly(path)).toThrow(/encrypted MMEX database/);
  });

  it("rejects a valid SQLite database that is not an MMEX one", () => {
    const { path, dir } = makeNonMmexDb();
    cleanup.push(dir);
    expect(() => openReadOnly(path)).toThrow(/not a Money Manager EX one/);
  });
});

describe("schema compatibility", () => {
  it("marks a known schema version as verified", () => {
    const { path, dir } = makeTinyMmexDb();
    cleanup.push(dir);
    const db = openReadOnly(path);
    expect(db.schema.version).toBe("21");
    expect(db.schema.verified).toBe(true);
    expect(db.schema.warning).toBeNull();
    db.close();
  });

  it("reads the schema version from PRAGMA user_version, not INFOTABLE_V1.DataVersion", () => {
    // A real MMEX 1.9.x file carries DATAVERSION '3' and user_version 21.
    // Reading DataVersion made every real file look unverified.
    const { path, dir } = makeTinyMmexDb();
    cleanup.push(dir);
    const w = new Database(path);
    w.prepare("UPDATE INFOTABLE_V1 SET INFOVALUE = ? WHERE INFONAME = ?").run("21", "DataVersion");
    w.pragma("user_version = 20");
    w.close();

    const db = openReadOnly(path);
    expect(db.schema.version).toBe("20");
    expect(db.schema.verified).toBe(false);
    db.close();
  });

  it("warns rather than silently trusting an unknown schema version", () => {
    const { path, dir } = makeTinyMmexDb();
    cleanup.push(dir);
    // Stamp a schema version these semantics were never checked against.
    const w = new Database(path);
    w.pragma("user_version = 99");
    w.close();

    const db = openReadOnly(path);
    expect(db.schema.verified).toBe(false);
    expect(db.schema.warning).toContain("99");
    expect(db.schema.warning).toContain("may be wrong");
    db.close();
  });

  it("warns when the database reports no schema version at all", () => {
    const { path, dir } = makeTinyMmexDb();
    cleanup.push(dir);
    const w = new Database(path);
    w.pragma("user_version = 0");
    w.close();

    const db = openReadOnly(path);
    expect(db.schema.version).toBeNull();
    expect(db.schema.verified).toBe(false);
    expect(db.schema.warning).toContain("no schema version");
    db.close();
  });
});

describe("metadata", () => {
  it("reads INFOTABLE_V1 with lowercased keys", () => {
    const { path, dir } = makeTinyMmexDb();
    cleanup.push(dir);
    const db = openReadOnly(path);
    expect(db.info.get("basecurrencyid")).toBe("1");
    expect(db.info.get("dataversion")).toBe("3");
    db.close();
  });
});

describe("snapshot mode", () => {
  it("opens a copy and leaves the source untouched", () => {
    const { path, dir } = makeTinyMmexDb();
    cleanup.push(dir);
    const db = openReadOnly(path, { snapshot: true });
    expect(db.openedPath).not.toBe(path);
    expect(db.sourcePath).toBe(path);
    expect(existsSync(db.openedPath)).toBe(true);
    expect(db.schema.version).toBe("21"); // user_version survives the copy
    expect(db.schema.verified).toBe(true);
    const copyPath = db.openedPath;
    db.close();
    expect(existsSync(copyPath)).toBe(false); // temp copy cleaned up
    expect(existsSync(path)).toBe(true); // source survives
  });

  it("is idempotent on close", () => {
    const { path, dir } = makeTinyMmexDb();
    cleanup.push(dir);
    const db = openReadOnly(path, { snapshot: true });
    db.close();
    expect(() => db.close()).not.toThrow();
  });
});

describe("write connection", () => {
  it("writes inside BEGIN IMMEDIATE and the read handle sees the commit", () => {
    const { path, dir } = makeTinyMmexDb();
    cleanup.push(dir);
    const reader = openReadOnly(path);
    const before = reader.dataVersion();

    const writer = openWriter(path);
    writer.transaction((db) => {
      db.prepare("INSERT INTO ACCOUNTLIST_V1 (ACCOUNTID, ACCOUNTNAME, CURRENCYID) VALUES (7, 'A', 1)").run();
    });
    writer.close();

    expect(reader.dataVersion()).not.toBe(before);
    expect(reader.queryOne<{ n: number }>("SELECT COUNT(*) n FROM ACCOUNTLIST_V1")?.n).toBe(1);
    reader.close();
  });

  it("rolls back everything when the callback throws, leaving the file byte-identical", () => {
    const { path, dir } = makeTinyMmexDb();
    cleanup.push(dir);
    const bytes = readFileSync(path);
    const writer = openWriter(path);
    expect(() =>
      writer.transaction((db) => {
        db.prepare(
          "INSERT INTO ACCOUNTLIST_V1 (ACCOUNTID, ACCOUNTNAME, CURRENCYID) VALUES (7, 'A', 1)",
        ).run();
        throw new Error("boom");
      }),
    ).toThrow("boom");
    writer.close();
    expect(readFileSync(path).equals(bytes)).toBe(true);
  });

  it("backs up to a new owner-only file and never overwrites one", () => {
    const { path, dir } = makeTinyMmexDb();
    cleanup.push(dir);
    const backup = join(dir, "backup.mmb");
    const writer = openWriter(path);
    writer.backupTo(backup);
    expect(() => writer.backupTo(backup)).toThrow();
    writer.close();

    const copy = new Database(backup, { readonly: true });
    expect(copy.pragma("user_version", { simple: true })).toBe(21);
    copy.close();
    if (process.platform !== "win32") expect(statSync(backup).mode & 0o777).toBe(0o600);
  });

  it("refuses VACUUM INTO on the read handle, which is why backups use the writer", () => {
    const { path, dir } = makeTinyMmexDb();
    cleanup.push(dir);
    const reader = openReadOnly(path);
    expect(() => reader.query(`VACUUM INTO '${join(dir, "x.mmb")}'`)).toThrow();
    reader.close();
  });

  it("reads INFOTABLE and the schema version live, not only at open", () => {
    const { path, dir } = makeTinyMmexDb();
    cleanup.push(dir);
    const reader = openReadOnly(path);
    expect(reader.liveInfo().get("isused")).toBeUndefined();

    const raw = new Database(path);
    raw.exec(
      "INSERT INTO INFOTABLE_V1 (INFONAME, INFOVALUE) VALUES ('ISUSED', 'TRUE'); PRAGMA user_version = 22;",
    );
    raw.close();

    expect(reader.info.get("isused")).toBeUndefined(); // open-time snapshot, unchanged
    expect(reader.liveInfo().get("isused")).toBe("TRUE");
    expect(reader.liveSchemaVersion()).toBe(22);
    reader.close();
  });

  it("refuses a file that is not a database", () => {
    const { path, dir } = makeGarbageFile("x.mmb");
    cleanup.push(dir);
    expect(() => openWriter(path)).toThrow(MmexDatabaseError);
  });
});
