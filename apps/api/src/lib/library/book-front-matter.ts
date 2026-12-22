import { panic, Result } from "better-result";
import * as v from "valibot";

import { parseIntegerToken } from "@stll/agent-input/numeric-token";
import { isApiDate } from "@stll/api-contract/api-date";
import {
  LIBRARY_FRONT_MATTER_FIELDS,
  LIBRARY_LAW_REFERENCE_TYPES,
  LIBRARY_MARKDOWN_MAX_AUTHORS,
  LIBRARY_MARKDOWN_MAX_REFERENCES,
  LIBRARY_MARKDOWN_MAX_VALUE_LENGTH,
  type LibraryFrontMatterField,
} from "@stll/api-contract/library-markdown";

import { arrayOrEmpty } from "@/api/lib/array";
import { isRecord } from "@/api/lib/type-guards";

import { normalizeLibraryEli } from "./act-address";
import { parseLawAddress } from "./law-address";

/**
 * The YAML block a Markdown book may open with. Its fields carry the names
 * citation tools use (CSL), and every one is optional: a field that cannot be
 * read is named in `problems` and the rest still counts.
 */

type FieldName = LibraryFrontMatterField;

const frontMatterProblemSchema = v.strictObject({
  /** The field that could not be used; `block` where no field could be read. */
  field: v.picklist([...LIBRARY_FRONT_MATTER_FIELDS, "block"]),
  /** The line of the file. */
  line: v.number(),
});
export type FrontMatterProblem = v.InferOutput<typeof frontMatterProblemSchema>;

/** The day of the law the book describes. */
const lawDaySchema = v.variant("type", [
  v.strictObject({ type: v.literal("not_stated") }),
  v.strictObject({ type: v.literal("day"), day: v.string() }),
  /** The author states a day that cannot be read, so none may be assumed. */
  v.strictObject({ type: v.literal("unreadable") }),
]);
export type LawDay = v.InferOutput<typeof lawDaySchema>;

/** The act the book comments on. */
const commentedActSchema = v.variant("type", [
  v.strictObject({ type: v.literal("not_stated") }),
  v.strictObject({
    type: v.literal("act"),
    eli: v.string(),
    jurisdiction: v.string(),
  }),
  /** The author names an act that cannot be told, so none may be assumed. */
  v.strictObject({ type: v.literal("unreadable") }),
]);
export type CommentedAct = v.InferOutput<typeof commentedActSchema>;

/** What front matter says of the book itself. */
export const bookDescriptionSchema = v.strictObject({
  title: v.nullable(v.string()),
  authors: v.array(v.string()),
  editionLabel: v.nullable(v.string()),
  publicationYear: v.nullable(v.number()),
  publisher: v.nullable(v.string()),
  isbn: v.nullable(v.string()),
  language: v.nullable(v.string()),
  lawAsOf: lawDaySchema,
  commentsOn: commentedActSchema,
  problems: v.array(frontMatterProblemSchema),
});
export type BookDescription = v.InferOutput<typeof bookDescriptionSchema>;

const LAW_TYPES: ReadonlySet<string> = new Set(LIBRARY_LAW_REFERENCE_TYPES);

export type BookReference = {
  /** What the text shows in place of the key. */
  title: string;
  /** Where the source is: its web address or its ECLI. */
  address: string | null;
  /** What its CSL type says it is; a file may leave the type out. */
  kind: "law" | "other";
};

const NOT_STATED = { type: "not_stated" } as const;
const UNREADABLE = { type: "unreadable" } as const;

const emptyDescription = (): BookDescription => ({
  title: null,
  authors: [],
  editionLabel: null,
  publicationYear: null,
  publisher: null,
  isbn: null,
  language: null,
  lawAsOf: NOT_STATED,
  commentsOn: NOT_STATED,
  problems: [],
});

const textOf = (value: unknown): string | null => {
  if (typeof value !== "string" && typeof value !== "number") {
    return null;
  }
  const text = String(value).replace(/\s+/gu, " ").trim();
  return text === "" ? null : text.slice(0, LIBRARY_MARKDOWN_MAX_VALUE_LENGTH);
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
  for (const item of listOf(value).slice(0, LIBRARY_MARKDOWN_MAX_REFERENCES)) {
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

/** The act an address names, as the library stores it. */
const actAtAddress = (
  address: string,
  readerOrigins: ReadonlySet<string>,
): CommentedAct => {
  const act = parseLawAddress(address, readerOrigins);
  switch (act.type) {
    case "national_act":
      return {
        type: "act",
        eli: normalizeLibraryEli(act.corpusEli),
        jurisdiction: act.jurisdiction,
      };
    case "eu_act":
      return {
        type: "act",
        eli: normalizeLibraryEli(act.eli),
        jurisdiction: "EU",
      };
    // Which act a page of the reader shows is not in its address.
    case "reader_act":
    case "other_act":
    case "decision":
    case "reader_decision":
    case "not_understood":
    case "web":
      return UNREADABLE;
    default:
      act satisfies never;
      return panic("Unhandled law address");
  }
};

/** The line of the file each field starts on; the block opens on line 1. */
const fieldLines = (yaml: string): ReadonlyMap<FieldName, number> => {
  const lines = new Map<FieldName, number>();
  for (const [index, text] of yaml.split("\n").entries()) {
    const field = LIBRARY_FRONT_MATTER_FIELDS.find((name) =>
      [name, `"${name}"`, `'${name}'`].some(
        (key) =>
          text.startsWith(key) && /^[ \t]*:/u.test(text.slice(key.length)),
      ),
    );
    if (field !== undefined && !lines.has(field)) {
      lines.set(field, index + 2);
    }
  }
  return lines;
};

const describeBook = (
  fields: Record<string, unknown>,
  lines: ReadonlyMap<FieldName, number>,
  readerOrigins: ReadonlySet<string>,
): BookDescription => {
  const problems: FrontMatterProblem[] = [];
  const report = (field: FieldName) => {
    problems.push({ field, line: lines.get(field) ?? 1 });
  };
  const isStated = (field: FieldName) =>
    fields[field] !== undefined && fields[field] !== null;
  const read = <Value>(
    field: FieldName,
    readValue: (value: unknown) => Value | null,
  ): Value | null => {
    if (!isStated(field)) {
      return null;
    }
    const readable = readValue(fields[field]);
    if (readable === null) {
      report(field);
    }
    return readable;
  };
  const authors = read("author", (value) => {
    const names = listOf(value)
      .slice(0, LIBRARY_MARKDOWN_MAX_AUTHORS)
      .map(authorOf);
    return names.includes(null) ? null : names.filter((name) => name !== null);
  });
  const day = read("law-as-of", dayOf);
  const act = read("comments-on", (value) => {
    const address = textOf(value);
    const named =
      address === null ? UNREADABLE : actAtAddress(address, readerOrigins);
    return named.type === "act" ? named : null;
  });
  return {
    title: read("title", textOf),
    authors: arrayOrEmpty(authors),
    editionLabel: read("edition", textOf),
    publicationYear: read("issued", yearOf),
    publisher: read("publisher", textOf),
    isbn: read("ISBN", textOf),
    language: read("language", textOf),
    lawAsOf:
      day === null
        ? { type: isStated("law-as-of") ? "unreadable" : "not_stated" }
        : { type: "day", day },
    commentsOn: act ?? (isStated("comments-on") ? UNREADABLE : NOT_STATED),
    problems,
  };
};

type OpenedBook = {
  description: BookDescription;
  references: ReadonlyMap<string, BookReference>;
  body: string;
  /** Lines of the file that stand before the body. */
  linesBefore: number;
};

/**
 * Parts a file whose lines end in `\n` into its front matter and its text. Two
 * rules may also be drawn around ordinary text, so what stands between them is
 * front matter only if it reads as fields of a book; any other text is kept.
 */
export const openFrontMatter = (
  source: string,
  readerOrigins: ReadonlySet<string>,
): OpenedBook => {
  const textOnly = (description = emptyDescription()): OpenedBook => ({
    description,
    references: new Map(),
    body: source,
    linesBefore: 0,
  });
  const opening = /^---[ \t]*\n/u.exec(source);
  if (opening === null) {
    return textOnly();
  }
  const rest = source.slice(opening[0].length);
  const closing = /^(?:---|\.\.\.)[ \t]*(?:\n|$)/mu.exec(rest);
  if (closing === null) {
    return textOnly();
  }
  const yaml = rest.slice(0, closing.index);
  const lines = fieldLines(yaml);
  const fields = Result.try((): unknown => Bun.YAML.parse(yaml)).unwrapOr(null);
  if (!isRecord(fields)) {
    // Text that names our fields was meant as front matter.
    return lines.size === 0
      ? textOnly()
      : textOnly({
          ...emptyDescription(),
          lawAsOf: lines.has("law-as-of") ? UNREADABLE : NOT_STATED,
          commentsOn: lines.has("comments-on") ? UNREADABLE : NOT_STATED,
          problems: [{ field: "block", line: 1 }],
        });
  }
  if (
    !LIBRARY_FRONT_MATTER_FIELDS.some((field) => Object.hasOwn(fields, field))
  ) {
    return textOnly();
  }
  return {
    description: describeBook(fields, lines, readerOrigins),
    references: referencesOf(fields["references"]),
    body: rest.slice(closing.index + closing[0].length),
    linesBefore: (yaml.match(/\n/gu)?.length ?? 0) + 2,
  };
};
