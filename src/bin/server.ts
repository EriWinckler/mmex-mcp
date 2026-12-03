#!/usr/bin/env node
/*******************************************************
 Copyright (C) 2026 EriWinckler (efwinckler@gmail.com)

 This program is free software; you can redistribute it and/or modify
 it under the terms of the MIT License. See the LICENSE file in the
 root of this project for the full text.

 This program is distributed in the hope that it will be useful,
 but WITHOUT ANY WARRANTY; without even the implied warranty of
 MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.
 ********************************************************/
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { boolFlag, parseArgs, stringFlag } from "../cli/args.js";
import { assertWriteCompatible, ConfigError, loadConfig, requireDatabasePath } from "../config/config.js";
import { MmexDatabaseError, openReadOnly } from "../db/connection.js";
import { log } from "../log/logger.js";
import { buildServer, SERVER_VERSION } from "../server/server.js";

const USAGE = `mmex-mcp ${SERVER_VERSION}: MCP server for Money Manager EX, read-only by default

Usage:
  mmex-mcp [--db <file.mmb>] [--config <file>] [--snapshot] [--redact] [--write]

Options:
  --db <file>      Path to the MMEX database.
  --config <file>  Config file. Defaults to ./mmex-mcp.config.json, then
                   ~/.config/mmex-mcp/config.json.
  --snapshot       Read a temporary copy instead of the live file. Use this if
                   Money Manager EX is running and holding the database.
  --redact         Replace payee, account, and category names with stable
                   placeholders in all output. Amounts are unchanged.
  --write          Enable write mode: add, edit and delete transactions and
                   create accounts, categories and payees, always through a
                   preview that must be committed. Refuses while Money Manager
                   EX has the file open, and backs the database up before
                   every commit. Takes no value; cannot be combined with
                   --snapshot or --redact. Also MMEX_MCP_WRITE=1.
  --version        Print the version
  --help           Show this message

Settings resolve in this order: flags, then environment
(MMEX_MCP_DB, MMEX_MCP_SNAPSHOT, MMEX_MCP_REDACT, MMEX_MCP_WRITE), then the
config file, then defaults. Write mode is never read from a config file.

Register with Claude Code:
  claude mcp add mmex -- npx -y mmex-mcp --db ~/finances.mmb

Without --write this server never writes to your database. It never opens a
network socket. Both are enforced in code and asserted by tests;
mmex_database_info reports the live posture.

No database yet? Generate one:
  npx mmex-fixture --out demo.mmb
`;

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));

  if (boolFlag(args, "help")) {
    process.stdout.write(USAGE);
    return;
  }
  if (boolFlag(args, "version")) {
    process.stdout.write(`${SERVER_VERSION}\n`);
    return;
  }

  const write = args.flags.get("write");
  if (write !== undefined && write !== true) {
    throw new ConfigError("--write takes no value. Use --write on its own, or leave it out.");
  }

  const { config } = loadConfig({
    ...optional("configPath", stringFlag(args, "config")),
    ...optional("databasePath", stringFlag(args, "db")),
    ...(boolFlag(args, "snapshot") ? { snapshot: true } : {}),
    ...(boolFlag(args, "redact") ? { redact: true } : {}),
    ...(write === true ? { write: true } : {}),
  });
  assertWriteCompatible(config);

  const dbPath = requireDatabasePath(config);
  const db = openReadOnly(dbPath, { snapshot: config.database.snapshot });

  // Counts and flags only. Never an amount, a payee, or a path.
  log.info("opened database", {
    snapshot: config.database.snapshot,
    redact: config.database.redact,
    write: config.database.write,
    schemaVersion: db.schema.version,
    schemaVerified: db.schema.verified,
  });
  if (db.schema.warning !== null) {
    log.warn(db.schema.warning);
  }

  const { server } = buildServer({
    db,
    redact: config.database.redact,
    ...(config.database.write ? { write: { dbPath } } : {}),
  });

  // The snapshot copy is a full, readable copy of the user's finances, so it
  // must be removed on every way out, not only on the signals we thought of.
  // An MCP stdio client normally detaches by closing stdin, which raises none
  // of them, so handling only SIGINT/SIGTERM leaked one copy per session.
  // db.close() is idempotent and rmSync is synchronous, so it is safe here.
  process.on("exit", () => db.close());

  const shutdown = (): void => {
    log.info("shutting down");
    db.close();
    process.exit(0);
  };
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
    process.on(signal, shutdown);
  }
  // stdin closing is how a client detaches; without this the process lingers.
  process.stdin.on("close", shutdown);

  // stdout is the MCP transport. Nothing may write to it but the protocol.
  await server.connect(new StdioServerTransport());
}

function optional<K extends string>(key: K, value: string | undefined): Record<K, string> | object {
  return value === undefined ? {} : ({ [key]: value } as Record<K, string>);
}

main().catch((error: unknown) => {
  const message =
    error instanceof MmexDatabaseError || error instanceof ConfigError ? error.message : String(error);
  process.stderr.write(`mmex-mcp: ${message}\n`);
  process.exit(1);
});
