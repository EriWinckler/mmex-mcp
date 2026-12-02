/*******************************************************
 Copyright (C) 2026 EriWinckler (efwinckler@gmail.com)

 This program is free software; you can redistribute it and/or modify
 it under the terms of the MIT License. See the LICENSE file in the
 root of this project for the full text.

 This program is distributed in the hope that it will be useful,
 but WITHOUT ANY WARRANTY; without even the implied warranty of
 MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.
 ********************************************************/
import { z } from "zod";
import type { MmexDatabase } from "../db/connection.js";
import { formatMinor, type Minor } from "../money/money.js";
import type { RateBasis } from "../semantics/analytics.js";
import type { CurrencyResolver } from "../semantics/currency.js";

/**
 * Shared shape for every analytic tool result.
 *
 * Two envelopes, both enforced by a test that iterates every registered tool,
 * so a new tool cannot ship without them.
 *
 * `basis` states how a figure was produced: which currency it is in, which date
 * the exchange rate came from, and what was left out. Without it a user whose
 * number disagrees with their Money Manager EX report has no way to find out
 * why, and the conformance document is not something they will read first.
 *
 * `page` states what is missing. A tool that silently returns the top 25 of 300
 * categories is indistinguishable from one that returned everything.
 */

export const amountSchema = z.object({
  text: z
    .string()
    .describe("Exact decimal string. Quote this to the user verbatim; it cannot lose precision."),
  minor: z
    .number()
    .int()
    .describe("Integer minor units, e.g. cents. Use this for arithmetic, never the decimal form."),
  places: z.number().int().describe("Decimal places for this currency: 2 for USD, 0 for JPY."),
  currency: z.string(),
});

export type AmountPayload = z.infer<typeof amountSchema>;

/**
 * Money on the wire.
 *
 * `text` is authoritative and `minor` is what arithmetic should use. A plain
 * decimal number is deliberately not offered: handing back 30.299999999999997
 * after taking the trouble to avoid it internally would be self-defeating.
 */
export function amount(value: Minor, currency: string): AmountPayload {
  return { text: formatMinor(value), minor: value.units, places: value.places, currency };
}

export const basisSchema = z.object({
  baseCurrency: z.string().describe("Currency all figures are expressed in."),
  rateBasis: z
    .enum(["transaction-date", "fixed-date", "none"])
    .describe(
      "How foreign amounts were converted. 'transaction-date' uses each transaction's own rate; " +
        "'fixed-date' converts everything at one date; 'none' means no conversion was needed.",
    ),
  rateDate: z.string().nullable().describe("The date used, when rateBasis is 'fixed-date'."),
  excluded: z
    .array(z.string())
    .describe("What was left out of these figures, e.g. void, soft-deleted, transfers."),
  schemaVerified: z
    .boolean()
    .describe("False if the database's schema version was not one these rules were verified against."),
  note: z.string().describe("Where to look when a figure disagrees with a Money Manager EX report."),
});

export type BasisPayload = z.infer<typeof basisSchema>;

const CONFORMANCE_NOTE =
  "Figures follow the Money Manager EX desktop application. They can differ from MMEX's own " +
  "published reports, which disagree with the application and with each other; see docs/CONFORMANCE.md.";

export function basis(
  db: MmexDatabase,
  resolver: CurrencyResolver,
  rate: RateBasis,
  excluded: readonly string[],
): BasisPayload {
  return {
    baseCurrency: resolver.base?.symbol ?? "?",
    rateBasis: resolver.all().length <= 1 ? "none" : rate.kind,
    rateDate: rate.kind === "fixed-date" ? rate.date : null,
    excluded: [...excluded],
    schemaVerified: db.schema.verified,
    note: CONFORMANCE_NOTE,
  };
}

export const pageSchema = z.object({
  returned: z.number().int().describe("How many items are in this response."),
  limit: z.number().int(),
  offset: z.number().int(),
  totalMatching: z
    .number()
    .int()
    .nullable()
    .describe("Total items matching the query, or null when counting them would be expensive."),
  truncated: z.boolean().describe("True when more items matched than were returned."),
  nextOffset: z
    .number()
    .int()
    .nullable()
    .describe("Pass as `offset` to fetch the next page, or null when this is the last one."),
});

export type PagePayload = z.infer<typeof pageSchema>;

export function page(args: {
  returned: number;
  limit: number;
  offset: number;
  totalMatching: number | null;
}): PagePayload {
  const { returned, limit, offset, totalMatching } = args;
  const more = totalMatching === null ? returned === limit : offset + returned < totalMatching;
  return {
    returned,
    limit,
    offset,
    totalMatching,
    truncated: more,
    nextOffset: more ? offset + returned : null,
  };
}

/**
 * Coverage of a capped AGGREGATE, which is a different failure from a capped
 * row list and cannot share its shape.
 *
 * Omitted rows in a row list are retrievable: raise the offset. Omitted groups
 * in an aggregate are not, and the danger is different: a reader who adds up the
 * visible groups gets a figure short by the whole tail. `other` closes that,
 * so `sum(shown) + other = total` is checkable rather than assumed.
 */
export const coverageSchema = z.object({
  groupsReturned: z.number().int(),
  groupsTotal: z.number().int().describe("Groups matching before the cap was applied."),
  truncated: z.boolean(),
  other: z
    .object({
      groups: z.number().int().describe("How many groups are folded into this remainder."),
      amount: amountSchema,
    })
    .describe("Everything below the cap, as one figure. Shown groups plus this equals the total."),
});

export type CoveragePayload = z.infer<typeof coverageSchema>;

export function coverage(args: {
  groupsReturned: number;
  groupsTotal: number;
  otherGroups: number;
  otherAmount: Minor;
  currency: string;
}): CoveragePayload {
  return {
    groupsReturned: args.groupsReturned,
    groupsTotal: args.groupsTotal,
    truncated: args.otherGroups > 0,
    other: { groups: args.otherGroups, amount: amount(args.otherAmount, args.currency) },
  };
}

/** Bounds a caller-supplied limit so one tool call cannot pull an entire database. */
export function clampLimit(requested: number | undefined, fallback: number, max: number): number {
  if (requested === undefined || !Number.isFinite(requested)) return fallback;
  return Math.max(1, Math.min(Math.trunc(requested), max));
}

/**
 * Annotations every tool carries except mmex_commit_changes, the only one that
 * writes (and only exists with --write). Read-only, local, side-effect free.
 */
export const READ_ONLY_TOOL = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;

/**
 * Standard tool return.
 *
 * `structuredContent` is the payload and the SDK validates it against the
 * declared outputSchema, which is what catches a handler drifting from its
 * contract. `content` carries a one-line human summary for clients that ignore
 * structured output.
 *
 * It deliberately does NOT restringify the payload. Measured over a six-call
 * session, a JSON.stringify of the same object ran 115 to 161 percent of the
 * structured payload's size, so every response was being sent more than twice
 * for no added information.
 */
export function toolResult<T extends Record<string, unknown>>(
  structuredContent: T,
  summary: string,
): { content: { type: "text"; text: string }[]; structuredContent: T } {
  return {
    content: [{ type: "text" as const, text: summary }],
    structuredContent,
  };
}
