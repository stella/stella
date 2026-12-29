import { panic } from "better-result";

import { normalizeUnicode } from "@stll/text-normalize";

import { parseMinorUnits, plainDate } from "@/api/lib/calculators/amounts";

/**
 * Fixed-width records of the courts' electronic data exchange (EDA): every
 * record is 128 bytes, in the characters the exchange conditions allow
 * (EDA-Konditionen, sections 3.1 and 4.3.2).
 */

const RECORD_BYTES = 128;

export type PaymentOrderIssue = {
  /** Where in the request: `applications[0].claims[1].amount`. */
  path: string;
  code: string;
  message: string;
};

/** The allowed characters outside letters and digits of ASCII, by byte. */
const SPECIAL_CHARACTERS: ReadonlyMap<string, number> = new Map([
  ...Array.from(" &'()*+,-./:;=@", (character): [string, number] => [
    character,
    character.codePointAt(0) ?? panic("Empty character"),
  ]),
  // Printed as the apostrophe of byte 27 in the conditions.
  ["’", 0x27],
  // Not where code page 850 has it: the conditions place the euro sign here.
  ["€", 0x80],
  ["ü", 0x81],
  ["ä", 0x84],
  ["Ä", 0x8e],
  ["ö", 0x94],
  ["Ö", 0x99],
  ["Ü", 0x9a],
  ["ß", 0xe1],
  ["§", 0xf5],
]);

const byteOf = (character: string): number | null =>
  /^[A-Za-z0-9]$/u.test(character)
    ? (character.codePointAt(0) ?? null)
    : (SPECIAL_CHARACTERS.get(character) ?? null);

export const encodeRecords = (records: readonly string[]): Uint8Array => {
  const bytes = new Uint8Array(records.length * RECORD_BYTES);
  let position = 0;
  for (const record of records) {
    for (const character of record) {
      bytes[position] =
        byteOf(character) ?? panic("A record holds a character not allowed");
      position += 1;
    }
  }
  return bytes;
};

export const blank = (width: number): string => " ".repeat(width);

/** One record: its type, its mark, its place in the block, its fields. */
export const applicationRecord = (
  mark: string,
  sequence: string,
  fields: readonly string[],
): string => record(["01", mark.padEnd(5), sequence, ...fields]);

export const record = (fields: readonly string[]): string => {
  const content = fields.join("");
  if (content.length > RECORD_BYTES) {
    panic("A record layout is longer than 128 bytes");
  }
  return content.padEnd(RECORD_BYTES);
};

type TextOptions = { path: string; width: number };

/**
 * Writes values into fields of a fixed width. A value that does not fit or
 * cannot be written is an issue, never shortened or replaced: the court reads
 * these fields as the parties' names and the claim.
 */
export const createFieldWriter = () => {
  const issues: PaymentOrderIssue[] = [];
  const report = (path: string, code: string, message: string) => {
    issues.push({ path, code, message });
  };

  const optionalText = (
    value: string | undefined,
    { path, width }: TextOptions,
  ): string => {
    const text = normalizeUnicode(value ?? "", "NFC").trim();
    const refused = [
      ...new Set(Array.from(text).filter((char) => byteOf(char) === null)),
    ];
    if (refused.length > 0) {
      report(
        path,
        "unsupported_character",
        `The courts' format has no ${refused.join(" ")}; spell the value without it`,
      );
      return blank(width);
    }
    if (text.length > width) {
      report(
        path,
        "too_long",
        `Use at most ${String(width)} characters; this has ${String(text.length)}`,
      );
      return blank(width);
    }
    return text.padEnd(width);
  };

  const text = (value: string, options: TextOptions): string => {
    if (value.trim() === "") {
      report(options.path, "missing", "This value is required");
    }
    return optionalText(value, options);
  };

  const digits = (value: string, { path, width }: TextOptions): string => {
    if (!/^\d+$/u.test(value) || value.length !== width) {
      report(path, "invalid_number", `Use exactly ${String(width)} digits`);
      return blank(width);
    }
    return value;
  };

  /** Right-aligned with leading zeros, as numeric fields are written. */
  const count = (
    value: bigint | number,
    { path, width }: TextOptions,
  ): string => {
    const written = String(value);
    if (written.length > width) {
      report(path, "too_large", `The value exceeds ${String(width)} digits`);
      return blank(width);
    }
    return written.padStart(width, "0");
  };

  const amount = (value: string, options: TextOptions): string => {
    const cents = parseMinorUnits(value);
    if (cents === null || cents <= 0n) {
      report(
        options.path,
        "invalid_amount",
        "Use a positive decimal with at most two decimals",
      );
      return blank(options.width);
    }
    return count(cents, options);
  };

  /** Two digits before and three after the decimal point. */
  const percent = (
    value: string,
    path: string,
    zero: "allowed" | "refused" = "refused",
  ): string => {
    const groups = /^(?<whole>\d{1,2})(?:\.(?<fraction>\d{1,3}))?$/u.exec(
      value,
    )?.groups;
    const written =
      groups === undefined
        ? null
        : `${(groups["whole"] ?? "").padStart(2, "0")}${(groups["fraction"] ?? "").padEnd(3, "0")}`;
    if (written === null || (written === "00000" && zero === "refused")) {
      report(
        path,
        "invalid_rate",
        "Use a rate below 100 with at most three decimals",
      );
      return blank(5);
    }
    return written;
  };

  /** JJMMTT. Two digits name a year only within one century. */
  const date = (value: string, path: string): string => {
    const day = plainDate(value);
    if (day === null || day.year < 1970 || day.year > 2069) {
      report(
        path,
        "invalid_date",
        "Use a calendar date from 1970 to 2069 as YYYY-MM-DD",
      );
      return blank(6);
    }
    return value.replaceAll("-", "").slice(2);
  };

  const optionalDate = (value: string | undefined, path: string): string =>
    value === undefined ? blank(6) : date(value, path);

  const flag = (set: boolean): string => (set ? "X" : " ");

  /** Splits a value over consecutive fields, as the courts' examples do. */
  const split = (
    value: string,
    path: string,
    widths: readonly number[],
  ): readonly string[] => {
    const total = widths.reduce((sum, width) => sum + width, 0);
    const whole = text(value, { path, width: total });
    let start = 0;
    return widths.map((width) => {
      // A break at a word gap drops the gap: no field starts with a blank.
      while (start > 0 && whole[start] === " ") {
        start += 1;
      }
      const part = whole.slice(start, start + width).padEnd(width);
      start += width;
      return part;
    });
  };

  return {
    issues,
    report,
    text,
    optionalText,
    digits,
    count,
    amount,
    percent,
    date,
    optionalDate,
    flag,
    split,
  };
};

export type FieldWriter = ReturnType<typeof createFieldWriter>;
