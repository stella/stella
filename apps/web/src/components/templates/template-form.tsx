import { useCallback, useId, useRef, useState } from "react";

import { useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { panic, Result } from "better-result";
import { useTranslations } from "use-intl";

import { parseDecimalToken } from "@stll/agent-input/numeric-token";
import { isTemplateFormInput } from "@stll/api-contract/template-recipe";
import type { ConditionNode, Operand } from "@stll/conditions";
import { isSafeFieldPath } from "@stll/template-conditions";
import { Button } from "@stll/ui/button";
import { Checkbox } from "@stll/ui/checkbox";
import {
  Collapsible,
  CollapsiblePanel,
  CollapsibleTrigger,
} from "@stll/ui/collapsible";
import { DecisionBar } from "@stll/ui/decision-bar";
import {
  Dialog,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "@stll/ui/dialog";
import { DirectionalIcon } from "@stll/ui/directional-icon";
import { useDebouncedCallback, useMountEffect } from "@stll/ui/effects";
import { Field, FieldControl, FieldLabel } from "@stll/ui/field";
import { focusDateDraft, Form } from "@stll/ui/form";
import { Heading } from "@stll/ui/heading";
import {
  AiActionIcon,
  AlertTriangleIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  LandmarkIcon,
  PencilIcon,
  PlusIcon,
  TrashIcon,
} from "@stll/ui/icons";
import { Input } from "@stll/ui/input";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@stll/ui/menu";
import { NumberInput } from "@stll/ui/number-input";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "@stll/ui/select";
import { Textarea } from "@stll/ui/textarea";
import { stellaToast } from "@stll/ui/toast";
import { cn } from "@stll/ui/utils";

import {
  BlockingFields,
  useBlockingSubmission,
} from "@/components/blocking-form";
import { DatePickerPopover } from "@/components/date-picker-popover";
import { useDocumentLetterhead } from "@/components/letterhead/use-document-letterhead";
import {
  MatterTargetPicker,
  useResolveMatterTarget,
} from "@/components/matter-target-picker";
import type { MatterTarget } from "@/components/matter-target-picker.logic";
import type { ClauseBody } from "@/components/templates/clause-editor-types";
import {
  buildAutofillUpdates,
  groupSupportsRegistryAutofill,
} from "@/components/templates/registry-autofill";
import { LOOKUP_REGISTRY_OPTIONS } from "@/components/templates/registry-options";
import { AiDecidedConditions } from "@/components/templates/template-ai-conditions";
import {
  cycleConditionOverride,
  DECIDE_CONDITIONS_DEBOUNCE_MS,
  isAiDecidedCondition,
} from "@/components/templates/template-ai-conditions.logic";
import {
  firstOfNextMonthIso,
  formatDateValue,
  inDaysIso,
  todayIso,
} from "@/components/templates/template-date-format";
import type {
  NamedCondition,
  ResolvedField,
  StructureError,
} from "@/components/templates/template-discover-types";
import type { LookupRegistry } from "@/components/templates/template-field-manifest";
import {
  aiFieldsFailureCode,
  arrayIndexKey,
  buildInitialValues,
  fillRanOnLine,
  getDefaultValue,
  groupFieldsByPrefix,
  isFieldVisible,
  readArrayIndices,
  savedFillNotices,
  visibleItemFields,
} from "@/components/templates/template-form.logic";
import type { FormValues } from "@/components/templates/template-form.logic";
import Tooltip from "@/components/tooltip";
import { useFormattingLocale } from "@/i18n/formatting-context";
import type { RanOnLine } from "@/lib/ai-execution/ran-on-line";
import { getAnalytics } from "@/lib/analytics/provider";
import { api } from "@/lib/api";
import { optionalArray } from "@/lib/arrays";
import { invokeCapability } from "@/lib/capabilities/capability-request";
import { TOOLBAR_ROW_HEIGHT } from "@/lib/consts";
import { detached } from "@/lib/detached";
import {
  apiCodeMessage,
  toAPIError,
  unwrapApiResponse,
} from "@/lib/errors/api";
import { userErrorFromThrown } from "@/lib/errors/user-safe";
import { notifyUserError, notifyUserProblem } from "@/lib/errors/user-toast";
import { fetchStorageArrayBuffer } from "@/lib/files/storage-fetch";
import { prepareDownload } from "@/lib/files/word-download";
import { useIdempotentSubmit } from "@/lib/idempotency/use-idempotent-submit";
import { toSafeId } from "@/lib/safe-id";
import type { ChangedEntities } from "@/lib/workspace-realtime";
import { resourceMutation } from "@/lib/workspace-realtime";
import { resolveCanonicalDocumentDestinationQuery } from "@/lib/workspaces/resolve-document-destination-query";
import { useCurrentWorkspaceView } from "@/lib/workspaces/use-workspace-view-params";
import { resolveWorkspaceViewParams } from "@/lib/workspaces/view-params.logic";

import { FillClausesSection } from "./fill-clauses-section";
import { TemplatePrefillPanel } from "./template-prefill-panel";
import type { PrefillSuggestionDto } from "./template-prefill-panel";

type FillFormat = "docx" | "pdf";

const FILL_DOWNLOAD_TIMEOUT_MS = 60_000;

const REQUIRED_MARKER = "*";

const addFormulaFieldReferences = (
  expr: string,
  fields: readonly ResolvedField[],
  referencedPaths: Set<string>,
): void => {
  for (const field of fields) {
    if (expr.includes(field.path)) {
      referencedPaths.add(field.path);
    }
  }
};

const addConditionOperandReferences = (
  operand: Operand,
  fields: readonly ResolvedField[],
  referencedPaths: Set<string>,
): void => {
  if (operand.type === "path") {
    referencedPaths.add(operand.path);
    return;
  }
  if (operand.type === "formula") {
    addFormulaFieldReferences(operand.expr, fields, referencedPaths);
  }
};

const addConditionAstReferences = (
  node: ConditionNode,
  fields: readonly ResolvedField[],
  referencedPaths: Set<string>,
): void => {
  if (node.type === "compare") {
    addConditionOperandReferences(node.left, fields, referencedPaths);
    addConditionOperandReferences(node.right, fields, referencedPaths);
    return;
  }
  if (node.type === "predicate") {
    addConditionOperandReferences(node.operand, fields, referencedPaths);
    return;
  }
  for (const child of node.children) {
    addConditionAstReferences(child, fields, referencedPaths);
  }
};

/** Mirrors `validateKrsNumber` from the business-registries package (not
 *  exposed to the web workspace): exactly 10 digits, whitespace-tolerant. */
const KRS_NUMBER_RE = /^\d{10}$/u;

const isValidKrsNumber = (value: string): boolean =>
  KRS_NUMBER_RE.test(value.replaceAll(/\s/gu, ""));

type FieldErrors = Record<string, string | undefined>;
type TouchedFields = Record<string, boolean>;

type SubmitValuesOptions = {
  values: FormValues;
  fields: ResolvedField[];
  /** The template's AI-decided conditions. They render no input, so a value
   *  exists under one only while the user has taken it over; sending it makes
   *  the fill engine's "user value wins" rule keep it over the model's
   *  answer. */
  conditionFields: readonly ResolvedField[];
  conditions: NamedCondition[];
};

const buildSubmitValues = ({
  values,
  fields,
  conditionFields,
  conditions,
}: SubmitValuesOptions): Record<string, unknown> => {
  const result = new Map<string, unknown>();

  for (const field of [...fields, ...conditionFields]) {
    // Skip hidden fields
    if (!isFieldVisible(field, values, conditions)) {
      continue;
    }

    if (field.kind === "array") {
      const arrayKey = arrayIndexKey(field.path);
      const items = readArrayIndices(values, arrayKey);
      const arrayValues: Record<string, unknown>[] = [];

      for (let i = 0; i < items.length; i++) {
        const itemValues = new Map<string, unknown>();
        // Like a hidden field, an item field this item's branch prunes is
        // not sent.
        for (const subField of visibleItemFields({
          field,
          index: i,
          itemCount: items.length,
          values,
          conditions,
        })) {
          const path = `${field.path}[${i}].${subField.path}`;
          const val = values[path];
          if (
            val !== undefined &&
            val !== "" &&
            isSafeFieldPath(subField.path)
          ) {
            itemValues.set(subField.path, coerceValue(subField, val));
          }
        }
        arrayValues.push({
          __proto__: null,
          ...Object.fromEntries(itemValues),
        });
      }

      result.set(field.path, arrayValues);
      continue;
    }

    const val = values[field.path];
    if (val !== undefined && val !== "") {
      setNestedValue(result, field.path, coerceValue(field, val));
    }
  }

  return { __proto__: null, ...Object.fromEntries(result) };
};

const coerceValue = (field: ResolvedField, value: unknown): unknown => {
  if (field.kind === "boolean") {
    return value === true;
  }
  if (field.inputType === "number" && typeof value === "string") {
    const num = Number(value);
    return Number.isNaN(num) ? value : num;
  }
  return value;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const createNullRecord = (): Record<string, unknown> => ({ __proto__: null });

const setNestedValue = (
  entries: Map<string, unknown>,
  path: string,
  value: unknown,
): void => {
  if (!isSafeFieldPath(path)) {
    return;
  }
  const parts = path.split(".");
  const first = parts.shift();
  if (first === undefined) {
    return;
  }
  const last = parts.pop();
  if (last === undefined) {
    entries.set(first, value);
    return;
  }
  if (last === "") {
    return;
  }
  const ancestors: { record: FormValues; key: string }[] = [];
  const rootValue = entries.get(first);
  let current = isRecord(rootValue) ? rootValue : createNullRecord();
  for (const part of parts) {
    ancestors.push({ record: current, key: part });
    const next = Object.hasOwn(current, part) ? current[part] : undefined;
    current = isRecord(next) ? next : createNullRecord();
  }
  let updated: FormValues = { __proto__: null, ...current, [last]: value };
  for (const { record, key } of ancestors.toReversed()) {
    updated = { __proto__: null, ...record, [key]: updated };
  }
  entries.set(first, updated);
};

type ValidationError =
  | { kind: "required" }
  | { kind: "minLength"; min: number }
  | { kind: "maxLength"; max: number }
  | { kind: "numberMin"; min: number }
  | { kind: "numberMax"; max: number }
  | { kind: "pattern" }
  | { kind: "optionNotInSource"; source: string }
  | { kind: "lookupNumber" }
  | { kind: "minItems"; min: number };

/** Validate a single field value against its manifest
 *  rules. Returns a validation error or undefined. */
const validateField = (
  field: ResolvedField,
  value: unknown,
): ValidationError | undefined => {
  const required = field.required ?? field.validation?.required ?? false;

  const str = typeof value === "string" ? value : "";

  if (required && str.trim() === "" && value !== true) {
    return { kind: "required" };
  }

  // Length / pattern only apply to string inputs
  if (str.length === 0) {
    return undefined;
  }

  // A lookup field's value is the registry number itself (the server resolves
  // it into the company details); check the number format before submit so a
  // typo fails locally instead of as a server-side lookup error.
  if (field.lookup?.registry === "krs" && !isValidKrsNumber(str)) {
    return { kind: "lookupNumber" };
  }

  const { minLength, maxLength, min, max, pattern } = field.validation ?? {};

  // Numeric range checks for number inputs
  if (field.inputType === "number") {
    const num = Number(str);
    if (!Number.isNaN(num)) {
      if (min !== undefined && num < min) {
        return { kind: "numberMin", min };
      }
      if (max !== undefined && num > max) {
        return { kind: "numberMax", max };
      }
    }
  }

  if (minLength !== undefined && minLength > 0 && str.length < minLength) {
    return { kind: "minLength", min: minLength };
  }

  if (maxLength !== undefined && maxLength > 0 && str.length > maxLength) {
    return { kind: "maxLength", max: maxLength };
  }

  if (pattern !== undefined && pattern !== "") {
    try {
      const re = new RegExp(pattern, "u");
      if (!re.test(str)) {
        return { kind: "pattern" };
      }
    } catch {
      // Invalid regex in manifest; skip the check
    }
  }

  return undefined;
};

type TemplateFormBaseProps = {
  fields: ResolvedField[];
  conditions: NamedCondition[];
  structureErrors: StructureError[];
  onBack: () => void;
  onDone: (filename: string) => void;
};

/** Transient fill: uploads the file alongside values. */
type TransientFillProps = TemplateFormBaseProps & {
  file: File;
  templateId?: undefined;
  fileName?: undefined;
};

/** Server-side fill: sends only values; server reads S3. */
type ServerFillProps = TemplateFormBaseProps & {
  templateId: string;
  fileName: string;
  file?: undefined;
};

/** Where the filled document can land (server-side fill only): a fixed
 *  matter (the form was opened from one) or a matter the user picks at the
 *  end. Without it the form offers the existing downloads only. */
type CreatedDocumentDestination =
  | { type: "document"; entityId: string; fieldId: string }
  | { type: "workspace"; entityId: string };

type ChosenDocumentDestination =
  | {
      type: "document";
      workspaceId: string;
      entityId: string;
      fieldId: string;
    }
  | { type: "workspace"; workspaceId: string; entityId: string };

type SaveTarget =
  | {
      kind: "matter";
      workspaceId: string;
      parentId?: string | null | undefined;
      onCreated: (created: CreatedDocumentDestination) => void;
    }
  | {
      kind: "chooseMatter";
      onCreated: (created: ChosenDocumentDestination) => void;
    };

type TemplateFormProps = (TransientFillProps | ServerFillProps) & {
  /** Live values tap for hosts that preview the fill elsewhere. Called once
   *  on mount with the merged initial snapshot (field defaults plus
   *  `initialValues`), then again on every change, so a host that derives
   *  state only from this callback (e.g. a preview) does not start blank
   *  when the form restores previously-entered values. */
  onValuesChange?: (values: Record<string, unknown>) => void;
  /** Effective answers for the template's AI-decided conditions (a value the
   *  user took over, else a settled model answer), keyed by condition path.
   *  For a host that previews the document while the form is filled; the
   *  model's own answers never enter the form values, so they cannot be
   *  mistaken for something the user typed. */
  onDecidedConditionsChange?: (decided: Record<string, boolean>) => void;
  /** Opt-in edit affordance: when set, each top-level field row shows a
   *  pencil that jumps to that field's configuration. Absent in the real
   *  fill flow so its layout stays unchanged. */
  onEditField?: (path: string) => void;
  /** Seed the form with previously-entered values (e.g. the Studio fill facet
   *  restoring values after the author edited a field and came back). Merged
   *  over the field defaults so newly added fields still get theirs. */
  initialValues?: FormValues | undefined;
  /** Persist the filled DOCX as a matter document (server-side fill only). */
  saveTarget?: SaveTarget | undefined;
  /** Show the AI "prefill from documents" panel (server-side fill only);
   *  pass the current matter's id to also offer its stored documents. */
  prefill?: { workspaceId?: string | undefined } | undefined;
};

/** Current values of the field referenced by `optionsFrom`, gathered from
 *  live form state: a scalar sibling contributes its value, an array item
 *  path (`parties.name`) contributes every item's entry. Deduplicated,
 *  blanks dropped. */
const collectSourceOptionValues = (
  sourcePath: string,
  fields: readonly ResolvedField[],
  values: FormValues,
): string[] => {
  const out: string[] = [];
  const push = (value: unknown) => {
    if (
      typeof value === "string" &&
      value.trim() !== "" &&
      !out.includes(value)
    ) {
      out.push(value);
    }
  };

  for (const field of fields) {
    if (field.kind === "array") {
      const sub = field.itemFields?.find(
        (item) => `${field.path}.${item.path}` === sourcePath,
      );
      if (!sub) {
        continue;
      }
      const count = readArrayIndices(values, arrayIndexKey(field.path)).length;
      for (let i = 0; i < count; i++) {
        push(values[`${field.path}[${String(i)}].${sub.path}`]);
      }
      return out;
    }
    if (field.path === sourcePath) {
      push(values[field.path]);
      return out;
    }
  }
  return out;
};

/** Live options for a select with `optionsFrom`: the referenced field's
 *  current values, falling back to the static options while the source is
 *  empty. Null when the field has no source. */
const dependentOptions = (
  field: ResolvedField,
  fields: readonly ResolvedField[],
  values: FormValues,
): string[] | null => {
  if (field.optionsFrom === undefined) {
    return null;
  }
  const sourceValues = collectSourceOptionValues(
    field.optionsFrom,
    fields,
    values,
  );
  if (sourceValues.length > 0) {
    return sourceValues;
  }
  return optionalArray(field.options);
};

/** Label of the top-level field that supplies a dependent select's options
 *  (the array field itself for an item path like `parties.name`). */
const sourceFieldLabel = (
  sourcePath: string,
  fields: readonly ResolvedField[],
): string => {
  const source = fields.find(
    (f) =>
      f.path === sourcePath ||
      (f.kind === "array" &&
        f.itemFields?.some((item) => `${f.path}.${item.path}` === sourcePath)),
  );
  return source?.label ?? sourcePath;
};

/** Validate a dependent (optionsFrom) select against its source's current
 *  values: a chosen value that the user has since removed from the source
 *  must be re-picked before submitting. */
const validateDependentSelection = (
  field: ResolvedField,
  value: unknown,
  fields: readonly ResolvedField[],
  values: FormValues,
): ValidationError | undefined => {
  if (
    field.optionsFrom === undefined ||
    typeof value !== "string" ||
    value === ""
  ) {
    return undefined;
  }
  const options = dependentOptions(field, fields, values);
  if (options === null || options.length === 0 || options.includes(value)) {
    return undefined;
  }
  return {
    kind: "optionNotInSource",
    source: sourceFieldLabel(field.optionsFrom, fields),
  };
};

const RequiredIndicator = () => (
  <span className="text-destructive-foreground">{REQUIRED_MARKER}</span>
);

/** Wand badge on an AI-prefilled input; hovering shows the source snippet
 *  that supports the proposed value. Clearing the value removes it. */
const PrefillBadge = ({ snippet }: { snippet?: string | null | undefined }) => {
  const t = useTranslations();
  if (snippet === undefined) {
    return null;
  }
  return (
    <Tooltip
      className="text-wrap"
      content={snippet ?? t("templates.prefillBadgeLabel")}
      render={
        <span className="text-muted-foreground ms-1 inline-flex align-middle" />
      }
    >
      <AiActionIcon
        aria-label={t("templates.prefillBadgeLabel")}
        className="size-3.5"
      />
    </Tooltip>
  );
};

/** Opt-in pencil that jumps to a field's configuration. Rendered once per
 *  top-level field, aligned to the trailing edge of the label line. */
const EditFieldButton = ({ onEdit }: { onEdit: () => void }) => {
  const t = useTranslations();
  return (
    <Button
      aria-label={t("common.edit")}
      onClick={(event) => {
        event.stopPropagation();
        onEdit();
      }}
      size="icon-sm"
      title={t("common.edit")}
      type="button"
      variant="muted"
    >
      <PencilIcon className="size-3.5" />
    </Button>
  );
};

/** A number field's stored text as the number it shows; empty or unreadable
 *  text shows an empty field. */
const numberFieldValue = (value: unknown): number | null =>
  typeof value === "string"
    ? parseDecimalToken(value.trim()).unwrapOr(null)
    : null;

/** Standard field label line: label text, required marker, prefill badge, and
 *  (when an edit handler is present) a trailing pencil. */
const FieldLabelRow = ({
  label,
  required,
  prefillSnippet,
  onEdit,
}: {
  label: string;
  required: boolean;
  prefillSnippet?: string | null | undefined;
  onEdit?: (() => void) | undefined;
}) => (
  <FieldLabel className="flex items-center justify-between gap-2">
    <span className="inline-flex items-center">
      {label}
      {required && <RequiredIndicator />}
      <PrefillBadge snippet={prefillSnippet} />
    </span>
    {onEdit && <EditFieldButton onEdit={onEdit} />}
  </FieldLabel>
);

const FieldError = ({ message }: { message?: string | undefined }) => {
  if (!message) {
    return null;
  }
  return <p className="text-destructive-foreground text-sm">{message}</p>;
};

/** Shown under aiAdapt fields: the typed value is a stub that AI rewords to
 *  fit the surrounding sentence at each place it appears in the document. */
const AiAdaptHint = ({ show }: { show: boolean }) => {
  const t = useTranslations();
  if (!show) {
    return null;
  }
  return (
    <p className="text-muted-foreground flex items-center gap-1.5 text-xs">
      <AiActionIcon aria-hidden="true" className="size-3.5 shrink-0" />
      {t("templates.aiAdaptHint")}
    </p>
  );
};

/** Quick picks under a date input: common contract dates entered as one
 *  click (today, the first of next month, 30 days out). */
const DateQuickChips = ({ onPick }: { onPick: (iso: string) => void }) => {
  const t = useTranslations();
  const chips = [
    { key: "today", label: t("common.today"), iso: todayIso },
    {
      key: "firstOfNextMonth",
      label: t("templates.dateChipFirstOfNextMonth"),
      iso: firstOfNextMonthIso,
    },
    {
      key: "plus30",
      label: t("templates.dateChipPlus30Days"),
      iso: () => inDaysIso(30),
    },
  ];
  return (
    <div className="flex flex-wrap gap-1.5">
      {chips.map((chip) => (
        <Button
          key={chip.key}
          onClick={() => onPick(chip.iso())}
          variant="plain"
        >
          <span className="bg-accent text-accent-foreground hover:bg-muted-subtle block rounded-md px-1.5 py-0.5 text-xs font-medium">
            {chip.label}
          </span>
        </Button>
      ))}
    </div>
  );
};

/** How the entered date will render in the generated document, per the
 *  field's manifest dateFormat. Hidden while empty/invalid, and for the
 *  pass-through "iso" style (the input already shows that value). */
const DateRenderPreview = ({
  dateFormat,
  value,
}: {
  dateFormat: ResolvedField["dateFormat"];
  value: unknown;
}) => {
  const t = useTranslations();
  if (
    dateFormat === undefined ||
    dateFormat.style === "iso" ||
    typeof value !== "string" ||
    value === ""
  ) {
    return null;
  }
  const formatted = formatDateValue(value, dateFormat);
  if (formatted === null) {
    return null;
  }
  return (
    <p className="text-muted-foreground text-xs">
      {t("templates.dateRenderPreview", { value: formatted })}
    </p>
  );
};

/** Shown under registry-lookup fields: the entered number (e.g. KRS) is
 *  resolved against the register at fill time and replaced with the rendered
 *  company details. */
const LookupHint = ({ lookup }: { lookup: ResolvedField["lookup"] }) => {
  const t = useTranslations();
  if (!lookup) {
    return null;
  }
  return (
    <p className="text-muted-foreground flex items-center gap-1.5 text-xs">
      <LandmarkIcon aria-hidden="true" className="size-3.5 shrink-0" />
      {t("templates.lookupFieldHint")}
    </p>
  );
};

const FieldRenderer = ({
  field,
  value,
  onChange,
  onBlur,
  error,
  derivedOptions,
  prefillSnippet,
  onEditField,
}: {
  field: ResolvedField;
  value: unknown;
  onChange: (path: string, value?: unknown) => void;
  onBlur?: ((path: string) => void) | undefined;
  error?: string | undefined;
  /** Live options for a dependent (optionsFrom) select, derived by the form
   *  from the source field's current values; overrides `field.options`. */
  derivedOptions?: string[] | undefined;
  /** Set when the value was AI-prefilled: the supporting source snippet
   *  (null when the model gave none). Undefined hides the badge. */
  prefillSnippet?: string | null | undefined;
  /** Opt-in: jump to this field's configuration. Only passed for top-level
   *  fields, never for array sub-item rows. */
  onEditField?: ((path: string) => void) | undefined;
}) => {
  const locale = useFormattingLocale();
  const inputType =
    field.inputType ?? (field.kind === "boolean" ? "boolean" : "text");
  const label = field.label ?? field.path;
  const required = field.required ?? field.validation?.required ?? false;
  const invalid = Boolean(error);
  const handleBlur = () => onBlur?.(field.path);
  const onEdit = onEditField ? () => onEditField(field.path) : undefined;

  if (inputType === "boolean" || field.kind === "boolean") {
    return (
      <Field invalid={invalid}>
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Checkbox
              checked={value === true}
              onCheckedChange={(checked) => {
                onChange(field.path, checked);
                onBlur?.(field.path);
              }}
            />
            <FieldLabel>
              {label}
              {required && <RequiredIndicator />}
              <PrefillBadge snippet={prefillSnippet} />
            </FieldLabel>
          </div>
          {onEdit && <EditFieldButton onEdit={onEdit} />}
        </div>
        <FieldError message={error} />
      </Field>
    );
  }

  // A dependent select keeps its select rendering even while it has no
  // options yet (the source field is still empty): a text input would lift
  // the subset constraint, so the trigger is disabled instead.
  const selectOptions = optionalArray(derivedOptions ?? field.options);
  if (
    inputType === "select" &&
    (selectOptions.length > 0 || field.optionsFrom !== undefined)
  ) {
    return (
      <Field invalid={invalid}>
        <FieldLabelRow
          label={label}
          onEdit={onEdit}
          prefillSnippet={prefillSnippet}
          required={required}
        />
        <Select
          disabled={selectOptions.length === 0}
          name={field.path}
          onValueChange={(val) => {
            onChange(field.path, val);
            onBlur?.(field.path);
          }}
          value={value === "" || typeof value !== "string" ? undefined : value}
        >
          <SelectTrigger>
            <SelectValue placeholder={field.hint ?? label} />
          </SelectTrigger>
          <SelectPopup>
            {selectOptions.map((option: string) => (
              <SelectItem key={option} value={option}>
                {option}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
        <FieldError message={error} />
      </Field>
    );
  }

  if (inputType === "number") {
    return (
      <Field invalid={invalid}>
        <FieldLabelRow
          label={label}
          onEdit={onEdit}
          prefillSnippet={prefillSnippet}
          required={required}
        />
        <NumberInput
          // Shown as stored: no grouping (years, registry numbers) and no
          // rounding of the digits the user typed.
          format={{ maximumFractionDigits: 20, useGrouping: false }}
          inputProps={{
            "aria-invalid": invalid || undefined,
            onBlur: handleBlur,
            placeholder: field.hint,
          }}
          name={field.path}
          onValueChange={(next) =>
            onChange(field.path, next === null ? "" : String(next))
          }
          value={numberFieldValue(value)}
        />
        <FieldError message={error} />
      </Field>
    );
  }

  if (inputType === "date") {
    return (
      <Field invalid={invalid}>
        <FieldLabelRow
          label={label}
          onEdit={onEdit}
          prefillSnippet={prefillSnippet}
          required={required}
        />
        <DatePickerPopover
          dateInputLabel={label}
          day="personal"
          locale={locale}
          onChange={(v) => onChange(field.path, v ?? "")}
          value={typeof value === "string" ? value : ""}
          yearlessDate="nearest"
          variant="field"
        />
        <DateQuickChips
          onPick={(iso) => {
            onChange(field.path, iso);
            onBlur?.(field.path);
          }}
        />
        <DateRenderPreview dateFormat={field.dateFormat} value={value} />
        <FieldError message={error} />
      </Field>
    );
  }

  return (
    <Field invalid={invalid}>
      <FieldLabelRow
        label={label}
        onEdit={onEdit}
        prefillSnippet={prefillSnippet}
        required={required}
      />
      <FieldControl
        render={
          // Lookup fields take a short registry number — keep them single-line;
          // a plain text field auto-grows so one "text" type fits any length.
          field.lookup !== undefined ? (
            <Input
              aria-invalid={invalid || undefined}
              name={field.path}
              onBlur={handleBlur}
              onChange={(e) => onChange(field.path, e.target.value)}
              placeholder={field.hint}
              type="text"
              value={typeof value === "string" ? value : ""}
            />
          ) : (
            <Textarea
              aria-invalid={invalid || undefined}
              name={field.path}
              onBlur={handleBlur}
              onChange={(e) => onChange(field.path, e.target.value)}
              placeholder={field.hint}
              value={typeof value === "string" ? value : ""}
            />
          )
        }
      />
      <AiAdaptHint show={field.aiAdapt === true} />
      <LookupHint lookup={field.lookup} />
      <FieldError message={error} />
    </Field>
  );
};

const ArrayFieldRenderer = ({
  field,
  values,
  onChange,
  onBlur,
  onClearPaths,
  errors,
  touched,
  onEditField,
  conditions,
}: {
  field: ResolvedField;
  values: FormValues;
  conditions: readonly NamedCondition[];
  onChange: (path: string, value?: unknown) => void;
  onBlur: (path: string) => void;
  onClearPaths: (paths: string[]) => void;
  errors: FieldErrors;
  touched: TouchedFields;
  /** Opt-in: jump to this array field's configuration (one pencil for the
   *  whole field, never per item). */
  onEditField?: ((path: string) => void) | undefined;
}) => {
  const t = useTranslations();
  const itemFields = optionalArray(field.itemFields);
  const arrayKey = arrayIndexKey(field.path);
  const items = readArrayIndices(values, arrayKey);
  const maxItems = field.validation?.maxItems;
  const atMax = maxItems !== undefined && items.length >= maxItems;

  const addItem = () => {
    if (atMax) {
      return;
    }
    const nextIndex = items.length;
    const newItems = [...items, nextIndex];
    onChange(arrayKey, newItems);

    for (const subField of itemFields) {
      const itemPath = `${field.path}[${nextIndex}].${subField.path}`;
      onChange(itemPath, getDefaultValue(subField));
    }
  };

  const removeItem = (index: number) => {
    const newItems: number[] = [];
    for (let i = 0; i < items.length; i++) {
      if (i === index) {
        continue;
      }
      newItems.push(newItems.length);
    }
    onChange(arrayKey, newItems);

    const updated = new Map<string, unknown>();
    let newIdx = 0;
    for (let i = 0; i < items.length; i++) {
      if (i === index) {
        continue;
      }
      for (const subField of itemFields) {
        const oldPath = `${field.path}[${i}].${subField.path}`;
        const newPath = `${field.path}[${newIdx}].${subField.path}`;
        updated.set(newPath, values[oldPath]);
      }
      newIdx++;
    }

    const stalePaths: string[] = [];
    for (const subField of itemFields) {
      const trailingPath = `${field.path}[${items.length - 1}].${subField.path}`;
      onChange(trailingPath);
      stalePaths.push(trailingPath);
    }
    onClearPaths(stalePaths);

    for (const [path, val] of updated) {
      onChange(path, val);
    }
  };

  const label = field.label ?? field.path;

  return (
    <div className="flex flex-col gap-3">
      <div className="flex items-center justify-between">
        <span className="inline-flex items-center text-sm font-medium">
          {label}
          {onEditField && (
            <EditFieldButton onEdit={() => onEditField(field.path)} />
          )}
        </span>
        <div className="flex items-center gap-2">
          {maxItems !== undefined && (
            <span className="text-muted-foreground text-xs">
              {t("templates.upToNItems", { max: String(maxItems) })}
            </span>
          )}
          <Button
            disabled={atMax}
            disabledReason={
              maxItems === undefined
                ? undefined
                : t("templates.upToNItems", { max: String(maxItems) })
            }
            onClick={addItem}
            size="sm"
            variant="outline"
          >
            <PlusIcon />
            {t("templates.addItem")}
          </Button>
        </div>
      </div>
      <FieldError
        message={touched[field.path] ? errors[field.path] : undefined}
      />

      {items.map((_, index) => (
        <div
          className="relative flex flex-col gap-3 rounded-lg border p-4"
          key={`${field.path}-${String(index)}`}
        >
          <Button
            aria-label={t("common.delete")}
            className="absolute end-2 top-2"
            onClick={() => removeItem(index)}
            size="icon-xs"
            variant="ghost"
          >
            <TrashIcon />
          </Button>

          {visibleItemFields({
            field,
            index,
            itemCount: items.length,
            values,
            conditions,
          }).map((subField) => {
            const itemPath = `${field.path}[${index}].${subField.path}`;
            return (
              <FieldRenderer
                error={touched[itemPath] ? errors[itemPath] : undefined}
                field={{
                  ...subField,
                  path: itemPath,
                }}
                key={itemPath}
                onBlur={onBlur}
                onChange={onChange}
                value={values[itemPath]}
              />
            );
          })}
        </div>
      ))}
    </div>
  );
};

/** Collect all validatable fields, including array
 *  sub-fields expanded for each item. Hidden fields
 *  are excluded so they don't block validation. */
const collectValidatableFields = (
  fields: ResolvedField[],
  values: FormValues,
  conditions: NamedCondition[],
): { path: string; field: ResolvedField }[] => {
  const result: { path: string; field: ResolvedField }[] = [];

  for (const field of fields) {
    // Skip hidden fields
    if (!isFieldVisible(field, values, conditions)) {
      continue;
    }

    if (field.kind === "array") {
      const arrayKey = arrayIndexKey(field.path);
      const items = readArrayIndices(values, arrayKey);

      for (let i = 0; i < items.length; i++) {
        for (const sub of visibleItemFields({
          field,
          index: i,
          itemCount: items.length,
          values,
          conditions,
        })) {
          const itemPath = `${field.path}[${i}].${sub.path}`;
          result.push({ path: itemPath, field: sub });
        }
      }
      continue;
    }

    result.push({ path: field.path, field });
  }

  return result;
};

/** Every way the user can submit the fill form; the empty-fields gate is
 *  armed per action so confirming one does not confirm the others. */
type SubmitAction =
  "downloadDocx" | "downloadPdf" | "createDocument" | "moveToMatter";

/** Whether the user left this field without a value. Booleans never count
 *  as empty: unchecked is a deliberate "no", not a gap. */
const isFieldValueEmpty = (field: ResolvedField, value: unknown): boolean => {
  if (field.kind === "boolean" || field.inputType === "boolean") {
    return false;
  }
  return typeof value !== "string" || value.trim() === "";
};

const isFieldRequired = (field: ResolvedField): boolean =>
  field.required ?? field.validation?.required ?? false;

/** Report an array field's empty optional entries to `push`: the array
 *  itself when it has no items, else each item's empty optional sub-fields. */
const collectEmptyArrayFields = (
  field: ResolvedField,
  values: FormValues,
  conditions: readonly NamedCondition[],
  push: (field: ResolvedField) => void,
) => {
  const items = readArrayIndices(values, arrayIndexKey(field.path));
  if (items.length === 0) {
    if (!isFieldRequired(field)) {
      push(field);
    }
    return;
  }
  for (let i = 0; i < items.length; i++) {
    for (const sub of visibleItemFields({
      field,
      index: i,
      itemCount: items.length,
      values,
      conditions,
    })) {
      if (isFieldRequired(sub)) {
        continue;
      }
      const itemPath = `${field.path}[${i}].${sub.path}`;
      if (isFieldValueEmpty(sub, values[itemPath])) {
        push(sub);
      }
    }
  }
};

/** Labels of visible optional fields the user left empty (an array with no
 *  items counts once under its own label). Required empties never reach
 *  this soft gate: hard validation blocks them first. The caller already
 *  excludes derived (formula / AI-drafted) fields from `fields`. */
const collectEmptyOptionalFields = (
  fields: readonly ResolvedField[],
  values: FormValues,
  conditions: readonly NamedCondition[],
): string[] => {
  const labels: string[] = [];
  const push = (field: ResolvedField) => {
    const label = field.label ?? field.path;
    if (!labels.includes(label)) {
      labels.push(label);
    }
  };

  for (const field of fields) {
    if (!isFieldVisible(field, values, conditions)) {
      continue;
    }
    if (field.kind === "array") {
      collectEmptyArrayFields(field, values, conditions, push);
      continue;
    }
    if (
      !isFieldRequired(field) &&
      isFieldValueEmpty(field, values[field.path])
    ) {
      push(field);
    }
  }
  return labels;
};

/** One-click party-block autofill from a business register. Looks up a
 *  company by its canonical id (KRS number, IČO, …) and fills the
 *  matching fields in this group; the user reviews before submitting. */
const RegistryAutofillControl = ({
  groupFields,
  onApply,
}: {
  groupFields: ResolvedField[];
  onApply: (updates: { path: string; value: string }[]) => void;
}) => {
  const t = useTranslations();
  const [registry, setRegistry] = useState<LookupRegistry>("krs");
  const [companyId, setCompanyId] = useState("");
  const [loading, setLoading] = useState(false);
  // Monotonic id for the in-flight lookup: a newer lookup supersedes older
  // ones so the last id the user issued wins, not whichever request happens
  // to settle last.
  const lookupSeq = useRef(0);

  const handleLookup = async () => {
    const q = companyId.trim();
    if (q === "") {
      return;
    }
    lookupSeq.current += 1;
    const seq = lookupSeq.current;
    setLoading(true);
    // A timeout, dropped connection, or DNS failure throws instead of
    // resolving to an API client `.error` response, which would otherwise leave
    // `loading` stuck forever (see runDownload's own catch below for the
    // same class of bug on the fill/download path).
    let response: Awaited<
      ReturnType<(typeof api.contacts)["business-registries"]["get"]>
    >;
    try {
      response = await api.contacts["business-registries"].get({
        query: { registry, q },
      });
    } catch (lookupError) {
      if (seq === lookupSeq.current) {
        setLoading(false);
        notifyUserError(lookupError, t("templates.registryNotFound"), {
          description: userErrorFromThrown(
            lookupError,
            t("common.unexpectedError"),
          ),
        });
      }
      getAnalytics().captureError(lookupError, {
        fingerprintKey: "RegistryAutofillControl.handleLookup:failure",
        scope: {
          type: "handler",
          handlerId: "RegistryAutofillControl.handleLookup:failure",
        },
      });
      return;
    }
    const { data, error } = response;
    if (seq !== lookupSeq.current) {
      // A newer lookup started while this one was in flight; drop its result.
      return;
    }
    setLoading(false);

    if (error) {
      notifyUserError(toAPIError(error), t("templates.registryNotFound"));
      return;
    }

    if (data instanceof Response || data.type !== "lookup" || !data.hit) {
      notifyUserProblem("expected", t("templates.registryNotFound"));
      return;
    }

    const updates = buildAutofillUpdates(groupFields, data.hit);
    if (updates.length === 0) {
      notifyUserProblem("expected", t("templates.registryNotFound"));
      return;
    }
    onApply(updates);
    stellaToast.add({
      type: "success",
      title: t("templates.registryFilled", { count: updates.length }),
    });
  };

  return (
    <div className="flex flex-wrap items-center gap-2 border-b pb-3">
      <Select
        onValueChange={(val) => {
          const option = LOOKUP_REGISTRY_OPTIONS.find((o) => o.slug === val);
          if (option) {
            setRegistry(option.slug);
          }
        }}
        value={registry}
      >
        <SelectTrigger
          aria-label={t("templates.fieldLookupRegistry")}
          className="w-auto min-w-44"
        >
          <SelectValue />
        </SelectTrigger>
        <SelectPopup>
          {LOOKUP_REGISTRY_OPTIONS.filter(({ slug }) => slug !== "orsr").map(
            (option) => (
              <SelectItem key={option.slug} value={option.slug}>
                {option.label}
              </SelectItem>
            ),
          )}
        </SelectPopup>
      </Select>
      <Input
        aria-label={t("templates.inputTypes.company")}
        className="w-44"
        onChange={(e) => setCompanyId(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            // Guard the Enter path on the same loading state as the button so
            // two quick Enters cannot fire overlapping lookups.
            if (!loading) {
              detached(handleLookup(), "template-form.lookup");
            }
          }
        }}
        placeholder={t("templates.registryIdPlaceholder")}
        value={companyId}
      />
      <Button
        disabled={loading || companyId.trim() === ""}
        disabledReason={
          loading ? t("common.loading") : t("templates.enterRegistryId")
        }
        onClick={() => detached(handleLookup(), "template-form.lookup")}
        type="button"
        variant="outline"
      >
        {t("templates.registryLookup")}
      </Button>
    </div>
  );
};

/** Directives the template's structure check could not place, folded away
 *  until the user opens them. */
const StructureWarnings = ({ errors }: { errors: StructureError[] }) => {
  const t = useTranslations();
  const [open, setOpen] = useState(false);
  if (errors.length === 0) {
    return null;
  }
  return (
    <div className="border-warning/30 bg-warning/10 dark:bg-warning/10 mb-6 rounded-lg border p-3">
      <Collapsible onOpenChange={setOpen} open={open}>
        <CollapsibleTrigger
          render={<Button className="w-full" variant="plain" />}
        >
          <span className="text-warning-foreground flex items-start gap-2 text-sm">
            <AlertTriangleIcon className="mt-0.5 size-4 shrink-0" />
            <span className="flex-1">
              {t("templates.structureWarnings", {
                count: errors.length,
              })}
            </span>
            <DirectionalIcon
              className={cn(
                "mt-0.5 size-4 shrink-0 transition-transform",
                open && "rotate-90",
              )}
              flip={!open}
              icon={ChevronRightIcon}
            />
          </span>
        </CollapsibleTrigger>
        <CollapsiblePanel>
          <ul className="mt-3 grid gap-2 ps-6">
            {errors.map((error, index) => (
              <li
                className="text-warning-foreground text-sm"
                // oxlint-disable-next-line react/no-array-index-key -- structureErrors is a read-only validation result recomputed and re-rendered as a whole batch on every check; there is no add/remove/reorder interaction or per-row state to key against, and the index only disambiguates otherwise-identical paragraph/directive pairs.
                key={`${error.paragraphIndex}-${error.directive}-${index}`}
              >
                <div className="flex flex-wrap items-center gap-2">
                  <code className="bg-muted rounded-sm px-1 py-0.5 font-mono text-xs">
                    {error.directive}
                  </code>
                  <span className="text-muted-foreground text-xs">
                    {t("templates.structureWarningParagraph", {
                      paragraph: error.paragraphIndex + 1,
                    })}
                  </span>
                </div>
                <p className="mt-0.5">{error.message}</p>
              </li>
            ))}
          </ul>
        </CollapsiblePanel>
      </Collapsible>
    </div>
  );
};

type TemplateSubmissionOptions = {
  loading: boolean;
  hasErrors: boolean;
  letterheadDisabledReason: string | null;
  t: (
    key:
      | "templates.generating"
      | "templates.correctFormErrors"
      | "common.selectAMatter",
  ) => string;
};

const templateSubmissionState = ({
  loading,
  hasErrors,
  letterheadDisabledReason,
  t,
}: TemplateSubmissionOptions) => {
  const waiting = loading || letterheadDisabledReason !== null;
  const waitingReason = letterheadDisabledReason ?? t("templates.generating");
  return {
    waiting,
    waitingReason,
    generationDisabled: waiting || hasErrors,
    generationDisabledReason: waiting
      ? waitingReason
      : t("templates.correctFormErrors"),
    chooseMatterDisabledReason: waiting
      ? waitingReason
      : t("common.selectAMatter"),
  };
};

/** The line under a filled document its texts came from a computer for. */
const ranOnText = (
  t: ReturnType<typeof useTranslations<"ai">>,
  line: RanOnLine | null,
): string | undefined => {
  if (line === null) {
    return undefined;
  }
  return line.key === "ai.ranOnYourComputer"
    ? t("ranOnYourComputer", line.values)
    : t("ranPartlyOnYourComputer", line.values);
};

/** What the notice of undrafted AI fields says about the reason, if known. */
const aiFieldsReason = (code: string | null): string | undefined =>
  code === null ? undefined : apiCodeMessage(code);

export const TemplateForm = ({
  fields: allFields,
  conditions,
  structureErrors,
  file,
  templateId,
  onBack,
  onDone,
  onValuesChange,
  onDecidedConditionsChange,
  onEditField,
  saveTarget,
  prefill,
  initialValues,
}: TemplateFormProps) => {
  const idempotentSubmit = useIdempotentSubmit();
  const validationToastId = `template-form-validation-errors:${useId()}`;
  const t = useTranslations();
  const tAi = useTranslations("ai");
  const queryClient = useQueryClient();
  // Fields whose marker appears nowhere (count 0) are asked only
  // when something still consumes the answer: condition questions
  // (booleans), paths referenced by a named condition, or sources another
  // field derives from (formula, optionsFrom).
  const referencedPaths = new Set<string>();
  for (const condition of conditions) {
    if (condition.node !== undefined) {
      addConditionAstReferences(condition.node, allFields, referencedPaths);
    }
    for (const f of allFields) {
      if (condition.expression.includes(f.path)) {
        referencedPaths.add(f.path);
      }
    }
  }
  for (const f of allFields) {
    if (f.optionsFrom !== undefined) {
      referencedPaths.add(f.optionsFrom);
    }
    if (f.formula !== undefined) {
      addFormulaFieldReferences(f.formula, allFields, referencedPaths);
    }
  }
  // A data-bound field's value is resolved server-side from a matter record,
  // but only when the fill carries a workspace/matter context (`saveTarget`).
  // With one, the field is hidden (the server fills it). Without one — a
  // standalone knowledge fill — the binding cannot resolve, so the field is
  // shown as an ordinary input for the person to fill instead of being silently
  // dropped. Formula/AI/condition fields stay hidden either way (always derived).
  const hasMatterContext = saveTarget !== undefined;
  const fields = allFields.filter(
    (f) =>
      isTemplateFormInput(f) &&
      (f.source === undefined || !hasMatterContext) &&
      (f.count > 0 || f.inputType === "boolean" || referencedPaths.has(f.path)),
  );
  // Conditions the decision model answers. They are excluded from `fields`
  // above (they carry an aiPrompt, so the form renders no input for them) and
  // surface instead as the "Decided by AI" chips, which the user can override.
  const aiConditionFields = allFields.filter((f) => isAiDecidedCondition(f));
  const hasAiConditions = aiConditionFields.length > 0;

  const seedValues = (): FormValues => ({
    ...buildInitialValues(fields),
    ...initialValues,
  });
  const [values, setValues] = useState<FormValues>(seedValues);
  const [initialFormValues] = useState(seedValues);
  // The decision model is asked about a settled form, not every keystroke:
  // this snapshot trails the live values, and the query keyed on it aborts a
  // superseded request through the signal its queryFn consumed.
  const [decideSnapshot, setDecideSnapshot] = useState<FormValues>(seedValues);
  const scheduleDecide = useDebouncedCallback((next: FormValues) => {
    // A template with nothing for the model to decide never re-renders on a
    // snapshot it would not ask about.
    if (hasAiConditions) {
      setDecideSnapshot(next);
    }
  }, DECIDE_CONDITIONS_DEBOUNCE_MS);
  // Per-fill clause edits (AI tweaks made in the fill form), keyed by slot
  // patch key; sent as `clauseOverrides` and applied only to this fill.
  const [clauseOverrides, setClauseOverrides] = useState<
    Record<string, ClauseBody>
  >({});
  const [touched, setTouched] = useState<TouchedFields>({});
  const [errors, setErrors] = useState<FieldErrors>({});
  // Source snippets for AI-prefilled fields, keyed by field path. Presence
  // drives the wand badge; entries are dropped when the user clears the
  // value. Null means "prefilled, but the model gave no snippet".
  const [prefillSnippets, setPrefillSnippets] = useState<
    Record<string, string | null>
  >({});
  const touchedRef = useRef(touched);
  // oxlint-disable-next-line react/refs -- latest-value ref mirror read only from submit/validation callbacks, never during render
  touchedRef.current = touched;
  const valuesRef = useRef(values);
  // oxlint-disable-next-line react/refs -- latest-value ref mirror read only from submit/validation callbacks, never during render
  valuesRef.current = values;

  // Notify once with the merged initial snapshot, matching the on-change
  // notify in handleChange below. Without this, a host deriving state only
  // from onValuesChange (e.g. the Studio fill facet's live preview) starts
  // blank when the form restores previously-entered values via
  // `initialValues` instead of receiving a first edit.
  useMountEffect(() => {
    onValuesChange?.(valuesRef.current);
  });

  /** Resolve a ValidationError to a translated string. */
  const resolveError = useCallback(
    (err: ValidationError | undefined): string | undefined => {
      if (!err) {
        return undefined;
      }
      switch (err.kind) {
        case "required":
          return t("templates.validationRequired");
        case "minLength":
          return t("templates.validationMinLength", {
            min: String(err.min),
          });
        case "maxLength":
          return t("templates.validationMaxLength", {
            max: String(err.max),
          });
        case "numberMin":
          return t("templates.validationNumberMin", {
            min: String(err.min),
          });
        case "numberMax":
          return t("templates.validationNumberMax", {
            max: String(err.max),
          });
        case "pattern":
          return t("templates.validationPattern");
        case "optionNotInSource":
          return t("templates.validationOptionNotInSource", {
            field: err.source,
          });
        case "lookupNumber":
          return t("templates.validationKrsFormat");
        case "minItems":
          return t("templates.validationMinItems", {
            min: err.min,
          });
        default:
          return undefined;
      }
    },
    [t],
  );

  /** Find the ResolvedField definition for a given
   *  path (handles array sub-fields). */
  const findFieldDef = useCallback(
    (path: string): ResolvedField | undefined => {
      for (const f of fields) {
        if (f.path === path) {
          return f;
        }
        if (f.kind === "array" && f.itemFields) {
          for (const sub of f.itemFields) {
            // Array item paths: "arr[0].sub"
            if (
              path.startsWith(`${f.path}[`) &&
              path.endsWith(`.${sub.path}`)
            ) {
              return sub;
            }
          }
        }
      }
      return undefined;
    },
    [fields],
  );

  // Sole writer of `values`: merges the change, updates state, and relays
  // the resulting snapshot to the parent in the same tick (no post-commit
  // effect). The ref update stays synchronous with `setValues` so validation
  // reads the latest values inside ordinary event handlers, per the ref-mirror
  // exemption above.
  const handleChange = useCallback(
    (path: string, value: unknown) => {
      const next = { ...valuesRef.current, [path]: value };
      valuesRef.current = next;
      setValues(next);
      onValuesChange?.(next);
    },
    [onValuesChange],
  );

  /** Clicking a chip cycles the condition model → forced yes → forced no →
   *  model. A forced value lands in the form values under the condition's
   *  path, so the fill engine's "user value wins" rule keeps it. */
  const toggleConditionOverride = useCallback(
    (path: string) => {
      handleChange(path, cycleConditionOverride(valuesRef.current[path]));
    },
    [handleChange],
  );

  /** Drop a field's prefill badge once its value is cleared (empty string or
   *  unchecked boolean). Edits keep it. */
  const clearPrefillSnippetIfEmptied = useCallback(
    (path: string, value: unknown) => {
      const isEmpty = value === "" || value === false || value === undefined;
      if (!isEmpty) {
        return;
      }
      setPrefillSnippets((prev) => {
        if (!(path in prev)) {
          return prev;
        }
        const { [path]: _, ...rest } = prev;
        return rest;
      });
    },
    [],
  );

  /** Re-validate on change when the field was already
   *  touched. Uses a ref so the touched check is never
   *  stale between blur and the next render. */
  const handleChangeWithValidation = useCallback(
    (path: string, value: unknown) => {
      handleChange(path, value);
      clearPrefillSnippetIfEmptied(path, value);
      // Entered values are what the decision model reads, so only they restart
      // its debounce; taking a condition over (which goes through
      // handleChange directly) is not a new question for the model.
      scheduleDecide(valuesRef.current);

      // Only re-validate if already touched
      if (!touchedRef.current[path]) {
        return;
      }
      const def = findFieldDef(path);
      if (def) {
        const msg = resolveError(validateField(def, value));
        setErrors((prev) => {
          if (prev[path] === msg) {
            return prev;
          }
          return { ...prev, [path]: msg };
        });
      }
    },
    [
      handleChange,
      clearPrefillSnippetIfEmptied,
      scheduleDecide,
      findFieldDef,
      resolveError,
    ],
  );

  const handleBlur = useCallback(
    (path: string) => {
      setTouched((prev) => {
        if (prev[path]) {
          return prev;
        }
        return { ...prev, [path]: true };
      });
      touchedRef.current = { ...touchedRef.current, [path]: true };
      const def = findFieldDef(path);
      if (def) {
        const msg = resolveError(validateField(def, valuesRef.current[path]));
        setErrors((prev) => {
          if (prev[path] === msg) {
            return prev;
          }
          return { ...prev, [path]: msg };
        });
      }
    },
    [findFieldDef, resolveError],
  );

  /** Remove stale error/touched entries for paths
   *  that no longer correspond to form fields (e.g.
   *  after an array item is removed). */
  const handleClearPaths = useCallback((paths: string[]) => {
    setErrors((prev) => {
      let next = { ...prev };
      for (const p of paths) {
        const { [p]: _, ...rest } = next;
        next = rest;
      }
      return next;
    });
    setTouched((prev) => {
      let next = { ...prev };
      for (const p of paths) {
        const { [p]: _, ...rest } = next;
        next = rest;
      }
      return next;
    });
    for (const p of paths) {
      const { [p]: _, ...rest } = touchedRef.current;
      touchedRef.current = rest;
    }
  }, []);

  /** Apply registry-autofill updates to the form. */
  const applyAutofill = useCallback(
    (updates: { path: string; value: string }[]) => {
      for (const update of updates) {
        handleChangeWithValidation(update.path, update.value);
      }
    },
    [handleChangeWithValidation],
  );

  /** Apply AI prefill proposals to the form: set values, remember the
   *  supporting snippets for the wand badges, and report how many landed.
   *  Everything stays freely editable; nothing is submitted. */
  const applyPrefill = (suggestions: PrefillSuggestionDto[]): number => {
    let applied = 0;
    const nextSnippets = new Map<string, string | null>();
    const fieldByPath = new Map(fields.map((f) => [f.path, f]));

    for (const suggestion of suggestions) {
      const def = fieldByPath.get(suggestion.path);
      if (!def || def.kind === "array") {
        continue;
      }
      if (def.kind === "boolean" || def.inputType === "boolean") {
        handleChangeWithValidation(
          suggestion.path,
          suggestion.value === "true",
        );
      } else {
        handleChangeWithValidation(suggestion.path, suggestion.value);
      }

      if (
        !nextSnippets.has(suggestion.path) ||
        suggestion.sourceSnippet !== null
      ) {
        nextSnippets.set(suggestion.path, suggestion.sourceSnippet);
      }
      applied++;
    }

    if (applied > 0) {
      setPrefillSnippets((prev) => ({
        ...prev,
        ...Object.fromEntries(nextSnippets),
      }));
    }
    return applied;
  };

  /** Validate all fields; returns true if valid. */
  const validateAll = useCallback(
    (currentValues: FormValues): boolean => {
      const all = collectValidatableFields(fields, currentValues, conditions);
      const nextErrors = new Map<string, string | undefined>();
      const nextTouched = new Map<string, boolean>();
      let valid = true;

      for (const { path, field } of all) {
        nextTouched.set(path, true);
        const msg = resolveError(
          validateField(field, currentValues[path]) ??
            validateDependentSelection(
              field,
              currentValues[path],
              fields,
              currentValues,
            ),
        );
        nextErrors.set(path, msg);
        if (msg) {
          valid = false;
        }
      }

      // Loop minimum-repeats: an array below its minItems blocks submit. The
      // maxItems cap is enforced live by disabling "Add item", so only the
      // lower bound needs a submit-time check. Keyed on the container path so
      // the ArrayFieldRenderer surfaces it.
      for (const field of fields) {
        if (field.kind !== "array") {
          continue;
        }
        if (!isFieldVisible(field, currentValues, conditions)) {
          continue;
        }
        const min = field.validation?.minItems;
        if (min === undefined || min <= 0) {
          continue;
        }
        const count = readArrayIndices(
          currentValues,
          arrayIndexKey(field.path),
        ).length;
        if (count < min) {
          nextTouched.set(field.path, true);
          nextErrors.set(field.path, resolveError({ kind: "minItems", min }));
          valid = false;
        }
      }

      setTouched((prev) => ({ ...prev, ...Object.fromEntries(nextTouched) }));
      setErrors(Object.fromEntries(nextErrors));
      if (valid) {
        stellaToast.close(validationToastId);
      }
      return valid;
    },
    [fields, conditions, resolveError, validationToastId],
  );

  // Soft empty-fields gate: the warning shown in the action row when an action
  // is attempted while optional fields are still empty. The warning carries its
  // own explicit confirm button; the primary action button never relabels and
  // clicking it again just re-arms the same warning.
  const [emptyWarning, setEmptyWarning] = useState<{
    action: SubmitAction;
    count: number;
    names: string;
  } | null>(null);

  /** Gate every submit path: with optional fields still empty, arm the warning
   *  and abort. Only an empty-field-free form (or the warning's own confirm
   *  button, which bypasses this gate) proceeds. Returns true to proceed. */
  const confirmEmptyFields = useCallback(
    (action: SubmitAction, currentValues: FormValues): boolean => {
      const empty = collectEmptyOptionalFields(
        fields,
        currentValues,
        conditions,
      );
      if (empty.length === 0) {
        setEmptyWarning(null);
        return true;
      }
      const shown = empty.slice(0, 3).join(", ");
      setEmptyWarning({
        action,
        count: empty.length,
        names: empty.length > 3 ? `${shown}…` : shown,
      });
      return false;
    },
    [fields, conditions],
  );

  // Only count errors for currently visible fields;
  // hidden fields may retain stale errors in state.
  const hasErrors = Object.entries(errors).some(([path, msg]) => {
    if (!msg) {
      return false;
    }
    const def = findFieldDef(path);
    if (!def) {
      return true;
    }
    // Find the top-level field to check visibility
    const topField = fields.find(
      (f) =>
        f.path === path ||
        (f.kind === "array" && path.startsWith(`${f.path}[`)),
    );
    if (topField && !isFieldVisible(topField, values, conditions)) {
      return false;
    }
    return true;
  });

  const {
    applyLetterhead,
    control: letterheadControl,
    disabledReason: letterheadDisabledReason,
  } = useDocumentLetterhead(false, "template");
  const handleDownload = useCallback(
    async (format: FillFormat, { skipEmptyGate = false } = {}) => {
      if (!validateAll(values)) {
        // Scroll to the first errored field
        const all = collectValidatableFields(fields, values, conditions);
        for (const { path, field: f } of all) {
          const msg = resolveError(
            validateField(f, values[path]) ??
              validateDependentSelection(f, values[path], fields, values),
          );
          if (msg) {
            const el = document.querySelector(`[name="${CSS.escape(path)}"]`);
            el?.scrollIntoView({
              behavior: "smooth",
              block: "center",
            });
            break;
          }
        }
        notifyUserProblem("expected", t("templates.validationErrors"), {
          id: validationToastId,
        });
        return;
      }

      const offer = prepareDownload({
        kind: "template",
        id: templateId ?? file.name,
      });
      const action: SubmitAction =
        format === "pdf" ? "downloadPdf" : "downloadDocx";
      if (!skipEmptyGate && !confirmEmptyFields(action, values)) {
        return;
      }

      const submitValues = buildSubmitValues({
        values,
        fields,
        conditionFields: aiConditionFields,
        conditions,
      });

      const fillResponse = async () => {
        if (templateId) {
          return api
            .templates({ templateId })
            .fill.post(
              { values: submitValues, clauseOverrides, applyLetterhead },
              { query: { format } },
            );
        }
        if (!file) {
          panic(
            "TemplateForm: transient fill requires a file when templateId is absent",
          );
        }
        return api.templates.fill.post(
          // The upload route is multipart, so its values stay JSON-encoded.
          { file, values: JSON.stringify(submitValues) },
          {
            query: {
              format,
              applyLetterhead: applyLetterhead ? "true" : "false",
            },
          },
        );
      };
      const response = await fillResponse();

      if (response.error) {
        const errorKey =
          format === "pdf"
            ? "templates.pdfConversionFailed"
            : "templates.fillFailed";
        notifyUserError(toAPIError(response.error), t(errorKey));
        return;
      }

      const { download, diagnostics, ranOn } = response.data;
      const bytes = await fetchStorageArrayBuffer(download.downloadUrl, {
        signal: AbortSignal.timeout(FILL_DOWNLOAD_TIMEOUT_MS),
        purpose: "download",
      });
      if (
        !(await offer(
          new Blob([bytes], { type: download.contentType }),
          download.fileName,
        ))
      ) {
        return;
      }

      const ranOnTitle = ranOnText(tAi, fillRanOnLine(ranOn));
      if (ranOnTitle !== undefined) {
        stellaToast.add({ type: "info", title: ranOnTitle });
      }
      if (diagnostics.aiFieldErrors.length > 0) {
        stellaToast.add({
          type: "warning",
          title: t("templates.aiFieldsNotDrafted", {
            list: diagnostics.aiFieldErrors
              .map(({ fieldPath }) => fieldPath)
              .join(", "),
          }),
          description: aiFieldsReason(
            aiFieldsFailureCode(diagnostics.aiFieldErrors),
          ),
        });
      }
      if (diagnostics.undecidedConditions.length > 0) {
        stellaToast.add({
          type: "warning",
          title: t("templates.aiConditionsUndecided", {
            list: diagnostics.undecidedConditions
              .map(({ label, path }) => label || path)
              .join(", "),
          }),
        });
      }
      if (diagnostics.clauseWarnings.length > 0) {
        stellaToast.add({
          type: "warning",
          title: t("templates.checkWarnings", {
            count: diagnostics.clauseWarnings.length,
          }),
        });
      }
      onDone(download.fileName);
    },
    [
      values,
      applyLetterhead,
      clauseOverrides,
      fields,
      aiConditionFields,
      conditions,
      file,
      templateId,
      t,
      tAi,
      onDone,
      validateAll,
      confirmEmptyFields,
      validationToastId,
      resolveError,
    ],
  );

  // Run a download and surface a thrown fill/convert failure as a toast.
  // handleDownload's own error-toast only covers API client `.error` responses; a
  // timeout, dropped connection, or blob-read failure throws instead, which
  // still needs to reach the user.
  const runDownload = async (
    format: FillFormat,
    options?: { skipEmptyGate?: boolean },
  ) => {
    await handleDownload(format, options).catch((error: unknown) => {
      notifyUserError(
        error,
        t(
          format === "pdf"
            ? "templates.pdfConversionFailed"
            : "templates.fillFailed",
        ),
        {
          description: userErrorFromThrown(error, t("common.unexpectedError")),
        },
      );
      getAnalytics().captureError(error, {
        fingerprintKey: "TemplateForm.runDownload:failure",
        scope: { type: "handler", handlerId: `template-export.${format}` },
      });
    });
  };

  // ── Save to matter ────────────────────────────────
  const [matterDialogOpen, setMatterDialogOpen] = useState(false);
  const [matterTarget, setMatterTarget] = useState<MatterTarget | null>(null);
  const resolveTarget = useResolveMatterTarget();

  /** Fill server-side and persist the result as a document entity in the
   *  given matter (the fill-to endpoint). Validates like a download. */
  const performFillToMatter = async (
    workspaceId: string,
    parentId: string | null,
  ) => {
    if (!templateId || !saveTarget) {
      return;
    }
    if (!validateAll(values)) {
      notifyUserProblem("expected", t("templates.validationErrors"), {
        id: validationToastId,
      });
      return;
    }

    const submitValues = buildSubmitValues({
      values,
      fields,
      conditionFields: aiConditionFields,
      conditions,
    });
    const fillTo = api.templates({ templateId })["fill-to"];
    const saveFill = resourceMutation({
      mutation: "fillTemplateToMatter",
      queryClient,
      mutationFn: async (_matter: { workspaceId: string }) => {
        const answer = unwrapApiResponse(
          await idempotentSubmit.run({
            operation: `templates.${templateId}.fill-to.${workspaceId}`,
            body: {
              values: submitValues,
              applyLetterhead,
              clauseOverrides,
              ...(parentId !== null && {
                parentId: toSafeId<"entity">(parentId),
              }),
            },
            send: async (body, replay) =>
              await invokeCapability(
                "templates.fills.create",
                async (request) =>
                  fillTo({ workspaceId }).post(body, {
                    ...request,
                    headers: {
                      "Idempotency-Key": replay.headers["Idempotency-Key"],
                      ...request.headers,
                    },
                  }),
              ),
          }),
        );
        const changedEntities: ChangedEntities = {
          type: "named",
          entityIds: [answer.entityId],
        };
        return { ...answer, changedEntities };
      },
    });
    const saved = await Result.tryPromise(
      async () => await saveFill({ workspaceId }),
    );
    if (saved.isErr()) {
      notifyUserError(saved.error.cause, t("templates.fillFailed"));
      return;
    }

    const created = saved.value;
    for (const warning of created.clauseWarnings) {
      stellaToast.add({
        type: "warning",
        title:
          warning.code === "CLAUSE_OVERRIDE_NOT_RENDERED"
            ? t("clauses.overrideNotRenderedWarning", {
                clauseName: warning.clauseName,
              })
            : t("clauses.legacyDirectiveWarning", {
                clauseName: warning.clauseName,
                version:
                  warning.version === null ? "none" : String(warning.version),
              }),
      });
    }
    for (const notice of savedFillNotices(created)) {
      switch (notice.kind) {
        case "created":
          stellaToast.add({
            type: "success",
            title: t("success.documentCreated"),
            description: ranOnText(tAi, notice.ranOn),
          });
          break;
        case "createdIncomplete":
          stellaToast.add({
            type: "warning",
            title: t("templates.documentCreatedIncomplete"),
            description: ranOnText(tAi, notice.ranOn),
          });
          break;
        case "unmatchedPlaceholders":
          stellaToast.add({
            type: "warning",
            title: t("templates.unmatchedPlaceholders", {
              list: notice.list,
            }),
          });
          break;
        case "aiFieldsNotDrafted":
          stellaToast.add({
            type: "warning",
            title: t("templates.aiFieldsNotDrafted", { list: notice.list }),
            description: aiFieldsReason(notice.code),
          });
          break;
        case "aiConditionsUndecided":
          stellaToast.add({
            type: "warning",
            title: t("templates.aiConditionsUndecided", {
              list: notice.list,
            }),
          });
          break;
        case "structureErrors":
          stellaToast.add({
            type: "warning",
            title: t("templates.structureErrorsInDocument", {
              count: String(notice.count),
            }),
          });
          break;
        default:
          notice satisfies never;
          panic("Unhandled saved-fill notice");
      }
    }

    setMatterDialogOpen(false);
    const destinationResult = await Result.tryPromise(async () =>
      resolveCanonicalDocumentDestinationQuery({
        entityId: created.entityId,
        fieldId: created.fieldId,
        queryClient,
        workspaceId,
      }),
    );
    if (Result.isError(destinationResult)) {
      getAnalytics().captureError(destinationResult.error, {
        fingerprintKey: "TemplateForm.performFillToMatter:failure",
        scope: {
          type: "handler",
          handlerId: "TemplateForm.performFillToMatter:failure",
        },
      });
    }
    const destination = Result.isError(destinationResult)
      ? null
      : destinationResult.value;
    if (saveTarget.kind === "matter") {
      saveTarget.onCreated(
        destination === null
          ? { type: "workspace", entityId: created.entityId }
          : {
              type: "document",
              entityId: destination.entityId,
              fieldId: destination.fieldId,
            },
      );
    } else {
      saveTarget.onCreated(
        destination === null
          ? { type: "workspace", workspaceId, entityId: created.entityId }
          : {
              type: "document",
              workspaceId,
              entityId: destination.entityId,
              fieldId: destination.fieldId,
            },
      );
    }
    onDone(created.fileName);
  };

  const fillToMatter = async (target: MatterTarget) => {
    const resolved = await resolveTarget(target);
    if (Result.isError(resolved)) {
      notifyUserError(resolved.error, t("errors.actionFailed"));
      return;
    }
    if (target.type === "pending") {
      // A staged folder now exists; keep it so a retry after a failed fill
      // does not create a second one.
      setMatterTarget({
        type: "existing",
        workspaceId: resolved.value.workspaceId,
        parentId: resolved.value.parentId,
      });
    }
    await performFillToMatter(
      resolved.value.workspaceId,
      resolved.value.parentId,
    );
  };

  const fieldsRef = useRef<HTMLDivElement>(null);
  const datesReady = () => !focusDateDraft(fieldsRef.current);

  /** "Move to matter": validate first so the picker only opens over a
   *  submittable form. */
  const handleChooseMatter = () => {
    if (!datesReady()) {
      return;
    }
    if (!validateAll(values)) {
      notifyUserProblem("expected", t("templates.validationErrors"), {
        id: validationToastId,
      });
      return;
    }
    if (!confirmEmptyFields("moveToMatter", values)) {
      return;
    }
    setMatterTarget(null);
    setMatterDialogOpen(true);
  };

  const createDocument = async (skipEmptyGate = false) => {
    if (saveTarget?.kind !== "matter") {
      await runDownload("docx", { skipEmptyGate });
      return;
    }
    if (!validateAll(values)) {
      notifyUserProblem("expected", t("templates.validationErrors"), {
        id: validationToastId,
      });
      return;
    }
    if (!skipEmptyGate && !confirmEmptyFields("createDocument", values)) {
      return;
    }
    await fillToMatter({
      type: "existing",
      workspaceId: saveTarget.workspaceId,
      parentId: saveTarget.parentId ?? null,
    });
  };

  const submission = useBlockingSubmission({
    validate: datesReady,
    onSubmit: async () => {
      if (letterheadDisabledReason === null) {
        await createDocument();
      }
    },
  });
  const loading = submission.pending;
  const {
    waiting,
    waitingReason,
    generationDisabled,
    generationDisabledReason,
    chooseMatterDisabledReason,
  } = templateSubmissionState({
    loading,
    hasErrors,
    letterheadDisabledReason,
    t,
  });

  const confirmEmptyWarning = async () => {
    if (emptyWarning === null) {
      return;
    }
    const { action } = emptyWarning;
    setEmptyWarning(null);
    switch (action) {
      case "downloadDocx":
        await runDownload("docx", { skipEmptyGate: true });
        return;
      case "downloadPdf":
        await runDownload("pdf", { skipEmptyGate: true });
        return;
      case "moveToMatter":
        setMatterTarget(null);
        setMatterDialogOpen(true);
        return;
      case "createDocument":
        await createDocument(true);
        return;
      default:
        action satisfies never;
        panic("Unknown template action");
    }
  };

  const emptyWarningConfirmLabel = (action: SubmitAction): string => {
    if (action === "createDocument") {
      return t("templates.createDocumentAnyway");
    }
    if (action === "moveToMatter") {
      return t("templates.moveToMatterAnyway");
    }
    return t("common.downloadAnyway");
  };

  // Keep one live visibility projection for both the rendered inputs and the
  // values sent to the condition preview. A hidden field may retain form
  // state, but it must not keep influencing model decisions after it leaves
  // the effective submission payload.
  const visibleFields = fields.filter((field) =>
    isFieldVisible(field, values, conditions),
  );
  const visibleScalarFields = visibleFields.filter(
    (field) => field.kind !== "array",
  );
  const grouped = groupFieldsByPrefix(visibleScalarFields);
  const arrayFields = visibleFields.filter((field) => field.kind === "array");
  const visibleArrayIndexPaths = arrayFields.map((field) =>
    arrayIndexKey(field.path),
  );

  const submitAction: SubmitAction =
    saveTarget?.kind === "matter" ? "createDocument" : "downloadDocx";

  /** Action-row label: the busy label while generating, otherwise the action's
   *  normal label. The empty-fields warning carries its own confirm button, so
   *  this button never relabels to a "… anyway" variant. */
  const actionButtonLabel = (action: SubmitAction): string => {
    if (loading && action !== "moveToMatter") {
      return t("templates.generating");
    }
    if (action === "downloadPdf") {
      return t("templates.downloadPdf");
    }
    if (action === "downloadDocx") {
      return t("templates.downloadDocx");
    }
    if (action === "createDocument") {
      return t("templates.createDocument");
    }
    return t("templates.moveToMatter");
  };

  return (
    <Form
      className="flex-1"
      layout="sections"
      dirty={
        JSON.stringify({ values, clauseOverrides }) !==
        JSON.stringify({ values: initialFormValues, clauseOverrides: {} })
      }
      onDiscard={() => {
        setValues(initialFormValues);
        setClauseOverrides({});
        setTouched({});
        setErrors({});
      }}
      aria-busy={loading}
      onSubmit={submission.submit}
    >
      <BlockingFields pending={loading}>
        <div ref={fieldsRef} className="min-h-0 flex-1 overflow-y-auto">
          <div className="mx-auto w-full max-w-2xl p-6">
            {/* Transient (upload) fill shows the form header + "upload different";
            server-side fill is embedded in the Studio's Fill tab, which labels
            itself, so the header would be redundant chrome. */}
            {file !== undefined && (
              <div className="mb-6 flex items-center justify-between">
                <Heading level={2} variant="section">
                  {t("templates.fillForm")}
                </Heading>
                <Button onClick={onBack} variant="ghost">
                  {t("templates.uploadDifferent")}
                </Button>
              </div>
            )}

            <StructureWarnings errors={structureErrors} />

            <div className="flex flex-col gap-5">
              {prefill !== undefined && templateId !== undefined && (
                <TemplatePrefillPanel
                  matterWorkspaceId={prefill.workspaceId}
                  onApply={applyPrefill}
                  templateId={templateId}
                />
              )}

              {templateId !== undefined && (
                <FillClausesSection
                  onChange={setClauseOverrides}
                  overrides={clauseOverrides}
                  templateId={templateId}
                />
              )}

              {/* Server-side fill only: the decide endpoint reads the stored
                template, so a transient upload has nothing to ask about. */}
              {templateId !== undefined && hasAiConditions && (
                <AiDecidedConditions
                  fields={aiConditionFields}
                  onDecided={onDecidedConditionsChange}
                  onToggle={toggleConditionOverride}
                  snapshot={decideSnapshot}
                  templateId={templateId}
                  values={values}
                  visibleArrayIndexPaths={visibleArrayIndexPaths}
                  visibleFields={visibleFields}
                />
              )}

              {grouped.map((group) => (
                <fieldset
                  className={cn(
                    "flex flex-col gap-4",
                    group.kind === "named" && "rounded-lg border p-4",
                  )}
                  key={
                    group.kind === "named"
                      ? `named:${group.prefix}`
                      : "ungrouped"
                  }
                >
                  {group.kind === "named" && (
                    <>
                      <legend className="text-muted-foreground px-1 text-sm font-medium">
                        {group.legend}
                      </legend>
                      {groupSupportsRegistryAutofill(group.children) && (
                        <RegistryAutofillControl
                          groupFields={group.children}
                          onApply={applyAutofill}
                        />
                      )}
                    </>
                  )}
                  {group.fields.map((field) => (
                    <FieldRenderer
                      derivedOptions={
                        dependentOptions(field, fields, values) ?? undefined
                      }
                      error={
                        touched[field.path] ? errors[field.path] : undefined
                      }
                      field={field}
                      key={field.path}
                      onBlur={handleBlur}
                      onChange={handleChangeWithValidation}
                      onEditField={onEditField}
                      prefillSnippet={prefillSnippets[field.path]}
                      value={values[field.path]}
                    />
                  ))}
                </fieldset>
              ))}

              {arrayFields.map((field) => (
                <ArrayFieldRenderer
                  conditions={conditions}
                  errors={errors}
                  field={field}
                  key={field.path}
                  onBlur={handleBlur}
                  onChange={handleChangeWithValidation}
                  onClearPaths={handleClearPaths}
                  onEditField={onEditField}
                  touched={touched}
                  values={values}
                />
              ))}
            </div>
          </div>
        </div>

        {emptyWarning !== null && (
          <div className="border-warning/30 bg-warning/10 dark:bg-warning/10 flex shrink-0 items-start gap-2 border-t px-3 py-2">
            <AlertTriangleIcon className="text-warning-foreground mt-0.5 size-4 shrink-0" />
            <span className="text-warning-foreground flex-1 text-sm">
              {t("templates.emptyFieldsWarning", {
                count: emptyWarning.count,
                names: emptyWarning.names,
              })}
            </span>
            <div className="flex shrink-0 items-center gap-2">
              <Button
                onClick={() => setEmptyWarning(null)}
                size="xs"
                type="button"
                variant="ghost"
              >
                {t("common.goBack")}
              </Button>
              <Button
                disabled={waiting}
                disabledReason={waitingReason}
                onClick={submission.action(confirmEmptyWarning)}
                size="xs"
                type="button"
              >
                {emptyWarningConfirmLabel(emptyWarning.action)}
              </Button>
            </div>
          </div>
        )}

        {letterheadControl}
        {/* Pinned action row, styled like the Studio's other chrome rows.
          Destination is the axis: download (format is a sub-choice in the
          menu) vs. file the document in a matter (the primary when a matter
          path exists). */}
        <div
          className={cn(
            "flex shrink-0 items-center justify-end gap-2 border-t px-2",
            TOOLBAR_ROW_HEIGHT,
          )}
        >
          <DropdownMenu>
            <DropdownMenuTrigger
              render={
                <Button
                  disabled={generationDisabled}
                  disabledReason={generationDisabledReason}
                  type="button"
                  variant={saveTarget === undefined ? "default" : "outline"}
                />
              }
            >
              {t("common.download")}
              <ChevronDownIcon className="size-3.5" />
            </DropdownMenuTrigger>
            <DropdownMenuContent>
              <DropdownMenuItem
                disabled={generationDisabled}
                onClick={submission.action(
                  async () => await runDownload("docx"),
                )}
              >
                {t("templates.downloadDocx")}
              </DropdownMenuItem>
              <DropdownMenuItem
                disabled={generationDisabled}
                onClick={submission.action(
                  async () => await runDownload("pdf"),
                )}
              >
                {t("templates.downloadPdf")}
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>

          {saveTarget?.kind === "chooseMatter" && (
            <Button
              disabled={generationDisabled}
              disabledReason={generationDisabledReason}
              onClick={handleChooseMatter}
              type="button"
            >
              {actionButtonLabel("moveToMatter")}
            </Button>
          )}
          {saveTarget?.kind === "matter" && (
            <Button
              disabled={generationDisabled}
              disabledReason={generationDisabledReason}
              type="submit"
            >
              {actionButtonLabel(submitAction)}
            </Button>
          )}
        </div>
      </BlockingFields>
      {/* "Move to matter" target picker; the popup portals out of the form,
          so its buttons cannot implicitly submit it. */}
      <Dialog onOpenChange={setMatterDialogOpen} open={matterDialogOpen}>
        <DialogPopup className="max-w-lg">
          <BlockingFields
            pending={loading}
            dirty={matterTarget !== null}
            onDiscard={() => setMatterTarget(null)}
          >
            <DialogHeader>
              <DialogTitle>{t("templates.moveToMatter")}</DialogTitle>
            </DialogHeader>
            <DialogPanel>
              <MatterTargetPicker
                onChange={setMatterTarget}
                value={matterTarget}
              />
            </DialogPanel>
            <DialogFooter>
              <DecisionBar
                footer
                cancel={
                  <Button
                    onClick={() => setMatterDialogOpen(false)}
                    variant="outline"
                  >
                    {t("common.cancel")}
                  </Button>
                }
                main={
                  <Button
                    disabled={matterTarget === null || waiting}
                    disabledReason={chooseMatterDisabledReason}
                    onClick={submission.action(async () => {
                      if (matterTarget !== null) {
                        await fillToMatter(matterTarget);
                      }
                    })}
                  >
                    {loading
                      ? t("templates.generating")
                      : t("templates.createDocument")}
                  </Button>
                }
              />
            </DialogFooter>
          </BlockingFields>
        </DialogPopup>
      </Dialog>
    </Form>
  );
};

/**
 * A `chooseMatter` {@link SaveTarget} whose `onCreated` opens the filled DOCX
 * in the editable Folio editor, directly in the document view. Reused by every
 * "fill into a matter the user picks" surface (the Knowledge "Use template"
 * dialog and the Template Studio Fill facet) so the post-fill behaviour stays
 * identical.
 *
 * `onDone` runs after the entity is created and navigation is kicked off (the
 * Studio facet has no use for it; the dialog uses it to close itself).
 */
export const useFillToMatterSaveTarget = (
  onDone?: () => void,
): Extract<SaveTarget, { kind: "chooseMatter" }> => {
  const navigate = useNavigate();
  const currentView = useCurrentWorkspaceView();
  return {
    kind: "chooseMatter",
    onCreated: (created) => {
      const { workspaceId, entityId } = created;
      onDone?.();
      switch (created.type) {
        case "document":
          detached(
            navigate({
              to: "/workspaces/$workspaceId/$viewId/document",
              params: resolveWorkspaceViewParams(workspaceId, currentView),
              search: { entity: entityId, field: created.fieldId },
            }),
            "template-form.navigate",
          );
          return;
        case "workspace":
          detached(
            navigate({
              to: "/workspaces/$workspaceId/$viewId",
              params: resolveWorkspaceViewParams(workspaceId, currentView),
            }),
            "template-form.navigate",
          );
          return;
        default:
          created satisfies never;
          panic(`Unhandled created: ${String(created)}`);
      }
    },
  };
};
