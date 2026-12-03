/*******************************************************
 Copyright (C) 2026 EriWinckler (efwinckler@gmail.com)

 This program is free software; you can redistribute it and/or modify
 it under the terms of the MIT License. See the LICENSE file in the
 root of this project for the full text.

 This program is distributed in the hope that it will be useful,
 but WITHOUT ANY WARRANTY; without even the implied warranty of
 MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.
 ********************************************************/
import { chmodSync, closeSync, mkdtempSync, openSync, readSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import Database from "better-sqlite3";
import { log } from "../log/logger.js";

/**
 * Read-only access to an MMEX database.
 *
 * The read-only guarantee is enforced twice, on purpose. `readonly: true`
 * opens the file without write intent at the OS level, and `PRAGMA
 * query_only` blocks writes at the SQL layer even if a future code path
 * somehow obtained a writable handle. Both are asserted by tests: a write
 * through this module fails with SQLITE_READONLY.
 *
 * Write mode's writer (`openWriter`, below) lives here too, so this stays the
 * only module that opens the file. It is used only by mmex_commit_changes, for
 * one transaction, and never replaces the read-only handle.
 *
 * This module opens no sockets and performs no network access. Nothing else
 * in the server does either, which is what makes the "your financial data
 * never leaves the machine" claim checkable rather than a promise.
 */

/** Every SQLite file begins with this exact 16-byte header. */
const SQLITE_MAGIC = "SQLite format 3\0";

/** Tables an MMEX database must have for this server to be useful. */
const REQUIRED_TABLES = ["ACCOUNTLIST_V1", "CHECKINGACCOUNT_V1", "CATEGORY_V1", "CURRENCYFORMATS_V1"];

/**
 * MMEX schema versions this server's semantics were verified against.
 *
 * The rules in src/semantics were read from Money Manager EX 1.9.4's source,
 * whose schema is version 21 (`dbLatestVersion`, src/table/_TableUpgrade.h:20).
 * A newer schema may change them, and silently returning numbers derived from
 * stale rules is worse than saying so, hence the warning.
 *
 * MMEX keeps the schema version in `PRAGMA user_version`: it writes it there
 * (src/db/dbupgrade.cpp:91) and upgrades every file it opens to the latest
 * version first (src/app/mmFrame.cpp:2476). INFOTABLE_V1.DATAVERSION is a
 * different number, an application data version that 1.9.4 writes as '3'
 * (src/table/InfoTable.cpp:143), and must not be read as the schema version.
 */
export const VERIFIED_SCHEMA_VERSIONS = ["21"] as const;

export class MmexDatabaseError extends Error {
  override readonly name = "MmexDatabaseError";
  constructor(
    message: string,
    readonly hint?: string,
  ) {
    super(hint ? `${message}\n  ${hint}` : message);
  }
}

export interface OpenOptions {
  /**
   * Copy the database to a temporary file before opening it.
   *
   * MMEX keeps its database open while running. A read-only open normally
   * still succeeds, but a snapshot removes any interaction with a live writer
   * and guarantees a stable view for the duration of a session. The copy is
   * deleted on close.
   */
  readonly snapshot?: boolean;
  /** How long to wait on a locked database before failing. Default 5000ms. */
  readonly busyTimeoutMs?: number;
  /**
   * How long the snapshot copy may wait on a busy database. Default 30s.
   *
   * Deliberately much longer than the query timeout: this happens once at
   * startup, and waiting beats failing.
   */
  readonly snapshotTimeoutMs?: number;
}

/** Evidence that this handle cannot write, gathered by actually trying. */
export interface ReadOnlyProof {
  /** PRAGMA query_only reports ON. */
  readonly queryOnly: boolean;
  /** SQLite error code from a real attempted write. null means it was NOT rejected. */
  readonly writeRejectedWith: string | null;
}

export interface FileIdentity {
  /** Exact decimal strings: NTFS file ids are 64-bit and lose their low bits as a JS number. */
  readonly dev: string;
  readonly ino: string;
}

/** Identity of whatever file is at `path` right now. Throws if there is none. */
export function fileIdentityOf(path: string): FileIdentity {
  const stat = statSync(path, { bigint: true });
  return { dev: stat.dev.toString(), ino: stat.ino.toString() };
}

export interface SchemaCompatibility {
  readonly version: string | null;
  readonly verified: boolean;
  /** Populated when the version is unknown or newer than what was verified. */
  readonly warning: string | null;
}

export interface MmexDatabase {
  /** Path actually opened. Differs from the requested path when snapshotting. */
  readonly openedPath: string;
  readonly sourcePath: string;
  /** Contents of INFOTABLE_V1, lowercased keys. Empty if the table is absent. */
  readonly info: ReadonlyMap<string, string>;
  /** Whether this database's schema version is one the semantics were verified against. */
  readonly schema: SchemaCompatibility;
  /**
   * Device and inode of the file this handle opened. A path can be pointed at a
   * different file later (a restored backup, a sync client, a copy over it)
   * while this handle keeps reading the old one; write mode compares this with
   * the path before writing, so it never checks one file and writes another.
   */
  readonly fileIdentity: FileIdentity;
  /**
   * Prove the read-only posture by attempting a write and reporting how
   * SQLite refused it. The probe is `DELETE ... WHERE 1 = 0`, which changes
   * nothing even in the failure case where it is somehow allowed to run.
   */
  verifyReadOnly(): ReadOnlyProof;
  query<T>(sql: string, params?: Record<string, unknown> | unknown[]): T[];
  queryOne<T>(sql: string, params?: Record<string, unknown> | unknown[]): T | undefined;
  /**
   * SQLite's `PRAGMA data_version` on this read handle. It changes whenever
   * ANOTHER connection commits to the file (our own writer, or Money Manager
   * EX), and never because of this handle, which cannot write. Cheap enough to
   * call before every tool, which is how cached state learns it went stale.
   */
  dataVersion(): number;
  /** INFOTABLE_V1 as it is now, lowercased keys. `info` above is the value at open. */
  liveInfo(): ReadonlyMap<string, string>;
  /** `PRAGMA user_version` as it is now. `schema` above is the value at open. */
  liveSchemaVersion(): number;
  close(): void;
}

/**
 * A short-lived writable connection, opened only by write mode and only for
 * the duration of one commit. The long-lived read handle above stays
 * read-only in every mode.
 */
export interface MmexWriter {
  /**
   * Copy the database to `destinationPath` with VACUUM INTO.
   *
   * Must run outside a transaction: SQLite refuses VACUUM inside one, and the
   * read handle cannot do it at all (query_only refuses it with
   * SQLITE_READONLY). The file is created first with mode 0600 and exclusive
   * create, so the copy of the user's finances is never readable by others,
   * not even for an instant, and an existing file is never overwritten.
   */
  backupTo(destinationPath: string): void;
  /**
   * Run `fn` inside BEGIN IMMEDIATE ... COMMIT, rolling back on any throw.
   *
   * IMMEDIATE takes the write lock up front, so every check made inside `fn`
   * holds until COMMIT: nothing (Money Manager EX included) can change the
   * file between the check and the write.
   */
  transaction<T>(fn: (db: Database.Database) => T): T;
  close(): void;
}

function assertReadableSqliteFile(path: string): void {
  let stat: ReturnType<typeof statSync>;
  try {
    stat = statSync(path);
  } catch {
    throw new MmexDatabaseError(
      `No such database file: ${path}`,
      "Pass the path to your .mmb file, for example --db ~/finances.mmb",
    );
  }
  if (stat.isDirectory()) {
    throw new MmexDatabaseError(`That path is a directory, not a database file: ${path}`);
  }
  if (stat.size === 0) {
    throw new MmexDatabaseError(`Database file is empty: ${path}`);
  }

  const header = Buffer.alloc(16);
  const fd = openSync(path, "r");
  try {
    readSync(fd, header, 0, 16, 0);
  } finally {
    closeSync(fd);
  }

  if (header.toString("latin1") !== SQLITE_MAGIC) {
    // An encrypted MMEX database (.emb, SQLCipher) has no plaintext header.
    throw new MmexDatabaseError(
      `Not an unencrypted SQLite database: ${path}`,
      basename(path).endsWith(".emb")
        ? "This looks like an encrypted MMEX database. Encrypted (.emb) files are not supported yet; open it in MMEX and save an unencrypted copy."
        : "The file does not begin with the SQLite header, so it is either encrypted or not a database.",
    );
  }
}

/**
 * Copy a database with SQLite's own VACUUM INTO rather than the filesystem.
 *
 * A plain file copy takes only the main .mmb and leaves the -wal and -shm
 * sidecars behind, so the copy reflects the last checkpoint rather than the
 * current state. On a WAL-mode database with a hot log that silently discards
 * every uncommitted-to-main transaction: measured at 500 transactions and eight
 * months of history on a test database, with no error and no warning.
 *
 * That matters most in exactly the case --snapshot exists for, since a hot WAL
 * is what a running Money Manager EX produces.
 *
 * VACUUM INTO is WAL-aware, produces a consistent copy from a read-only handle,
 * and verifies structure on the way through.
 */
function snapshotTo(sourcePath: string, destinationPath: string, timeoutMs: number): void {
  let source: Database.Database | undefined;
  try {
    // better-sqlite3 defaults to a 5 second busy timeout. VACUUM INTO holds a
    // read transaction for its whole duration, so against a continuously
    // writing Money Manager EX in rollback-journal mode the default is not
    // enough and the snapshot fails rather than waiting. This runs once at
    // startup, so a slow snapshot is much better than a failed one.
    source = new Database(sourcePath, { readonly: true, fileMustExist: true, timeout: timeoutMs });
    // Single-quote escaping: SQLite has no parameter binding for VACUUM INTO.
    source.exec(`VACUUM INTO '${destinationPath.replace(/'/g, "''")}'`);
  } catch (error) {
    const code = (error as { code?: string }).code;
    if (code === "SQLITE_BUSY" || code === "SQLITE_LOCKED") {
      throw new MmexDatabaseError(
        `Database stayed busy for ${Math.round(timeoutMs / 1000)}s and could not be snapshotted: ${sourcePath}`,
        "Money Manager EX is writing to it continuously, perhaps an import. Wait for that to finish, or run without --snapshot.",
      );
    }
    throw error;
  } finally {
    source?.close();
  }
}

export function openReadOnly(path: string, options: OpenOptions = {}): MmexDatabase {
  assertReadableSqliteFile(path);

  let openedPath = path;
  let tempDir: string | undefined;
  if (options.snapshot) {
    tempDir = mkdtempSync(join(tmpdir(), "mmex-mcp-"));
    openedPath = join(tempDir, basename(path));
    try {
      const startedAt = Date.now();
      snapshotTo(path, openedPath, options.snapshotTimeoutMs ?? 30_000);
      // mkdtemp is already 0700; make the copy itself explicit too.
      chmodSync(openedPath, 0o600);
      // A six second startup is otherwise indistinguishable from a hang, and
      // the compaction ratio is genuinely useful: VACUUM INTO drops free pages,
      // so the copy is usually smaller than the source.
      log.info("snapshot complete", {
        ms: Date.now() - startedAt,
        sourceBytes: statSync(path).size,
        snapshotBytes: statSync(openedPath).size,
      });
    } catch (error) {
      // Without this, a failed copy (a full disk being the usual cause) leaves
      // a partial copy of the user's financial database in the temp directory.
      rmSync(tempDir, { recursive: true, force: true });
      if (error instanceof MmexDatabaseError) throw error;
      throw new MmexDatabaseError(
        `Could not snapshot the database: ${(error as Error).message}`,
        "Check free space in the temp directory, or run without --snapshot.",
      );
    }
  }

  const fileIdentity = fileIdentityOf(openedPath);
  let db: Database.Database;
  try {
    db = new Database(openedPath, { readonly: true, fileMustExist: true });
  } catch (error) {
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
    const code = (error as { code?: string }).code;
    if (code === "SQLITE_BUSY" || code === "SQLITE_LOCKED") {
      throw new MmexDatabaseError(
        `Database is locked: ${path}`,
        "Money Manager EX is probably holding it. Close MMEX, or start this server with --snapshot to read a copy.",
      );
    }
    throw new MmexDatabaseError(`Could not open ${path}: ${(error as Error).message}`);
  }

  // Second layer of the read-only guarantee: refuse writes at the SQL level.
  db.pragma("query_only = ON");
  db.pragma(`busy_timeout = ${options.busyTimeoutMs ?? 5000}`);

  const present = new Set(
    db
      .prepare<[], { name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all()
      .map((row) => row.name.toUpperCase()),
  );
  const missing = REQUIRED_TABLES.filter((table) => !present.has(table));
  if (missing.length > 0) {
    db.close();
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
    throw new MmexDatabaseError(
      `This is a SQLite database but not a Money Manager EX one (missing ${missing.join(", ")})`,
      "Point --db at a .mmb file created by Money Manager EX.",
    );
  }

  const info = readInfo(db);

  // SQLite reports 0 for a file that never set user_version.
  const userVersion = db.pragma("user_version", { simple: true }) as number;
  const version = userVersion !== 0 ? String(userVersion) : null;
  const verified = version !== null && (VERIFIED_SCHEMA_VERSIONS as readonly string[]).includes(version);
  const schema: SchemaCompatibility = {
    version,
    verified,
    warning: verified
      ? null
      : version === null
        ? "This database reports no schema version (PRAGMA user_version is 0). Results are unverified."
        : `This database reports schema version ${version}, but these semantics were verified against ${VERIFIED_SCHEMA_VERSIONS.join(", ")}. Results may be wrong if the schema changed.`,
  };

  let closed = false;
  const handle: MmexDatabase = {
    openedPath,
    sourcePath: path,
    info,
    schema,
    fileIdentity,
    verifyReadOnly(): ReadOnlyProof {
      const pragma = db.pragma("query_only") as Array<{ query_only: number }>;
      let writeRejectedWith: string | null = null;
      try {
        // A write that is a no-op even if it were permitted.
        db.prepare("DELETE FROM ACCOUNTLIST_V1 WHERE 1 = 0").run();
      } catch (error) {
        writeRejectedWith = (error as { code?: string }).code ?? "UNKNOWN";
      }
      return { queryOnly: pragma[0]?.query_only === 1, writeRejectedWith };
    },
    query<T>(sql: string, params?: Record<string, unknown> | unknown[]): T[] {
      const statement = db.prepare(sql);
      return (params === undefined ? statement.all() : statement.all(params)) as T[];
    },
    queryOne<T>(sql: string, params?: Record<string, unknown> | unknown[]): T | undefined {
      const statement = db.prepare(sql);
      return (params === undefined ? statement.get() : statement.get(params)) as T | undefined;
    },
    dataVersion(): number {
      return db.pragma("data_version", { simple: true }) as number;
    },
    liveInfo(): ReadonlyMap<string, string> {
      return readInfo(db);
    },
    liveSchemaVersion(): number {
      return db.pragma("user_version", { simple: true }) as number;
    },
    close(): void {
      if (closed) return;
      closed = true;
      db.close();
      if (tempDir) rmSync(tempDir, { recursive: true, force: true });
    },
  };
  return handle;
}

function readInfo(db: Database.Database): Map<string, string> {
  const info = new Map<string, string>();
  const exists = db
    .prepare<[], { n: number }>(
      "SELECT COUNT(*) n FROM sqlite_master WHERE type = 'table' AND name = 'INFOTABLE_V1'",
    )
    .get();
  if ((exists?.n ?? 0) === 0) return info;
  for (const row of db
    .prepare<[], { INFONAME: string; INFOVALUE: string }>("SELECT INFONAME, INFOVALUE FROM INFOTABLE_V1")
    .all()) {
    info.set(row.INFONAME.toLowerCase(), row.INFOVALUE);
  }
  return info;
}

/**
 * Open the database for writing. Only write mode calls this, once per commit.
 *
 * No PRAGMA is changed: journal_mode and page_size are persistent properties
 * of the file and belong to Money Manager EX. The busy timeout matches the
 * read side's default.
 */
export function openWriter(path: string, options: { busyTimeoutMs?: number } = {}): MmexWriter {
  assertReadableSqliteFile(path);
  let db: Database.Database;
  try {
    db = new Database(path, { fileMustExist: true, timeout: options.busyTimeoutMs ?? 5000 });
  } catch (error) {
    throw new MmexDatabaseError(`Could not open ${basename(path)} for writing: ${(error as Error).message}`);
  }
  let closed = false;
  return {
    backupTo(destinationPath: string): void {
      // Exclusive create with owner-only permissions before SQLite writes a
      // byte; VACUUM INTO then fills the existing empty file.
      closeSync(openSync(destinationPath, "wx", 0o600));
      try {
        db.exec(`VACUUM INTO '${destinationPath.replace(/'/g, "''")}'`);
      } catch (error) {
        rmSync(destinationPath, { force: true });
        throw error;
      }
    },
    transaction<T>(fn: (handle: Database.Database) => T): T {
      db.exec("BEGIN IMMEDIATE");
      try {
        const result = fn(db);
        db.exec("COMMIT");
        return result;
      } catch (error) {
        // After SQLITE_FULL or an I/O error SQLite may already have rolled
        // back, and a second ROLLBACK would throw and hide the real error.
        if (db.inTransaction) db.exec("ROLLBACK");
        throw error;
      }
    },
    close(): void {
      if (closed) return;
      closed = true;
      db.close();
    },
  };
}
