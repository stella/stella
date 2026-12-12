import { useId, useState } from "react";

import { combine } from "@atlaskit/pragmatic-drag-and-drop/utils/combine";
import { preserveOffsetOnSource } from "@atlaskit/pragmatic-drag-and-drop/utils/preserve-offset-on-source";
import { setCustomNativeDragPreview } from "@atlaskit/pragmatic-drag-and-drop/utils/set-custom-native-drag-preview";
import { useQuery } from "@tanstack/react-query";
import { useRouter } from "@tanstack/react-router";
import { useDebouncedCallback } from "use-debounce";
import { useTranslations } from "use-intl";

import {
  type ConditionNode,
  emptyCondition,
  pruneIncomplete,
} from "@stll/conditions";
import { UserText } from "@stll/ui/bidi-text";
import { Button } from "@stll/ui/button";
import {
  Combobox,
  ComboboxEmpty,
  ComboboxInput,
  ComboboxItem,
  ComboboxList,
  ComboboxPopup,
} from "@stll/ui/combobox";
import { DetailsGrid, DetailsItem } from "@stll/ui/details-grid";
import { DirectionalIcon } from "@stll/ui/directional-icon";
import { useExternalSyncEffect, useLatestCallback } from "@stll/ui/effects";
import {
  ChevronDownIcon,
  ChevronRightIcon,
  ChevronUpIcon,
  DuplicateIcon,
  FlagIcon,
  GripVerticalIcon,
  Link2Icon,
  MessageSquareIcon,
  MoreHorizontalIcon,
  PlusIcon,
  RepeatIcon,
  SearchIcon,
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
import { optionColors } from "@stll/ui/option-color";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "@stll/ui/select";
import { Textarea } from "@stll/ui/textarea";
import { TruncatedText } from "@stll/ui/truncated-text";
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
import { openEntityInInspector } from "@/components/chat/entity-open";
import { ConditionBuilder } from "@/components/conditions/condition-builder";
import type { FieldOption } from "@/components/conditions/condition-builder-logic";
import {
  withDragAnnouncementData,
  withDropAnnouncementData,
} from "@/components/drag-and-drop-live-region.logic";
import { QueryViewFeedback } from "@/components/query-view-feedback";
import { Switch } from "@/components/switch";
import {
  countPositionSources,
  type ResolvedPositionSource,
} from "@/features/knowledge/playbook-editor/playbook-editor.logic";
import type { TranslationKey } from "@/i18n/types";
import { optionalArray } from "@/lib/arrays";
import { detached } from "@/lib/detached";
import {
  draggable,
  dropTargetForElements,
} from "@/lib/drag-and-drop/element-registration";
import {
  type DeterministicCheck,
  type FallbackEntry,
  type GradedPosition,
  type IdealLanguage,
  moveAdjacent,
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
import { getCurrentWorkspaceDocument } from "@/lib/workspaces/use-workspace-view-params";

// Drag payload shared by the position cards; the parent list interprets a drop
// as "move dragged sourceId to target sourceId's index".
const POSITION_DRAG_TYPE = "stella/playbook-position";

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
  /** The position's source documents that this reader can open; the ones
   *  they cannot open are not included. */
  sources: readonly ResolvedPositionSource[];
  onOpenChange: (open: boolean) => void;
  onChange: (position: Position) => void;
  onRemove: () => void;
  onDuplicate: () => void;
  onConvertMode: () => void;
  /** Focus moved from inside the card to somewhere outside it. */
  onFocusLeave: () => void;
  onReorder: (draggedSourceId: string, targetSourceId: string) => void;
  onMoveUp: () => void;
  onMoveDown: () => void;
};

export const PositionEditor = ({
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
  onReorder,
  onMoveUp,
  onMoveDown,
}: PositionEditorProps) => {
  const t = useTranslations();
  const [isDropTarget, setIsDropTarget] = useState(false);
  const [cardRef, setCardRef] = useState<HTMLElement | null>(null);
  const [gripRef, setGripRef] = useState<HTMLButtonElement | null>(null);
  const { sourceId } = position;
  const sourceCount = countPositionSources(position);
  const announcementName =
    position.issue.trim() || t("knowledge.playbooks.untitledPosition");
  const bodyId = useId();
  const handleReorder = useLatestCallback(onReorder);
  useExternalSyncEffect(() => {
    if (!cardRef || !gripRef) {
      return undefined;
    }
    return combine(
      draggable({
        element: cardRef,
        dragHandle: gripRef,
        getInitialData: () =>
          withDragAnnouncementData(
            { type: POSITION_DRAG_TYPE, sourceId },
            announcementName,
          ),
        onGenerateDragPreview: ({ location, nativeSetDragImage }) => {
          setCustomNativeDragPreview({
            nativeSetDragImage,
            // Anchor the ghost to where the grip was actually grabbed (the left
            // corner), instead of re-centering it under the pointer.
            getOffset: preserveOffsetOnSource({
              element: cardRef,
              input: location.current.input,
            }),
            render: ({ container }) => {
              // Preview the whole card at its rendered width, keeping its
              // border/background/shadow frame and full contents.
              const clone = cardRef.cloneNode(true);
              if (!(clone instanceof HTMLElement)) {
                return;
              }
              clone.style.width = `${cardRef.getBoundingClientRect().width}px`;
              container.append(clone);
            },
          });
        },
      }),
      dropTargetForElements({
        element: cardRef,
        canDrop: ({ source }) =>
          source.data["type"] === POSITION_DRAG_TYPE &&
          source.data["sourceId"] !== sourceId,
        getData: () =>
          withDropAnnouncementData(
            {},
            { type: "reorder", name: announcementName },
          ),
        onDragEnter: () => setIsDropTarget(true),
        onDragLeave: () => setIsDropTarget(false),
        onDrop: ({ source }) => {
          setIsDropTarget(false);
          const dragged = source.data["sourceId"];
          if (typeof dragged === "string") {
            handleReorder(dragged, sourceId);
          }
        },
      }),
    );
  }, [announcementName, cardRef, gripRef, sourceId, handleReorder]);

  const handleGripKeyDown = (event: React.KeyboardEvent) => {
    if (event.key === "ArrowUp") {
      event.preventDefault();
      onMoveUp();
    }
    if (event.key === "ArrowDown") {
      event.preventDefault();
      onMoveDown();
    }
  };

  return (
    <li
      className={cn(
        "bg-card overflow-hidden rounded-lg border shadow-xs",
        !position.enabled && "opacity-60",
        isDropTarget && "ring-primary ring-2",
      )}
      data-position-id={sourceId}
      onBlurCapture={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) {
          onFocusLeave();
        }
      }}
      ref={setCardRef}
    >
      <PositionHeader
        // The header is one row at every pane width: the title gives way
        // (ellipsis) before any control wraps, and the rarer controls sit
        // behind the actions menu.
        actions={
          <span className="ms-auto flex shrink-0 items-center gap-1">
            {position.mode === "graded" ? (
              <SeverityChip
                labelClassName="hidden @sm:inline"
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
            {!open && sourceCount > 0 && (
              <span
                className={cn(POSITION_HEADER_META_CLASS, "hidden @xl:inline")}
              >
                {t("knowledge.playbooks.sourceCount", { count: sourceCount })}
              </span>
            )}
            {!position.enabled && (
              <span
                className={cn(POSITION_HEADER_META_CLASS, "hidden @xl:inline")}
              >
                {t("knowledge.playbooks.disabledBadge")}
              </span>
            )}
            <Switch
              aria-label={t("knowledge.playbooks.enablePosition")}
              checked={position.enabled}
              className="shrink-0"
              onCheckedChange={(enabled) => onChange({ ...position, enabled })}
            />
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
              <DirectionalIcon
                className={cn("transition-transform", open && "rotate-90")}
                flip={!open}
                icon={ChevronRightIcon}
              />
            </Button>
          </span>
        }
        className="gap-1.5"
        leading={
          <Button
            aria-label={t("knowledge.playbooks.reorderPosition")}
            className="shrink-0 cursor-grab"
            onKeyDown={handleGripKeyDown}
            ref={setGripRef}
            size="icon-xs"
            type="button"
            variant="ghost"
          >
            <GripVerticalIcon />
          </Button>
        }
        title={
          <Input
            aria-invalid={showErrors && errors.issue !== undefined}
            className="hover:border-input focus-visible:bg-background h-8 w-full border-transparent bg-transparent px-1.5 text-sm font-medium shadow-none"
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
        <div className="space-y-3 px-3 pt-1 pb-3" id={bodyId}>
          {position.mode === "graded" ? (
            <GradedBody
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
            <ExtractBody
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
            totalCount={sourceCount}
          />
        </div>
      )}
      {/* index/total drive keyboard reorder guards below the header */}
      <span className="sr-only">
        {t("knowledge.playbooks.positionOfTotal", {
          index: String(index + 1),
          total: String(total),
        })}
      </span>
    </li>
  );
};

// ── Sources: the documents a position was taken from ──
// Document names are shown here and never written into the position's text.
// The total number of supporting source documents is shown for every reader;
// only sources this reader can open are listed by name and can be opened or
// removed. Sources are added only by the playbook builder.

const PositionSourcesRow = ({
  sources,
  totalCount,
  onRemove,
}: {
  sources: readonly ResolvedPositionSource[];
  totalCount: number;
  onRemove: (source: ResolvedPositionSource) => void;
}) => {
  const t = useTranslations();
  const router = useRouter();
  if (totalCount === 0) {
    return null;
  }
  return (
    <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
      <span className={REVIEW_SECTION_LABEL_CLASS}>
        {t("knowledge.playbooks.sourceCount", { count: totalCount })}
      </span>
      {sources.length > 0 && (
        <ul className="flex min-w-0 flex-wrap items-center gap-1">
          {sources.map((source) => (
            <li
              className="bg-muted/50 flex max-w-full min-w-0 items-center rounded-md ps-2 text-xs"
              key={`${source.workspaceId}:${source.entityId}`}
            >
              <Button
                className="group/plain flex min-w-0 self-stretch"
                onClick={() =>
                  detached(
                    openEntityInInspector({
                      documentOnScreen: getCurrentWorkspaceDocument(
                        router.state.matches,
                      ),
                      entityId: source.entityId,
                      label: source.name,
                      workspaceId: source.workspaceId,
                    }),
                    "position-editor.open-source",
                  )
                }
                variant="plain"
              >
                <span className="group-hover/plain:text-foreground flex min-w-0 items-baseline gap-1.5 py-1">
                  <TruncatedText className="font-medium" render={<UserText />}>
                    {source.name}
                  </TruncatedText>
                  <TruncatedText
                    className="text-muted-foreground"
                    render={<UserText />}
                  >
                    {source.workspaceName}
                  </TruncatedText>
                </span>
              </Button>
              <Button
                aria-label={t("knowledge.playbooks.removeSource", {
                  documentName: source.name,
                })}
                className="shrink-0"
                onClick={() => onRemove(source)}
                size="icon-xs"
                type="button"
                variant="ghost"
              >
                <XIcon />
              </Button>
            </li>
          ))}
        </ul>
      )}
    </div>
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
      <span className={cn(POSITION_HEADER_META_CLASS, "hidden @xl:inline")}>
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
          clauseInvalid={showErrors && errors.clause !== undefined}
          onChange={(tiers) => setStandard({ source: "tiers", tiers })}
          organizationId={organizationId}
          tiers={standard.tiers}
        />
      )}

      <NegotiationSection onChange={onChange} position={position} />

      <GradedFooter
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
  organizationId,
  tiers,
  clauseInvalid,
  onChange,
}: {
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
        icon={<CheckMark />}
        onAddRule={() =>
          setAcceptableRules([...tiers.acceptable.rules, newTierRule()])
        }
        title={t("knowledge.playbooks.tier.acceptable")}
        tone="acceptable"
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
        icon={<RepeatIcon className="size-3" />}
        onAddRule={() =>
          setEntries([...tiers.fallback.entries, newFallbackEntry()])
        }
        title={t("knowledge.playbooks.tier.fallback")}
        tone="fallback"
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
            onMoveDown={() => {
              const next = moveAdjacent(
                tiers.fallback.entries,
                entryIndex,
                "down",
              );
              if (next) {
                setEntries(next);
              }
            }}
            onMoveUp={() => {
              const next = moveAdjacent(
                tiers.fallback.entries,
                entryIndex,
                "up",
              );
              if (next) {
                setEntries(next);
              }
            }}
            onRemove={() =>
              setEntries(
                tiers.fallback.entries.filter((e) => e.id !== entry.id),
              )
            }
            total={tiers.fallback.entries.length}
          />
        ))}
      </TierSection>

      <TierSection
        icon={<FlagIcon className="size-3" />}
        onAddRule={() =>
          setNotAcceptableRules([...tiers.notAcceptable.rules, newTierRule()])
        }
        title={t("knowledge.playbooks.tier.notAcceptable")}
        tone="notAcceptable"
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

type TierTone = "acceptable" | "fallback" | "notAcceptable";

const TIER_TONE_CLASS = {
  acceptable: "border-success/30",
  fallback: "border-warning/30",
  notAcceptable: "border-destructive/30",
} as const satisfies Record<TierTone, string>;

const TIER_HEAD_CLASS = {
  acceptable: "text-success",
  fallback: "text-warning-foreground",
  notAcceptable: "text-destructive",
} as const satisfies Record<TierTone, string>;

const TIER_MARK_CLASS = {
  acceptable: "bg-success/12 text-success",
  fallback: "bg-warning/15 text-warning-foreground",
  notAcceptable: "bg-destructive/12 text-destructive",
} as const satisfies Record<TierTone, string>;

const TierSection = ({
  tone,
  title,
  icon,
  onAddRule,
  trailingAction,
  children,
}: {
  tone: TierTone;
  title: string;
  icon: React.ReactNode;
  onAddRule: () => void;
  trailingAction?: React.ReactNode;
  children: React.ReactNode;
}) => {
  const t = useTranslations();
  return (
    <section className={cn("rounded-lg border", TIER_TONE_CLASS[tone])}>
      <div className="flex flex-wrap items-center gap-2 px-3 py-2">
        <span
          className={cn(
            "flex size-4.5 items-center justify-center rounded-sm",
            TIER_MARK_CLASS[tone],
          )}
        >
          {icon}
        </span>
        <span
          className={cn("text-[13px] font-semibold", TIER_HEAD_CLASS[tone])}
        >
          {title}
        </span>
        <div className="ms-auto flex flex-wrap items-center justify-end gap-1">
          {trailingAction}
          <InlineAction onClick={onAddRule}>
            + {t("knowledge.playbooks.addRule")}
          </InlineAction>
        </div>
      </div>
      <div className="space-y-2 px-3 pb-3">{children}</div>
    </section>
  );
};

// ── Rule row ──────────────────────────────────────────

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
}) => {
  const t = useTranslations();
  return (
    <div className="flex items-start gap-x-2">
      <span className="text-muted-foreground text-3xs shrink-0 pt-2 tracking-wide uppercase tabular-nums">
        {label}
      </span>
      <Input
        aria-label={label}
        className="h-8 min-w-0 flex-1 text-sm"
        onChange={(e) => onChange(e.target.value)}
        placeholder={placeholder}
        value={value}
      />
      <Button
        aria-label={t("common.remove")}
        className="shrink-0"
        onClick={onRemove}
        size="icon-xs"
        type="button"
        variant="ghost"
      >
        <XIcon />
      </Button>
    </div>
  );
};

// ── Fallback entry row (ranked, reorderable) ──────────

const FallbackEntryRow = ({
  entry,
  index,
  total,
  onChange,
  onRemove,
  onMoveUp,
  onMoveDown,
}: {
  entry: FallbackEntry;
  index: number;
  total: number;
  onChange: (entry: FallbackEntry) => void;
  onRemove: () => void;
  onMoveUp: () => void;
  onMoveDown: () => void;
}) => {
  const t = useTranslations();
  return (
    <div className="flex items-start gap-x-2">
      <span className="text-muted-foreground text-3xs min-w-4 shrink-0 pt-2.5 tracking-wide uppercase tabular-nums">
        {t("knowledge.playbooks.entryRank", { index: String(index + 1) })}
      </span>
      <div className="min-w-0 flex-1 space-y-1.5">
        <Input
          className="h-8 text-sm"
          onChange={(e) => onChange({ ...entry, text: e.target.value })}
          placeholder={t("knowledge.playbooks.entryPlaceholder")}
          value={entry.text}
        />
        <Input
          className="h-7 text-xs"
          onChange={(e) => onChange({ ...entry, label: e.target.value })}
          placeholder={t("knowledge.playbooks.entryLabelPlaceholder")}
          value={entry.label ?? ""}
        />
      </div>
      {total > 1 && (
        <div className="-me-1 flex shrink-0 flex-col">
          <Button
            aria-label={t("common.moveUp")}
            disabled={index === 0}
            disabledReason={t("common.alreadyFirst")}
            onClick={onMoveUp}
            size="icon-xs"
            type="button"
            variant="ghost"
          >
            <ChevronUpIcon />
          </Button>
          <Button
            aria-label={t("common.moveDown")}
            disabled={index === total - 1}
            disabledReason={t("common.alreadyLast")}
            onClick={onMoveDown}
            size="icon-xs"
            type="button"
            variant="ghost"
          >
            <ChevronDownIcon />
          </Button>
        </div>
      )}
      <Button
        aria-label={t("common.remove")}
        className="shrink-0"
        onClick={onRemove}
        size="icon-xs"
        type="button"
        variant="ghost"
      >
        <XIcon />
      </Button>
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
    <div className="border-border space-y-2 border-s-2 ps-3">
      <div className="flex items-center gap-2">
        <span className="text-muted-foreground text-3xs shrink-0 tracking-wide uppercase">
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
          <SelectTrigger className="h-6 w-28 min-w-0 text-xs">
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
        <Button
          aria-label={t("knowledge.playbooks.removeIdeal")}
          className="ms-auto"
          onClick={onRemove}
          size="icon-xs"
          type="button"
          variant="ghost"
        >
          <XIcon />
        </Button>
      </div>
      {ideal.source === "inline" ? (
        <Textarea
          className="min-h-[52px] text-sm"
          onChange={(e) => onChange({ source: "inline", text: e.target.value })}
          placeholder={t("knowledge.playbooks.idealInlinePlaceholder")}
          value={ideal.text}
        />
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
  const { negotiation } = position;
  const talkingPoints = optionalArray(negotiation?.talkingPoints);

  const setTalkingPoints = (points: string[]) =>
    onChange(updateNegotiation(position, { talkingPoints: points }));

  return (
    <div className="border-border/70 border-t border-dashed pt-3">
      <InlineAction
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
        <div className="bg-muted/50 mt-3 space-y-4 rounded-md p-3">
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

          <div className="grid gap-1.5">
            <Label className="text-xs">
              {t("knowledge.playbooks.negotiation.talkingPointsLabel")}
            </Label>
            <div className="space-y-1.5">
              {talkingPoints.map((point, index) => (
                // oxlint-disable-next-line react/no-array-index-key -- talkingPoints is a persisted string[] (playbook negotiation data) with no id field and duplicate values allowed; each Input is fully controlled by its string value, so index-keyed reuse never mismatches rendered content.
                <div className="flex items-center gap-2" key={index}>
                  <Input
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

// ── Graded footer: optional setup changes ─────────────

const POSITION_SETTINGS_VIEW = {
  check: "check",
  extraction: "extraction",
  guidance: "guidance",
} as const;

type PositionSettingsView =
  (typeof POSITION_SETTINGS_VIEW)[keyof typeof POSITION_SETTINGS_VIEW];
type GradedSettingsView = PositionSettingsView | null;
type ExtractSettingsView = Exclude<
  PositionSettingsView,
  typeof POSITION_SETTINGS_VIEW.check
> | null;

const initialGradedSettingsView = (
  position: GradedPosition,
): GradedSettingsView => {
  if (position.check !== undefined) {
    return POSITION_SETTINGS_VIEW.check;
  }
  if ((position.guidance?.trim() ?? "") !== "") {
    return POSITION_SETTINGS_VIEW.guidance;
  }
  if (position.ask.mode === "manual") {
    return POSITION_SETTINGS_VIEW.extraction;
  }
  return null;
};

const GradedFooter = ({
  position,
  onChange,
  onConvertMode,
}: {
  position: GradedPosition;
  onChange: (position: Position) => void;
  onConvertMode: () => void;
}) => {
  const t = useTranslations();
  const [settingsView, setSettingsView] = useState<GradedSettingsView>(() =>
    initialGradedSettingsView(position),
  );

  const openExactRule = () => {
    if (position.check === undefined) {
      onChange({
        ...position,
        check: { kind: "presence", expectation: "required" },
      });
    }
    setSettingsView(POSITION_SETTINGS_VIEW.check);
  };

  return (
    <div className="border-border/70 border-t border-dashed pt-3">
      <Menu>
        <MenuTrigger
          render={<Button size="xs" type="button" variant="ghost" />}
        >
          {t("common.settings")}
        </MenuTrigger>
        <MenuPopup align="start" className="w-72">
          <MenuItem
            onClick={() => setSettingsView(POSITION_SETTINGS_VIEW.extraction)}
          >
            <div className="flex flex-col">
              <span>{t("knowledge.playbooks.customizeAnswer")}</span>
              <span className="text-muted-foreground text-xs">
                {t("knowledge.playbooks.customizeAnswerHint")}
              </span>
            </div>
          </MenuItem>
          <MenuItem
            onClick={() => setSettingsView(POSITION_SETTINGS_VIEW.guidance)}
          >
            <div className="flex flex-col">
              <span>{t("knowledge.playbooks.guidanceLabel")}</span>
              <span className="text-muted-foreground text-xs text-pretty">
                {t("knowledge.playbooks.guidancePlaceholder")}
              </span>
            </div>
          </MenuItem>
          <MenuItem onClick={openExactRule}>
            <div className="flex flex-col">
              <span>{t("knowledge.playbooks.check")}</span>
              <span className="text-muted-foreground text-xs text-pretty">
                {t("knowledge.playbooks.checkHint")}
              </span>
            </div>
          </MenuItem>
          <MenuSeparator />
          <MenuItem onClick={onConvertMode}>
            <div className="flex flex-col">
              <span>{t("knowledge.playbooks.convertToExtract")}</span>
              <span className="text-muted-foreground text-xs">
                {t("knowledge.playbooks.addExtractPositionHint")}
              </span>
            </div>
          </MenuItem>
        </MenuPopup>
      </Menu>

      {settingsView !== null && (
        <div className="bg-muted/50 relative mt-3 rounded-md p-3 pe-10">
          <Button
            aria-label={t("common.close")}
            className="absolute end-2 top-2"
            onClick={() => setSettingsView(null)}
            size="icon-xs"
            type="button"
            variant="ghost"
          >
            <XIcon />
          </Button>
          {settingsView === POSITION_SETTINGS_VIEW.extraction && (
            <ExtractionAdvanced onChange={onChange} position={position} />
          )}
          {settingsView === POSITION_SETTINGS_VIEW.check && (
            <CheckEditor onChange={onChange} position={position} />
          )}
          {settingsView === POSITION_SETTINGS_VIEW.guidance && (
            <GuidanceField onChange={onChange} position={position} />
          )}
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
          <div className="border-border/60 rounded-md border p-2.5">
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
  position,
  onChange,
}: {
  position: GradedPosition;
  onChange: (position: Position) => void;
}) => {
  const t = useTranslations();
  const { check } = position;

  const setCheck = (next: DeterministicCheck | undefined) =>
    onChange(
      next === undefined ? removeCheck(position) : { ...position, check: next },
    );

  if (check === undefined) {
    return (
      <div className="border-border/60 space-y-2 border-t pt-4">
        <div className="space-y-0.5">
          <p className="text-foreground text-xs font-medium">
            {t("knowledge.playbooks.check")}
          </p>
          <p className="text-muted-foreground text-2xs text-pretty">
            {t("knowledge.playbooks.checkHint")}
          </p>
        </div>
        <Button
          onClick={() =>
            setCheck({ kind: "presence", expectation: "required" })
          }
          size="xs"
          type="button"
          variant="outline"
        >
          <PlusIcon />
          {t("knowledge.playbooks.addCheck")}
        </Button>
      </div>
    );
  }

  return (
    <div className="border-border space-y-2 rounded-md border border-dashed p-2.5">
      <div className="flex items-center gap-2">
        <Label className="text-xs">{t("knowledge.playbooks.check")}</Label>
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
          <SelectTrigger className="h-7 w-40 text-xs">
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
          <SelectTrigger className="h-7 w-40 text-xs">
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

// ── Extract body ──────────────────────────────────────

const ExtractBody = ({
  position,
  onChange,
  onConvertMode,
}: {
  position: Extract<Position, { mode: "extract" }>;
  onChange: (position: Position) => void;
  onConvertMode: () => void;
}) => {
  const t = useTranslations();
  const [settingsView, setSettingsView] = useState<ExtractSettingsView>(() =>
    (position.guidance?.trim() ?? "") !== ""
      ? POSITION_SETTINGS_VIEW.guidance
      : null,
  );

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <span className="text-muted-foreground text-xs">
          {t("knowledge.playbooks.extractOnlyDescription")}
        </span>
        <Menu>
          <MenuTrigger
            render={<Button size="xs" type="button" variant="ghost" />}
          >
            {t("common.settings")}
          </MenuTrigger>
          <MenuPopup align="start" className="w-72">
            <MenuItem
              onClick={() => setSettingsView(POSITION_SETTINGS_VIEW.extraction)}
            >
              <div className="flex flex-col">
                <span>{t("knowledge.playbooks.customizeAnswer")}</span>
                <span className="text-muted-foreground text-xs">
                  {t("knowledge.playbooks.customizeAnswerHint")}
                </span>
              </div>
            </MenuItem>
            <MenuItem
              onClick={() => setSettingsView(POSITION_SETTINGS_VIEW.guidance)}
            >
              <div className="flex flex-col">
                <span>{t("knowledge.playbooks.guidanceLabel")}</span>
                <span className="text-muted-foreground text-xs text-pretty">
                  {t("knowledge.playbooks.guidancePlaceholder")}
                </span>
              </div>
            </MenuItem>
            <MenuSeparator />
            <MenuItem onClick={onConvertMode}>
              <div className="flex flex-col">
                <span>{t("knowledge.playbooks.convertToGraded")}</span>
                <span className="text-muted-foreground text-xs">
                  {t("knowledge.playbooks.addGradedPositionHint")}
                </span>
              </div>
            </MenuItem>
          </MenuPopup>
        </Menu>
      </div>

      {settingsView !== null && (
        <div className="bg-muted/50 relative rounded-md p-3 pe-10">
          <Button
            aria-label={t("common.close")}
            className="absolute end-2 top-2"
            onClick={() => setSettingsView(null)}
            size="icon-xs"
            type="button"
            variant="ghost"
          >
            <XIcon />
          </Button>
          {settingsView === POSITION_SETTINGS_VIEW.extraction && (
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
          )}
          {settingsView === POSITION_SETTINGS_VIEW.guidance && (
            <GuidanceField onChange={onChange} position={position} />
          )}
        </div>
      )}
    </div>
  );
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
        <Label className="text-xs">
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
          <SelectTrigger className="h-8 w-48 text-sm">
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

  const setOptions = (options: SelectAskContent["options"]) =>
    onChange({ ...content, options });

  return (
    <div className="grid gap-1.5">
      <Label className="text-xs">{t("knowledge.playbooks.optionsLabel")}</Label>
      <div className="space-y-1.5">
        {content.options.map((option, index) => (
          // oxlint-disable-next-line react/no-array-index-key -- SelectAskContent options have no id and duplicate values are possible (new rows are added blank), but each row is fully controlled by its own value/color so index-keyed reuse never mismatches rendered content.
          <div className="flex items-center gap-2" key={index}>
            <span
              className="size-2.5 shrink-0 rounded-full"
              style={{ backgroundColor: optionSwatch(option.color) }}
            />
            <Input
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
              color:
                optionColors[content.options.length % optionColors.length] ??
                "gray",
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
