/**
 * Pure half of the AI prefill endpoint: map a template's fillable fields to
 * short sequential ids (f1, f2, …) for the model conversation, render the
 * field list for the prompt, and map the model's structured answer back to
 * field paths. The model never sees UUIDs or raw manifest internals.
 *
 * Only propose values the form can apply. Computed fields and AI drafts
 * resolve at fill time, and arrays have no single value to propose.
 */

import {
  normalizeBoolean,
  normalizeEnumValue,
  normalizeNumber,
} from "@stll/agent-input";
import { isTemplateFormInput } from "@stll/api-contract/template-recipe";
import { normalizeDateFieldValue } from "@stll/docx-engine/date-fields";
import type {
  FieldDateFormat,
  InputType,
  ResolvedField,
} from "@stll/docx-engine/types";

export type PrefillTarget = {
  /** Simple mapped id used in the model conversation (f1, f2, …). */
  id: string;
  /** The field's path in the template (fill-values key). */
  path: string;
  label: string | null;
  /** The field's fill hint (FieldMeta.hint); helps the model map source
   *  text to the right field. */
  hint: string | null;
  inputType: InputType;
  /** Allowed values for select inputs; free-form otherwise. */
  options: string[] | null;
  /** The field's own date format, when it has one: a date is read in the
   *  locale the document renders it in, the same way filling reads it. */
  dateFormat: FieldDateFormat | null;
};

const targetInputType = (field: ResolvedField) =>
  field.inputType ?? (field.kind === "boolean" ? "boolean" : "text");

export const buildPrefillTargets = (
  fields: readonly ResolvedField[],
): PrefillTarget[] => {
  const targets: PrefillTarget[] = [];
  let next = 1;
  const allocateId = () => `f${String(next++)}`;

  for (const field of fields) {
    if (!isTemplateFormInput(field) || field.kind === "array") {
      continue;
    }

    const inputType = targetInputType(field);
    targets.push({
      id: allocateId(),
      path: field.path,
      label: field.label ?? null,
      hint: field.hint ?? null,
      inputType,
      options:
        inputType === "select" && field.options && field.options.length > 0
          ? field.options
          : null,
      dateFormat: field.dateFormat ?? null,
    });
  }

  return targets;
};

type PrefillCodec = {
  hint: (target: PrefillTarget) => string;
  parse: (value: string, target: PrefillTarget) => string | null;
};

const prefillCodecs = {
  text: { hint: () => "text", parse: (value) => value },
  number: {
    hint: () => "number, preserve the sign and decimal point",
    parse: (value) => {
      const number = normalizeNumber(value);
      return number.ok ? String(number.value) : null;
    },
  },
  boolean: {
    hint: () => "boolean, true or false",
    parse: (value) => {
      const decided = normalizeBoolean(value);
      return decided.ok ? String(decided.value) : null;
    },
  },
  date: {
    hint: () => "date, ISO 8601 (YYYY-MM-DD)",
    parse: (value, { dateFormat }) => {
      const date = normalizeDateFieldValue(value, dateFormat);
      return date.ok ? date.value : null;
    },
  },
  select: {
    hint: ({ options }) =>
      options
        ? `select, one of: ${options.map((o) => JSON.stringify(o)).join(", ")}`
        : "select",
    parse: (value, { options }) => {
      if (!options) {
        return value;
      }
      const option = normalizeEnumValue(value, options);
      return option.ok ? option.value : null;
    },
  },
} satisfies Record<InputType, PrefillCodec>;

/** One prompt line per target: `f1: company.name — "Company name" (text)`. */
export const renderPrefillTargets = (
  targets: readonly PrefillTarget[],
): string =>
  targets
    .map((target) => {
      const label = target.label ? ` — "${target.label}"` : "";
      const hint = target.hint ? ` — hint: ${JSON.stringify(target.hint)}` : "";
      const format = prefillCodecs[target.inputType].hint(target);
      return `${target.id}: ${target.path}${label} (${format})${hint}`;
    })
    .join("\n");

export type PrefillModelField = {
  id: string;
  value: string | null;
  sourceSnippet: string | null;
};

export type PrefillSuggestion = {
  path: string;
  value: string;
  sourceSnippet: string | null;
};

const MAX_SNIPPET_CHARS = 300;
const MAX_VALUE_CHARS = 4000;

/**
 * Read one model value against its target's input type through the wire
 * normalizers, so a prefill suggestion is spelled exactly the way the fill
 * tools accept a value. A value the reader would have to ask about is dropped:
 * a suggestion is an offer, and there is nobody here to ask.
 */
const normalizeValue = (
  target: PrefillTarget,
  rawValue: string,
): string | null => {
  const value = rawValue.trim().slice(0, MAX_VALUE_CHARS);
  if (value === "") {
    return null;
  }
  return prefillCodecs[target.inputType].parse(value, target);
};

/** Map the model's answer back to field paths: unknown ids and empty/null
 *  values are dropped, values are normalized per input type, and only the
 *  first answer per target wins. */
export const mapPrefillResults = (
  targets: readonly PrefillTarget[],
  modelFields: readonly PrefillModelField[],
): PrefillSuggestion[] => {
  const byId = new Map(targets.map((target) => [target.id, target]));
  const seen = new Set<string>();
  const suggestions: PrefillSuggestion[] = [];

  for (const field of modelFields) {
    const target = byId.get(field.id);
    if (!target || seen.has(field.id) || field.value === null) {
      continue;
    }
    const value = normalizeValue(target, field.value);
    if (value === null) {
      continue;
    }
    seen.add(field.id);
    const snippet = field.sourceSnippet?.trim() ?? "";
    suggestions.push({
      path: target.path,
      value,
      sourceSnippet:
        snippet === "" ? null : snippet.slice(0, MAX_SNIPPET_CHARS),
    });
  }

  return suggestions;
};
