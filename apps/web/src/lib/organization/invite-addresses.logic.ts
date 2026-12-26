import * as v from "valibot";

import { emailSchema } from "@/lib/schema";

/** The list of addresses being written, and what of the text was not taken. */
export type InviteDraft = {
  addresses: readonly string[];
  /** What is still in the field: typed, or left there to be put right. */
  text: string;
  invalid: readonly string[];
  /** Addresses entered again; the list keeps one of each. */
  repeated: readonly string[];
};

export const inviteDraft = (
  addresses: readonly string[] = [],
): InviteDraft => ({ addresses, invalid: [], repeated: [], text: "" });

// Mail programs put these between people. A comma can also stand inside a
// name ("Novák, Jan"), so it only separates once the names are gone.
const BETWEEN_PEOPLE = /[;\r\n]/u;
const BRACKETED = /<([^<>]*)>/gu;
const QUOTED_NAME = /"[^"]*"/gu;

const pieces = (text: string, separator: RegExp | string) =>
  text.split(separator).flatMap((piece) => {
    const trimmed = piece.trim();
    return trimmed === "" ? [] : [trimmed];
  });

/** Addresses written one after another with only spaces between them. */
const spaced = (piece: string) => {
  const words = pieces(piece, /\s/u);
  return words.length > 1 && words.every((word) => word.includes("@"))
    ? words
    : [piece];
};

/** A row copied from a table: its cells without an address are names. */
const cells = (row: string) => {
  const all = pieces(row, "\t");
  const withAddress = all.filter((cell) => cell.includes("@"));
  return withAddress.length > 0 ? withAddress : all;
};

const entriesOf = (person: string): string[] => {
  const bracketed = [...person.matchAll(BRACKETED)].map(([, address = ""]) =>
    address.trim(),
  );
  if (bracketed.length === 0) {
    return pieces(person, ",").flatMap(spaced);
  }
  // What stands outside the brackets is names, unless it is an address too.
  const outside = person
    .replaceAll(QUOTED_NAME, " ")
    .replaceAll(BRACKETED, ",");
  return [
    ...pieces(outside, ",")
      .flatMap(spaced)
      .filter((piece) => piece.includes("@")),
    ...bracketed,
  ];
};

const addressSchema = emailSchema("");

/** Reads the raw text into the list. Nothing in it is dropped unsaid: an entry
 *  is listed, called a repeat, or left in the field as invalid. */
export const takeInviteText = (
  { addresses }: Pick<InviteDraft, "addresses">,
  raw: string,
): InviteDraft => {
  const taken = new Set(addresses);
  const invalid = new Set<string>();
  const repeated = new Set<string>();
  for (const entry of pieces(raw, BETWEEN_PEOPLE)
    .flatMap(cells)
    .flatMap(entriesOf)) {
    const read = v.safeParse(addressSchema, entry);
    if (!read.success) {
      invalid.add(entry);
    } else if (taken.has(read.output)) {
      repeated.add(read.output);
    } else {
      taken.add(read.output);
    }
  }
  return {
    addresses: [...taken],
    invalid: [...invalid],
    repeated: [...repeated],
    text: [...invalid].join(", "),
  };
};

/** Whether pasted text is a list to read, not a part of one address. */
export const isInviteList = (pasted: string): boolean => {
  const { addresses, invalid } = takeInviteText(inviteDraft(), pasted);
  return addresses.length > 0 || invalid.length > 1;
};
