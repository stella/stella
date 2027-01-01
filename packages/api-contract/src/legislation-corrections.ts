import type { PublicCountry } from "./public-country-capability";

/**
 * Whether a country's publisher corrects an act in a document of its own,
 * beside a text that keeps what was first printed. Where it does, every read
 * of that text states the corrections; where it does not, the text already
 * carries them and no read asks.
 */
export const LEGISLATION_CORRECTIONS_BY_COUNTRY = {
  AUT: "in-text",
  BRA: "in-text",
  COE: "in-text",
  CZE: "in-text",
  ESP: "in-text",
  EU: "beside-text",
  GBR: "in-text",
  HUN: "in-text",
  ITA: "in-text",
  POL: "in-text",
  SVK: "in-text",
  USA: "in-text",
} as const satisfies Record<PublicCountry, "beside-text" | "in-text">;

/** What kind of number a corrected place prints. */
export const CORRECTION_NUMBER_KINDS = [
  "money",
  "percent",
  "date",
  "deadline",
  "reference",
  "other",
] as const;
export type CorrectionNumberKind = (typeof CORRECTION_NUMBER_KINDS)[number];

/**
 * The kinds a reader acts on: what to pay, and by when. A corrigendum that
 * changes one is announced as such until its place is known.
 */
export const CORRECTION_KIND_IS_AMOUNT_OR_DATE = {
  money: true,
  percent: true,
  date: true,
  deadline: true,
  reference: false,
  other: false,
} as const satisfies Record<CorrectionNumberKind, boolean>;

/**
 * What is known of a corrigendum, as whoever read it recorded it. Never
 * derived from what is missing: a corrigendum nobody has read says so.
 *
 * - `not-read`: its text has not been read.
 * - `read-in-part`: read, but not all of it could be compared. Each place
 *   given for it holds; it may change more, an amount or a date as well.
 *
 * The others say what the whole corrigendum does:
 *
 * - `no-amount-or-date`: it changes neither.
 * - `amount-or-date-unplaced`: it changes one whose place in the stored text
 *   is not known.
 * - `amount-or-date-placed`: every one it changes has a place.
 */
export const CORRIGENDUM_STATES = [
  "not-read",
  "read-in-part",
  "no-amount-or-date",
  "amount-or-date-unplaced",
  "amount-or-date-placed",
] as const;
export type CorrigendumState = (typeof CORRIGENDUM_STATES)[number];

/** What a number in the text can be the number of. */
export const READING_UNITS = [
  "article",
  "paragraph",
  "point",
  "table",
] as const;
export type ReadingUnit = (typeof READING_UNITS)[number];

/**
 * How to read digits that the text prints in one row although they are two
 * numbers: of a provision, and a value that follows it. The text is right as
 * it stands, so this is neither a correction nor another reading of it.
 */
export type PrintedNumberReading = {
  unit: ReadingUnit;
  /** The provision's number, as in `34`. */
  number: string;
  /** The value as the text writes it, with its currency or unit. */
  value: string;
};

/** How another language version of the act reads at the same place. */
export type OtherLanguageReading = { language: string; reading: string };
