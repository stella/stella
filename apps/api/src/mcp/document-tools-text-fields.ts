import { panic } from "better-result";
import * as v from "valibot";

import { findChatAnonPlaceholders } from "@stll/anonymize-chat";
import { apiDateSchema, apiDateTimeSchema } from "@stll/api-contract/api-date";
import type {
  RecordCellState,
  RecordProvenance,
  RecordResult,
} from "@stll/api-contract/record-cell";

import type { FieldContent } from "@/api/db/schema-validators";
import { arrayOrEmpty } from "@/api/lib/array";
import {
  buildWordDiffRuns,
  type VersionDiffSegment,
} from "@/api/lib/text-diff";
import {
  defineTextFieldSpec,
  deriveTextFieldPaths,
  listTextUnits,
  type TextUnit,
  textUnit,
  textUnitTextFieldSpec,
} from "@/api/mcp/text-field-spec";
import type { McpTextFieldSpec } from "@/api/mcp/tool-types";

// --- Text-field specs (plan 049, Option B) --------------------------------

/** One entity/version field row as fetched from the DB — text-field specs
 * only ever touch `content`. */
type EntityFieldRow = { content: FieldContent };

type StoredRecord = Extract<RecordResult, { kind: "one" }>["record"];

/** Stands in for a value that is left out instead of rewritten. */
const WITHHELD_VALUE = "[WITHHELD]";

/** The origin of a web address; `null` when the text is not one. */
const webOrigin = (value: string): string | null => {
  if (!URL.canParse(value)) {
    return null;
  }
  const { origin, protocol } = new URL(value);
  return protocol === "https:" || protocol === "http:" ? origin : null;
};

/** The host of a web address written without its scheme, path included. */
const bareAddressHost = (value: string): string | null => {
  const pathStart = value.search(/[/?#]/u);
  const host = value.slice(0, Math.max(pathStart, 0));
  return !/\s/u.test(value) &&
    /^[\p{L}\p{N}.:-]+$/u.test(host) &&
    /\.\p{L}{2,}(?::\d+)?$/u.test(host)
    ? host
    : null;
};

/**
 * The text with every web address cut to its origin: a path and a query name
 * people and parties in forms no recognizer reads. Without a scheme only a
 * text that is nothing else counts as an address.
 */
const withoutAddressPaths = (text: string): string =>
  bareAddressHost(text.trim()) ??
  text.replaceAll(
    /https?:\/\/\S+/giu,
    (address) => webOrigin(address) ?? WITHHELD_VALUE,
  );

const IDENTIFIER_MIN_DIGITS = 5;
/** Longer text is prose: there the anonymizer has the words around a number. */
const IDENTIFIER_MAX_LENGTH = 40;

/**
 * Whether a stored value can be a register, tax, birth or file number. The
 * anonymizer recognizes most of those only by the words before them, and a
 * cell's value stands alone, so any short value with enough digits counts.
 */
const mayBeIdentifier = (value: string): boolean =>
  value.trim().length <= IDENTIFIER_MAX_LENGTH &&
  value.replaceAll(/\P{Nd}/gu, "").length >= IDENTIFIER_MIN_DIGITS;

/** Whether masking left a digit of `stored`: one no placeholder replaced. */
const keepsDigits = (stored: string, masked: string): boolean => {
  let rest = masked;
  for (const placeholder of findChatAnonPlaceholders(masked)) {
    if (!stored.includes(placeholder)) {
      rest = rest.replaceAll(placeholder, "");
    }
  }
  return /\p{Nd}/u.test(rest);
};

/** A file's name without its extension, which tells the kind of file only. */
const fileStem = (fileName: string): string =>
  fileName.replace(/\.[a-z][a-z0-9]{0,9}$/iu, "");

/**
 * A cell's text on its way out. The anonymizer reads it without address paths.
 * A stored value that can be an identifier leaves only when the anonymizer
 * replaced every digit of it: a date or an amount then has its placeholder.
 * `judged` narrows the text to the part that rule looks at.
 */
const cellText = (
  { read, write }: TextUnit,
  judged: (value: string) => string = (value) => value,
): TextUnit => {
  // Judged once, as stored: masking changes a value's length, and one object
  // may stand in two places of a cell.
  const stored = read();
  if (typeof stored !== "string") {
    return { read: () => stored, write };
  }
  const identifies = mayBeIdentifier(judged(stored));
  return {
    read: () => withoutAddressPaths(stored),
    write: (masked) =>
      write(
        identifies && keepsDigits(stored, judged(masked))
          ? WITHHELD_VALUE
          : masked,
      ),
  };
};

const cellTextList = (values: string[]): TextUnit[] =>
  listTextUnits(values).map((unit) => cellText(unit));

const withholdRecordNumbers = (record: StoredRecord): void => {
  for (const [key, value] of Object.entries(record)) {
    if (typeof value === "number" && mayBeIdentifier(String(value))) {
      record[key] = WITHHELD_VALUE;
    }
  }
};

/** Every record a cell holds: what was asked and what the source answered. */
const recordsOf = (state: RecordCellState): StoredRecord[] => {
  switch (state.status) {
    case "input-needs-review":
    case "not-found":
      return [state.input];
    case "resolved":
      return [
        ...(state.input === undefined ? [] : [state.input]),
        ...(state.result.kind === "one"
          ? [state.result.record]
          : state.result.records),
      ];
    default:
      state satisfies never;
      return panic("Unhandled record cell state");
  }
};

/**
 * A camelCase key as words. The first letter is raised: a name written as a
 * key loses the capital the anonymizer knows it by.
 */
const keyWords = (key: string): string =>
  key
    .replaceAll(/(?<=[\p{Ll}\p{Nd}])(?=\p{Lu})/gu, " ")
    .replace(/^\p{Ll}/u, (first) => first.toUpperCase());

const renameKey = (record: StoredRecord, from: string, to: string): void => {
  for (const [key, value] of Object.entries(record)) {
    Reflect.deleteProperty(record, key);
    record[key === from ? to : key] = value;
  }
};

/**
 * Every text of a record cell. The keys are texts too: a column's schema names
 * its fields in words of the organization. A key has one name in the whole
 * cell, and no two keys share one, so a new name neither parts a record from
 * its issues nor drops a value.
 */
const recordStateTextUnits = (state: RecordCellState): TextUnit[] => {
  const records = recordsOf(state);
  const issues = state.status === "input-needs-review" ? state.issues : [];
  /** What each stored key is called now. */
  const names = new Map(
    [...records.flatMap(Object.keys), ...issues.map(({ key }) => key)].map(
      (key) => [key, key],
    ),
  );
  const nameOf = (stored: string): string =>
    names.get(stored) ?? panic("Expected a key of the cell");
  const rename = (stored: string, name: string): void => {
    const current = nameOf(stored);
    const others = new Set(names.values());
    others.delete(current);
    let next = name;
    for (let count = 2; others.has(next); count += 1) {
      next = `${name} ${count}`;
    }
    for (const record of new Set(records)) {
      renameKey(record, current, next);
    }
    for (const issue of issues) {
      if (issue.key === current) {
        issue.key = next;
      }
    }
    names.set(stored, next);
  };
  return [
    ...records.flatMap((record) =>
      Object.keys(record).map((stored) =>
        textUnit(
          () => {
            const value = record[nameOf(stored)];
            return typeof value === "string" ? value : null;
          },
          (value) => {
            record[nameOf(stored)] = value;
          },
        ),
      ),
    ),
    ...[...names.keys()].map((stored) =>
      textUnit(
        () => keyWords(stored),
        (masked) => {
          if (masked !== keyWords(stored)) {
            rename(stored, masked);
          }
        },
      ),
    ),
    ...issues.map((issue) =>
      textUnit(
        () => issue.message,
        (value) => {
          issue.message = value;
        },
      ),
    ),
  ].map((unit) => cellText(unit));
};

/** A source's stamp is free text; a point in time says nothing else. */
const isPointInTime = (stamp: string): boolean =>
  v.is(apiDateSchema, stamp) || v.is(apiDateTimeSchema, stamp);

const redactProvenance = (provenance: RecordProvenance): void => {
  provenance.url = webOrigin(provenance.url) ?? WITHHELD_VALUE;
  // Proves the record as stored; a masked record cannot be checked against it.
  provenance.sha256 = WITHHELD_VALUE;
  const { sourceDataAsOf } = provenance;
  if (sourceDataAsOf !== undefined && !isPointInTime(sourceDataAsOf)) {
    provenance.sourceDataAsOf = WITHHELD_VALUE;
  }
};

/**
 * Settles what is not text for the anonymizer: a picture is left out, the
 * address of a source keeps its origin only, and a record's number that can be
 * an identifier is withheld.
 */
export const redactFieldContents = (
  fields: readonly EntityFieldRow[],
): void => {
  for (const { content } of fields) {
    if (content.type === "person") {
      content.image = null;
    }
    if (content.type === "clip") {
      content.url = webOrigin(content.url) ?? WITHHELD_VALUE;
    }
    if (content.type === "record") {
      const { state } = content;
      for (const record of recordsOf(state)) {
        withholdRecordNumbers(record);
      }
      if (
        state.status !== "input-needs-review" &&
        state.provenance !== undefined
      ) {
        redactProvenance(state.provenance);
      }
    }
  }
};

/**
 * Every text of a cell. The switch is exhaustive, so a new column type names
 * its text here before it compiles; a type without text says so with an empty
 * list. What is not text is settled by `redactFieldContents`.
 */
const fieldContentTextUnits = (
  fields: readonly EntityFieldRow[],
): readonly TextUnit[] =>
  fields.flatMap(({ content }): TextUnit[] => {
    switch (content.type) {
      case "text":
      case "single-select":
      case "date":
        return [
          cellText(
            textUnit(
              () => content.value,
              (value) => {
                content.value = value;
              },
            ),
          ),
        ];
      case "multi-select":
        return cellTextList(content.value);
      case "clip":
        return [
          textUnit(
            () => content.snippet,
            (value) => {
              content.snippet = value;
            },
          ),
          textUnit(
            () => content.citation,
            (value) => {
              content.citation = value;
            },
          ),
          textUnit(
            () => content.jurisdiction,
            (value) => {
              content.jurisdiction = value;
            },
          ),
          textUnit(
            () => content.sourceType,
            (value) => {
              content.sourceType = value;
            },
          ),
        ].map((unit) => cellText(unit));
      case "file":
        return [
          cellText(
            textUnit(
              () => content.fileName,
              (value) => {
                content.fileName = value;
              },
            ),
            fileStem,
          ),
          ...(content.scanWarnings === undefined
            ? []
            : cellTextList(content.scanWarnings)),
        ];
      case "person":
        return [
          cellText(
            textUnit(
              () => content.name,
              (value) => {
                content.name = value;
              },
            ),
          ),
        ];
      case "record":
        return recordStateTextUnits(content.state);
      case "int":
      case "money":
      case "error":
      case "pending":
      case "unsupported":
        return [];
      default:
        content satisfies never;
        return panic("Unhandled field content type");
    }
  });

/**
 * Same union-walk shape as `fieldContentTextUnits`, over a line-diff's
 * segments: a "changed" segment's several inline runs each become one unit;
 * every other segment kind is a single scalar unit over its own `text`.
 */
const diffSegmentTextUnits = (
  segments: readonly VersionDiffSegment[],
): readonly TextUnit[] =>
  segments.flatMap((segment): TextUnit[] => {
    if (segment.kind === "changed") {
      // Anonymize the full reconstructed old and new paragraph sides before
      // re-splitting into word-diff runs so a multi-word deny-list phrase
      // spanning adjacent runs cannot evade anonymization.
      let oldText = segment.runs
        .filter((run) => run.kind !== "ins")
        .map((run) => run.text)
        .join("");
      let newText = segment.runs
        .filter((run) => run.kind !== "del")
        .map((run) => run.text)
        .join("");
      return [
        {
          read: () => oldText,
          write: (value: string) => {
            oldText = value;
            segment.runs = buildWordDiffRuns(oldText, newText);
          },
        },
        {
          read: () => newText,
          write: (value: string) => {
            newText = value;
            segment.runs = buildWordDiffRuns(oldText, newText);
          },
        },
      ];
    }
    return [
      {
        read: () => segment.text,
        write: (value: string) => {
          segment.text = value;
        },
      },
    ];
  });

/**
 * One anonymize-mode spec over a single `{ name: string }`-shaped payload,
 * shared across read_document's default/version/diff branches (P1: the whole
 * branch response shares one resolved `workspaceId`).
 */
const nameTextFieldSpec = <TPayload extends { name: string }>(
  workspaceId: string,
): McpTextFieldSpec<TPayload> =>
  defineTextFieldSpec({
    path: "name",
    items: (payload: TPayload) => [payload],
    scope: () => workspaceId,
    read: (item: TPayload) => item.name,
    apply: (item: TPayload, value) => {
      item.name = value;
    },
  });

// --- list_documents / list_properties -------------------------------------

type NamedListItem = { name: string };

export const DOCUMENT_LIST_TEXT_FIELD_PATH = "documents[].name";

export const documentListTextFieldSpecs = (
  workspaceId: string,
): readonly McpTextFieldSpec<{ documents: readonly NamedListItem[] }>[] => [
  defineTextFieldSpec({
    path: DOCUMENT_LIST_TEXT_FIELD_PATH,
    items: (payload) => payload.documents,
    scope: () => workspaceId,
    read: (item) => item.name,
    apply: (item, value) => {
      item.name = value;
    },
  }),
];

export const PROPERTY_LIST_TEXT_FIELD_PATH = "properties[].name";

export const propertyListTextFieldSpecs = (
  workspaceId: string,
): readonly McpTextFieldSpec<{ properties: readonly NamedListItem[] }>[] => [
  defineTextFieldSpec({
    path: PROPERTY_LIST_TEXT_FIELD_PATH,
    items: (payload) => payload.properties,
    scope: () => workspaceId,
    read: (item) => item.name,
    apply: (item, value) => {
      item.name = value;
    },
  }),
];

// --- read_document ---------------------------------------------------------

/** Version-history fields this surface redacts. See `VersionHistoryEntry`
 * below for the full row shape fetched from the DB. */
type VersionHistoryTextItem = {
  stamp: string | null;
  label: string | null;
  description: string | null;
};

type CitationTextItem = {
  rawText: string;
  decisionId: string | null;
  eli: string | null;
  readerPath: string | null;
};

type ReadDocumentDefaultPayload = {
  citations?: readonly CitationTextItem[] | undefined;
  name: string;
  fields: readonly EntityFieldRow[];
  versions?: readonly VersionHistoryTextItem[];
};

/** `versions` is only present when `include_versions` was requested — a
 * genuine absence, not a structural invariant, so this reads as an explicit
 * presence check rather than a `?? []` fallback. */
const readDocumentVersionHistoryItems = (
  payload: ReadDocumentDefaultPayload,
): readonly VersionHistoryTextItem[] => {
  if (payload.versions === undefined) {
    return [];
  }
  return payload.versions;
};

/**
 * Default branch (current version): the entity's own name, its field values
 * (full `FieldContent` union recursion via `fieldContentTextUnits`), and,
 * when `include_versions` was requested, each version-history entry's label
 * and description — the exact fields Wave 1 declared but never pushed;
 * deriving the declaration from this same spec closes that gap structurally.
 */
export const readDocumentDefaultTextFieldSpecs = (
  workspaceId: string,
): readonly McpTextFieldSpec<ReadDocumentDefaultPayload>[] => [
  nameTextFieldSpec<ReadDocumentDefaultPayload>(workspaceId),
  defineTextFieldSpec({
    path: "citations[].rawText",
    items: (payload: ReadDocumentDefaultPayload) =>
      arrayOrEmpty(payload.citations),
    scope: () => workspaceId,
    read: (item) => item.rawText,
    apply: (item, value) => {
      if (value === item.rawText) {
        return;
      }
      // The other fields name the same target as the words do.
      item.rawText = value;
      item.decisionId = null;
      item.eli = null;
      item.readerPath = null;
    },
  }),
  textUnitTextFieldSpec({
    path: "fields[].content",
    units: (payload: ReadDocumentDefaultPayload) =>
      fieldContentTextUnits(payload.fields),
    scopeId: workspaceId,
  }),
  // A stamp is built from the matter's reference.
  defineTextFieldSpec({
    path: "versions[].stamp",
    items: readDocumentVersionHistoryItems,
    scope: () => workspaceId,
    read: (item) => item.stamp,
    apply: (item, value) => {
      item.stamp = value;
    },
  }),
  defineTextFieldSpec({
    path: "versions[].label",
    items: readDocumentVersionHistoryItems,
    scope: () => workspaceId,
    read: (item) => item.label,
    apply: (item, value) => {
      item.label = value;
    },
  }),
  defineTextFieldSpec({
    path: "versions[].description",
    items: readDocumentVersionHistoryItems,
    scope: () => workspaceId,
    read: (item) => item.description,
    apply: (item, value) => {
      item.description = value;
    },
  }),
];

type ReadDocumentVersionDetailPayload = {
  name: string;
  version: {
    stamp: string | null;
    label: string | null;
    description: string | null;
    fields: readonly EntityFieldRow[];
  };
};

/**
 * version_id branch: the entity name, the requested version's own
 * label/description (pushed by the original handler but never declared —
 * another instance of the declared-vs-pushed drift this migration closes),
 * and that version's field values.
 */
export const readDocumentVersionDetailTextFieldSpecs = (
  workspaceId: string,
): readonly McpTextFieldSpec<ReadDocumentVersionDetailPayload>[] => [
  nameTextFieldSpec<ReadDocumentVersionDetailPayload>(workspaceId),
  defineTextFieldSpec({
    path: "version.stamp",
    items: (payload: ReadDocumentVersionDetailPayload) => [payload.version],
    scope: () => workspaceId,
    read: (item) => item.stamp,
    apply: (item, value) => {
      item.stamp = value;
    },
  }),
  defineTextFieldSpec({
    path: "version.label",
    items: (payload: ReadDocumentVersionDetailPayload) => [payload.version],
    scope: () => workspaceId,
    read: (item) => item.label,
    apply: (item, value) => {
      item.label = value;
    },
  }),
  defineTextFieldSpec({
    path: "version.description",
    items: (payload: ReadDocumentVersionDetailPayload) => [payload.version],
    scope: () => workspaceId,
    read: (item) => item.description,
    apply: (item, value) => {
      item.description = value;
    },
  }),
  textUnitTextFieldSpec({
    path: "version.fields[].content",
    units: (payload: ReadDocumentVersionDetailPayload) =>
      fieldContentTextUnits(payload.version.fields),
    scopeId: workspaceId,
  }),
];

type ReadDocumentDiffPayload = {
  name: string;
  diff: { segments: readonly VersionDiffSegment[] };
};

/**
 * compare_with_version_id branch: the entity name and every diff segment's
 * text (a "changed" segment's several inline runs, or the segment's own text
 * for every other kind).
 */
export const readDocumentDiffTextFieldSpecs = (
  workspaceId: string,
): readonly McpTextFieldSpec<ReadDocumentDiffPayload>[] => [
  nameTextFieldSpec<ReadDocumentDiffPayload>(workspaceId),
  textUnitTextFieldSpec({
    path: "diff.segments[].text",
    units: (payload: ReadDocumentDiffPayload) =>
      diffSegmentTextUnits(payload.diff.segments),
    scopeId: workspaceId,
  }),
];

/** Every place `fieldContentTextUnits` reads in a cell. */
const CELL_TEXT_PATHS = [
  "value",
  "value[]",
  "snippet",
  "citation",
  "jurisdiction",
  "sourceType",
  "fileName",
  "scanWarnings[]",
  "name",
  "state",
];

/** A spec over a union walks several places at once; these are their paths. */
const WALKED_PATHS = new Map([
  [
    "fields[].content",
    CELL_TEXT_PATHS.map((path) => `fields[].content.${path}`),
  ],
  [
    "version.fields[].content",
    CELL_TEXT_PATHS.map((path) => `version.fields[].content.${path}`),
  ],
  [
    "diff.segments[].text",
    ["diff.segments[].text", "diff.segments[].runs[].text"],
  ],
]);

// read_document's three branches (default/version/diff) never populate the
// same response at once, but each has its own payload shape, so the declared
// path list is the union of all three specs' paths (deduped: `name` is
// shared by every branch).
export const READ_DOCUMENT_TEXT_FIELD_PATHS = [
  ...new Set(
    [
      ...deriveTextFieldPaths(readDocumentDefaultTextFieldSpecs("")),
      ...deriveTextFieldPaths(readDocumentVersionDetailTextFieldSpecs("")),
      ...deriveTextFieldPaths(readDocumentDiffTextFieldSpecs("")),
    ].flatMap((path) => WALKED_PATHS.get(path) ?? [path]),
  ),
];
