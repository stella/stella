import { Result } from "better-result";

import { parseIntegerToken } from "@stll/agent-input/numeric-token";
import { isApiDate } from "@stll/api-contract/api-date";

import { arrayOrEmpty } from "@/api/lib/array";
import { isRecord } from "@/api/lib/type-guards";

/**
 * The YAML block a Markdown book may open with. Its fields carry the names
 * citation tools use (CSL), and every one is optional: a field that cannot be
 * read is named in `unreadFields` and the rest still counts.
 */

/** The CSL item types of statutes, treaties and decisions. */
const LAW_TYPES: ReadonlySet<string> = new Set([
  "bill",
  "legal_case",
  "legislation",
  "regulation",
  "treaty",
]);

export type BookReference = {
  /** What the text shows in place of the key. */
  title: string;
  /** Where the source is: its web address or its ECLI. */
  address: string | null;
  /** What its CSL type says it is; a file may leave the type out. */
  kind: "law" | "other";
};

export type BookFrontMatter = {
  title: string | null;
  authors: string[];
  editionLabel: string | null;
  publicationYear: number | null;
  publisher: string | null;
  isbn: string | null;
  language: string | null;
  /** The day of the law the book describes. */
  lawAsOf: string | null;
  /** The address of the act the book comments on. */
  commentsOn: string | null;
  references: ReadonlyMap<string, BookReference>;
  unreadFields: string[];
};

const EMPTY_FRONT_MATTER = {
  title: null,
  authors: [],
  editionLabel: null,
  publicationYear: null,
  publisher: null,
  isbn: null,
  language: null,
  lawAsOf: null,
  commentsOn: null,
  references: new Map(),
  unreadFields: [],
} as const satisfies { [Key in keyof BookFrontMatter]: unknown };

const MAX_AUTHORS = 64;
const MAX_REFERENCES = 10_000;
const MAX_VALUE_LENGTH = 1024;

/** The whole front matter, as the name its reader reports it by. */
const WHOLE_FRONT_MATTER = "front matter";

type SplitBook = {
  /** The YAML between the marks, or null for a file that opens with text. */
  yaml: string | null;
  body: string;
  /** Lines of the file that stand before the body. */
  linesBefore: number;
};

const countLineEnds = (text: string): number => {
  let count = 0;
  for (const char of text) {
    count += char === "\n" ? 1 : 0;
  }
  return count;
};

/** Parts a file whose lines end in `\n` into its front matter and its text. */
export const splitFrontMatter = (source: string): SplitBook => {
  const opening = /^---[ \t]*\n/u.exec(source);
  if (opening === null) {
    return { yaml: null, body: source, linesBefore: 0 };
  }
  const closing = /^(?:---|\.\.\.)[ \t]*(?:\n|$)/mu.exec(
    source.slice(opening[0].length),
  );
  if (closing === null) {
    return { yaml: null, body: source, linesBefore: 0 };
  }
  const yaml = source.slice(
    opening[0].length,
    opening[0].length + closing.index,
  );
  const bodyStart = opening[0].length + closing.index + closing[0].length;
  return {
    yaml,
    body: source.slice(bodyStart),
    linesBefore: countLineEnds(source.slice(0, bodyStart)),
  };
};

const textOf = (value: unknown): string | null => {
  if (typeof value !== "string" && typeof value !== "number") {
    return null;
  }
  const text = String(value).replace(/\s+/gu, " ").trim();
  return text === "" ? null : text.slice(0, MAX_VALUE_LENGTH);
};

const authorOf = (value: unknown): string | null => {
  if (!isRecord(value)) {
    return textOf(value);
  }
  return (
    textOf(value["literal"]) ??
    textOf(
      [value["given"], value["non-dropping-particle"], value["family"]]
        .map(textOf)
        .filter((part) => part !== null)
        .join(" "),
    )
  );
};

const listOf = (value: unknown): readonly unknown[] =>
  Array.isArray(value) ? value : [value];

/** `2025`, `2025-03`, `2025-03-01` and the CSL `date-parts`. */
const yearOf = (value: unknown): number | null => {
  const parts: unknown = isRecord(value)
    ? listOf(listOf(value["date-parts"]).at(0)).at(0)
    : value;
  const year = /^(\d{4})(?:-\d{1,2}){0,2}$/u.exec(textOf(parts) ?? "")?.at(1);
  return parseIntegerToken(year).unwrapOr(null);
};

const dayOf = (value: unknown): string | null => {
  const day = textOf(value);
  return day !== null && isApiDate(day) ? day : null;
};

const referencesOf = (value: unknown): Map<string, BookReference> => {
  const references = new Map<string, BookReference>();
  for (const item of listOf(value).slice(0, MAX_REFERENCES)) {
    if (!isRecord(item)) {
      continue;
    }
    const key = textOf(item["id"]);
    if (key === null || references.has(key)) {
      continue;
    }
    references.set(key, {
      title: textOf(item["title-short"]) ?? textOf(item["title"]) ?? key,
      address:
        textOf(item["ECLI"]) ?? textOf(item["URL"]) ?? textOf(item["url"]),
      kind: LAW_TYPES.has(textOf(item["type"]) ?? "") ? "law" : "other",
    });
  }
  return references;
};

/** Reads front matter. Text that is not a YAML mapping has no fields. */
export const readFrontMatter = (yaml: string): BookFrontMatter => {
  const fields = Result.try((): unknown => Bun.YAML.parse(yaml)).unwrapOr(null);
  if (!isRecord(fields)) {
    return {
      ...EMPTY_FRONT_MATTER,
      authors: [],
      unreadFields: yaml.trim() === "" ? [] : [WHOLE_FRONT_MATTER],
    };
  }
  const unreadFields: string[] = [];
  const read = <Value>(
    name: string,
    readValue: (value: unknown) => Value | null,
  ): Value | null => {
    const value = fields[name];
    if (value === undefined || value === null) {
      return null;
    }
    const readable = readValue(value);
    if (readable === null) {
      unreadFields.push(name);
    }
    return readable;
  };
  const authors = read("author", (value) => {
    const names = listOf(value).slice(0, MAX_AUTHORS).map(authorOf);
    return names.includes(null) ? null : names.filter((name) => name !== null);
  });
  return {
    title: read("title", textOf),
    authors: arrayOrEmpty(authors),
    editionLabel: read("edition", textOf),
    publicationYear: read("issued", yearOf),
    publisher: read("publisher", textOf),
    isbn: read("ISBN", textOf),
    language: read("language", textOf),
    lawAsOf: read("law-as-of", dayOf),
    commentsOn: read("comments-on", textOf),
    references: referencesOf(fields["references"]),
    unreadFields,
  };
};

/** The front matter of a file, empty for one without any. */
export const frontMatterOf = (yaml: string | null): BookFrontMatter =>
  yaml === null
    ? { ...EMPTY_FRONT_MATTER, authors: [], unreadFields: [] }
    : readFrontMatter(yaml);
