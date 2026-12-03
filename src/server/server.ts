/*******************************************************
 Copyright (C) 2026 EriWinckler (efwinckler@gmail.com)

 This program is free software; you can redistribute it and/or modify
 it under the terms of the MIT License. See the LICENSE file in the
 root of this project for the full text.

 This program is distributed in the hope that it will be useful,
 but WITHOUT ANY WARRANTY; without even the implied warranty of
 MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.
 ********************************************************/
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { MmexDatabase } from "../db/connection.js";
import { registerAnalyticsTools } from "../tools/analytics-tools.js";
import { registerDatabaseInfo } from "../tools/database-info.js";
import { registerWriteTools, WRITE_INSTRUCTIONS } from "../tools/write-tools.js";
import { createContext, type ServerContext } from "./context.js";

export const SERVER_NAME = "mmex-mcp";
export const SERVER_VERSION = "0.2.0";

export interface BuildOptions {
  readonly db: MmexDatabase;
  readonly redact?: boolean;
  /**
   * Write mode. Only when set are the write tools registered at all; without
   * it the server is exactly the read-only server, tool for tool.
   */
  readonly write?: { readonly dbPath: string };
}

/**
 * Build the MCP server and register every tool.
 *
 * Split from the bin entry so tests can drive a fully wired server in
 * process, over an in-memory transport, without spawning a subprocess.
 */
export function buildServer(options: BuildOptions): { server: McpServer; context: ServerContext } {
  const context: ServerContext = createContext(options.db, options.redact ?? false);

  const server = new McpServer(
    { name: SERVER_NAME, version: SERVER_VERSION },
    {
      instructions:
        (options.write
          ? "Access to a Money Manager EX database, with write mode enabled.\n\n"
          : "Read-only access to a Money Manager EX database.\n\n") +
        "Answer money questions with these tools only. Never query the .mmb file directly with " +
        "sqlite3, a SQLite library, or a shell, and do not compute figures yourself from raw rows. " +
        "Five traps in this schema each silently corrupt a hand-written query: transfers between " +
        "the user's own accounts are a single row and are neither income nor expense; split " +
        "transactions carry their category on child rows, not the parent; deleted rows are " +
        "soft-deleted and still present; categories form a tree rooted at PARENTID = -1, so totals " +
        "do not roll up on their own; and amounts are floats, so sums drift. The result looks right " +
        "and is wrong by a plausible amount. These tools handle all five.\n\n" +
        "Amounts come back as an exact decimal string in `text` plus integer minor units in " +
        "`minor`. Quote `text` verbatim and do arithmetic on `minor`. Do not reformat or re-derive " +
        "a figure.\n\n" +
        "When a result carries `coverage`, its `total` is over every group including those below " +
        "the cap. Do not add up the returned rows to get a total; that figure is short by " +
        "`coverage.other.amount`.\n\n" +
        "Call mmex_database_info first to see what period the data covers. If it returns a " +
        "schemaWarning, tell the user before quoting any figure." +
        (options.write ? WRITE_INSTRUCTIONS : ""),
    },
  );

  registerDatabaseInfo(server, context, options.write !== undefined);
  registerAnalyticsTools(server, context);
  if (options.write) registerWriteTools(server, context, options.write.dbPath);

  return { server, context };
}
