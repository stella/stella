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
const QUOTED_NAME = /"[^"\r\n]*"\s*(?=<)/gu;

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

/** `ben.example.com`: an address that lost its sign, not somebody's name. */
const LOOKS_LIKE_HOST = /^\S+\.\p{L}{2,}$/u;

const isName = (piece: string) =>
  !/[@<>]/u.test(piece) && !LOOKS_LIKE_HOST.test(piece);

/** A row copied from a table: beside an address, the other cells are names. */
const cells = (row: string) => {
  const all = pieces(row, "\t");
  return all.some((cell) => cell.includes("@"))
    ? all.filter((cell) => !isName(cell))
    : all;
};

const entriesOf = (person: string): string[] => {
  const entries: string[] = [];
  let end = 0;
  for (const match of person.matchAll(BRACKETED)) {
    const [whole, address = ""] = match;
    // What leads up to a bracket is a name, unless it is an address too.
    const before = person.slice(end, match.index);
    for (const piece of pieces(before, ",").flatMap(spaced)) {
      if (!isName(piece)) {
        entries.push(piece);
      }
    }
    entries.push(address.trim() === "" ? whole : address.trim());
    end = match.index + whole.length;
  }
  return [...entries, ...pieces(person.slice(end), ",").flatMap(spaced)];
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
  for (const entry of pieces(raw.replaceAll(QUOTED_NAME, " "), BETWEEN_PEOPLE)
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
