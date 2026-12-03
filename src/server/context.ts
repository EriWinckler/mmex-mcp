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
import { CategoryTree } from "../semantics/categories.js";
import { CurrencyResolver } from "../semantics/currency.js";

export interface Caches {
  readonly resolver: CurrencyResolver;
  readonly tree: CategoryTree;
}

/** Shared state every tool handler receives. */
export interface ServerContext {
  readonly db: MmexDatabase;
  /**
   * The currency resolver and category tree, current as of this call.
   *
   * Both read the whole of their table and cache it, so they are not rebuilt
   * per call. They ARE rebuilt when the file has changed since they were
   * built, detected through `db.dataVersion()`: a commit by write mode, or an
   * edit Money Manager EX made while this server was running. Call this at
   * the start of a handler; never hold the result across calls.
   */
  current(): Caches;
  /** Rebuild the caches now, from INFOTABLE as it is now. */
  refresh(): void;
  /**
   * Replace payee names, account names, and notes with stable placeholders.
   *
   * For demos, screenshots, and bug reports: the shape of the data stays
   * intact so the numbers still make sense, but nothing identifying leaves
   * the tool. Redaction is applied at the output boundary, never by changing
   * the query, so an aggregate is identical with it on or off.
   */
  readonly redact: boolean;
}

/** Deterministic placeholder, so the same name always redacts the same way. */
export function redactName(name: string, kind: "payee" | "account" | "category"): string {
  let hash = 2166136261;
  for (let i = 0; i < name.length; i++) {
    hash ^= name.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  const id = (hash >>> 0).toString(36).slice(0, 5).toUpperCase();
  return `${kind}-${id}`;
}

export function createContext(db: MmexDatabase, redact = false): ServerContext {
  let caches: Caches = { resolver: new CurrencyResolver(db), tree: new CategoryTree(db) };
  let builtAt = db.dataVersion();
  const refresh = (): void => {
    const info = db.liveInfo();
    caches = { resolver: new CurrencyResolver(db, info), tree: new CategoryTree(db, info) };
    builtAt = db.dataVersion();
  };
  return {
    db,
    redact,
    current(): Caches {
      if (db.dataVersion() !== builtAt) refresh();
      return caches;
    },
    refresh,
  };
}

export function maybeRedact(
  context: ServerContext,
  name: string,
  kind: "payee" | "account" | "category",
): string {
  return context.redact ? redactName(name, kind) : name;
}
