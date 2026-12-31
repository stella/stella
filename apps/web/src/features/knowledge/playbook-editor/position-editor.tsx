import { useId, useRef, useState } from "react";

import { useQuery } from "@tanstack/react-query";
import { useTranslations } from "use-intl";

import {
  type ConditionNode,
  emptyCondition,
  pruneIncomplete,
} from "@stll/conditions";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "@stll/ui/alert-dialog";
import { Button } from "@stll/ui/button";
import {
  Combobox,
  ComboboxEmpty,
  ComboboxInput,
  ComboboxItem,
  ComboboxList,
  ComboboxPopup,
} from "@stll/ui/combobox";
import { DecisionBar } from "@stll/ui/decision-bar";
import { DetailsGrid, DetailsItem } from "@stll/ui/details-grid";
import { DisclosureChevron } from "@stll/ui/disclosure-chevron";
import { useDebouncedCallback } from "@stll/ui/effects";
import {
  DuplicateIcon,
  Link2Icon,
  MessageSquareIcon,
  MoreHorizontalIcon,
  PlusIcon,
  SearchIcon,
  Settings2Icon,
  Trash2Icon,
  XIcon,
} from "@stll/ui/icons";
import { Input } from "@stll/ui/input";
import { Label } from "@stll/ui/label";
import {
  Menu,
  MenuItem,
  MenuPopup,
  MenuSeparator,
  MenuTrigger,
} from "@stll/ui/menu";
import { paletteColorAt } from "@stll/ui/option-color";
import { ReorderHandle, ReorderList } from "@stll/ui/reorder-handle";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "@stll/ui/select";
import { Textarea } from "@stll/ui/textarea";
import { cn } from "@stll/ui/utils";

import type { ReferencePassageTexts } from "@/components/ai-suggestions/document-review-passage-texts";
import { REVIEW_SECTION_LABEL_CLASS } from "@/components/ai-suggestions/review-passage-side";
import {
  POSITION_HEADER_META_CLASS,
  PositionHeader,
} from "@/components/ai-suggestions/review-position-header";
import {
  type ReferenceNameLookup,
  ReferencePassageList,
  SeverityChip,
} from "@/components/ai-suggestions/review-position-row";
import { ConditionBuilder } from "@/components/conditions/condition-builder";
import type { FieldOption } from "@/components/conditions/condition-builder-logic";
import { QueryViewFeedback } from "@/components/query-view-feedback";
import type { ResolvedPositionSource } from "@/features/knowledge/playbook-editor/playbook-editor.logic";
import { PositionSourcesRow } from "@/features/knowledge/playbook-editor/position-sources-row";
import { Switch } from "@/features/knowledge/playbook-editor/switch";
import { useFormatter } from "@/i18n/formatting-context";
import type { TranslationKey } from "@/i18n/types";
import { optionalArray } from "@/lib/arrays";
import {
  type DeterministicCheck,
  type FallbackEntry,
  type GradedPosition,
  type IdealLanguage,
  movePlaybookItem,
  type Negotiation,
  newFallbackEntry,
  newTierRule,
  type Position,
  type PositionAskContent,
  type PositionErrors,
  type PositionStandard,
  type PositionTiers,
  positionTiers,
  type ReferencePassage,
  referencePassagesText,
  type TierRule,
  withoutPositionSource,
} from "@/lib/knowledge/playbook-types";
import {
  adoptableIdealText,
  isUnsettledPosition,
  type PositionDecisionSummary,
} from "@/lib/knowledge/position-decisions";
import { clauseDetailOptions, clausesOptions } from "@/lib/knowledge/queries";
import { queryView } from "@/lib/query-view.logic";
import { useQueryViewError } from "@/lib/use-query-view";

// ── Option metadata (typed translation keys) ──────────

type AskContentType = Extract<
  PositionAskContent["type"],
  "text" | "date" | "int" | "single-select"
>;

type SelectAskContent = Extract<
  PositionAskContent,
  { type: "single-select" | "multi-select" }
>;

const ASK_CONTENT_LABEL_KEYS = {
  text: "knowledge.playbooks.contentType.text",
  date: "common.date",
  int: "knowledge.playbooks.contentType.int",
  "single-select": "knowledge.playbooks.contentType.singleSelect",
} as const satisfies Record<AskContentType, TranslationKey>;

const CHECK_KIND_LABEL_KEYS = {
  presence: "knowledge.playbooks.checkKind.presence",
  constraint: "knowledge.playbooks.checkKind.constraint",
} as const satisfies Record<DeterministicCheck["kind"], TranslationKey>;

const EXPECTATION_LABEL_KEYS = {
  required: "knowledge.playbooks.expectation.required",
  restricted: "knowledge.playbooks.expectation.restricted",
} as const satisfies Record<
  Extract<DeterministicCheck, { kind: "presence" }>["expectation"],
  TranslationKey
>;

const isAskContentType = (value: string): value is AskContentType =>
  Object.hasOwn(ASK_CONTENT_LABEL_KEYS, value);

// ── Discriminated-union builders (explicit construction) ──

const contentForType = (
  type: AskContentType,
  prev: PositionAskContent,
): PositionAskContent => {
  if (type === "single-select") {
    if (prev.type === "single-select") {
      return prev;
    }
    return { version: 1, type: "single-select", options: [], fallback: null };
  }
  if (type === "date") {
    return { version: 1, type: "date" };
  }
  if (type === "int") {
    return { version: 1, type: "int" };
  }
  return { version: 1, type: "text" };
};

// ── Inline action (muted text-only ghost button) ──────
// Tier "+ add" affordances read as plain muted text until hover, not filled
// controls. The muted xs Button keeps focus rings, sizing, and keyboard
// behaviour consistent.
const InlineAction = ({
  className,
  ...props
}: React.ComponentProps<typeof Button>) => (
  <Button className={className} size="xs" variant="muted" {...props} />
);

// ── Root: position card ───────────────────────────────

type PositionEditorProps = {
  canReorder: boolean;
  organizationId: string;
  position: Position;
  index: number;
  total: number;
  open: boolean;
  errors: PositionErrors;
  showErrors: boolean;
  /** What the org's reviewers have done with this position, when the playbook
   *  detail carries the projection. */
  decision?: PositionDecisionSummary | undefined;
  referenceNames?: ReferenceNameLookup | undefined;
  /** The words behind every reference passage the playbook quotes, read once
   *  for the whole position list. */
  passageTexts: ReferencePassageTexts;
  /** The position's source documents that this reader can open. The position
   *  itself lists every stored source, so its count can be higher. */
  sources: readonly ResolvedPositionSource[];
  onOpenChange: (open: boolean) => void;
  onChange: (position: Position) => void;
  onRemove: () => void;
  onDuplicate: () => void;
  onConvertMode: () => void;
  /** Focus moved from inside the card to somewhere outside it. */
  onFocusLeave: () => void;
};

export const PositionEditor = ({
  canReorder,
  organizationId,
  position,
  index,
  total,
  open,
  errors,
  showErrors,
  decision,
  referenceNames,
  passageTexts,
  sources,
  onOpenChange,
  onChange,
  onRemove,
  onDuplicate,
  onConvertMode,
  onFocusLeave,
}: PositionEditorProps) => {
  const t = useTranslations();
  const cardRef = useRef<HTMLLIElement>(null);
  const format = useFormatter();
  const { sourceId } = position;
  const announcementName =
    position.issue.trim() || t("knowledge.playbooks.untitledPosition");
  const bodyId = useId();
  return (
    <li
      className={cn("bg-card min-w-0 py-2", !position.enabled && "opacity-60")}
      data-position-id={sourceId}
      onBlurCapture={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) {
          onFocusLeave();
        }
      }}
      ref={cardRef}
    >
      <PositionHeader
        actions={
          <span className="ms-auto flex basis-full flex-wrap items-center justify-end gap-1 @lg:basis-auto">
            {position.mode === "graded" ? (
              <SeverityChip
                showChevron
                labelClassName="hidden @xs:inline"
                onChange={(severity) => onChange({ ...position, severity })}
                severity={position.severity}
              />
            ) : (
              <span className={POSITION_HEADER_META_CLASS}>
                {t("knowledge.playbooks.extractOnlyBadge")}
              </span>
            )}
            {!open && position.mode === "graded" && (
              <CollapsedTierDots position={position} />
            )}
            <Switch
              aria-label={t("knowledge.playbooks.enablePosition")}
              checked={position.enabled}
              className="shrink-0"
              onCheckedChange={(enabled) => onChange({ ...position, enabled })}
            />
            <span className="sr-only">
              {position.enabled
                ? t("knowledge.mcp.on")
                : t("knowledge.mcp.off")}
            </span>
            <Menu>
              <MenuTrigger
                render={
                  <Button
                    aria-label={t("common.actions")}
                    size="icon-xs"
                    type="button"
                    variant="ghost"
                  />
                }
              >
                <MoreHorizontalIcon />
              </MenuTrigger>
              <MenuPopup align="end">
                <MenuItem onClick={onDuplicate}>
                  <DuplicateIcon />
                  {t("knowledge.playbooks.duplicatePosition")}
                </MenuItem>
                <MenuItem onClick={onRemove} variant="destructive">
                  <Trash2Icon />
                  {t("knowledge.playbooks.deletePosition")}
                </MenuItem>
              </MenuPopup>
            </Menu>
            <Button
              aria-controls={bodyId}
              aria-expanded={open}
              aria-label={
                open
                  ? t("knowledge.playbooks.collapsePosition")
                  : t("knowledge.playbooks.expandPosition")
              }
              onClick={() => onOpenChange(!open)}
              size="icon-xs"
              type="button"
              variant="ghost"
            >
              <DisclosureChevron className="size-4" open={open} />
            </Button>
          </span>
        }
        className="flex-wrap gap-1.5 px-0"
        leading={
          <ReorderHandle
            itemId={sourceId}
            rowRef={cardRef}
            label={`${t("knowledge.playbooks.reorderPosition")} ${announcementName}`}
            positionLabel={t("common.dragAndDrop.movedToPosition", {
              itemName: announcementName,
              position: format.number(index + 1),
              total: format.number(total),
            })}
          />
        }
        title={
          <Input
            aria-label={t("knowledge.playbooks.issueLabel")}
            aria-invalid={showErrors && errors.issue !== undefined}
            inline
            className="text-lg font-medium"
            onChange={(e) => onChange({ ...position, issue: e.target.value })}
            onFocus={() => {
              if (!open) {
                onOpenChange(true);
              }
            }}
            placeholder={t("knowledge.playbooks.issuePlaceholder")}
            value={position.issue}
          />
        }
        titleClassName="min-w-16"
      />

      {open && (
        <div className="space-y-3 pt-1 pb-3" id={bodyId}>
          {position.mode === "graded" ? (
            <GradedBody
              canReorder={canReorder}
              decision={decision}
              errors={errors}
              onChange={onChange}
              onConvertMode={onConvertMode}
              organizationId={organizationId}
              passageTexts={passageTexts}
              position={position}
              referenceNames={referenceNames}
              showErrors={showErrors}
            />
          ) : (
            <PositionSettings
              onChange={onChange}
              onConvertMode={onConvertMode}
              position={position}
            />
          )}
          <PositionSourcesRow
            onRemove={(source) =>
              onChange(withoutPositionSource(position, source))
            }
            sources={sources}
            storedCount={position.sources?.length ?? 0}
          />
        </div>
      )}
      <span className="sr-only">
        {t("knowledge.playbooks.positionOfTotal", {
          index: String(index + 1),
          total: String(total),
        })}
      </span>
    </li>
  );
};

// ── Collapsed tier dots ───────────────────────────────

const CollapsedTierDots = ({ position }: { position: GradedPosition }) => {
  const t = useTranslations();
  const tiers = positionTiers(position);
  // A reference standard has no ladder to count; the collapsed row says where
  // the standard comes from instead.
  if (tiers === null) {
    return (
      <span className={POSITION_HEADER_META_CLASS}>
        {t("knowledge.playbooks.referenceStandard")}
      </span>
    );
  }
  const counts = [
    { key: "ok", value: tiers.acceptable.rules.length, cls: "bg-success" },
    { key: "warn", value: tiers.fallback.entries.length, cls: "bg-warning" },
    {
      key: "bad",
      value: tiers.notAcceptable.rules.length,
      cls: "bg-destructive",
    },
  ].filter((entry) => entry.value > 0);

  if (counts.length === 0) {
    return null;
  }

  return (
    <span className="hidden shrink-0 items-center gap-1.5 @xl:flex">
      {counts.map((entry) => (
        <span className="flex items-center gap-1" key={entry.key}>
          <span className={cn("size-1.5 rounded-full", entry.cls)} />
          <span className="text-muted-foreground text-xs tabular-nums">
            {entry.value}
          </span>
        </span>
      ))}
    </span>
  );
};

// ── Graded body (standard + footer) ───────────────────

const GradedBody = ({
  canReorder,
  organizationId,
  position,
  errors,
  showErrors,
  decision,
  referenceNames,
  passageTexts,
  onChange,
  onConvertMode,
}: {
  canReorder: boolean;
  organizationId: string;
  position: GradedPosition;
  errors: PositionErrors;
  showErrors: boolean;
  decision: PositionDecisionSummary | undefined;
  referenceNames: ReferenceNameLookup | undefined;
  passageTexts: ReferencePassageTexts;
  onChange: (position: Position) => void;
  onConvertMode: () => void;
}) => {
  const t = useTranslations();
  const { standard } = position;

  const setStandard = (next: PositionStandard) =>
    onChange({ ...position, standard: next });

  // Adopting accepted language is an ordinary playbook edit: it writes the
  // wording a reviewer already accepted into the acceptable tier's ideal.
  const adoptIdeal = (text: string) => {
    if (standard.source !== "tiers") {
      return;
    }
    setStandard({
      source: "tiers",
      tiers: {
        ...standard.tiers,
        acceptable: {
          ...standard.tiers.acceptable,
          ideal: { source: "inline", text },
        },
      },
    });
  };

  return (
    <>
      {showErrors && errors.content !== undefined && (
        <p className="text-destructive text-xs" role="alert">
          {t("knowledge.playbooks.gradedNeedsContent")}
        </p>
      )}

      <PositionDecisionLine
        decision={decision}
        onAdoptIdeal={adoptIdeal}
        standard={standard}
      />

      {standard.source === "reference" ? (
        <ReferenceStandardSection
          onConvertToRules={() =>
            setStandard({
              source: "tiers",
              tiers: {
                acceptable: {
                  rules: [],
                  ideal: {
                    source: "inline",
                    text: referencePassagesText(
                      standard.passages,
                      passageTexts.textById,
                    ),
                  },
                },
                fallback: { entries: [] },
                notAcceptable: { rules: [] },
              },
            })
          }
          passages={standard.passages}
          referenceNames={referenceNames}
          texts={passageTexts}
        />
      ) : (
        <TierLadder
          canReorder={canReorder}
          clauseInvalid={showErrors && errors.clause !== undefined}
          onChange={(tiers) => setStandard({ source: "tiers", tiers })}
          organizationId={organizationId}
          tiers={standard.tiers}
        />
      )}

      <NegotiationSection onChange={onChange} position={position} />

      <PositionSettings
        onChange={onChange}
        onConvertMode={onConvertMode}
        position={position}
      />
    </>
  );
};

// ── Decision overlay ──────────────────────────────────
// What the org's reviewers actually did with this position, over the findings
// already durable on their runs. One line, and — when they settled on wording
// this position has none of — the one action that turns that into a standard.

const PositionDecisionLine = ({
  decision,
  standard,
  onAdoptIdeal,
}: {
  decision: PositionDecisionSummary | undefined;
  standard: PositionStandard;
  onAdoptIdeal: (text: string) => void;
}) => {
  const t = useTranslations();
  if (decision === undefined) {
    return null;
  }
  const adoptable = adoptableIdealText({ standard, summary: decision });
  return (
    <div className="text-muted-foreground flex flex-wrap items-center gap-x-2 gap-y-1 text-xs">
      <span className="tabular-nums">
        {isUnsettledPosition(decision)
          ? t("knowledge.playbooks.noSettledPosition")
          : t("knowledge.playbooks.decisionLine", {
              accepted: decision.accepted,
              dismissed: decision.dismissed,
              runs: decision.runs,
            })}
      </span>
      {adoptable !== null && (
        <InlineAction onClick={() => onAdoptIdeal(adoptable)}>
          {t("knowledge.playbooks.adoptAsIdeal")}
        </InlineAction>
      )}
    </div>
  );
};

// ── Reference standard: the passages a position was derived from ──
// Read-only: the passages are pinned quotes of a document someone already
// negotiated, not rows to edit. Turning them into an authored ladder is an
// explicit conversion, which seeds the acceptable tier's ideal language.

const ReferenceStandardSection = ({
  passages,
  referenceNames,
  texts,
  onConvertToRules,
}: {
  passages: readonly ReferencePassage[];
  referenceNames: ReferenceNameLookup | undefined;
  texts: ReferencePassageTexts;
  onConvertToRules: () => void;
}) => {
  const t = useTranslations();
  return (
    <section className="border-border rounded-lg border">
      <div className="flex items-center gap-2 px-3 py-2">
        <span className={REVIEW_SECTION_LABEL_CLASS}>
          {t("knowledge.playbooks.referenceStandard")}
        </span>
        <div className="ms-auto">
          <InlineAction onClick={onConvertToRules}>
            {t("knowledge.playbooks.convertToRules")}
          </InlineAction>
        </div>
      </div>
      <div className="px-3 pb-3">
        <ReferencePassageList
          passages={passages}
          referenceNames={referenceNames}
          texts={texts}
        />
      </div>
    </section>
  );
};

// ── Tier ladder ───────────────────────────────────────

const TierLadder = ({
  canReorder,
  organizationId,
  tiers,
  clauseInvalid,
  onChange,
}: {
  canReorder: boolean;
  organizationId: string;
  tiers: PositionTiers;
  clauseInvalid: boolean;
  onChange: (tiers: PositionTiers) => void;
}) => {
  const t = useTranslations();

  const setAcceptableRules = (rules: TierRule[]) =>
    onChange({ ...tiers, acceptable: { ...tiers.acceptable, rules } });
  const setNotAcceptableRules = (rules: TierRule[]) =>
    onChange({ ...tiers, notAcceptable: { rules } });
  const setEntries = (entries: FallbackEntry[]) =>
    onChange({ ...tiers, fallback: { entries } });
  const setIdeal = (ideal: IdealLanguage) =>
    onChange({
      ...tiers,
      acceptable: { ...tiers.acceptable, ideal },
    });

  return (
    <>
      <TierSection
        onAddRule={() =>
          setAcceptableRules([...tiers.acceptable.rules, newTierRule()])
        }
        title={t("knowledge.playbooks.tier.acceptable")}
        trailingAction={
          tiers.acceptable.ideal === undefined ? (
            <InlineAction
              onClick={() => setIdeal({ source: "inline", text: "" })}
            >
              + {t("knowledge.playbooks.idealLanguage")}
            </InlineAction>
          ) : null
        }
      >
        {tiers.acceptable.rules.map((rule, ruleIndex) => (
          <RuleRow
            key={rule.id}
            label={t("knowledge.playbooks.ruleNumber", {
              index: String(ruleIndex + 1),
            })}
            onChange={(text) =>
              setAcceptableRules(
                tiers.acceptable.rules.map((r) =>
                  r.id === rule.id ? { ...r, text } : r,
                ),
              )
            }
            onRemove={() =>
              setAcceptableRules(
                tiers.acceptable.rules.filter((r) => r.id !== rule.id),
              )
            }
            placeholder={t("knowledge.playbooks.rulePlaceholder")}
            value={rule.text}
          />
        ))}
        {tiers.acceptable.ideal !== undefined && (
          <IdealEditor
            clauseInvalid={clauseInvalid}
            ideal={tiers.acceptable.ideal}
            onChange={setIdeal}
            onRemove={() =>
              onChange({
                ...tiers,
                acceptable: { rules: tiers.acceptable.rules },
              })
            }
            organizationId={organizationId}
          />
        )}
      </TierSection>

      <TierSection
        onAddRule={() =>
          setEntries([...tiers.fallback.entries, newFallbackEntry()])
        }
        title={t("knowledge.playbooks.tier.fallback")}
      >
        <ReorderList
          disabled={!canReorder}
          disabledReason={t("errors.api.forbidden")}
          itemIds={tiers.fallback.entries.map((entry) => entry.id)}
          moveUpLabel={t("common.moveUp")}
          moveDownLabel={t("common.moveDown")}
          onMove={(from, to) => {
            if (!canReorder) {
              return;
            }
            const next = movePlaybookItem(tiers.fallback.entries, from, to);
            if (next) {
              setEntries(next);
            }
          }}
        >
          {tiers.fallback.entries.map((entry, entryIndex) => (
            <FallbackEntryRow
              entry={entry}
              index={entryIndex}
              key={entry.id}
              onChange={(next) =>
                setEntries(
                  tiers.fallback.entries.map((e) =>
                    e.id === entry.id ? next : e,
                  ),
                )
              }
              onRemove={() =>
                setEntries(
                  tiers.fallback.entries.filter((e) => e.id !== entry.id),
                )
              }
              total={tiers.fallback.entries.length}
            />
          ))}
        </ReorderList>
      </TierSection>

      <TierSection
        onAddRule={() =>
          setNotAcceptableRules([...tiers.notAcceptable.rules, newTierRule()])
        }
        title={t("knowledge.playbooks.tier.notAcceptable")}
      >
        {tiers.notAcceptable.rules.map((rule, ruleIndex) => (
          <RuleRow
            key={rule.id}
            label={t("knowledge.playbooks.ruleNumber", {
              index: String(ruleIndex + 1),
            })}
            onChange={(text) =>
              setNotAcceptableRules(
                tiers.notAcceptable.rules.map((r) =>
                  r.id === rule.id ? { ...r, text } : r,
                ),
              )
            }
            onRemove={() =>
              setNotAcceptableRules(
                tiers.notAcceptable.rules.filter((r) => r.id !== rule.id),
              )
            }
            placeholder={t("knowledge.playbooks.redLinePlaceholder")}
            value={rule.text}
          />
        ))}
      </TierSection>
    </>
  );
};

const CheckMark = () => (
  <svg
    aria-hidden
    className="size-3"
    fill="none"
    stroke="currentColor"
    strokeLinecap="round"
    strokeLinejoin="round"
    strokeWidth="3"
    viewBox="0 0 24 24"
  >
    <path d="M20 6 9 17l-5-5" />
  </svg>
);

// ── Tier section shell ────────────────────────────────

const TierSection = ({
  title,
  onAddRule,
  trailingAction,
  children,
}: {
  title: string;
  onAddRule: () => void;
  trailingAction?: React.ReactNode;
  children: React.ReactNode;
}) => {
  const t = useTranslations();
  return (
    <section className="border-t pt-2">
      <div className="flex flex-wrap items-center gap-2 pb-2">
        <span className="text-sm font-medium">{title}</span>
        <div className="ms-auto flex flex-wrap items-center justify-end gap-1">
          {trailingAction}
          <InlineAction onClick={onAddRule}>
            + {t("knowledge.playbooks.addRule")}
          </InlineAction>
        </div>
      </div>
      <div className="space-y-2">{children}</div>
    </section>
  );
};

// ── Rule row ──────────────────────────────────────────

const WORDING_CLASS =
  "border-input rounded-lg border p-4 text-base leading-relaxed focus-within:ring-2";

// Each caller keys this dialog by the wording being confirmed. A refreshed
// row must not inherit consent to remove its previous contents.
const RemoveWording = ({
  name,
  onRemove,
}: {
  name: string;
  onRemove: () => void;
}) => {
  const t = useTranslations();
  const [open, setOpen] = useState(false);
  return (
    <AlertDialog open={open} onOpenChange={setOpen}>
      <Button
        aria-label={t("common.remove")}
        onClick={() => setOpen(true)}
        size="icon-xs"
        type="button"
        variant="ghost"
      >
        <XIcon />
      </Button>
      <AlertDialogPopup>
        <AlertDialogHeader>
          <AlertDialogTitle>{t("common.remove")}</AlertDialogTitle>
          <AlertDialogDescription>
            {t("common.deleteConfirmDescription", { name })}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <DecisionBar
            footer
            cancel={
              <AlertDialogClose render={<Button variant="outline" />}>
                {t("common.cancel")}
              </AlertDialogClose>
            }
            main={
              <Button variant="destructive" onClick={onRemove}>
                {t("common.remove")}
              </Button>
            }
          />
        </AlertDialogFooter>
      </AlertDialogPopup>
    </AlertDialog>
  );
};

const RuleRow = ({
  label,
  value,
  placeholder,
  onChange,
  onRemove,
}: {
  label: string;
  value: string;
  placeholder: string;
  onChange: (text: string) => void;
  onRemove: () => void;
}) => (
  <div className="flex items-start gap-x-2">
    <span className="text-muted-foreground text-2xs shrink-0 pt-5 tabular-nums">
      {label}
    </span>
    <div className={cn("min-w-0 flex-1", WORDING_CLASS)}>
      <Textarea
        rows={1}
        aria-label={label}
        inline
        onChange={(e) => onChange(e.target.value)}
        placeholder={placeholder}
        value={value}
      />
    </div>
    <RemoveWording key={value} name={label} onRemove={onRemove} />
  </div>
);

// ── Fallback entry row (ranked, reorderable) ──────────

const FallbackEntryRow = ({
  entry,
  index,
  total,
  onChange,
  onRemove,
}: {
  entry: FallbackEntry;
  index: number;
  total: number;
  onChange: (entry: FallbackEntry) => void;
  onRemove: () => void;
}) => {
  const t = useTranslations();
  const format = useFormatter();
  const rowRef = useRef<HTMLDivElement>(null);
  const rank = t("knowledge.playbooks.entryRank", {
    index: format.number(index + 1),
  });
  const name = entry.label?.trim() || entry.text.trim() || rank;
  return (
    <div ref={rowRef} className="flex items-start gap-x-2">
      <div className="flex shrink-0 items-center gap-2 pt-4">
        <ReorderHandle
          itemId={entry.id}
          rowRef={rowRef}
          label={`${name}, ${t("common.moveUp")} / ${t("common.moveDown")}`}
          positionLabel={t("common.dragAndDrop.movedToPosition", {
            itemName: name,
            position: format.number(index + 1),
            total: format.number(total),
          })}
        />
        <span className="text-muted-foreground w-7 shrink-0 text-center text-xs tabular-nums">
          {rank}
        </span>
      </div>
      <div className="min-w-0 flex-1 space-y-1.5">
        <div className={WORDING_CLASS}>
          <Textarea
            rows={1}
            aria-label={t("knowledge.playbooks.entryPlaceholder")}
            inline
            onChange={(e) => onChange({ ...entry, text: e.target.value })}
            placeholder={t("knowledge.playbooks.entryPlaceholder")}
            value={entry.text}
          />
        </div>
        <Input
          aria-label={t("knowledge.playbooks.entryLabelPlaceholder")}
          inline
          className="text-muted-foreground text-xs"
          onChange={(e) => onChange({ ...entry, label: e.target.value })}
          placeholder={t("knowledge.playbooks.entryLabelPlaceholder")}
          value={entry.label ?? ""}
        />
      </div>
      <div className="pt-4">
        <RemoveWording
          key={JSON.stringify([entry.id, entry.label, entry.text, index])}
          name={rank}
          onRemove={onRemove}
        />
      </div>
    </div>
  );
};

// ── Ideal language ────────────────────────────────────

const IdealEditor = ({
  organizationId,
  ideal,
  clauseInvalid,
  onChange,
  onRemove,
}: {
  organizationId: string;
  ideal: IdealLanguage;
  clauseInvalid: boolean;
  onChange: (ideal: IdealLanguage) => void;
  onRemove: () => void;
}) => {
  const t = useTranslations();
  return (
    <div className="space-y-2">
      <div className="flex items-center gap-2">
        <span className="text-muted-foreground text-2xs shrink-0">
          {t("knowledge.playbooks.idealLanguage")}
        </span>
        <Select
          onValueChange={(value) => {
            if (value === "clause" && ideal.source !== "clause") {
              onChange({ source: "clause", clauseId: "" });
            }
            if (value === "inline" && ideal.source !== "inline") {
              onChange({ source: "inline", text: "" });
            }
          }}
          value={ideal.source}
        >
          <SelectTrigger
            aria-label={t("knowledge.playbooks.idealLanguage")}
            className="h-6 w-28 min-w-0 text-xs"
          >
            <SelectValue />
          </SelectTrigger>
          <SelectPopup>
            <SelectItem value="inline">
              {t("knowledge.playbooks.idealInline")}
            </SelectItem>
            <SelectItem value="clause">
              {t("knowledge.playbooks.idealFromClause")}
            </SelectItem>
          </SelectPopup>
        </Select>
        <RemoveWording
          key={JSON.stringify(ideal)}
          name={t("knowledge.playbooks.idealLanguage")}
          onRemove={onRemove}
        />
      </div>
      {ideal.source === "inline" ? (
        <div className={WORDING_CLASS}>
          <Textarea
            aria-label={t("knowledge.playbooks.idealInline")}
            inline
            onChange={(e) =>
              onChange({ source: "inline", text: e.target.value })
            }
            placeholder={t("knowledge.playbooks.idealInlinePlaceholder")}
            value={ideal.text}
          />
        </div>
      ) : (
        <ClausePicker
          clauseId={ideal.clauseId}
          invalid={clauseInvalid}
          onSelect={(clauseId) => onChange({ source: "clause", clauseId })}
          organizationId={organizationId}
        />
      )}
    </div>
  );
};

type ClauseOption = { id: string; title: string };

const ClausePicker = ({
  organizationId,
  clauseId,
  invalid,
  onSelect,
}: {
  organizationId: string;
  clauseId: string;
  invalid: boolean;
  onSelect: (clauseId: string) => void;
}) => {
  const t = useTranslations();
  const [search, setSearch] = useState("");
  const debouncedSetSearch = useDebouncedCallback(
    (value: string) => setSearch(value),
    300,
  );

  const dataQuery = useQuery(clausesOptions(organizationId, { search }));
  const dataView = queryView(dataQuery, {
    isEmpty: (data) => "items" in data && data.items.length === 0,
  });
  const data = dataView.type === "items" ? dataView.items : undefined;
  const items: ClauseOption[] =
    data && "items" in data
      ? data.items.map((clause) => ({ id: clause.id, title: clause.title }))
      : [];

  const detailQuery = useQuery({
    ...clauseDetailOptions(organizationId, clauseId),
    enabled: clauseId !== "",
  });
  const detailView = queryView(detailQuery);
  useQueryViewError(detailView, "ClausePicker:query");

  const resolvedTitle = (() => {
    const detail = detailView.type === "items" ? detailView.items : undefined;
    if (detail && "title" in detail && typeof detail.title === "string") {
      return detail.title;
    }
    return items.find((item) => item.id === clauseId)?.title ?? "";
  })();

  const selected: ClauseOption | null =
    clauseId === "" ? null : { id: clauseId, title: resolvedTitle };

  return (
    <Combobox<ClauseOption>
      autoHighlight
      isItemEqualToValue={(a, b) => a.id === b.id}
      itemToStringLabel={(item) => item.title}
      onInputValueChange={(value) => debouncedSetSearch(value)}
      onValueChange={(item) => onSelect(item?.id ?? "")}
      value={selected}
    >
      <ComboboxInput
        aria-label={t("knowledge.playbooks.clausePlaceholder")}
        aria-invalid={invalid}
        placeholder={t("knowledge.playbooks.clausePlaceholder")}
        startAddon={selected ? <Link2Icon /> : <SearchIcon />}
        triggerLabel={t("common.showOptions")}
      />
      <ComboboxPopup>
        <QueryViewFeedback view={dataView} />
        <ComboboxList>
          {items.map((item) => (
            <ComboboxItem dir="auto" key={item.id} value={item}>
              {item.title}
            </ComboboxItem>
          ))}
        </ComboboxList>
        {(dataView.type === "items" || dataView.type === "empty") && (
          <ComboboxEmpty>
            {t("knowledge.playbooks.clauseSearchEmpty")}
          </ComboboxEmpty>
        )}
      </ComboboxPopup>
    </Combobox>
  );
};

// ── Negotiation: reviewer-facing guidance for a flagged verdict ──
// Collapsible like the Advanced panel below, but its own toggle: this is
// review-time content a reviewer reads (why we want this, what to say,
// when to escalate), not a technical grading setting.

const NEGOTIATION_FIELD_LIMITS = { escalation: 500 } as const;

const updateNegotiation = (
  position: GradedPosition,
  patch: Partial<Negotiation>,
): GradedPosition => ({
  ...position,
  negotiation: { ...position.negotiation, ...patch },
});

const hasNegotiationContent = (negotiation: Negotiation | undefined): boolean =>
  negotiation !== undefined &&
  ((negotiation.rationale?.trim().length ?? 0) > 0 ||
    (negotiation.talkingPoints?.length ?? 0) > 0 ||
    (negotiation.escalation?.trim().length ?? 0) > 0);

const NegotiationSection = ({
  position,
  onChange,
}: {
  position: GradedPosition;
  onChange: (position: Position) => void;
}) => {
  const t = useTranslations();
  const [open, setOpen] = useState(false);
  const rationaleId = useId();
  const escalationId = useId();
  const talkingPointsId = useId();
  const { negotiation } = position;
  const talkingPoints = optionalArray(negotiation?.talkingPoints);

  const setTalkingPoints = (points: string[]) =>
    onChange(updateNegotiation(position, { talkingPoints: points }));

  return (
    <div className="border-border border-t border-dashed pt-3">
      <InlineAction
        className="inline-flex items-center gap-2 px-0"
        aria-expanded={open}
        onClick={() => setOpen((prev) => !prev)}
      >
        <MessageSquareIcon className="size-3" />
        {t("knowledge.playbooks.negotiation.title")}
        {!open && hasNegotiationContent(negotiation) && (
          <span
            aria-hidden="true"
            className="bg-primary size-1.5 rounded-full"
          />
        )}
      </InlineAction>

      {open && (
        <div className="bg-muted-subtle mt-3 space-y-4 rounded-md p-3">
          <div className="grid gap-1.5">
            <Label className="text-xs" htmlFor={rationaleId}>
              {t("knowledge.playbooks.negotiation.rationaleLabel")}
            </Label>
            <Textarea
              className="min-h-[52px] text-sm"
              id={rationaleId}
              onChange={(e) =>
                onChange(
                  updateNegotiation(position, { rationale: e.target.value }),
                )
              }
              placeholder={t(
                "knowledge.playbooks.negotiation.rationalePlaceholder",
              )}
              value={negotiation?.rationale ?? ""}
            />
          </div>

          <div
            aria-labelledby={talkingPointsId}
            className="grid gap-1.5"
            role="group"
          >
            <Label className="text-xs" id={talkingPointsId} render={<span />}>
              {t("knowledge.playbooks.negotiation.talkingPointsLabel")}
            </Label>
            <div className="space-y-1.5">
              {talkingPoints.map((point, index) => (
                // oxlint-disable-next-line react/no-array-index-key -- talkingPoints is a persisted string[] (playbook negotiation data) with no id field and duplicate values allowed; each Input is fully controlled by its string value, so index-keyed reuse never mismatches rendered content.
                <div className="flex items-center gap-2" key={index}>
                  <Input
                    aria-label={t(
                      "knowledge.playbooks.negotiation.talkingPointPlaceholder",
                    )}
                    className="flex-1"
                    onChange={(e) =>
                      setTalkingPoints(
                        talkingPoints.map((existing, i) =>
                          i === index ? e.target.value : existing,
                        ),
                      )
                    }
                    placeholder={t(
                      "knowledge.playbooks.negotiation.talkingPointPlaceholder",
                    )}
                    size="sm"
                    value={point}
                  />
                  <Button
                    aria-label={t("common.remove")}
                    onClick={() =>
                      setTalkingPoints(
                        talkingPoints.filter((_, i) => i !== index),
                      )
                    }
                    size="icon-xs"
                    type="button"
                    variant="ghost"
                  >
                    <XIcon />
                  </Button>
                </div>
              ))}
            </div>
            <Button
              className="w-fit"
              onClick={() => setTalkingPoints([...talkingPoints, ""])}
              size="xs"
              type="button"
              variant="outline"
            >
              <PlusIcon />
              {t("knowledge.playbooks.negotiation.addTalkingPoint")}
            </Button>
          </div>

          <div className="grid gap-1.5">
            <Label className="text-xs" htmlFor={escalationId}>
              {t("knowledge.playbooks.negotiation.escalationLabel")}
            </Label>
            <Input
              id={escalationId}
              maxLength={NEGOTIATION_FIELD_LIMITS.escalation}
              onChange={(e) =>
                onChange(
                  updateNegotiation(position, { escalation: e.target.value }),
                )
              }
              placeholder={t(
                "knowledge.playbooks.negotiation.escalationPlaceholder",
              )}
              size="sm"
              value={negotiation?.escalation ?? ""}
            />
          </div>
        </div>
      )}
    </div>
  );
};

export const PositionSettings = ({
  position,
  onChange,
  onConvertMode,
}: Pick<PositionEditorProps, "position" | "onChange" | "onConvertMode">) => {
  const t = useTranslations();
  const [inspectAuto, setInspectAuto] = useState(false);
  const hasAnswer =
    position.mode === "extract" || position.ask.mode === "manual";
  const [editingGuidance, setEditingGuidance] = useState(false);
  const hasGuidance = Boolean(position.guidance?.trim());
  const showGuidance = hasGuidance || editingGuidance;
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <Menu>
          <MenuTrigger
            render={
              <InlineAction
                className="inline-flex items-center gap-2 px-0"
                type="button"
              />
            }
          >
            <Settings2Icon className="size-3" />
            {t("common.settings")}
          </MenuTrigger>
          <MenuPopup align="start" className="w-72">
            <MenuItem disabled={hasAnswer} onClick={() => setInspectAuto(true)}>
              <div className="flex flex-col">
                <span className="flex items-center gap-2">
                  {t("knowledge.playbooks.customizeAnswer")}
                  {hasAnswer && <CheckMark />}
                </span>
                <span className="text-muted-foreground text-xs">
                  {t("knowledge.playbooks.customizeAnswerHint")}
                </span>
              </div>
            </MenuItem>
            <MenuItem
              disabled={showGuidance}
              onClick={() => setEditingGuidance(true)}
            >
              <div className="flex flex-col">
                <span className="flex items-center gap-2">
                  {t("knowledge.playbooks.guidanceLabel")}
                  {hasGuidance && <CheckMark />}
                </span>
                <span className="text-muted-foreground text-xs text-pretty">
                  {t("knowledge.playbooks.guidancePlaceholder")}
                </span>
              </div>
            </MenuItem>
            {position.mode === "graded" && (
              <MenuItem
                disabled={position.check !== undefined}
                onClick={() =>
                  onChange({
                    ...position,
                    check: { kind: "presence", expectation: "required" },
                  })
                }
              >
                <div className="flex flex-col">
                  <span className="flex items-center gap-2">
                    {position.check
                      ? t("knowledge.playbooks.check")
                      : t("knowledge.playbooks.addCheck")}
                    {position.check !== undefined && <CheckMark />}
                  </span>
                  <span className="text-muted-foreground text-xs text-pretty">
                    {t("knowledge.playbooks.checkHint")}
                  </span>
                </div>
              </MenuItem>
            )}
            <MenuSeparator />
            <MenuItem onClick={onConvertMode}>
              <div className="flex flex-col">
                <span>
                  {position.mode === "graded"
                    ? t("knowledge.playbooks.convertToExtract")
                    : t("knowledge.playbooks.convertToGraded")}
                </span>
                <span className="text-muted-foreground text-xs">
                  {position.mode === "graded"
                    ? t("knowledge.playbooks.addExtractPositionHint")
                    : t("knowledge.playbooks.addGradedPositionHint")}
                </span>
              </div>
            </MenuItem>
          </MenuPopup>
        </Menu>
      </div>
      {position.mode === "graded" && position.check !== undefined && (
        <div className="bg-muted-subtle rounded-md p-3">
          <CheckEditor
            check={position.check}
            position={position}
            onChange={onChange}
          />
        </div>
      )}
      {(hasAnswer || inspectAuto) && (
        <div className="bg-muted-subtle relative rounded-md p-3">
          {position.mode === "extract" ? (
            <AskContentEditor
              content={position.ask.content}
              onChangeContent={(content) =>
                onChange({ ...position, ask: { ...position.ask, content } })
              }
              onChangeQuestion={(question) =>
                onChange({ ...position, ask: { ...position.ask, question } })
              }
              question={position.ask.question}
            />
          ) : (
            <>
              {!hasAnswer && (
                <Button
                  aria-label={t("common.close")}
                  className="absolute end-2 top-2"
                  onClick={() => setInspectAuto(false)}
                  size="icon-xs"
                  type="button"
                  variant="ghost"
                >
                  <XIcon />
                </Button>
              )}
              <ExtractionAdvanced
                position={position}
                onChange={(next) => {
                  setInspectAuto(false);
                  onChange(next);
                }}
              />
            </>
          )}
        </div>
      )}
      {showGuidance && (
        <div className="bg-muted-subtle relative rounded-md p-3 pe-10">
          <GuidanceField
            position={position}
            onChange={(next) => {
              setEditingGuidance(true);
              onChange(next);
            }}
          />
          <Button
            aria-label={
              hasGuidance
                ? t("knowledge.playbooks.removeGuidance")
                : t("common.close")
            }
            className="absolute end-2 top-2"
            onClick={() => {
              setEditingGuidance(false);
              if (hasGuidance) {
                const { guidance: _guidance, ...next } = position;
                onChange(next);
              }
            }}
            size="icon-xs"
            type="button"
            variant="ghost"
          >
            <XIcon />
          </Button>
        </div>
      )}
    </div>
  );
};

const ExtractionAdvanced = ({
  position,
  onChange,
}: {
  position: GradedPosition;
  onChange: (position: Position) => void;
}) => {
  const t = useTranslations();
  const { ask } = position;

  if (ask.mode === "auto") {
    return (
      <div className="space-y-3">
        <p className="text-muted-foreground text-xs text-pretty">
          {t("knowledge.playbooks.derivedAutomatically")}
        </p>
        {ask.derived ? (
          <div className="border-border-subtle rounded-md border p-2.5">
            <DetailsGrid orientation="vertical">
              <DetailsItem
                label={t("knowledge.playbooks.derivedQuestion")}
                span="wide"
              >
                <bdi className="text-pretty">{ask.derived.question}</bdi>
              </DetailsItem>
              <DetailsItem
                label={t("knowledge.playbooks.derivedType")}
                span="wide"
              >
                {t(
                  ASK_CONTENT_LABEL_KEYS[toAskContentType(ask.derived.content)],
                )}
              </DetailsItem>
            </DetailsGrid>
          </div>
        ) : null}
        <Button
          onClick={() =>
            onChange({
              ...position,
              ask: {
                mode: "manual",
                question: ask.derived?.question ?? "",
                content: ask.derived?.content ?? { version: 1, type: "text" },
              },
            })
          }
          size="xs"
          type="button"
          variant="outline"
        >
          {t("knowledge.playbooks.switchToManual")}
        </Button>
      </div>
    );
  }

  return (
    <div className="space-y-3">
      <AskContentEditor
        content={ask.content}
        onChangeContent={(content) =>
          onChange({ ...position, ask: { ...ask, content } })
        }
        onChangeQuestion={(question) =>
          onChange({ ...position, ask: { ...ask, question } })
        }
        question={ask.question}
      />
      <Button
        onClick={() => onChange({ ...position, ask: { mode: "auto" } })}
        size="xs"
        type="button"
        variant="ghost"
      >
        {t("knowledge.playbooks.switchToAuto")}
      </Button>
    </div>
  );
};

const toAskContentType = (content: PositionAskContent): AskContentType => {
  if (content.type === "single-select" || content.type === "multi-select") {
    return "single-select";
  }
  if (content.type === "date") {
    return "date";
  }
  if (content.type === "int") {
    return "int";
  }
  return "text";
};

// ── Deterministic check editor ────────────────────────

const CheckEditor = ({
  check,
  position,
  onChange,
}: {
  check: DeterministicCheck;
  position: GradedPosition;
  onChange: (position: Position) => void;
}) => {
  const t = useTranslations();
  const checkKindId = useId();

  const setCheck = (next: DeterministicCheck | undefined) =>
    onChange(
      next === undefined ? removeCheck(position) : { ...position, check: next },
    );

  return (
    <div className="border-border space-y-2 rounded-md border border-dashed p-2.5">
      <div className="flex items-center gap-2">
        <Label className="text-xs" htmlFor={checkKindId}>
          {t("knowledge.playbooks.check")}
        </Label>
        <Select
          onValueChange={(value) => {
            if (value === "presence") {
              setCheck({ kind: "presence", expectation: "required" });
            }
            if (value === "constraint") {
              setCheck({
                kind: "constraint",
                condition: emptyCondition(),
              });
            }
          }}
          value={check.kind}
        >
          <SelectTrigger id={checkKindId} className="h-7 w-40 text-xs">
            <SelectValue />
          </SelectTrigger>
          <SelectPopup>
            {Object.entries(CHECK_KIND_LABEL_KEYS).map(([kind, labelKey]) => (
              <SelectItem key={kind} value={kind}>
                {t(labelKey)}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
        <Button
          aria-label={t("knowledge.playbooks.removeCheck")}
          className="ms-auto"
          onClick={() => setCheck(undefined)}
          size="icon-xs"
          type="button"
          variant="ghost"
        >
          <XIcon />
        </Button>
      </div>

      {check.kind === "presence" && (
        <Select
          onValueChange={(value) => {
            if (value === "required" || value === "restricted") {
              setCheck({ kind: "presence", expectation: value });
            }
          }}
          value={check.expectation}
        >
          <SelectTrigger
            aria-label={t(CHECK_KIND_LABEL_KEYS.presence)}
            className="h-7 w-40 text-xs"
          >
            <SelectValue />
          </SelectTrigger>
          <SelectPopup>
            {Object.entries(EXPECTATION_LABEL_KEYS).map(
              ([expectation, labelKey]) => (
                <SelectItem key={expectation} value={expectation}>
                  {t(labelKey)}
                </SelectItem>
              ),
            )}
          </SelectPopup>
        </Select>
      )}

      {check.kind === "constraint" && (
        <ConstraintEditor
          condition={check.condition}
          onChange={(condition) => setCheck({ kind: "constraint", condition })}
          position={position}
        />
      )}
    </div>
  );
};

// Rebuild the graded position without its `check`, keeping the union exact.
const removeCheck = (position: GradedPosition): GradedPosition => {
  const { check: _check, ...rest } = position;
  return rest;
};

const ConstraintEditor = ({
  position,
  condition,
  onChange,
}: {
  position: GradedPosition;
  condition: ConditionNode;
  onChange: (condition: ConditionNode) => void;
}) => {
  const t = useTranslations();
  const [draft, setDraft] = useState<ConditionNode | null>(condition);
  const field = checkFieldOption(
    position,
    position.issue.trim() || t("knowledge.playbooks.issueLabel"),
  );

  return (
    <ConditionBuilder
      capabilities={{ fields: [field] }}
      onChange={(next) => {
        setDraft(next);
        onChange(pruneIncomplete(next) ?? emptyCondition());
      }}
      value={draft}
    />
  );
};

// The constrained value is this position's own extracted answer (operand keyed
// by sourceId). Its type comes from a manual ask when authored, else text.
const checkFieldOption = (
  position: GradedPosition,
  label: string,
): FieldOption => {
  const operand = { type: "property" as const, propertyId: position.sourceId };
  // A manual ask carries its content type directly; an auto ask carries it on
  // the derived result once populated. Fall back to null (→ text) otherwise.
  const content =
    position.ask.mode === "manual"
      ? position.ask.content
      : (position.ask.derived?.content ?? null);
  if (
    content &&
    (content.type === "single-select" || content.type === "multi-select")
  ) {
    return {
      operand,
      label,
      valueType: content.type,
      type: content.type,
      options: content.options.map((option) => ({
        value: option.value,
        label: option.value,
        color: option.color,
      })),
    };
  }
  if (content && (content.type === "date" || content.type === "int")) {
    return { operand, label, valueType: content.type, type: content.type };
  }
  return { operand, label, valueType: "text", type: "text" };
};

// ── Shared: ask content editor (question + type + options) ──

const AskContentEditor = ({
  question,
  content,
  onChangeQuestion,
  onChangeContent,
}: {
  question: string;
  content: PositionAskContent;
  onChangeQuestion: (question: string) => void;
  onChangeContent: (content: PositionAskContent) => void;
}) => {
  const t = useTranslations();
  const questionId = useId();
  const contentTypeId = useId();
  return (
    <div className="space-y-3">
      <div className="grid gap-1.5">
        <Label className="text-xs" htmlFor={questionId}>
          {t("knowledge.playbooks.askQuestionLabel")}
        </Label>
        <Textarea
          className="min-h-[52px] text-sm"
          id={questionId}
          onChange={(e) => onChangeQuestion(e.target.value)}
          placeholder={t("knowledge.playbooks.askQuestionPlaceholder")}
          value={question}
        />
      </div>
      <div className="grid gap-1.5">
        <Label className="text-xs" htmlFor={contentTypeId}>
          {t("knowledge.playbooks.askContentLabel")}
        </Label>
        <Select
          onValueChange={(value) => {
            if (value !== null && isAskContentType(value)) {
              onChangeContent(contentForType(value, content));
            }
          }}
          value={toAskContentType(content)}
        >
          <SelectTrigger id={contentTypeId} className="h-8 w-48 text-sm">
            <SelectValue />
          </SelectTrigger>
          <SelectPopup>
            {Object.entries(ASK_CONTENT_LABEL_KEYS).map(([type, labelKey]) => (
              <SelectItem key={type} value={type}>
                {t(labelKey)}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      </div>
      {(content.type === "single-select" ||
        content.type === "multi-select") && (
        <SelectOptionsEditor content={content} onChange={onChangeContent} />
      )}
    </div>
  );
};

// A named option color resolves to its `--option-{name}` token; a custom hex
// value is used verbatim.
const optionSwatch = (color: string): string =>
  color.startsWith("#") ? color : `var(--option-${color})`;

const SelectOptionsEditor = ({
  content,
  onChange,
}: {
  content: SelectAskContent;
  onChange: (content: PositionAskContent) => void;
}) => {
  const t = useTranslations();
  const optionsId = useId();

  const setOptions = (options: SelectAskContent["options"]) =>
    onChange({ ...content, options });

  return (
    <div aria-labelledby={optionsId} className="grid gap-1.5" role="group">
      <Label className="text-xs" id={optionsId} render={<span />}>
        {t("knowledge.playbooks.optionsLabel")}
      </Label>
      <div className="space-y-1.5">
        {content.options.map((option, index) => (
          // oxlint-disable-next-line react/no-array-index-key -- SelectAskContent options have no id and duplicate values are possible (new rows are added blank), but each row is fully controlled by its own value/color so index-keyed reuse never mismatches rendered content.
          <div className="flex items-center gap-2" key={index}>
            <span
              className="size-2.5 shrink-0 rounded-full"
              style={{ backgroundColor: optionSwatch(option.color) }}
            />
            <Input
              aria-label={t("knowledge.playbooks.optionPlaceholder")}
              className="flex-1"
              onChange={(e) =>
                setOptions(
                  content.options.map((o, i) =>
                    i === index ? { ...o, value: e.target.value } : o,
                  ),
                )
              }
              placeholder={t("knowledge.playbooks.optionPlaceholder")}
              size="sm"
              value={option.value}
            />
            <Button
              aria-label={t("common.remove")}
              onClick={() =>
                setOptions(content.options.filter((_, i) => i !== index))
              }
              size="icon-xs"
              type="button"
              variant="ghost"
            >
              <XIcon />
            </Button>
          </div>
        ))}
      </div>
      <Button
        className="w-fit"
        onClick={() =>
          setOptions([
            ...content.options,
            {
              color: paletteColorAt(content.options.length),
              value: "",
            },
          ])
        }
        size="xs"
        type="button"
        variant="outline"
      >
        <PlusIcon />
        {t("knowledge.playbooks.addOption")}
      </Button>
    </div>
  );
};

// ── Shared: guidance + convert-mode ───────────────────

const GuidanceField = ({
  position,
  onChange,
}: {
  position: Position;
  onChange: (position: Position) => void;
}) => {
  const t = useTranslations();
  const guidanceId = useId();

  return (
    <div className="grid gap-1.5">
      <Label className="text-xs" htmlFor={guidanceId}>
        {t("knowledge.playbooks.guidanceLabel")}
      </Label>
      <Textarea
        className="min-h-[44px] text-sm"
        id={guidanceId}
        onChange={(e) => onChange({ ...position, guidance: e.target.value })}
        placeholder={t("knowledge.playbooks.guidancePlaceholder")}
        value={position.guidance ?? ""}
      />
    </div>
  );
};
