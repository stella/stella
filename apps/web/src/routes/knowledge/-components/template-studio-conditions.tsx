import type { ReactNode } from "react";
import { useId, useState } from "react";

import { panic } from "better-result";
import { useTranslations } from "use-intl";
import * as v from "valibot";

import type { ConditionNode, GroupNode, Operand } from "@stll/conditions";
import { conditionHasFormula, conditionNodeSchema } from "@stll/conditions";
import type { DirectiveRange } from "@stll/folio-react";
import { serializeCondition } from "@stll/template-conditions";
import { Button } from "@stll/ui/button";
import { DirectionalIcon } from "@stll/ui/directional-icon";
import { Heading } from "@stll/ui/heading";
import {
  AiActionIcon,
  ArrowLeftIcon,
  CircleHelpIcon,
  DuplicateIcon,
  ListFilterIcon,
  MessageCircleQuestionIcon,
  PlusIcon,
} from "@stll/ui/icons";
import { Input } from "@stll/ui/input";
import { Label } from "@stll/ui/label";
import { NumberInput } from "@stll/ui/number-input";
import { Popover, PopoverPopup, PopoverTrigger } from "@stll/ui/popover";
import { ScrollArea } from "@stll/ui/scroll-area";
import { TextSeparator } from "@stll/ui/separator";
import { TruncatedText } from "@stll/ui/truncated-text";

import { AIPromptInput } from "@/components/ai-prompt-input/ai-prompt-input";
import { SKILL_CHIP_CATALOG } from "@/components/chat-editor-slash-items";
import { notifyUserProblem } from "@/lib/errors/user-toast";
import { ConditionGroupEditor } from "@/routes/knowledge/-components/condition-builder";
import {
  emptyGroup,
  toRuleFields,
} from "@/routes/knowledge/-components/condition-builder-fields";
import { createTemplateFieldMention } from "@/routes/knowledge/-components/template-field-mention-extension";
import {
  booleanFieldForExpr,
  conditionSourceOf,
  reusableConditions,
} from "@/routes/knowledge/-components/template-studio-condition-source";
import type { ConditionSource } from "@/routes/knowledge/-components/template-studio-condition-source";
import {
  nextFreePath,
  sanitizeFieldPath,
} from "@/routes/knowledge/-components/template-studio-model";
import type { OperatorWordKey } from "@/routes/knowledge/-components/template-studio-outline";
import {
  humanizeConditionExpr,
  loopSource,
} from "@/routes/knowledge/-components/template-studio-outline";
import type { StudioField } from "@/routes/knowledge/-components/template-studio-store";
import {
  useTemplateStudio,
  useTemplateStudioState,
} from "@/routes/knowledge/-components/template-studio-store";
import type { FieldValidation } from "@/routes/knowledge/-components/template-value-source";

const ScopeHeader = ({
  title,
  subtitle,
  action,
  onBack,
}: {
  title?: string;
  subtitle?: ReactNode;
  action?: ReactNode;
  onBack?: () => void;
}) => {
  const t = useTranslations();
  return (
    <div className="flex min-h-12 items-center justify-between gap-2 border-b px-3 py-2">
      {onBack === undefined ? null : (
        <Button
          aria-label={t("common.goBack")}
          className="-ms-1.5 shrink-0 self-start"
          onClick={onBack}
          size="icon-sm"
          variant="ghost"
        >
          <DirectionalIcon icon={ArrowLeftIcon} />
        </Button>
      )}
      <div className="min-w-0 flex-1">
        {title === undefined ? null : (
          <p className="text-muted-foreground text-2xs font-medium tracking-wide uppercase">
            {title}
          </p>
        )}
        {subtitle === undefined ? null : (
          <div className="min-w-0 overflow-hidden text-sm">{subtitle}</div>
        )}
      </div>
      {action === undefined ? null : (
        <div className="shrink-0 self-start">{action}</div>
      )}
    </div>
  );
};

/** Seed a rule editor's working group from a derived source: an AST-backed rule
 *  reopens with its own node (wrapped into a group when it is a leaf); anything
 *  else starts from an empty single-row group. */
const initialRuleGroup = (source: ConditionSource): GroupNode => {
  if (source.kind === "rule" && source.node !== undefined) {
    return source.node.type === "group"
      ? source.node
      : { type: "group", combinator: "and", children: [source.node] };
  }
  return emptyGroup();
};

const conditionHasLeaf = (node: ConditionNode): boolean => {
  if (node.type === "group") {
    return node.children.some(conditionHasLeaf);
  }
  return true;
};

const isBlankFormulaOperand = (operand: Operand): boolean =>
  operand.type === "formula" && operand.expr.trim() === "";

const isBlankLiteralOperand = (operand: Operand): boolean =>
  operand.type === "literal" &&
  typeof operand.value === "string" &&
  operand.value.trim() === "";

const hasBlankFormulaComparisonValue = (node: ConditionNode): boolean => {
  if (node.type === "group") {
    return node.children.some(hasBlankFormulaComparisonValue);
  }
  if (node.type === "predicate") {
    return isBlankFormulaOperand(node.operand);
  }
  if (isBlankFormulaOperand(node.left) || isBlankFormulaOperand(node.right)) {
    return true;
  }
  const comparesFormula =
    node.left.type === "formula" || node.right.type === "formula";
  return (
    comparesFormula &&
    (isBlankLiteralOperand(node.left) || isBlankLiteralOperand(node.right))
  );
};

const isPersistableFormulaGroup = (group: GroupNode): boolean =>
  v.is(conditionNodeSchema, group) && !hasBlankFormulaComparisonValue(group);

/** Persist a built rule onto a condition-field, picking the storage form by
 *  whether it contains a formula operand: a formula has no `{% if %}` string
 *  form, so it must persist as the AST; otherwise serialize to the string and
 *  clear any stale AST. The two forms are mutually exclusive. */
const persistRuleGroup = (
  path: string,
  group: GroupNode,
  upsertField: (path: string, patch: Partial<StudioField>) => void,
): void => {
  if (conditionHasFormula(group)) {
    if (!isPersistableFormulaGroup(group)) {
      return;
    }
    upsertField(path, {
      condition: undefined,
      conditionAst: group,
      aiPrompt: undefined,
    });
    return;
  }
  const expression = serializeCondition(group);
  upsertField(path, {
    condition: expression === "" ? undefined : expression,
    conditionAst: undefined,
    aiPrompt: undefined,
  });
};

const canPersistRuleGroup = (group: GroupNode): boolean =>
  conditionHasLeaf(group) &&
  (!conditionHasFormula(group) || isPersistableFormulaGroup(group));

/** Auto-derive a human label for a freshly built condition-field from its
 *  expression ("Client type is company"), so the reuse picker reads in plain
 *  language without the author naming it. */
const labelForConditionExpr = (
  expr: string,
  fields: readonly StudioField[],
  operatorWord: (key: OperatorWordKey) => string,
): string => {
  const friendly = humanizeConditionExpr(expr, fields, operatorWord);
  return friendly.charAt(0).toUpperCase() + friendly.slice(1);
};

/** Freeze a stable, collision-safe slug `path` for a new condition-field from
 *  its derived label (or expression). Mirrors the question path freezing. */
const freezeConditionPath = (
  seed: string,
  fields: readonly StudioField[],
): string => {
  const base = sanitizeFieldPath(seed) || "condition";
  return nextFreePath(base, (candidate) =>
    fields.some((f) => f.path === candidate),
  );
};

/**
 * Settings face for a `{% if %}` / `{% elif %}` opener. Teaches the two real
 * ways a condition is expressed, cheapest first:
 *   1. Ask a yes/no question — creates a boolean field and points the block at
 *      its bare name, so the filler sees a Yes/No toggle (zero syntax).
 *   2. Only when a field matches — a visual `field operator value` rule builder.
 *   3. Advanced (collapsed) — the raw expression editor.
 */
export const ConditionFace = ({
  selected,
  fields,
}: {
  selected: DirectiveRange;
  fields: StudioField[];
}) => {
  const t = useTranslations();
  const actions = useTemplateStudioState((s) => s.actions);
  const rewrite = (next: string) =>
    actions?.rewriteConditionExpr(next) ?? false;
  // A block that already references a boolean condition-field edits the FIELD's
  // source (asked / rule / AI), so the single field is the source of truth and
  // every `{% if path %}` pointing at it follows. Otherwise (a raw expression)
  // fall back to the builder, which also lets the author repoint the block at a
  // reusable condition.
  const conditionField = booleanFieldForExpr(selected.expr, fields);
  const humanEcho = conditionField?.label;
  return (
    <ScrollArea className="min-h-0 flex-1">
      <ScopeHeader
        action={
          <Popover>
            <PopoverTrigger
              render={
                <Button
                  aria-label={t("templates.studio.conditionHelpTooltip")}
                  size="icon-sm"
                  variant="ghost"
                >
                  <CircleHelpIcon />
                </Button>
              }
            />
            <PopoverPopup className="max-w-xs" padding="md">
              <p className="text-xs">
                {t("templates.studio.conditionHelpTooltip")}
              </p>
            </PopoverPopup>
          </Popover>
        }
        onBack={() => actions?.deselect()}
        subtitle={
          humanEcho !== undefined && humanEcho !== ""
            ? humanEcho
            : humanizeConditionExpr(selected.expr, fields, (key) => t(key))
        }
      />
      <div className="flex flex-col gap-5 px-4 py-4">
        {conditionField === undefined ? (
          <ConditionBuilder
            expr={selected.expr}
            fields={fields}
            fromKey={`${selected.from}:${selected.expr}`}
            onRewrite={rewrite}
          />
        ) : (
          <ConditionFieldEditor field={conditionField} fields={fields} />
        )}
      </div>
    </ScrollArea>
  );
};

/**
 * Settings face for a `{% for … in <path> %}` loop opener. Loops have no value of
 * their own; the only thing to configure is how many times they may repeat.
 * The bounds live on the loop-container FieldMeta whose path equals the array
 * path (`selected.expr`), which {@link LoopBoundsInputs} upserts.
 */
export const LoopFace = ({ selected }: { selected: DirectiveRange }) => {
  const t = useTranslations();
  const actions = useTemplateStudioState((s) => s.actions);
  const arrayPath = selected.expr.trim();
  return (
    <ScrollArea className="min-h-0 flex-1">
      <ScopeHeader
        onBack={() => actions?.deselect()}
        subtitle={
          <code className="text-xs">
            {loopSource(arrayPath, selected.alias)}
          </code>
        }
        title={t("templates.studio.scopeLoop")}
      />
      <div className="flex flex-col gap-4 px-4 py-4">
        <p className="text-muted-foreground text-xs leading-relaxed">
          {t("templates.studio.loopBoundsHint")}
        </p>
        <LoopBoundsInputs containerPath={arrayPath} />
      </div>
    </ScrollArea>
  );
};

/**
 * The two repeat-bound inputs (minimum / maximum repeats) for a `{% for %}`
 * loop. Reads the bounds from the loop-container FieldMeta (path =
 * {@link containerPath}) and writes them back via `upsertField`, creating the
 * container record when absent. Shared by {@link LoopFace} and the
 * repeatable-field section of {@link FieldFace} so a single-field loop's author
 * sets bounds without hunting for the `{% for %}` tag. An empty input unsets
 * the bound; min is clamped to ≤ max (and max to ≥ min) so an impossible range
 * cannot be saved.
 */
export const LoopBoundsInputs = ({
  containerPath,
}: {
  containerPath: string;
}) => {
  const t = useTranslations();
  const upsertField = useTemplateStudioState((s) => s.upsertField);
  const validation = useTemplateStudioState(
    (s) => s.fields.find((f) => f.path === containerPath)?.validation,
  );
  const minItems = validation?.minItems;
  const maxItems = validation?.maxItems;

  const writeBounds = (next: FieldValidation) => {
    const bounds: FieldValidation = {};
    if (next.minItems !== undefined) {
      bounds.minItems = next.minItems;
    }
    if (next.maxItems !== undefined) {
      bounds.maxItems = next.maxItems;
    }
    upsertField(containerPath, {
      validation: Object.keys(bounds).length > 0 ? bounds : undefined,
    });
  };

  const onMin = (raw: number | null) => {
    const value = toRepeatBound(raw);
    if (value === undefined) {
      writeBounds({ maxItems });
      return;
    }
    // Max stays at least one above min, so the range is never empty or fixed.
    const max =
      maxItems !== undefined && maxItems <= value ? value + 1 : maxItems;
    writeBounds({ minItems: value, maxItems: max });
  };

  const onMax = (raw: number | null) => {
    const value = toRepeatBound(raw);
    if (value === undefined) {
      writeBounds({ minItems });
      return;
    }
    // Max stays at least one above min; min is at least zero (a blank min field
    // is an implicit zero), so the smallest valid max is one. Clamp here, since
    // the `min` input attribute does not stop a typed/pasted 0.
    const max = Math.max(1, value);
    // Min stays at least one below max.
    const min = minItems !== undefined && minItems >= max ? max - 1 : minItems;
    writeBounds({ minItems: min, maxItems: max });
  };

  return (
    <div className="flex items-end gap-3">
      <div className="flex flex-1 flex-col gap-1.5">
        <Label className="text-sm" htmlFor="loop-min-repeats">
          {t("templates.studio.minRepeats")}
        </Label>
        <NumberInput
          className="h-8"
          id="loop-min-repeats"
          inputProps={{ placeholder: "0" }}
          min={0}
          onValueChange={onMin}
          value={minItems ?? null}
        />
      </div>
      <div className="flex flex-1 flex-col gap-1.5">
        <Label className="text-sm" htmlFor="loop-max-repeats">
          {t("templates.studio.maxRepeats")}
        </Label>
        <NumberInput
          className="h-8"
          id="loop-max-repeats"
          inputProps={{ placeholder: t("templates.studio.repeatsUnlimited") }}
          // Only the absolute floor: the field clamps to its min while the
          // value is typed, so tying it to the current min would stop the max
          // from going below it. `onMax` pulls the min down instead.
          min={1}
          onValueChange={onMax}
          value={maxItems ?? null}
        />
      </div>
    </div>
  );
};

/** Read a repeat-bound field: a non-negative whole number, or undefined when
 *  the field is empty or invalid (which unsets the bound). */
const toRepeatBound = (raw: number | null): number | undefined => {
  if (raw === null || !Number.isFinite(raw) || raw < 0) {
    return undefined;
  }
  return Math.trunc(raw);
};

/** Edit a boolean condition-field's SOURCE — how its yes/no value arises —
 *  writing back to the single field so every `{% if path %}` that references it
 *  updates at once. The three sources are mutually exclusive:
 *   - asked: plain boolean, answered in the fill form (clears condition + AI).
 *   - rule:  a `condition` expression, DERIVED at fill time.
 *   - ai:    an `aiPrompt`, decided by the model.
 *  The label is editable inline; the path is frozen at creation. */
const ConditionFieldEditor = ({
  field,
  fields,
}: {
  field: StudioField;
  fields: StudioField[];
}) => {
  const t = useTranslations();
  const nameId = useId();
  const sourceId = useId();
  const instructionsId = useId();
  const upsertField = useTemplateStudioState((s) => s.upsertField);
  const derived = conditionSourceOf(field);
  // Seed from an existing AST rule so re-opening a formula (or any AST-backed)
  // rule shows its rows; otherwise start empty.
  const [group, setGroup] = useState<GroupNode>(() =>
    initialRuleGroup(derived),
  );
  // Clicking "Rule" with no expression yet keeps the derived source at "asked"
  // (no `condition` is written until Done), so track the picked tab locally to
  // reveal the right editor immediately.
  const [pick, setPick] = useState<ConditionSource["kind"] | null>(null);
  const sourceKind = pick ?? derived.kind;
  const ruleFields = toRuleFields(fields);

  const fieldMention = createTemplateFieldMention(
    fields.flatMap((f) =>
      f.path === field.path ? [] : [{ id: f.path, label: f.label || f.path }],
    ),
  );

  const setAsked = () => {
    setPick("asked");
    upsertField(field.path, {
      condition: undefined,
      conditionAst: undefined,
      aiPrompt: undefined,
    });
  };
  const setAi = () => {
    setPick("ai");
    upsertField(field.path, {
      condition: undefined,
      conditionAst: undefined,
      aiPrompt: field.aiPrompt ?? "",
    });
  };
  const applyRule = () => {
    if (!canPersistRuleGroup(group)) {
      return;
    }
    persistRuleGroup(field.path, group, upsertField);
    if (conditionHasFormula(group)) {
      return;
    }
    setGroup(emptyGroup());
  };

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-col gap-1.5">
        <Label className="text-sm" htmlFor={nameId}>
          {t("common.name")}
        </Label>
        <Input
          id={nameId}
          className="h-9 text-sm"
          defaultValue={field.label}
          key={field.path}
          onBlur={(e) => {
            const next = e.currentTarget.value.trim();
            if (next !== field.label) {
              upsertField(field.path, { label: next });
            }
          }}
          placeholder={t("templates.studio.conditionLabelPlaceholder")}
        />
      </div>
      <div
        aria-labelledby={sourceId}
        className="flex flex-col gap-2"
        role="group"
      >
        <Label className="text-sm" id={sourceId} render={<span />}>
          {t("templates.studio.conditionSource")}
        </Label>
        <div className="flex items-center gap-1">
          <Button
            className="flex-1"
            onClick={setAsked}
            size="sm"
            variant={sourceKind === "asked" ? "secondary" : "ghost"}
          >
            <MessageCircleQuestionIcon className="size-3.5" />
            {t("templates.studio.conditionSourceAsked")}
          </Button>
          <Button
            className="flex-1"
            onClick={() => {
              setPick("rule");
              upsertField(field.path, { aiPrompt: undefined });
            }}
            size="sm"
            variant={sourceKind === "rule" ? "secondary" : "ghost"}
          >
            <ListFilterIcon className="size-3.5" />
            {t("templates.studio.conditionSourceRule")}
          </Button>
          <Button
            className="flex-1"
            onClick={setAi}
            size="sm"
            variant={sourceKind === "ai" ? "secondary" : "ghost"}
          >
            <AiActionIcon className="size-3.5" />
            {t("templates.studio.conditionSourceAi")}
          </Button>
        </div>
      </div>
      {sourceKind === "asked" ? (
        <p className="text-muted-foreground text-xs leading-relaxed">
          {t("templates.studio.conditionAskQuestionHelp")}
        </p>
      ) : null}
      {sourceKind === "rule" ? (
        <div className="flex flex-col gap-2">
          {derived.kind === "rule" && derived.expr.trim() !== "" ? (
            <p className="text-foreground text-sm">
              {humanizeConditionExpr(derived.expr, fields, (key) => t(key))}
            </p>
          ) : null}
          <ConditionGroupEditor
            fields={ruleFields}
            group={group}
            onChange={setGroup}
          />
          <Button
            className="self-start"
            disabled={!canPersistRuleGroup(group)}
            disabledReason={t("templates.studio.completeCondition")}
            onClick={applyRule}
            size="sm"
          >
            {t("common.done")}
          </Button>
        </div>
      ) : null}
      {sourceKind === "ai" ? (
        <div className="flex flex-col gap-1.5">
          <Label className="text-sm" id={instructionsId} render={<span />}>
            {t("templates.studio.conditionAiInstructionsLabel")}
          </Label>
          <div className="border-input bg-background focus-within:border-ring focus-within:ring-ring/24 rounded-lg border px-2.5 py-2 focus-within:ring-[3px]">
            <AIPromptInput
              labelledBy={instructionsId}
              mentionExtension={fieldMention}
              onChange={(value) =>
                upsertField(field.path, {
                  aiPrompt: value,
                  condition: undefined,
                })
              }
              placeholder={t("templates.studio.conditionAiPlaceholder")}
              skillChips={SKILL_CHIP_CATALOG.caller}
              value={field.aiPrompt ?? ""}
              valueFormat="text"
              variant="minimal"
            />
          </div>
          <p className="text-muted-foreground text-xs leading-relaxed">
            {t("templates.studio.conditionAiInstructionsHelp")}
          </p>
        </div>
      ) : null}
    </div>
  );
};

/** How a fresh condition is built. Mirrors `ConditionSource` for the per-field
 *  face: a question asked in the fill form, a rule derived from other fields,
 *  or a decision the model makes from written instructions. */
type ConditionBuilderMode = "ask" | "rule" | "ai";

/** The condition-setting UI (ask a question, match a field with a rule, let
 *  the model decide), shared by the ConditionFace (editing a selected
 *  `{% if %}` opener) and the FieldFace's "Show only if…" section (editing the
 *  block that wraps the field's own marker). `onRewrite` is the only thing
 *  that differs between callers: it points at whichever block this builder
 *  targets. `fromKey` resets the question and AI inputs when the target or
 *  its expression changes. */
export const ConditionBuilder = ({
  expr,
  fields,
  fromKey,
  onRewrite,
}: {
  expr: string;
  fields: StudioField[];
  fromKey: string;
  onRewrite: (next: string) => boolean;
}) => {
  const t = useTranslations();
  // One choice, not a stack of forms: pick how this block's visibility is
  // decided and show only that mode (mirrors the per-field condition picker).
  const [mode, setMode] = useState<ConditionBuilderMode>("ask");
  // Two ways to set this block's visibility: reuse an existing condition, or
  // build a fresh one. Reuse leads (option A) only when something exists to
  // reuse; an "or" divider then frames the builder below as the alternative,
  // mirroring the sign-in panel's "social / or / email" split.
  const hasReuse = reusableConditions(fields, (key) => t(key)).some(
    (c) => c.ref !== expr.trim(),
  );
  const renderBuilder = () => {
    switch (mode) {
      case "ask":
        return (
          <ConditionQuestionBuilder
            expr={expr}
            fields={fields}
            key={fromKey}
            onRewrite={onRewrite}
          />
        );
      case "rule":
        return <ConditionRuleBuilder fields={fields} onRewrite={onRewrite} />;
      case "ai":
        return (
          <ConditionAiBuilder
            expr={expr}
            fields={fields}
            key={fromKey}
            onRewrite={onRewrite}
          />
        );
      default:
        mode satisfies never;
        return panic(`Unhandled condition mode: ${String(mode)}`);
    }
  };
  return (
    <div className="flex flex-col gap-4">
      {hasReuse ? (
        <>
          <ConditionReusePicker
            currentRef={expr}
            fields={fields}
            onRewrite={onRewrite}
          />
          <TextSeparator>
            {t("templates.studio.conditionOrBuildNew")}
          </TextSeparator>
        </>
      ) : null}
      <div className="flex items-center gap-1">
        <Button
          className="flex-1"
          onClick={() => setMode("ask")}
          size="sm"
          variant={mode === "ask" ? "secondary" : "ghost"}
        >
          <MessageCircleQuestionIcon className="size-3.5" />
          {t("templates.studio.conditionSourceAsked")}
        </Button>
        <Button
          className="flex-1"
          onClick={() => setMode("rule")}
          size="sm"
          variant={mode === "rule" ? "secondary" : "ghost"}
        >
          <ListFilterIcon className="size-3.5" />
          {t("templates.studio.conditionSourceRule")}
        </Button>
        <Button
          className="flex-1"
          onClick={() => setMode("ai")}
          size="sm"
          variant={mode === "ai" ? "secondary" : "ghost"}
        >
          <AiActionIcon className="size-3.5" />
          {t("templates.studio.conditionSourceAi")}
        </Button>
      </div>
      {renderBuilder()}
    </div>
  );
};

/** "Reuse a condition" affordance: every existing reusable condition (boolean
 *  fields), in plain language. Picking one points this block at it by reference
 *  (`{% if <ref> %}`), so editing that condition's source once updates every
 *  block that reuses it. Quiet by convention: a single collapsed row, and
 *  nothing at all when there is nothing to reuse. */
const ConditionReusePicker = ({
  fields,
  currentRef,
  onRewrite,
}: {
  fields: StudioField[];
  /** The block's current expression; the matching reusable entry is hidden so
   *  the list only offers *other* conditions. */
  currentRef: string;
  onRewrite: (next: string) => boolean;
}) => {
  const t = useTranslations();
  const [open, setOpen] = useState(false);
  const current = currentRef.trim();
  const options = reusableConditions(fields, (key) => t(key)).filter(
    (c) => c.ref !== current,
  );

  if (options.length === 0) {
    return null;
  }

  if (!open) {
    return (
      <section className="flex flex-col gap-2">
        <div className="flex items-center gap-1.5">
          <DuplicateIcon className="text-muted-foreground size-4 shrink-0" />
          <Heading level={4} variant="label">
            {t("templates.studio.conditionReuse")}
          </Heading>
        </div>
        <Button
          className="self-start"
          onClick={() => setOpen(true)}
          size="sm"
          variant="outline"
        >
          {t("templates.studio.conditionReusePick")}
        </Button>
      </section>
    );
  }
  return (
    <section className="flex flex-col gap-2">
      <div className="flex items-center gap-1.5">
        <DuplicateIcon className="text-muted-foreground size-4 shrink-0" />
        <Heading level={4} variant="label">
          {t("templates.studio.conditionReuse")}
        </Heading>
      </div>
      <ul className="flex flex-col">
        {options.map((option) => (
          <li key={option.ref}>
            <Button
              onClick={() => {
                if (!onRewrite(option.ref)) {
                  notifyUserProblem(
                    "expected",
                    t("templates.studio.invalidExpression"),
                  );
                  return;
                }
                setOpen(false);
              }}
              size="row"
              variant="ghost"
            >
              <TruncatedText className="flex-1">{option.label}</TruncatedText>
              <code className="text-muted-foreground text-3xs shrink-0">
                {option.ref}
              </code>
            </Button>
          </li>
        ))}
      </ul>
    </section>
  );
};

/** Primary, no-syntax path: a question label becomes a boolean field whose
 *  bare name is the block's condition. The filler answers Yes/No; the block
 *  shows on Yes. Prefilled with the current boolean field's label when the
 *  condition already points at one. */
const ConditionQuestionBuilder = ({
  expr,
  fields,
  onRewrite,
}: {
  expr: string;
  fields: StudioField[];
  onRewrite: (next: string) => boolean;
}) => {
  const t = useTranslations();
  const studio = useTemplateStudio();
  const upsertField = useTemplateStudioState((s) => s.upsertField);
  const existing = booleanFieldForExpr(expr, fields);
  const [label, setLabel] = useState(existing?.label ?? "");

  const commit = () => {
    const trimmed = label.trim();
    if (trimmed === "") {
      return;
    }
    // Editing an existing question: keep its field/path, just relabel.
    if (existing !== undefined) {
      if (trimmed !== existing.label) {
        upsertField(existing.path, { label: trimmed });
      }
      return;
    }
    const base = sanitizeFieldPath(trimmed) || "question";
    const taken = (candidate: string) =>
      studio.getState().fields.some((f) => f.path === candidate);
    const path = nextFreePath(base, taken);
    upsertField(path, { inputType: "boolean", label: trimmed });
    onRewrite(path);
  };

  return (
    <section className="flex flex-col gap-2">
      <p className="text-muted-foreground text-xs leading-relaxed">
        {t("templates.studio.conditionAskQuestionHelp")}
      </p>
      <Input
        aria-label={t("knowledge.playbooks.askQuestionLabel")}
        className="h-9 text-sm"
        onBlur={commit}
        onChange={(e) => setLabel(e.currentTarget.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.currentTarget.blur();
            return;
          }
          if (e.key === "Escape") {
            setLabel(existing?.label ?? "");
            e.currentTarget.blur();
          }
        }}
        placeholder={t("templates.studio.conditionAskQuestionPlaceholder")}
        value={label}
      />
    </section>
  );
};

/** Secondary path: a visual `field operator value` rule (All/Any of several),
 *  populated from the template's non-boolean fields. Serialization is one-way
 *  (building sets the raw expression); the builder does not parse an existing
 *  expression back, so it always starts empty — the current expression still
 *  shows in Advanced below. */
const ConditionRuleBuilder = ({
  fields,
  onRewrite,
}: {
  fields: StudioField[];
  onRewrite: (next: string) => boolean;
}) => {
  const t = useTranslations();
  const upsertField = useTemplateStudioState((s) => s.upsertField);
  const [open, setOpen] = useState(false);
  const [group, setGroup] = useState<GroupNode>(emptyGroup);
  const ruleFields = toRuleFields(fields);

  // Building a rule does not point the block at a raw expression; it creates a
  // reusable boolean condition-field whose value is DERIVED by that rule, then
  // points the block at the field's path. The field is then in the reuse
  // picker and edit-once-propagates to every `{% if path %}` referencing it.
  const apply = () => {
    const isFormula = conditionHasFormula(group);
    if (isFormula && !canPersistRuleGroup(group)) {
      return;
    }
    // A formula rule has no `{% if %}` string form, so it can only be derived a
    // label from the field name (not the humanized expression) and is persisted
    // as the AST. Otherwise serialize as before.
    const expression = isFormula ? "" : serializeCondition(group);
    if (!isFormula && expression === "") {
      return;
    }
    const label = isFormula
      ? t("templates.studio.conditionRuleFallbackLabel")
      : labelForConditionExpr(expression, fields, (key) => t(key));
    const path = freezeConditionPath(label, fields);
    upsertField(path, {
      inputType: "boolean",
      label,
      condition: isFormula ? undefined : expression,
      conditionAst: isFormula ? group : undefined,
    });
    if (onRewrite(path)) {
      setGroup(emptyGroup());
      setOpen(false);
      return;
    }
    notifyUserProblem("expected", t("templates.studio.invalidExpression"));
  };

  if (!open) {
    return (
      <section className="flex flex-col gap-2">
        <p className="text-muted-foreground text-xs leading-relaxed">
          {t("templates.studio.conditionMatchFieldHelp")}
        </p>
        <Button
          className="self-start"
          onClick={() => setOpen(true)}
          size="sm"
          variant="outline"
        >
          <PlusIcon />
          {t("templates.studio.conditionBuildRule")}
        </Button>
      </section>
    );
  }
  return (
    <section className="flex flex-col gap-2">
      <ConditionGroupEditor
        fields={ruleFields}
        group={group}
        onChange={setGroup}
      />
      <div className="flex items-center gap-2">
        <Button
          disabled={!canPersistRuleGroup(group)}
          disabledReason={t("templates.studio.completeCondition")}
          onClick={apply}
          size="sm"
        >
          {t("common.done")}
        </Button>
        <Button
          onClick={() => {
            setGroup(emptyGroup());
            setOpen(false);
          }}
          size="sm"
          variant="ghost"
        >
          {t("common.cancel")}
        </Button>
      </div>
    </section>
  );
};

/** Third path: the model decides. Written instructions become a boolean
 *  condition-field with an `aiPrompt`, and the block points at its path — the
 *  same field shape the per-field source editor writes, so the condition is
 *  reusable and re-openable there. */
const ConditionAiBuilder = ({
  expr,
  fields,
  onRewrite,
}: {
  expr: string;
  fields: StudioField[];
  onRewrite: (next: string) => boolean;
}) => {
  const t = useTranslations();
  const nameId = useId();
  const instructionsId = useId();
  const upsertField = useTemplateStudioState((s) => s.upsertField);
  const existing = booleanFieldForExpr(expr, fields);
  const [label, setLabel] = useState(existing?.label ?? "");
  const [prompt, setPrompt] = useState(existing?.aiPrompt ?? "");
  const fieldMention = createTemplateFieldMention(
    fields.flatMap((f) =>
      f.path === existing?.path
        ? []
        : [{ id: f.path, label: f.label || f.path }],
    ),
  );
  const trimmedLabel = label.trim();
  const trimmedPrompt = prompt.trim();

  const apply = () => {
    if (trimmedLabel === "" || trimmedPrompt === "") {
      return;
    }
    // Editing the condition this block already points at: keep its path so
    // every other `{% if path %}` referencing it follows the edit.
    if (existing !== undefined) {
      upsertField(existing.path, {
        label: trimmedLabel,
        aiPrompt: trimmedPrompt,
        condition: undefined,
        conditionAst: undefined,
      });
      return;
    }
    const path = freezeConditionPath(trimmedLabel, fields);
    upsertField(path, {
      inputType: "boolean",
      label: trimmedLabel,
      aiPrompt: trimmedPrompt,
    });
    if (!onRewrite(path)) {
      notifyUserProblem("expected", t("templates.studio.invalidExpression"));
    }
  };

  return (
    <section className="flex flex-col gap-4">
      <div className="flex flex-col gap-1.5">
        <Label className="text-sm" htmlFor={nameId}>
          {t("common.name")}
        </Label>
        <Input
          id={nameId}
          className="h-9"
          onChange={(e) => setLabel(e.currentTarget.value)}
          placeholder={t("templates.studio.conditionLabelPlaceholder")}
          value={label}
        />
      </div>
      <div className="flex flex-col gap-1.5">
        <Label className="text-sm" id={instructionsId} render={<span />}>
          {t("templates.studio.conditionAiInstructionsLabel")}
        </Label>
        <div className="border-input bg-background focus-within:border-ring focus-within:ring-ring/24 rounded-lg border px-2.5 py-2 focus-within:ring-3">
          <AIPromptInput
            labelledBy={instructionsId}
            mentionExtension={fieldMention}
            onChange={setPrompt}
            placeholder={t("templates.studio.conditionAiPlaceholder")}
            skillChips={SKILL_CHIP_CATALOG.caller}
            value={prompt}
            valueFormat="text"
            variant="minimal"
          />
        </div>
        <p className="text-muted-foreground text-xs leading-relaxed">
          {t("templates.studio.conditionAiInstructionsHelp")}
        </p>
      </div>
      <Button
        className="self-start"
        disabled={trimmedLabel === "" || trimmedPrompt === ""}
        disabledReason={t("templates.studio.enterConditionNameAndPrompt")}
        onClick={apply}
        size="sm"
      >
        {t("common.done")}
      </Button>
    </section>
  );
};
