/*******************************************************
 Copyright (C) 2026 EriWinckler (efwinckler@gmail.com)

 This program is free software; you can redistribute it and/or modify
 it under the terms of the MIT License. See the LICENSE file in the
 root of this project for the full text.

 This program is distributed in the hope that it will be useful,
 but WITHOUT ANY WARRANTY; without even the implied warranty of
 MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.
 ********************************************************/
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { recoverMinor } from "../src/money/money.js";
import { AmountError, parseDecimal, toStored } from "../src/write/amount.js";
import { BACKUP_DIR_NAME, pruneBackups } from "../src/write/backup.js";
import { isLockedFor, isMmexOpen } from "../src/write/guards.js";
import { createIdGenerator, localDate, transDate, utcStamp } from "../src/write/rows.js";

describe("parseDecimal", () => {
  it("parses exactly, in minor units", () => {
    expect(parseDecimal("12.50", 2)).toEqual({ units: 1250, places: 2 });
    expect(parseDecimal("12.5", 2)).toEqual({ units: 1250, places: 2 });
    expect(parseDecimal("0.07", 2)).toEqual({ units: 7, places: 2 });
    expect(parseDecimal("1500", 0)).toEqual({ units: 1500, places: 0 });
    expect(parseDecimal("-3.20", 2, { allowNegative: true })).toEqual({ units: -320, places: 2 });
  });

  it("refuses extra precision instead of rounding it away", () => {
    expect(() => parseDecimal("12.345", 2)).toThrow(AmountError);
    expect(() => parseDecimal("1.5", 0)).toThrow(/0/);
  });

  it("refuses separators, exponents, signs it was not allowed and junk", () => {
    for (const bad of ["1,234.00", "1e3", "+5", "", " ", "12.", ".5", "abc", "-1"]) {
      expect(() => parseDecimal(bad, 2), bad).toThrow(AmountError);
    }
  });

  it("round-trips through the stored double and the read side's recovery", () => {
    for (const text of ["0.10", "0.20", "0.30", "10.10", "20.20", "1234567.89", "99999999.99", "0.01"]) {
      const minor = parseDecimal(text, 2);
      expect(recoverMinor(toStored(minor), 2).units, text).toBe(minor.units);
    }
  });
});

describe("row encodings", () => {
  it("formats dates the way MMEX does", () => {
    expect(transDate("2026-03-05")).toBe("2026-03-05T12:00:00");
    expect(transDate("2026-03-05", "08:15:00")).toBe("2026-03-05T08:15:00");
    expect(utcStamp(new Date(Date.UTC(2026, 11, 2, 21, 5, 9, 123)))).toBe("2026-12-02T21:05:09");
    expect(localDate(new Date(2026, 0, 9, 23, 59))).toBe("2026-01-09");
  });

  it("issues MMEX-shaped ids, strictly increasing and above every existing id", () => {
    const next = createIdGenerator(
      5,
      () => 1_800_000_000_000,
      () => 0.999,
    );
    const a = next();
    const b = next();
    expect(a).toBe(1_800_000_000_000 * 1000 + 999);
    expect(b).toBe(a + 1);
    const behind = createIdGenerator(
      9_000_000_000_000_000,
      () => 1,
      () => 0,
    );
    expect(behind()).toBe(9_000_000_000_000_001);
  });
});

describe("guards", () => {
  it("reads ISUSED the way MMEX's getBool does", () => {
    for (const v of ["TRUE", "true", "1", " True "])
      expect(isMmexOpen(new Map([["isused", v]])), v).toBe(true);
    for (const v of ["FALSE", "0", "", "yes"]) expect(isMmexOpen(new Map([["isused", v]])), v).toBe(false);
    expect(isMmexOpen(new Map())).toBe(false);
  });

  it("locks the statement date itself, even with a time on the row", () => {
    const locked = { STATEMENTLOCKED: 1, STATEMENTDATE: "2026-01-05" };
    expect(isLockedFor(locked, "2026-01-05T12:00:00")).toBe(true);
    expect(isLockedFor(locked, "2026-01-05")).toBe(true);
    expect(isLockedFor(locked, "2026-01-06")).toBe(false);
    // The naive comparison this guards against:
    expect("2026-01-05T12:00:00" <= "2026-01-05").toBe(false);
    expect(isLockedFor({ STATEMENTLOCKED: 0, STATEMENTDATE: "2026-01-05" }, "2026-01-01")).toBe(false);
    expect(isLockedFor({ STATEMENTLOCKED: 1, STATEMENTDATE: "" }, "2026-01-01")).toBe(false);
  });
});

describe("backup pruning", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  it("keeps the newest of this database only, ordering suffixes numerically", () => {
    const dir = mkdtempSync(join(tmpdir(), "mmex-prune-"));
    dirs.push(dir);
    const backups = join(dir, BACKUP_DIR_NAME);
    mkdirSync(backups);
    const names = [
      "books-20260101T000000Z.mmb",
      "books-20260101T000000Z-2.mmb",
      "books-20260101T000000Z-10.mmb",
      "books-20260102T000000Z.mmb",
      "other-20250101T000000Z.mmb",
      "books_start_2026-01-01.bak",
    ];
    for (const name of names) writeFileSync(join(backups, name), "");
    expect(pruneBackups(join(dir, "books.mmb"), 2)).toBe(2);
    expect(readdirSync(backups).sort()).toEqual(
      [
        "books-20260101T000000Z-10.mmb",
        "books-20260102T000000Z.mmb",
        "books_start_2026-01-01.bak",
        "other-20250101T000000Z.mmb",
      ].sort(),
    );
  });
});

describe("currency text as Money Manager EX writes it", () => {
  // MMEX's own read-back rule (CurrencyModel::fromString2CLocale with no LOCALE set,
  // src/model/CurrencyModel.cpp:337-370): keep digits and . , + - / * ( ), drop the
  // group separator, turn the decimal point into '.'.
  const mmexParse = (text: string, decimalPoint: string, groupSeparator: string): number => {
    let s = text.replace(/[^0-9.,+\-/*()]/g, "");
    if (groupSeparator !== "") s = s.split(groupSeparator).join("");
    if (decimalPoint !== "") s = s.split(decimalPoint).join(".");
    return Number(s);
  };

  it("formats like CurrencyModel::toCurrency, and MMEX reads it back to the same amount", async () => {
    const { currencyText } = await import("../src/write/rows.js");
    const brl = { prefix: "R$", suffix: "", decimalPoint: ".", groupSeparator: " " };
    const eur = { prefix: "", suffix: " €", decimalPoint: ",", groupSeparator: "." };
    const jpy = { prefix: "¥", suffix: "", decimalPoint: ".", groupSeparator: " " };
    expect(currencyText({ units: -600965, places: 2 }, brl)).toBe("R$-6 009.65");
    expect(currencyText({ units: 123456789, places: 2 }, eur)).toBe("1.234.567,89 €");
    expect(currencyText({ units: 1500, places: 0 }, jpy)).toBe("¥1 500");
    expect(currencyText({ units: 0, places: 2 }, brl)).toBe("R$0.00");
    for (const [units, places, fmt] of [
      [-600965, 2, brl],
      [123456789, 2, eur],
      [-5, 2, eur],
      [1500, 0, jpy],
    ] as const) {
      expect(mmexParse(currencyText({ units, places }, fmt), fmt.decimalPoint, fmt.groupSeparator)).toBe(
        units / 10 ** places,
      );
    }
  });

  it("uses the LOCALE preference's separators when MMEX has one set", async () => {
    const { currencyText } = await import("../src/write/rows.js");
    const brl = { prefix: "R$", suffix: "", decimalPoint: ".", groupSeparator: " " };
    expect(currencyText({ units: -600965, places: 2 }, brl, "pt_BR")).toBe("R$-6.009,65");
    expect(currencyText({ units: -600965, places: 2 }, brl, "en_US.UTF-8")).toBe("R$-6,009.65");
  });
});

describe("final review: currency text MMEX can always read back", () => {
  const mmexParse = (text: string, decimalPoint: string, groupSeparator: string): number => {
    let s = text.replace(/[^0-9.,+\-/*()]/g, "");
    if (groupSeparator !== "") s = s.split(groupSeparator).join("");
    if (decimalPoint !== "") s = s.split(decimalPoint).join(".");
    return Number(s);
  };
  // With a LOCALE, MMEX reads back with that locale's marks; ASCII digits and '-' are all it keeps.
  const localeParse = (text: string, decimal: string, group: string) => mmexParse(text, decimal, group);

  it("keeps the minus sign and ASCII digits whatever the LOCALE", async () => {
    const { currencyText } = await import("../src/write/rows.js");
    const kr = { prefix: "", suffix: " kr", decimalPoint: ",", groupSeparator: " " };
    const sv = currencyText({ units: -123456, places: 2 }, kr, "sv_SE");
    expect(sv).not.toMatch(/−/);
    expect(localeParse(sv, ",", "")).toBe(-1234.56);
    const ar = currencyText({ units: -123456, places: 2 }, { ...kr, suffix: "" }, "ar_EG");
    // Latin digits and ASCII marks only (direction marks are stripped by MMEX's reader).
    expect(ar).not.toMatch(/[\u0660-\u0669\u06f0-\u06f9\u2212]/);
    expect(localeParse(ar, ".", ",")).toBe(-1234.56);
  });

  it("falls back to the currency's own marks for a locale the runtime does not know", async () => {
    const { currencyText } = await import("../src/write/rows.js");
    const brl = { prefix: "R$", suffix: "", decimalPoint: ".", groupSeparator: " " };
    expect(currencyText({ units: -600965, places: 2 }, brl, "xx_YY")).toBe("R$-6 009.65");
  });
});

describe("final review: file identity at full precision", () => {
  it("keeps device and inode as exact strings (64-bit NTFS ids exceed 2^53)", async () => {
    const { fileIdentityOf } = await import("../src/db/connection.js");
    const id = fileIdentityOf(process.execPath);
    expect(typeof id.dev).toBe("string");
    expect(typeof id.ino).toBe("string");
    expect(id.ino).toMatch(/^\d+$/);
  });
});
