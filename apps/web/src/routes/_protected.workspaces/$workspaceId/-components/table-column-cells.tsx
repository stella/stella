import {
  type PropsWithChildren,
  type ReactElement,
  type ReactNode,
  useContext,
  useState,
} from "react";

import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import {
  BanIcon,
  CheckIcon,
  EqualIcon,
  EyeIcon,
  MinusIcon,
  PlusIcon,
  RefreshCwIcon,
  XIcon,
} from "@stll/ui/icons";
import type { LucideIcon } from "@stll/ui/icons";
import { TruncatedText } from "@stll/ui/truncated-text";
import { cn } from "@stll/ui/utils";

import type { ReviewVerdict } from "@/components/ai-suggestions/document-review-queries";
import { useInspectorTabsStore } from "@/components/inspector/inspector-tabs-store";
import Tooltip from "@/components/tooltip";
import { ActiveEditBadge } from "@/components/workspaces/active-edit-badge";
import { AiCell } from "@/components/workspaces/ai-cell";
import { propertyAiCellState } from "@/components/workspaces/ai-cell-state.logic";
import {
  CellMetadataFlags,
  useCellMetadataFlags,
} from "@/components/workspaces/cell-metadata-flags";
import { EditableField } from "@/components/workspaces/editable-field";
import { useRetryCell } from "@/components/workspaces/hooks/use-retry-cell";
import {
  type ColorVariants,
  emptyColor,
  resolveOptionColor,
} from "@/components/workspaces/property-utils";
import { offersCellReview } from "@/components/workspaces/row-actions.logic";
import type { TranslationKey } from "@/i18n/types";
import type { CitedPlace } from "@/lib/citations";
import { answerSourceIn } from "@/lib/citations";
import { detached } from "@/lib/detached";
import type {
  WorkspaceEntity,
  WorkspaceField,
  WorkspaceProperty,
} from "@/lib/types";
import { isPlaybookVerdictProperty } from "@/lib/workspaces/playbook-verdicts";
import {
  selectJustificationByFieldId,
  useWorkspaceStore,
} from "@/lib/workspaces/store";
import { AICellSourceCard } from "@/routes/_protected.workspaces/$workspaceId/-components/ai-cell-source-card";
import { CellOverrideCard } from "@/routes/_protected.workspaces/$workspaceId/-components/cell-override-card";
import {
  type AIExtractionTarget,
  isAIExtractionProperty,
  resolveAiCellTargets,
  type SourceFileTarget,
} from "@/routes/_protected.workspaces/$workspaceId/-components/table-column.logic";
import {
  TableCellEngagement,
  TableCellOpen,
} from "@/routes/_protected.workspaces/$workspaceId/-components/table/table-cell-engagement";

const PropertyCellContent = ({
  entity,
  property,
}: {
  entity: WorkspaceEntity;
  property: WorkspaceProperty;
}) => {
  const field = entity.fields[property.id];
  const fieldContent = field?.content;
  const cellMetadata = entity.cellMetadata[property.id];
  // Review actions and the lock applied after a manual AI edit share one
  // mutation owner, which stays mounted while the user moves between cells.
  const flags = useCellMetadataFlags({
    workspaceId: property.workspaceId,
    entityId: entity.entityId,
    propertyId: property.id,
    metadata: cellMetadata,
  });
  const engaged = useContext(TableCellEngagement);
  const reviewControls =
    engaged || flags.isLocked || flags.activeFlags.length > 0 ? (
      <CellMetadataFlags
        flags={flags}
        metadata={cellMetadata}
        showActions={engaged}
      />
    ) : null;

  const justification = useWorkspaceStore((s) =>
    selectJustificationByFieldId(s.justifications, field?.id),
  );
  const override = cellMetadata?.override;
  const withOverride = (cell: ReactElement): ReactElement =>
    override === undefined || cellMetadata === undefined ? (
      cell
    ) : (
      <CellOverrideCard
        entity={entity}
        metadata={cellMetadata}
        override={override}
        property={property}
      >
        {cell}
      </CellOverrideCard>
    );
  const extractionPreview = useWorkspaceStore((s) =>
    fieldContent?.type === "pending"
      ? s.getExtractionPreview(entity.entityId, property.id)
      : null,
  );

  if (fieldContent?.type === "pending") {
    return (
      <EditableField
        content={fieldContent}
        displayVariant="table"
        entityId={entity.entityId}
        entityKind={entity.kind}
        fieldId={field?.id}
        pendingPreview={extractionPreview}
        property={property}
        propertyId={property.id}
        readonly
        workspaceId={property.workspaceId}
      />
    );
  }

  if (property.content.type === "file" || fieldContent?.type === "file") {
    return (
      <span className="flex min-w-0 items-center gap-1.5">
        {offersCellReview("file") && reviewControls}
        <EditableField
          content={fieldContent}
          displayVariant="table"
          entityId={entity.entityId}
          entityKind={entity.kind}
          fieldId={field?.id}
          property={property}
          propertyId={property.id}
          readonly
          workspaceId={property.workspaceId}
        />
        {entity.activeEditBy && (
          <ActiveEditBadge
            className="shrink-0"
            image={entity.activeEditBy.image}
            name={entity.activeEditBy.name}
          />
        )}
      </span>
    );
  }

  if (property.tool.type === "manual-input") {
    return (
      <>
        {reviewControls}
        <EditableField
          content={fieldContent}
          entityId={entity.entityId}
          entityKind={entity.kind}
          fieldId={field?.id}
          displayVariant="table"
          property={property}
          propertyId={property.id}
          showDateIcon={false}
          workspaceId={property.workspaceId}
        />
      </>
    );
  }

  // Playbook verdict: a system-computed single-select tier (compliant /
  // fallback / deviation / missing). Read-only — render the colored chip via
  // EditableField display mode, and surface the grading rationale through the
  // provenance card when a justification exists.
  if (isPlaybookVerdictProperty(property)) {
    const verdictValue = (
      <EditableField
        content={fieldContent}
        displayVariant="table"
        entityId={entity.entityId}
        entityKind={entity.kind}
        fieldId={field?.id}
        property={property}
        propertyId={property.id}
        readonly
        workspaceId={property.workspaceId}
      />
    );

    // The flag buttons sit beside the provenance card, never inside it: the
    // card's trigger is itself a button.
    return (
      <span className="flex min-w-0 items-center gap-1.5">
        {reviewControls}
        {justification ? (
          <AICellSourceCard
            cellMetadata={cellMetadata}
            entity={entity}
            justification={justification}
          >
            {verdictValue}
          </AICellSourceCard>
        ) : (
          verdictValue
        )}
      </span>
    );
  }

  // AI-model property: click opens peek PDF with justification
  if (isAIExtractionProperty(property) && field !== undefined) {
    const targets = resolveAiCellTargets({
      entity,
      extractionField: field,
      extractionProperty: property,
      justificationFileFieldId: justification?.fileFieldIds.at(0),
    });

    if (targets) {
      const cell = (
        <WithOpenEntityButton
          extraction={targets.extraction}
          retryBlockerKey={cellRetryBlockerKey({
            readOnly: entity.readOnly,
            locked: cellMetadata?.locked === true,
          })}
          sourceFile={targets.sourceFile}
        >
          {reviewControls}
          <EditableField
            content={fieldContent}
            displayVariant="table"
            entityId={entity.entityId}
            entityKind={entity.kind}
            fieldId={field.id}
            onManualSave={() => flags.setLocked(true)}
            property={property}
            propertyId={property.id}
            showDateIcon={false}
            workspaceId={property.workspaceId}
          />
        </WithOpenEntityButton>
      );

      // Figures line up whether or not their row names a page.
      const numeric =
        property.content.type === "int" || property.content.type === "money";
      const emptyPage = numeric ? (
        <span aria-hidden="true" className="w-9 shrink-0" />
      ) : null;
      if (!justification) {
        return (
          <>
            {withOverride(cell)}
            {emptyPage}
          </>
        );
      }
      const openSource = () =>
        useInspectorTabsStore.getState().openFile({
          id: targets.sourceFile.fieldId,
          entityId: entity.entityId,
          label: targets.sourceFile.label,
          fileName: targets.sourceFile.fileName,
          mimeType: targets.sourceFile.mimeType,
          pdfFileId: targets.sourceFile.pdfFileId,
          justificationFieldId: field.id,
          propertyId: targets.sourceFile.propertyId,
          workspaceId: property.workspaceId,
        });
      const source = answerSourceIn({
        content: justification.content,
        fileFieldId: targets.sourceFile.fieldId,
      });
      return (
        <>
          <AICellSourceCard
            cellMetadata={cellMetadata}
            entity={entity}
            justification={justification}
            onOpen={openSource}
            triggerClassName="min-w-0 flex-1"
          >
            {cell}
          </AICellSourceCard>
          {source === null ? (
            emptyPage
          ) : (
            <AnswerSourceButton
              numeric={numeric}
              onOpen={openSource}
              source={source}
            />
          )}
        </>
      );
    }
  }

  return withOverride(
    <>
      {reviewControls}
      <EditableField
        content={fieldContent}
        displayVariant="table"
        entityId={entity.entityId}
        entityKind={entity.kind}
        fieldId={field?.id}
        property={property}
        propertyId={property.id}
        showDateIcon={false}
        workspaceId={property.workspaceId}
      />
    </>,
  );
};

export const PropertyCell = ({
  entity,
  property,
}: {
  entity: WorkspaceEntity;
  property: WorkspaceProperty;
}) => {
  const content = entity.fields[property.id]?.content;
  const preview = useWorkspaceStore((s) =>
    content?.type === "pending"
      ? s.getExtractionPreview(entity.entityId, property.id)
      : null,
  );
  if (property.tool.type !== "ai-model") {
    return <PropertyCellContent entity={entity} property={property} />;
  }
  const state = propertyAiCellState(entity.fields[property.id]);
  let failure: ReactNode;
  if (content?.type === "error") {
    failure = <PropertyCellContent entity={entity} property={property} />;
  }
  if (state.type === "done") {
    // No wrapper: scrolling costs by the element, and most cells are answers.
    return <PropertyCellContent entity={entity} property={property} />;
  }
  // The states start on the same line as the values above and below them.
  if (state.type === "failed") {
    return (
      <span className="min-w-0 flex-1 px-2">
        <CellRetry entity={entity} property={property}>
          {({ retrying, retry }) => (
            <AiCell
              failure={failure}
              state={retrying ? { type: "queued" } : state}
              {...(retry && { onRetry: retry })}
            />
          )}
        </CellRetry>
      </span>
    );
  }
  return (
    <TruncatedText className="min-w-0 flex-1 px-2">
      <AiCell state={state} preview={preview} failure={failure} />
    </TruncatedText>
  );
};

type AnswerSourceButtonProps = {
  numeric: boolean;
  onOpen: () => void;
  source: CitedPlace;
};

/**
 * Where an answer was read, opening the document there. A Word file has no
 * fixed pages: its answer names the source without one, and opens at the
 * quoted passage.
 */
const AnswerSourceButton = ({
  numeric,
  onOpen,
  source,
}: AnswerSourceButtonProps) => {
  const t = useTranslations();
  return (
    <Button
      aria-label={
        source.kind === "page"
          ? t("common.page", { page: String(source.pageNumber) })
          : t("common.viewSource")
      }
      className={cn(
        "shrink-0 self-center",
        // Text takes the room its own padding leaves before the page.
        numeric ? "min-w-9" : "-ms-1.5",
      )}
      data-cited-page=""
      onClick={onOpen}
      variant="plain"
    >
      <span className="text-muted-foreground hover:text-foreground text-2xs block w-full text-end tabular-nums hover:underline">
        {source.kind === "page" ? (
          <>p.&nbsp;{source.pageNumber}</>
        ) : (
          t("common.source")
        )}
      </span>
    </Button>
  );
};

type CellRetryProps = {
  children: (cell: {
    retrying: boolean;
    /** Null while the cell is locked or read-only. */
    retry: (() => void) | null;
  }) => ReactNode;
  entity: WorkspaceEntity;
  property: WorkspaceProperty;
};

/** Mounted for a failed cell only, so no other cell pays for its hooks. */
const CellRetry = ({ children, entity, property }: CellRetryProps) => {
  const retryCell = useRetryCell(property.workspaceId);
  const [retrying, setRetrying] = useState(false);
  const closed =
    entity.readOnly || entity.cellMetadata[property.id]?.locked === true;
  const retry = () => {
    setRetrying(true);
    detached(
      retryCell({
        entityId: entity.entityId,
        propertyId: property.id,
      }).finally(() => setRetrying(false)),
      "table-column-cells.retry-failed-cell",
    );
  };
  return <>{children({ retrying, retry: closed ? null : retry })}</>;
};

// Verdict tiers map to their localized label so the chip reads "Compliant"
// rather than the raw single-select id "compliant". Chip colors come from the
// verdict property's own single-select options (the same semantic tokens the
// standalone column used), so no color literals are needed here.
const VERDICT_TIER_LABEL_KEYS = {
  compliant: "knowledge.playbooks.verdict.compliant",
  fallback: "knowledge.playbooks.verdict.fallback",
  deviation: "knowledge.playbooks.verdict.deviation",
  missing: "knowledge.playbooks.verdict.missing",
  additional: "knowledge.playbooks.verdict.additional",
  "not-applicable": "knowledge.playbooks.verdict.notApplicable",
} as const satisfies Record<ReviewVerdict, TranslationKey>;

// Each tier also carries a distinct glyph so the badge encodes the verdict by
// shape as well as color (colorblind-safe): check = on standard, equals = an
// accepted alternative, cross = a deviation, dash = nothing extracted, plus =
// beyond the standard, ban = does not pertain to this document.
const VERDICT_TIER_ICONS = {
  compliant: CheckIcon,
  fallback: EqualIcon,
  deviation: XIcon,
  missing: MinusIcon,
  additional: PlusIcon,
  "not-applicable": BanIcon,
} as const satisfies Record<ReviewVerdict, LucideIcon>;

// Narrows an arbitrary tier id to a known tier without widening to the full
// TranslationKey union, so `t()` resolves the placeholder-free overload.
const isVerdictTier = (
  tier: string,
): tier is keyof typeof VERDICT_TIER_LABEL_KEYS =>
  tier in VERDICT_TIER_LABEL_KEYS;

type VerdictBadgeProps = {
  entity: WorkspaceEntity;
  verdictProperty: WorkspaceProperty;
  // The paired value cell is rerunning: show a spinner instead of the stale
  // verdict tier until the new grade lands.
  loading?: boolean;
};

/**
 * Compact compliance indicator: a small colored badge carrying the tier's glyph,
 * so the verdict reads by both color and shape. Color comes from the verdict
 * property's single-select options (the same semantic tokens the standalone
 * column used). The tier label and grading rationale stay one hover away — via
 * the shared provenance card when a justification exists, or a plain tooltip
 * otherwise — so dropping the always-on text label loses nothing.
 */
export const VerdictBadge = ({
  entity,
  verdictProperty,
  // Defaulted in the body, not the pattern: the React Compiler bails out
  // ("Todo": AssignmentPattern) on defaults inside destructured params.
  loading: loadingProp,
}: VerdictBadgeProps) => {
  const loading = loadingProp ?? false;
  const t = useTranslations();
  const field = entity.fields[verdictProperty.id];
  const cellMetadata = entity.cellMetadata[verdictProperty.id];
  const justification = useWorkspaceStore((s) =>
    selectJustificationByFieldId(s.justifications, field?.id),
  );

  // The cell already spins in its top-right corner while the value recomputes,
  // and the badge sits in the same cell: a second spinner beside the first
  // reads as two things loading. Withhold the badge rather than duplicating the
  // signal — showing the stale tier while its value is being regraded would be
  // worse than showing nothing.
  if (loading) {
    return null;
  }

  const tier = verdictTier(field);
  if (!tier) {
    return null;
  }

  const label = isVerdictTier(tier) ? t(VERDICT_TIER_LABEL_KEYS[tier]) : tier;
  const Icon = isVerdictTier(tier) ? VERDICT_TIER_ICONS[tier] : null;
  const color = resolveVerdictColor(verdictProperty, tier);

  // Compact: the badge leads the cell in flow (centered). Expanded: it leaves
  // flow and pins to the bottom-left, on the same baseline as the Preview/Retry
  // actions (which are absolute bottom-1.5), so the whole action row lines up.
  const triggerAlignmentClass =
    "flex shrink-0 items-center self-center group-data-[expanded-cell]/cell-content:absolute group-data-[expanded-cell]/cell-content:bottom-1.5 group-data-[expanded-cell]/cell-content:start-2 group-data-[expanded-cell]/cell-content:max-w-[calc(100%-4.5rem)]";

  const badge = (
    <span aria-label={label} className="flex items-center" role="img">
      {/* Compact table cell: a colored circle carrying just the tier glyph. */}
      <span
        className="flex size-4 items-center justify-center rounded-full group-data-[expanded-cell]/cell-content:hidden"
        style={{ backgroundColor: color.background, color: color.foreground }}
      >
        {Icon !== null && <Icon aria-hidden="true" className="size-2.5" />}
      </span>
      {/* Expanded cell: an icon + label pill beside the compact Preview/Retry
          actions, keeping the tier color on the glyph. */}
      <span className="text-foreground-ghost hover:text-foreground hidden h-6 min-w-0 items-center gap-1 px-1.5 text-xs opacity-70 group-data-[expanded-cell]/cell-content:flex hover:opacity-100">
        {Icon !== null && (
          <Icon
            aria-hidden="true"
            className="size-3.5"
            style={{ color: color.foreground }}
          />
        )}
        <TruncatedText>{label}</TruncatedText>
      </span>
    </span>
  );

  if (!justification) {
    return (
      <Tooltip
        content={label}
        render={<span className={triggerAlignmentClass}>{badge}</span>}
      />
    );
  }

  return (
    <AICellSourceCard
      cellMetadata={cellMetadata}
      clampStatements={false}
      entity={entity}
      justification={justification}
      title={label}
      triggerClassName={triggerAlignmentClass}
    >
      {badge}
    </AICellSourceCard>
  );
};

// Reads the verdict tier id from its field. We index by `"value" in content`
// rather than `content.type === "single-select"` on purpose: the dot is a status
// indicator, not field-value display, and a content-type comparison would (a)
// trip no-workspace-field-value-drift, which custom-plugin rules can't suppress
// inline, and (b) imply we're re-rendering the value, which we are not.
const verdictTier = (field: WorkspaceField | undefined): string | null => {
  const content = field?.content;
  if (!content || !("value" in content)) {
    return null;
  }
  const { value } = content;
  if (typeof value !== "string" || value.length === 0) {
    return null;
  }
  return value;
};

const resolveVerdictColor = (
  verdictProperty: WorkspaceProperty,
  tier: string,
): ColorVariants => {
  if (verdictProperty.content.type !== "single-select") {
    return emptyColor;
  }
  const optionColor = verdictProperty.content.options.find(
    (option) => option.value === tier,
  )?.color;
  // `OptionColor` widens to `string` (arbitrary hex); only `undefined` means
  // the tier had no matching option, so check that explicitly.
  return optionColor === undefined
    ? emptyColor
    : resolveOptionColor(optionColor);
};

type CellRetryBlockerOptions = {
  readOnly: boolean;
  locked: boolean;
};

const cellRetryBlockerKey = ({ readOnly, locked }: CellRetryBlockerOptions) => {
  if (readOnly) {
    return "workspaces.properties.retryReadOnlyRecord";
  }
  return locked ? "workspaces.properties.unlockFieldToRetry" : undefined;
};

type WithOpenEntityButtonProps = {
  extraction: AIExtractionTarget;
  retryBlockerKey: ReturnType<typeof cellRetryBlockerKey>;
  sourceFile: SourceFileTarget;
};

/** Shows a peek PDF preview in the inspector with the AI justification visible. */
const WithOpenEntityButton = ({
  extraction,
  retryBlockerKey,
  sourceFile,
  children,
}: PropsWithChildren<WithOpenEntityButtonProps>) => {
  const t = useTranslations();
  const isOpen = useContext(TableCellOpen);
  const workspaceId = extraction.property.workspaceId;
  const openFile = useInspectorTabsStore((s) => s.openFile);
  const isFileAlreadyOpen = useInspectorTabsStore((s) =>
    s.tabs.some((tab) => tab.type === "pdf" && tab.id === sourceFile.fieldId),
  );
  const retryCell = useRetryCell(workspaceId);
  const [isRetrying, setIsRetrying] = useState(false);
  const disabledReasonKey = isRetrying ? "common.retrying" : retryBlockerKey;

  const handleOpenPreview = () => {
    openFile({
      id: sourceFile.fieldId,
      entityId: extraction.entityId,
      label: sourceFile.label,
      fileName: sourceFile.fileName,
      mimeType: sourceFile.mimeType,
      pdfFileId: sourceFile.pdfFileId,
      justificationFieldId: extraction.fieldId,
      propertyId: sourceFile.propertyId,
      workspaceId,
    });
  };

  // If the file is ALREADY open in the inspector and the user clicks
  // anywhere in this cell, push this cell's justification onto the
  // open tab so the source bar + folio highlight come up without
  // making the user hunt for the inline Náhled button. Skipped when
  // the file isn't open — opening unrelated files on every cell click
  // would be far more disruptive than the current "just expand".
  const handleCellClick = (event: React.MouseEvent) => {
    if (!isFileAlreadyOpen) {
      return;
    }
    // Don't fire when the user is clicking an interactive child
    // (editable field input, action button, etc.) — those have
    // their own click semantics that the inspector update would
    // step on. Same predicate the row-expansion handler uses.
    const target = event.target;
    if (
      target instanceof Element &&
      target.closest(
        "button, a, input, textarea, select, [role='button'], [role='checkbox'], [data-row-expansion-ignore], [data-slot='select-trigger']",
      )
    ) {
      return;
    }
    handleOpenPreview();
  };

  const handleRetry = () => {
    if (isRetrying) {
      return;
    }
    setIsRetrying(true);
    // .finally over try/finally: the React Compiler bails out ("Todo") on
    // try syntax inside compiled components; rejection behavior is unchanged.
    detached(
      retryCell({
        entityId: extraction.entityId,
        propertyId: extraction.property.id,
      }).finally(() => setIsRetrying(false)),
      "table-column-cells.retry-cell",
    );
  };

  const inlineActionClass =
    "text-foreground-ghost hover:text-foreground opacity-70 hover:opacity-100";

  return (
    // The wrapper onClick is a click-only enhancement: when the
    // referenced file is already open in the inspector, clicking
    // anywhere in the cell pushes that cell's justification onto
    // the open tab. Keyboard users have a fully equivalent path via
    // the inline Preview button rendered below.
    // oxlint-disable-next-line jsx-a11y/click-events-have-key-events, jsx-a11y/no-static-element-interactions -- see comment above
    <div className="w-full min-w-0 text-start" onClick={handleCellClick}>
      {children}
      {/* Built for the open cell only: every answer would carry them unseen. */}
      {isOpen && (
        <div
          className="absolute end-1.5 bottom-1.5 flex items-center gap-1"
          data-row-expansion-ignore
        >
          <Button
            aria-label={t("common.preview")}
            className={inlineActionClass}
            onClick={(event) => {
              event.stopPropagation();
              handleOpenPreview();
            }}
            size="icon-xs"
            variant="ghost"
          >
            <EyeIcon className="size-3.5" />
          </Button>
          <Button
            aria-label={t("common.retry")}
            className={inlineActionClass}
            disabled={disabledReasonKey !== undefined}
            disabledReason={
              disabledReasonKey === undefined ? undefined : t(disabledReasonKey)
            }
            onClick={(event) => {
              event.stopPropagation();
              handleRetry();
            }}
            size="icon-xs"
            variant="ghost"
          >
            <RefreshCwIcon className="size-3.5" />
          </Button>
        </div>
      )}
    </div>
  );
};
