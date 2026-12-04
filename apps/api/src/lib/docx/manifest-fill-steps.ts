/**
 * Shared pre-fill value pipeline for every fill boundary (web fill,
 * fill-by-id, fill-preview, and the stored-template fill service): resolve
 * registry lookups, evaluate formula
 * (derived) fields, check dependent (optionsFrom) selects, and format date
 * fields — in that order, before any AI step or substitution sees the
 * values. Formulas run after lookup so they can reference
 * those results, and before the dependent check so it sees the final
 * values. Date formatting runs last so the AI-adaptation step (which every
 * boundary applies after this pipeline) receives the locale-rendered date
 * as the stub it inflects per occurrence. Just before that, each date
 * field's raw ISO value is stashed on the map (under CONDITION_RAW_VALUES)
 * so a date both formatted and referenced by a `{% if %}` still compares as
 * an ISO date in `fillTemplate`, not as the localized display text. Mutates
 * `values` in place and returns the first failing step's combined
 * validation message (the boundary rejects with it, naming the field), or
 * null when everything passed.
 */

import { checkArrayBounds } from "@stll/docx-engine/array-bounds";
import { CONDITION_RAW_VALUES } from "@stll/docx-engine/block-directives";
import {
  applyDateFields,
  normalizeDateFieldValue,
} from "@stll/docx-engine/date-fields";
import { checkDependentFields } from "@stll/docx-engine/dependent-fields";
import { applyFormulaFields } from "@stll/docx-engine/formula-fields";
import {
  mapRepeatablePath,
  readRowSubPath,
} from "@stll/docx-engine/repeatable-paths";
import type { FieldMeta } from "@stll/docx-engine/types";
import { resolvePath } from "@stll/template-conditions";

import type { BindingContext } from "@/api/lib/template-binding/apply-source-fields";
import {
  applySourceFields,
  EMPTY_BINDING_CONTEXT,
} from "@/api/lib/template-binding/apply-source-fields";

import {
  applyLookupFields,
  type FillStepRefusal,
  type LookupResolver,
} from "./lookup-fields";

/**
 * Capture each date field's raw ISO value (the submitted `YYYY-MM-DD`, still
 * intact at this point in the pipeline) under {@link CONDITION_RAW_VALUES} on
 * the values map, keyed by field path. `applyDateFields` then rewrites those
 * paths in `values` to localized display text for substitution; the stashed
 * overlay lets `{% if dateField > "2028-01-01" %}` conditions in `fillTemplate`
 * compare the ISO value instead of the display string. Non-string or empty
 * values are skipped (nothing to compare, and `applyDateFields` reports the
 * unreadable ones). No-op when the manifest declares no formatted date fields.
 *
 * A date field inside an `{% for %}` loop keeps a dotted path (`people.dob`)
 * while the value is an array of rows; its raw ISO is stashed per row under an
 * index-qualified key (`people.0.dob`) so a top-level
 * `{% if people.0.dob > "..." %}` compares the ISO value, and the loop expander
 * overlays the same raw value as the bare sub-path in each row's condition
 * context (see `applyRowRawOverlay` in block-directives) so a condition
 * referencing the field from *inside* the loop body, `{% if dob > "..." %}`,
 * compares the ISO value too.
 */
const stashRawDateValues = (
  values: Record<string, unknown>,
  fields: readonly FieldMeta[],
): void => {
  const rawDates = new Map<string, string>();
  for (const field of fields) {
    if (field.inputType !== "date" || field.dateFormat === undefined) {
      continue;
    }
    const dateFormat = field.dateFormat;
    // The stash is what a condition compares, so it holds the ISO date the
    // value NAMES, not the spelling the agent sent: `{% if signed_on >
    // "2028-01-01" %}` has to compare dates whether the value arrived as
    // `2028-06-13` or as `13. 6. 2028`.
    const raw = (incoming: unknown): string | null => {
      const normalized = normalizeDateFieldValue(incoming, dateFormat);
      return normalized.ok ? normalized.value : null;
    };
    const incoming = resolvePath(field.path, values);
    if (incoming === undefined) {
      mapRepeatablePath(
        values,
        field.path,
        ({ row, subPath, index, containerPath }) => {
          const iso = raw(readRowSubPath(row, subPath));
          if (iso !== null) {
            rawDates.set(`${containerPath}.${index}.${subPath}`, iso);
          }
        },
      );
      continue;
    }
    const iso = raw(incoming);
    if (iso !== null) {
      rawDates.set(field.path, iso);
    }
  }
  if (rawDates.size > 0) {
    Reflect.set(values, CONDITION_RAW_VALUES, Object.fromEntries(rawDates));
  }
};

export const applyManifestFillSteps = async ({
  values,
  manifest,
  resolveLookup,
  bindingContext,
}: {
  values: Record<string, unknown>;
  manifest: { fields: FieldMeta[] } | null;
  resolveLookup: LookupResolver;
  bindingContext?: BindingContext | null | undefined;
}): Promise<FillStepRefusal | null> => {
  // Data-bound fields resolve first so the formula, dependent select,
  // condition, and date-format steps below all see the filled values.
  applySourceFields(values, manifest, bindingContext ?? EMPTY_BINDING_CONTEXT);

  const lookupError = await applyLookupFields(values, manifest, {
    resolve: resolveLookup,
  });
  if (lookupError !== null) {
    return lookupError;
  }

  applyFormulaFields(values, manifest);

  const dependentError = checkDependentFields(values, manifest);
  if (dependentError !== null) {
    return { message: dependentError };
  }

  const arrayBoundsError = checkArrayBounds(values, manifest);
  if (arrayBoundsError !== null) {
    return { message: arrayBoundsError };
  }

  // Capture raw ISO dates before applyDateFields overwrites them with display
  // text, so a date field referenced by a condition compares raw (see
  // stashRawDateValues / CONDITION_RAW_VALUES).
  if (manifest) {
    stashRawDateValues(values, manifest.fields);
  }

  const dateError = applyDateFields(values, manifest);
  return dateError === null ? null : { message: dateError };
};
