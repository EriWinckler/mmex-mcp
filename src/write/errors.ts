/*******************************************************
 Copyright (C) 2026 EriWinckler (efwinckler@gmail.com)

 This program is free software; you can redistribute it and/or modify
 it under the terms of the MIT License. See the LICENSE file in the
 root of this project for the full text.

 This program is distributed in the hope that it will be useful,
 but WITHOUT ANY WARRANTY; without even the implied warranty of
 MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.
 ********************************************************/

/**
 * Every refusal write mode can produce.
 *
 * The code leads the message because the MCP SDK surfaces only
 * `error.message` to the client: a code buried in a property would never
 * reach the assistant, and the assistant needs it to tell the user what to do.
 */
export type WriteErrorCode =
  | "MMEX_OPEN"
  | "SCHEMA_UNVERIFIED"
  | "PREVIEW_NOT_FOUND"
  | "PREVIEW_EXPIRED"
  | "STALE_PREVIEW"
  | "NOT_COMMITTABLE"
  | "BACKUP_FAILED"
  | "DB_BUSY"
  | "DB_REPLACED"
  | "DB_UNAVAILABLE";

export class WriteError extends Error {
  override readonly name = "WriteError";
  constructor(
    readonly code: WriteErrorCode,
    message: string,
    readonly hint?: string,
  ) {
    super(`${code}: ${message}${hint ? `\n  ${hint}` : ""}`);
  }
}

/** A problem with one operation (or the whole batch) found while preparing. */
export interface Problem {
  readonly code: string;
  readonly message: string;
}

export const MMEX_OPEN_HINT =
  "Quit Money Manager EX and try again. If MMEX is not running, it crashed with the file open: open the file " +
  "in MMEX, answer its 'opened by another instance' warning, and quit it normally to clear the flag.";
