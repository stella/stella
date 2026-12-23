import { panic, Result } from "better-result";
import * as v from "valibot";

import { parseIntegerToken } from "@stll/agent-input/numeric-token";
import { isApiDate } from "@stll/api-contract/api-date";
import {
  LIBRARY_EDITION_LABEL_MAX_LENGTH,
  LIBRARY_LANGUAGE_MAX_LENGTH,
  LIBRARY_PUBLICATION_YEAR_MAX,
  LIBRARY_PUBLICATION_YEAR_MIN,
  LIBRARY_PUBLISHER_MAX_LENGTH,
  LIBRARY_STATED_ADDRESS_MAX_LENGTH,
  LIBRARY_WORK_AUTHOR_MAX_LENGTH,
  LIBRARY_WORK_AUTHORS_MAX_COUNT,
  LIBRARY_WORK_TITLE_MAX_LENGTH,
} from "@stll/api-contract/library";
import { readableAuthorNames } from "@stll/api-contract/library-contributors";
import {
  LIBRARY_FRONT_MATTER_FIELDS,
  LIBRARY_LAW_REFERENCE_TYPES,
  LIBRARY_MARKDOWN_MAX_LISTED_PROBLEMS,
  LIBRARY_MARKDOWN_MAX_REFERENCES,
  LIBRARY_REFERENCE_TEXT_MAX_LENGTH,
  type LibraryFrontMatterField,
} from "@stll/api-contract/library-markdown";

import { arrayOrEmpty } from "@/api/lib/array";
import { isRecord } from "@/api/lib/type-guards";

import { normalizeLibraryEli } from "./act-address";
import { validateIsbnChecksum } from "./isbn";
import { parseLawAddress } from "./law-address";

/**
 * The YAML block a Markdown book may open with. Its fields carry the names
 * citation tools use (CSL), and every one is optional. A field that is present,
 * even an empty one, is used as written or named in `problems`; the rest still
 * counts.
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

/** The words of a value, or null where it holds none or more than fit. */
const textOf = (value: unknown, maxLength: number): string | null => {
  if (typeof value !== "string" && typeof value !== "number") {
    return null;
  }
  const text = String(value).replace(/\s+/gu, " ").trim();
  return text === "" || text.length > maxLength ? null : text;
};

const upTo =
  (maxLength: number) =>
  (value: unknown): string | null =>
    textOf(value, maxLength);

const authorOf = (value: unknown): string | null => {
  if (!isRecord(value)) {
    return textOf(value, LIBRARY_WORK_AUTHOR_MAX_LENGTH);
  }
  const parts = Object.hasOwn(value, "literal")
    ? [value["literal"]]
    : ["given", "non-dropping-particle", "family"]
        .filter((part) => Object.hasOwn(value, part))
        .map((part) => value[part]);
  const names = parts.map(upTo(LIBRARY_WORK_AUTHOR_MAX_LENGTH));
  return names.includes(null)
    ? null
    : textOf(names.join(" "), LIBRARY_WORK_AUTHOR_MAX_LENGTH);
};

const listOf = (value: unknown): readonly unknown[] =>
  Array.isArray(value) ? value : [value];

const DAY_TEXT_MAX_LENGTH = 32;

/** `2025`, `2025-03`, `2025-03-01` and the CSL `date-parts`. */
const yearOf = (value: unknown): number | null => {
  const parts: unknown = isRecord(value)
    ? listOf(listOf(value["date-parts"]).at(0)).at(0)
    : value;
  const digits =
    /^(\d{4})(?:-(?:0?[1-9]|1[0-2])(?:-(?:0?[1-9]|[12]\d|3[01]))?)?$/u
      .exec(textOf(parts, DAY_TEXT_MAX_LENGTH) ?? "")
      ?.at(1);
  const year = parseIntegerToken(digits).unwrapOr(null);
  return year !== null &&
    year >= LIBRARY_PUBLICATION_YEAR_MIN &&
    year <= LIBRARY_PUBLICATION_YEAR_MAX
    ? year
    : null;
};

const ISBN_TEXT_MAX_LENGTH = 64;
const ISBN_LABEL = /^ISBN(?:-1[03])?:? */iu;

const dayOf = (value: unknown): string | null => {
  const day = textOf(value, DAY_TEXT_MAX_LENGTH);
  return day !== null && isApiDate(day) ? day : null;
};

/** The first of these fields a source states: its value, or unusable. */
const statedOf = (
  item: Record<string, unknown>,
  names: readonly string[],
  maxLength: number,
): Result<string | null, "unusable"> => {
  const name = names.find((candidate) => Object.hasOwn(item, candidate));
  if (name === undefined) {
    return Result.ok(null);
  }
  const text = textOf(item[name], maxLength);
  return text === null ? Result.err("unusable") : Result.ok(text);
};

type KeyedReference = { key: string; reference: BookReference };

/** A listed source, or null where any of what it states cannot be used. */
const referenceOf = (item: unknown): KeyedReference | null => {
  if (!isRecord(item)) {
    return null;
  }
  const key = textOf(item["id"], LIBRARY_REFERENCE_TEXT_MAX_LENGTH);
  const title = statedOf(
    item,
    ["title-short", "title"],
    LIBRARY_REFERENCE_TEXT_MAX_LENGTH,
  );
  const address = statedOf(
    item,
    ["ECLI", "URL", "url"],
    LIBRARY_STATED_ADDRESS_MAX_LENGTH,
  );
  if (key === null || Result.isError(title) || Result.isError(address)) {
    return null;
  }
  const type = textOf(item["type"], LIBRARY_REFERENCE_TEXT_MAX_LENGTH);
  return {
    key,
    reference: {
      title: title.value ?? key,
      address: address.value,
      kind: type !== null && LAW_TYPES.has(type) ? "law" : "other",
    },
  };
};

type ListedReferences = {
  references: ReadonlyMap<string, BookReference>;
  /** The places in the list of the sources that are not used. */
  unused: readonly number[];
};

const referencesOf = (items: readonly unknown[]): ListedReferences => {
  const references = new Map<string, BookReference>();
  const unused: number[] = [];
  for (const [index, item] of items
    .slice(0, LIBRARY_MARKDOWN_MAX_REFERENCES)
    .entries()) {
    const listed = referenceOf(item);
    // Of two sources with one key, which one the text means is not known; the
    // first is used and the second named.
    if (listed === null || references.has(listed.key)) {
      unused.push(index);
    } else {
      references.set(listed.key, listed.reference);
    }
  }
  if (items.length > LIBRARY_MARKDOWN_MAX_REFERENCES) {
    unused.push(LIBRARY_MARKDOWN_MAX_REFERENCES);
  }
  return { references, unused };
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

/** Lines of the file before the YAML: the rule that opens it. */
const LINES_BEFORE_YAML = 1;

/** The lines of the file each field stands on; twice for one given twice. */
const fieldLines = (yaml: string): ReadonlyMap<FieldName, number[]> => {
  const lines = new Map<FieldName, number[]>();
  for (const [index, text] of yaml.split("\n").entries()) {
    const field = LIBRARY_FRONT_MATTER_FIELDS.find((name) =>
      [name, `"${name}"`, `'${name}'`].some(
        (key) =>
          text.startsWith(key) && /^[ \t]*:/u.test(text.slice(key.length)),
      ),
    );
    if (field !== undefined) {
      const line = index + 1 + LINES_BEFORE_YAML;
      lines.set(field, [...arrayOrEmpty(lines.get(field)), line]);
    }
  }
  return lines;
};

const LIST_MARK = /^(?<indent> *)-(?:\s|$)/u;

/** The lines the items of a field's list start on, where it has a line each. */
const itemLines = (yaml: string, fieldLine: number): number[] => {
  const lines: number[] = [];
  let indent: string | undefined;
  const after = yaml.split("\n").slice(fieldLine - LINES_BEFORE_YAML);
  for (const [index, text] of after.entries()) {
    const mark = LIST_MARK.exec(text)?.groups?.["indent"];
    if (mark === undefined) {
      if (/^[^\s#]/u.test(text)) {
        break;
      }
      continue;
    }
    indent ??= mark;
    if (mark === indent) {
      lines.push(fieldLine + index + 1);
    }
  }
  return lines;
};

type DescribedBook = Pick<OpenedBook, "description" | "references">;

const describeBook = (
  yaml: string,
  fields: Record<string, unknown>,
  readerOrigins: ReadonlySet<string>,
): DescribedBook => {
  const lines = fieldLines(yaml);
  const lineOf = (field: FieldName) =>
    lines.get(field)?.at(-1) ?? LINES_BEFORE_YAML;
  const problems: FrontMatterProblem[] = [];
  const isStated = (field: FieldName) => Object.hasOwn(fields, field);
  const read = <Value>(
    field: FieldName,
    readValue: (value: unknown) => Value | null,
  ): Value | null => {
    if (!isStated(field)) {
      return null;
    }
    // Which of two values the author means is not known.
    const isRepeated = (lines.get(field)?.length ?? 0) > 1;
    const readable = isRepeated ? null : readValue(fields[field]);
    if (readable === null) {
      problems.push({ field, line: lineOf(field) });
    }
    return readable;
  };
  const authors = read("author", (value) => {
    const names = listOf(value).map((name) => {
      const author = authorOf(name);
      return author === null
        ? null
        : (readableAuthorNames([author]).at(0) ?? null);
    });
    return names.includes(null) || names.length > LIBRARY_WORK_AUTHORS_MAX_COUNT
      ? null
      : names.filter((name) => name !== null);
  });
  const day = read("law-as-of", dayOf);
  const act = read("comments-on", (value) => {
    const address = textOf(value, LIBRARY_STATED_ADDRESS_MAX_LENGTH);
    const named =
      address === null ? UNREADABLE : actAtAddress(address, readerOrigins);
    return named.type === "act" ? named : null;
  });
  const items = read("references", (value) =>
    value === null ? null : listOf(value),
  );
  const { references, unused } = referencesOf(arrayOrEmpty(items));
  const description: Omit<BookDescription, "problems"> = {
    title: read("title", upTo(LIBRARY_WORK_TITLE_MAX_LENGTH)),
    authors: arrayOrEmpty(authors),
    editionLabel: read("edition", upTo(LIBRARY_EDITION_LABEL_MAX_LENGTH)),
    publicationYear: read("issued", yearOf),
    publisher: read("publisher", upTo(LIBRARY_PUBLISHER_MAX_LENGTH)),
    isbn: read("ISBN", (value) =>
      validateIsbnChecksum(
        (textOf(value, ISBN_TEXT_MAX_LENGTH) ?? "").replace(ISBN_LABEL, ""),
      ),
    ),
    language: read("language", upTo(LIBRARY_LANGUAGE_MAX_LENGTH)),
    lawAsOf:
      day === null
        ? { type: isStated("law-as-of") ? "unreadable" : "not_stated" }
        : { type: "day", day },
    commentsOn: act ?? (isStated("comments-on") ? UNREADABLE : NOT_STATED),
  };
  if (unused.length > 0) {
    const fieldLine = lineOf("references");
    const listed = itemLines(yaml, fieldLine);
    // A list written on one line has only the line of its field.
    const hasLineEach = listed.length === items?.length;
    const unusedLines = new Set(
      unused.map((index) =>
        hasLineEach ? (listed[index] ?? fieldLine) : fieldLine,
      ),
    );
    for (const line of unusedLines) {
      problems.push({ field: "references", line });
    }
  }
  return {
    description: {
      ...description,
      problems: problems.slice(0, LIBRARY_MARKDOWN_MAX_LISTED_PROBLEMS),
    },
    references,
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
          problems: [{ field: "block", line: LINES_BEFORE_YAML }],
        });
  }
  if (
    !LIBRARY_FRONT_MATTER_FIELDS.some((field) => Object.hasOwn(fields, field))
  ) {
    return textOnly();
  }
  return {
    ...describeBook(yaml, fields, readerOrigins),
    body: rest.slice(closing.index + closing[0].length),
    linesBefore: (yaml.match(/\n/gu)?.length ?? 0) + 2,
  };
};
