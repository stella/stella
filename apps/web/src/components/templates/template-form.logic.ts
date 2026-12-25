import type { AIRanOnAcrossCalls } from "@stll/api-contract/ai-execution";
import { isTemplateFormInput } from "@stll/api-contract/template-recipe";
import { evaluateCondition } from "@stll/template-conditions";

import type {
  NamedCondition,
  ResolvedField,
} from "@/components/templates/template-discover-types";
import { type RanOnLine, ranOnLine } from "@/lib/ai-execution/ran-on-line";
import { optionalArray } from "@/lib/arrays";

/** How a warning names an undecided condition: its label, or its path when
 *  the template authored an empty label. */
const undecidedConditionName = ({
  label,
  path,
}: {
  label: string;
  path: string;
}): string => (label === "" ? path : label);

type AiFieldFailure = { fieldPath: string; code?: string };

/**
 * The code that says why AI left fields open, for the notice that lists them.
 * The fields of one fill mostly share one reason, so the first speaks for all.
 */
export const aiFieldsFailureCode = (
  failures: readonly AiFieldFailure[],
): string | null =>
  failures.find(({ code }) => code !== undefined)?.code ?? null;

/** The line that says a fill's texts came from the member's computer. */
export const fillRanOnLine = (
  ranOn: AIRanOnAcrossCalls | null,
): RanOnLine | null => (ranOn === null ? null : ranOnLine(ranOn));

/** What a fill saved into a matter reports back, as far as the notices read
 *  it. */
type SavedFill = {
  completionStatus: "complete" | "partial";
  unmatchedPlaceholders: readonly string[];
  aiFieldErrors: readonly AiFieldFailure[];
  undecidedConditions: readonly { label: string; path: string }[];
  structureErrors: readonly unknown[];
  ranOn: AIRanOnAcrossCalls | null;
};

/** One notice the save-to-matter flow shows, in display order. */
export type SavedFillNotice =
  | { kind: "created"; ranOn: RanOnLine | null }
  | { kind: "createdIncomplete"; ranOn: RanOnLine | null }
  | { kind: "unmatchedPlaceholders"; list: string }
  | { kind: "aiFieldsNotDrafted"; list: string; code: string | null }
  | { kind: "aiConditionsUndecided"; list: string }
  | { kind: "structureErrors"; count: number };

/**
 * The notices for a fill saved into a matter. The document is reported as
 * created only when the server graded the fill complete; a partial fill is
 * reported as incomplete, followed by every reason it fell short.
 */
export const savedFillNotices = (created: SavedFill): SavedFillNotice[] => [
  {
    kind:
      created.completionStatus === "complete" ? "created" : "createdIncomplete",
    ranOn: fillRanOnLine(created.ranOn),
  },
  ...(created.unmatchedPlaceholders.length === 0
    ? []
    : [
        {
          kind: "unmatchedPlaceholders" as const,
          list: created.unmatchedPlaceholders.join(", "),
        },
      ]),
  // A field whose draft failed is unfilled, so it is already listed above
  // as an unmatched placeholder; this names the ones the model could not
  // write, which the person filling the template has to write instead.
  ...(created.aiFieldErrors.length === 0
    ? []
    : [
        {
          kind: "aiFieldsNotDrafted" as const,
          list: created.aiFieldErrors
            .map((fieldError) => fieldError.fieldPath)
            .join(", "),
          code: aiFieldsFailureCode(created.aiFieldErrors),
        },
      ]),
  // A condition nothing decided rendered its sections as if it did not
  // apply; the person filling the template has to decide it instead.
  ...(created.undecidedConditions.length === 0
    ? []
    : [
        {
          kind: "aiConditionsUndecided" as const,
          list: created.undecidedConditions
            .map(undecidedConditionName)
            .join(", "),
        },
      ]),
  ...(created.structureErrors.length === 0
    ? []
    : [
        {
          kind: "structureErrors" as const,
          count: created.structureErrors.length,
        },
      ]),
];

// ── Fill-form grouping ───────────────────────────────────

/**
 * One block of the fill form. A dotted path is how an author says "these
 * belong together", so its fields render inside one titled fieldset; every
 * other field sits in the single ungrouped block.
 */
export type FieldGroup =
  | { kind: "ungrouped"; fields: ResolvedField[] }
  | {
      kind: "named";
      prefix: string;
      legend: string;
      fields: ResolvedField[];
      /** The fields under the prefix, without the parent field itself.
       *  Registry autofill maps a path's LAST segment onto a company
       *  attribute, so a parent named `seat` would be filled with the address
       *  that belongs to `seat.street`. */
      children: ResolvedField[];
    };

const UNGROUPED = "";

const dottedPrefix = (path: string): string => {
  const dotIndex = path.indexOf(".");
  return dotIndex > 0 ? path.slice(0, dotIndex) : UNGROUPED;
};

/**
 * Group scalar fields by the first segment of their dotted path, in the order
 * the template declares them. The heading is the parent field's label when the
 * template fills the prefix itself, else the authored prefix; both are
 * authored data, so neither is translated.
 */
export const groupFieldsByPrefix = (
  fields: readonly ResolvedField[],
): FieldGroup[] => {
  const prefixes = new Set(fields.map((field) => dottedPrefix(field.path)));
  prefixes.delete(UNGROUPED);

  const members = new Map<string, ResolvedField[]>();
  const parentLabels = new Map<string, string>();

  for (const field of fields) {
    // A field at the prefix itself (`landlord` beside `landlord.name`) heads
    // its own group instead of drifting in among the ungrouped fields.
    const isParent = prefixes.has(field.path);
    const label = field.label?.trim() ?? "";
    if (isParent && label !== "") {
      parentLabels.set(field.path, label);
    }
    const key = isParent ? field.path : dottedPrefix(field.path);
    const existing = members.get(key);
    if (existing) {
      existing.push(field);
    } else {
      members.set(key, [field]);
    }
  }

  return [...members].map(([prefix, groupFields]) =>
    prefix === UNGROUPED
      ? { kind: "ungrouped", fields: groupFields }
      : {
          kind: "named",
          prefix,
          legend: parentLabels.get(prefix) ?? prefix,
          fields: groupFields,
          children: groupFields.filter((field) => field.path !== prefix),
        },
  );
};

/**
 * The values an item field's `visibleWhen` reads for one item, as the fill
 * evaluates a condition inside that loop iteration: the item's fields under
 * the array path and every loop alias, its non-empty fields under their bare
 * names (an iteration reads its own item first), and the loop counters.
 */
const itemConditionValues = (
  field: ResolvedField,
  index: number,
  itemCount: number,
  values: Readonly<Record<string, unknown>>,
): Record<string, unknown> => {
  const scoped = new Map<string, unknown>(
    Object.entries({
      ...values,
      "loop.index": index + 1,
      "loop.index0": index,
      "loop.first": index === 0,
      "loop.last": index === itemCount - 1,
      "loop.length": itemCount,
    }),
  );
  for (const sub of optionalArray(field.itemFields)) {
    const value = values[`${field.path}[${String(index)}].${sub.path}`];
    for (const head of [field.path, ...optionalArray(field.itemAliases)]) {
      scoped.set(`${head}.${sub.path}`, value);
    }
    if (value !== undefined && value !== "") {
      scoped.set(sub.path, value);
    }
  }
  return Object.fromEntries(scoped);
};

/** The item fields the form asks for on item `index`: those whose
 *  `visibleWhen` holds for that item. A field the item's branch prunes is
 *  never rendered for it, so it is neither shown nor required. */
export const visibleItemFields = ({
  field,
  index,
  itemCount,
  values,
  conditions,
}: {
  field: ResolvedField;
  index: number;
  itemCount: number;
  values: Readonly<Record<string, unknown>>;
  conditions: readonly NamedCondition[];
}): ResolvedField[] =>
  optionalArray(field.itemFields).filter(
    (sub) =>
      isTemplateFormInput(sub) &&
      (sub.visibleWhen === undefined ||
        evaluateCondition(
          sub.visibleWhen,
          itemConditionValues(field, index, itemCount, values),
          conditions,
        )),
  );

export type FormValues = Record<string, unknown>;

/** Form-state key holding an array field's item index list (`number[]`),
 *  bookkeeping rather than a field value. Single source of the array key
 *  naming scheme; hosts tapping `onValuesChange` parse keys through
 *  {@link parseArrayItemKey} in `template-array-item-key.ts`. */
export const ARRAY_INDEX_KEY_PREFIX = "__array_";

export const arrayIndexKey = (fieldPath: string): string =>
  `${ARRAY_INDEX_KEY_PREFIX}${fieldPath}`;

/**
 * Read an `__array_*` key from form state into a `number[]` index list.
 * Returns `[]` when the key is missing or holds a non-number-array value;
 * runtime validation absorbs the previous unchecked cast.
 */
export const readArrayIndices = (
  values: FormValues,
  arrayKey: string,
): number[] => {
  const raw = values[arrayKey];
  if (!Array.isArray(raw)) {
    return [];
  }
  return raw.filter((item): item is number => typeof item === "number");
};

export const getDefaultValue = (field: ResolvedField): unknown => {
  if (field.kind === "boolean") {
    return false;
  }
  if (field.kind === "array") {
    return [];
  }
  return "";
};

export const buildInitialValues = (
  fields: readonly ResolvedField[],
): FormValues =>
  Object.fromEntries(
    fields
      .filter((field) => field.kind !== "array")
      .map((field) => [field.path, getDefaultValue(field)]),
  );

/**
 * Check if a field is visible given current form values
 * and named conditions. Returns true if the field has no
 * `visibleWhen` condition, or if the condition evaluates
 * to true.
 */
export const isFieldVisible = (
  field: ResolvedField,
  values: FormValues,
  conditions: readonly NamedCondition[],
): boolean => {
  if (!field.visibleWhen) {
    return true;
  }
  return evaluateCondition(field.visibleWhen, values, conditions);
};
