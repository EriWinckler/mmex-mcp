/*******************************************************
 Copyright (C) 2026 EriWinckler (efwinckler@gmail.com)

 This program is free software; you can redistribute it and/or modify
 it under the terms of the MIT License. See the LICENSE file in the
 root of this project for the full text.

 This program is distributed in the hope that it will be useful,
 but WITHOUT ANY WARRANTY; without even the implied warranty of
 MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.
 ********************************************************/

import { mkdirSync, readdirSync, rmSync } from "node:fs";
import { basename, dirname, extname, join } from "node:path";
import type { MmexWriter } from "../db/connection.js";

/**
 * A full copy of the database before every commit.
 *
 * Kept beside the database, in `mmex-mcp-backups/`, because that is already
 * where the user's financial data lives and is protected: the same disk, the
 * same encryption, the same owner. Files are 0600 and the directory 0700.
 * Names never match Money Manager EX's own `*_start_*.bak` / `*_update_*.bak`
 * backups, so neither tool's rotation ever deletes the other's files.
 */

export const BACKUP_DIR_NAME = "mmex-mcp-backups";
export const BACKUPS_KEPT = 30;

function stem(dbPath: string): string {
  return basename(dbPath, extname(dbPath));
}

function stamp(at: Date): string {
  // 2026-12-02T21:05:09.123Z -> 20261202T210509Z
  return `${at.toISOString().slice(0, 19).replace(/[-:]/g, "")}Z`;
}

/** Write the backup and return its file name (never the full path, which names the user's folders). */
export function createBackup(writer: MmexWriter, dbPath: string, at: Date): string {
  const dir = join(dirname(dbPath), BACKUP_DIR_NAME);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const base = `${stem(dbPath)}-${stamp(at)}`;
  for (let attempt = 1; attempt < 1000; attempt++) {
    const name = attempt === 1 ? `${base}.mmb` : `${base}-${attempt}.mmb`;
    try {
      writer.backupTo(join(dir, name));
      return name;
    } catch (error) {
      if ((error as { code?: string }).code === "EEXIST") continue;
      throw error;
    }
  }
  throw new Error("could not find a free backup file name");
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Keep the newest BACKUPS_KEPT backups of THIS database, delete the rest.
 * Ordered by the timestamp in the name, then the collision suffix as a number
 * (a plain string sort would put "-10" before "-2" and "-2.mmb" before ".mmb").
 */
export function pruneBackups(dbPath: string, keep = BACKUPS_KEPT): number {
  const dir = join(dirname(dbPath), BACKUP_DIR_NAME);
  const pattern = new RegExp(`^${escapeRegExp(stem(dbPath))}-(\\d{8}T\\d{6}Z)(?:-(\\d+))?\\.mmb$`);
  let entries: { name: string; stamp: string; n: number }[];
  try {
    entries = readdirSync(dir).flatMap((name) => {
      const match = pattern.exec(name);
      return match ? [{ name, stamp: match[1] ?? "", n: Number(match[2] ?? "1") }] : [];
    });
  } catch {
    return 0;
  }
  entries.sort((a, b) => (a.stamp === b.stamp ? b.n - a.n : a.stamp < b.stamp ? 1 : -1));
  let removed = 0;
  for (const entry of entries.slice(keep)) {
    rmSync(join(dir, entry.name), { force: true });
    removed++;
  }
  return removed;
}
