/*******************************************************
 Copyright (C) 2026 EriWinckler (efwinckler@gmail.com)

 This program is free software; you can redistribute it and/or modify
 it under the terms of the MIT License. See the LICENSE file in the
 root of this project for the full text.

 This program is distributed in the hope that it will be useful,
 but WITHOUT ANY WARRANTY; without even the implied warranty of
 MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.
 ********************************************************/

import { randomUUID } from "node:crypto";
import { WriteError } from "./errors.js";
import type { Operation } from "./operations.js";
import type { Preview } from "./plan.js";

/**
 * Previews waiting for a commit, in memory only.
 *
 * A preview is valid for 30 minutes, and only until any commit happens: after
 * one, every other preview describes a database that no longer exists, so the
 * store's generation moves on and they all become stale at once. Nothing here
 * is ever written to disk.
 */

export interface StoredPreview {
  readonly id: string;
  readonly preview: Preview;
  readonly operations: readonly Operation[];
  readonly preparedAt: Date;
  readonly createdAtMs: number;
  readonly generation: number;
}

export class PreviewStore {
  private readonly entries = new Map<string, StoredPreview>();
  private readonly clock: () => number;
  readonly ttlMs: number;
  private readonly max: number;
  private generation = 0;

  constructor(options: { clock?: () => number; ttlMs?: number; max?: number } = {}) {
    this.clock = options.clock ?? Date.now;
    this.ttlMs = options.ttlMs ?? 30 * 60 * 1000;
    this.max = options.max ?? 20;
  }

  add(preview: Preview, operations: readonly Operation[], preparedAt: Date): StoredPreview {
    const entry: StoredPreview = {
      id: randomUUID(),
      preview,
      operations,
      preparedAt,
      createdAtMs: this.clock(),
      generation: this.generation,
    };
    this.entries.set(entry.id, entry);
    while (this.entries.size > this.max) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
    return entry;
  }

  expiresAt(entry: StoredPreview): Date {
    return new Date(entry.createdAtMs + this.ttlMs);
  }

  /** The preview to commit, or the reason it cannot be committed. */
  get(id: string): StoredPreview {
    const entry = this.entries.get(id);
    if (entry === undefined) {
      throw new WriteError(
        "PREVIEW_NOT_FOUND",
        "No such preview. It may have been committed already, or the server restarted.",
        "Run mmex_prepare_changes again.",
      );
    }
    if (this.clock() - entry.createdAtMs > this.ttlMs) {
      this.entries.delete(id);
      throw new WriteError(
        "PREVIEW_EXPIRED",
        "This preview is older than 30 minutes.",
        "Run mmex_prepare_changes again and show the user the new preview.",
      );
    }
    if (entry.generation !== this.generation) {
      this.entries.delete(id);
      throw new WriteError(
        "STALE_PREVIEW",
        "Another commit happened after this preview was made.",
        "Run mmex_prepare_changes again and show the user the new preview.",
      );
    }
    return entry;
  }

  /** Called the moment a commit lands: this preview is used up, every other one is stale. */
  markCommitted(id: string): void {
    this.entries.delete(id);
    this.generation++;
  }
}
