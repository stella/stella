import { panic } from "better-result";

import type {
  RecordCellState,
  RecordResult,
} from "@stll/api-contract/record-cell";

import type { FieldContent } from "@/api/db/schema-validators";
import {
  buildWordDiffRuns,
  type VersionDiffSegment,
} from "@/api/lib/text-diff";
import {
  defineTextFieldSpec,
  deriveTextFieldPaths,
} from "@/api/mcp/text-field-spec";
import type { McpTextFieldSpec } from "@/api/mcp/tool-types";

// --- Text-field specs (plan 049, Option B) --------------------------------

/**
 * Normalized read/write pair over one field's tenant-authored text unit. A
 * `FieldContent`'s text-bearing value is not always a lone scalar: a
 * multi-select holds several array-indexed values, a clip holds two named
 * fields (snippet, citation), and a "changed" diff segment holds several
 * inline runs. Every text-bearing shape becomes one unit apiece; a single
 * `McpTextFieldSpec` then just iterates `TextUnit`s without re-deriving the
 * union's shape at every call site.
 */
type TextUnit = {
  read: () => string | null | undefined;
  write: (value: string) => void;
};

/** One entity/version field row as fetched from the DB — text-field specs
 * only ever touch `content`. */
type EntityFieldRow = { content: FieldContent };

const textUnit = (
  read: TextUnit["read"],
  write: TextUnit["write"],
): TextUnit => ({ read, write });

const listTextUnits = (values: string[]): TextUnit[] =>
  values.map((_value, index) => ({
    read: () => values[index],
    write: (value) => {
      values[index] = value;
    },
  }));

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

const IDENTIFIER_MIN_DIGITS = 5;
/** Longer text is prose: there the anonymizer has the words around a number. */
const IDENTIFIER_MAX_LENGTH = 40;

/**
 * Whether a value can be a register, tax, birth or file number. The
 * anonymizer recognizes most of those only by the words before them, and a
 * cell's value stands alone, so any short value with enough digits counts.
 */
const mayBeIdentifier = (value: string): boolean =>
  value.length <= IDENTIFIER_MAX_LENGTH &&
  value.replaceAll(/\P{Nd}/gu, "").length >= IDENTIFIER_MIN_DIGITS;

const recordTextUnits = (record: StoredRecord): TextUnit[] =>
  Object.keys(record).flatMap((key) => {
    const value = record[key];
    return typeof value === "string" && webOrigin(value) === null
      ? [
          textUnit(
            () => value,
            (next) => {
              record[key] = next;
            },
          ),
        ]
      : [];
  });

/** What stands for a value without words around it. */
const settledValue = (value: string): string =>
  webOrigin(value) ?? (mayBeIdentifier(value) ? WITHHELD_VALUE : value);

const redactRecord = (record: StoredRecord): void => {
  for (const [key, value] of Object.entries(record)) {
    if (typeof value === "number" && mayBeIdentifier(String(value))) {
      record[key] = WITHHELD_VALUE;
    }
    if (typeof value === "string") {
      record[key] = settledValue(value);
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

const recordStateTextUnits = (state: RecordCellState): TextUnit[] => [
  ...recordsOf(state).flatMap(recordTextUnits),
  ...(state.status === "input-needs-review"
    ? state.issues.map((issue) =>
        textUnit(
          () => issue.message,
          (value) => {
            issue.message = value;
          },
        ),
      )
    : []),
];

/**
 * The values a cell shows by themselves. The switch is exhaustive, so a new
 * column type says whether it holds one before it compiles.
 */
const cellValueUnits = (content: FieldContent): TextUnit[] => {
  switch (content.type) {
    case "text":
    case "single-select":
      return [
        textUnit(
          () => content.value,
          (value) => {
            content.value = value;
          },
        ),
      ];
    case "multi-select":
      return listTextUnits(content.value);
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
      ];
    case "file":
    case "person":
    case "record":
    case "date":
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
};

/**
 * Settles the values the anonymizer cannot judge, after it has run: a web
 * address keeps its origin only, because its path and query name people and
 * parties in forms no recognizer reads; a picture is left out; so is a value
 * standing alone that can be an identifier.
 */
export const redactFieldContents = (
  fields: readonly EntityFieldRow[],
): void => {
  for (const { content } of fields) {
    for (const unit of cellValueUnits(content)) {
      const value = unit.read();
      if (typeof value === "string") {
        unit.write(settledValue(value));
      }
    }
    if (content.type === "person") {
      content.image = null;
    }
    if (content.type === "clip") {
      content.url = webOrigin(content.url) ?? WITHHELD_VALUE;
    }
    if (content.type === "record") {
      const { state } = content;
      for (const record of recordsOf(state)) {
        redactRecord(record);
      }
      if (
        state.status !== "input-needs-review" &&
        state.provenance !== undefined
      ) {
        state.provenance.url =
          webOrigin(state.provenance.url) ?? WITHHELD_VALUE;
      }
    }
  }
};

const isWebAddress = ({ read }: TextUnit): boolean => {
  const value = read();
  return typeof value === "string" && webOrigin(value) !== null;
};

/**
 * Every text of a cell the anonymizer reads. The switch is exhaustive, so a
 * new column type names its text here before it compiles; a type without text
 * says so with an empty list. Addresses and pictures are settled by
 * `redactFieldContents`.
 */
const fieldContentTextUnits = (
  fields: readonly EntityFieldRow[],
): readonly TextUnit[] =>
  fields.flatMap(({ content }): TextUnit[] => {
    switch (content.type) {
      case "text":
      case "single-select":
      case "multi-select":
      case "clip":
        return cellValueUnits(content).filter((unit) => !isWebAddress(unit));
      case "file":
        return [
          textUnit(
            () => content.fileName,
            (value) => {
              content.fileName = value;
            },
          ),
          ...(content.scanWarnings === undefined
            ? []
            : listTextUnits(content.scanWarnings)),
        ];
      case "person":
        return [
          textUnit(
            () => content.name,
            (value) => {
              content.name = value;
            },
          ),
        ];
      case "record":
        return recordStateTextUnits(content.state);
      case "date":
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
 * One anonymize-mode spec over a flat list of `TextUnit`s, shared by every
 * field-values path (`fields[].value`, `version.fields[].value`) and the diff
 * path (`diff.segments[].text`) below.
 */
const textUnitTextFieldSpec = <TPayload>({
  path,
  units,
  workspaceId,
}: {
  path: string;
  units: (payload: TPayload) => readonly TextUnit[];
  workspaceId: string;
}): McpTextFieldSpec<TPayload> =>
  defineTextFieldSpec({
    path,
    items: units,
    scope: () => workspaceId,
    read: (unit: TextUnit) => unit.read(),
    apply: (unit: TextUnit, value) => {
      unit.write(value);
    },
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
  label: string | null;
  description: string | null;
};

type ReadDocumentDefaultPayload = {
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
  textUnitTextFieldSpec({
    path: "fields[].value",
    units: (payload: ReadDocumentDefaultPayload) =>
      fieldContentTextUnits(payload.fields),
    workspaceId,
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
    path: "version.fields[].value",
    units: (payload: ReadDocumentVersionDetailPayload) =>
      fieldContentTextUnits(payload.version.fields),
    workspaceId,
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
    workspaceId,
  }),
];

// read_document's three branches (default/version/diff) never populate the
// same response at once, but each has its own payload shape, so the declared
// path list is the union of all three specs' paths (deduped: `name` is
// shared by every branch).
export const READ_DOCUMENT_TEXT_FIELD_PATHS = [
  ...new Set([
    ...deriveTextFieldPaths(readDocumentDefaultTextFieldSpecs("")),
    ...deriveTextFieldPaths(readDocumentVersionDetailTextFieldSpecs("")),
    ...deriveTextFieldPaths(readDocumentDiffTextFieldSpecs("")),
  ]),
];
