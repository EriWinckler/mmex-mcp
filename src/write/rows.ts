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
 * How Money Manager EX 1.9.4 writes rows, so ours are indistinguishable.
 *
 * Every constant below cites the MMEX source (tag v1.9.4) it was read from.
 * Nothing in MMEX repairs or re-checks rows on open, so a row written slightly
 * differently would stay different forever: shown oddly, sorted oddly, or
 * mishandled by one of the app's own filters.
 */

/** TRANSCODE keys (src/data/_DataEnum.cpp:88-92). */
export const TRANSCODE = { withdrawal: "Withdrawal", deposit: "Deposit", transfer: "Transfer" } as const;
export type TransCode = (typeof TRANSCODE)[keyof typeof TRANSCODE];

/** STATUS keys; unreconciled is '' (src/data/_DataEnum.cpp:94-100). */
export const STATUS_KEYS = ["", "R", "V", "F", "D"] as const;
export type StatusKey = (typeof STATUS_KEYS)[number];

/**
 * "No account / payee / category / follow-up / colour" is -1, not NULL
 * (TrxModel::setEmptyData, src/model/TrxModel.cpp:330-361). A split parent's
 * CATEGID is -1 too (src/dialog/TrxDialog.cpp:691-697), which is why the read
 * side decides "split" by the existence of split rows, never by -1.
 */
export const NONE = -1;

/** Tag links on split rows (src/data/_DataEnum.cpp:135). */
export const TAG_REFTYPE_SPLIT = "TransactionSplit";

/** Account types write mode may create: plain transaction accounts only (src/util/mmNavigatorList.cpp:59-66). */
export const WRITABLE_ACCOUNT_TYPES = ["Checking", "Credit Card", "Cash", "Loan", "Term"] as const;

/** Types MMEX's transaction dialog never offers, or that need stock/asset tables (src/model/AccountModel.cpp:332-347). */
export const NON_TRANSACTION_ACCOUNT_TYPES = ["Shares", "Investment", "Asset"] as const;

/**
 * A date-only transaction gets the dummy time 12:00:00, MMEX's own convention
 * for a date without a time (src/base/mmDateTime.h:68, 91-92; also what the OFX
 * import writes). With "use transaction time" off MMEX ignores the time.
 */
export const DEFAULT_TIME = "12:00:00";

export function transDate(date: string, time: string = DEFAULT_TIME): string {
  return `${date}T${time}`;
}

/**
 * LASTUPDATEDTIME and DELETEDTIME: UTC wall-clock `YYYY-MM-DDTHH:MM:SS`, no
 * 'Z', no milliseconds (mmDateTime::now().fromLocalToUtc(),
 * src/base/mmDateTime.cpp:155-158). MMEX's trash purge compares DELETEDTIME as
 * a string against that same format (src/app/mmFrame.cpp:4370-4387), so the
 * format is load-bearing, not cosmetic.
 */
export function utcStamp(at: Date): string {
  return at.toISOString().slice(0, 19);
}

/** Today in local time, like mmDate::today(). */
export function localDate(at: Date): string {
  const y = at.getFullYear();
  const m = String(at.getMonth() + 1).padStart(2, "0");
  const d = String(at.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

/**
 * Primary keys the way MMEX makes them: epoch milliseconds × 1000 plus a
 * random 0..999, bound explicitly on insert (TableBase::newId,
 * src/table/_TableBase.cpp:44-62). They are not autoincrement. MMEX sorts
 * same-day transactions by id and picks the "last used payee" by the highest
 * id (src/dialog/TrxDialog.cpp:644-651), so max+1 ids would sort before
 * anything MMEX wrote today.
 *
 * Ids are strictly increasing in the order they are issued, and always above
 * `floor` (the largest id already in the tables), even if the clock is behind.
 */
export function createIdGenerator(
  floor: number,
  clockMs: () => number = Date.now,
  random: () => number = Math.random,
): () => number {
  let last = floor;
  return () => {
    const candidate = clockMs() * 1000 + Math.floor(random() * 1000);
    last = Math.max(candidate, last + 1);
    if (!Number.isSafeInteger(last)) throw new Error("id generator left the safe integer range");
    return last;
  };
}

export interface CurrencyFormat {
  readonly prefix: string;
  readonly suffix: string;
  readonly decimalPoint: string;
  readonly groupSeparator: string;
}

/**
 * An amount as text, the way CurrencyModel::toCurrency writes it
 * (src/model/CurrencyModel.cpp:219-334): formatted with grouping, then, when
 * no LOCALE preference is set, '.' and ',' swapped for the currency's own
 * decimal point and group separator; with a LOCALE, that locale's marks are
 * kept. The prefix and suffix symbols are added last.
 *
 * MMEX reads such text back by stripping everything but digits and . , + - and
 * removing the separators (CurrencyModel::fromString2CLocale), so the value
 * round-trips. An empty decimal point would lose the fraction on that read, so
 * '.' stands in for it.
 */
export function currencyText(
  amount: { units: number; places: number },
  format: CurrencyFormat,
  locale?: string,
): string {
  const value = amount.units / 10 ** amount.places;
  const options = {
    minimumFractionDigits: amount.places,
    maximumFractionDigits: amount.places,
    useGrouping: true,
  };
  const tag = locale?.trim().split(/[.@]/)[0]?.replace("_", "-");
  let body: string | undefined;
  if (tag && Intl.NumberFormat.supportedLocalesOf(tag).length > 0) {
    // MMEX's fmt "{:L}" localizes only the separators: digits and the minus sign stay
    // ASCII, which is also all its reader keeps. So: Latin digits, ASCII minus.
    const formatter = new Intl.NumberFormat(`${tag}-u-nu-latn`, options);
    const decimal = formatter.formatToParts(1.5).find((part) => part.type === "decimal")?.value ?? ".";
    body = formatter.format(value).replace(/\u2212/g, "-");
    if (decimal !== "." && decimal !== ",") {
      // A decimal mark MMEX's reader cannot see (e.g. U+066B) would multiply the amount;
      // plain ASCII with '.' is what that reader turns back into the same number.
      body = (value < 0 ? "-" : "") + Math.abs(amount.units / 10 ** amount.places).toFixed(amount.places);
    }
  }
  // No LOCALE, or one the runtime does not know: MMEX then uses the currency's own marks.
  if (body === undefined) {
    const decimal = format.decimalPoint === "" ? "." : format.decimalPoint;
    body = new Intl.NumberFormat("en-US", options)
      .format(value)
      .replace(/[.,]/g, (mark) => (mark === "." ? "\u0005" : "\t"))
      .replace("\u0005", decimal)
      .replace(/\t/g, format.groupSeparator);
  }
  return `${format.prefix}${body}${format.suffix}`;
}

/** INFOTABLE key ReconcileDialog keeps the last statement ending balance under (src/dialog/ReconcileDialog.cpp:939-942). */
export function reconcileEndBalanceKey(accountId: number): string {
  return `RECONCILE_ACCOUNT_${accountId}_END_BALANCE`;
}
