import type { ComponentProps, ReactNode } from "react";
import {
  useCallback,
  useOptimistic,
  useRef,
  useState,
  useTransition,
} from "react";

import {
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
  useSuspenseQuery,
} from "@tanstack/react-query";
import { panic } from "better-result";
import { useTranslations } from "use-intl";

import { sanitizeHref } from "@stll/decision-reader/sanitize-href";
import { BidiText } from "@stll/ui/bidi-text";
import { Button } from "@stll/ui/button";
import { useExternalSyncEffect } from "@stll/ui/effects";
import { Heading } from "@stll/ui/heading";
import { CheckIcon, SparklesIcon as Sparkles } from "@stll/ui/icons";
import { Skeleton } from "@stll/ui/skeleton";
import { cn } from "@stll/ui/utils";

import { useCopyControl } from "@/components/copy-control";
import { FramePart } from "@/components/frame-part";
import { DocumentCitations } from "@/components/inspector/document-citations";
import { DocumentPropertiesSection } from "@/components/inspector/document-properties-section";
import { MetadataPanelSkeleton } from "@/components/inspector/file-facets";
import { HiddenTextSection } from "@/components/inspector/hidden-text-section";
import { useInspectorTabsStore } from "@/components/inspector/inspector-tabs-store";
import {
  MetadataBlank,
  MetadataFold,
  MetadataGrid,
  MetadataRow,
  revealFold,
} from "@/components/inspector/metadata-section";
import { UnusualFileProperties } from "@/components/inspector/unusual-file-properties";
import { useUnusualFileProperties } from "@/components/inspector/use-unusual-file-properties";
import { QuerySuspenseBoundary } from "@/components/query-suspense-boundary";
import {
  LoadingAnnouncement,
  SettledQueryViewFeedback,
} from "@/components/query-view-feedback";
import Tooltip from "@/components/tooltip";
import { UserIdentity } from "@/components/user-avatar";
import { CreateProperty } from "@/components/workspaces/create-property";
import { EditableField } from "@/components/workspaces/editable-field";
import { Justification } from "@/components/workspaces/justification";
import { LinksSection } from "@/components/workspaces/tasks/task-links";
import { WorkflowQueryFeedback } from "@/components/workspaces/workflow-query-feedback";
import { TOOLBAR_ROW_HEIGHT } from "@/lib/consts";
import { detached } from "@/lib/detached";
import { queryView } from "@/lib/query-view.logic";
import { formatFullTimestamp, formatRelativeTime } from "@/lib/relative-time";
import type {
  EntityField,
  EntityId,
  EntityKind,
  PropertyId,
  WorkspaceProperty,
} from "@/lib/types";
import { useQueryViewError } from "@/lib/use-query-view";
import {
  isPlaybookVerdictProperty,
  playbookVerdictByAskId,
} from "@/lib/workspaces/playbook-verdicts";
import {
  entitiesKeys,
  entityOptions,
  fetchEntityCitationsPage,
} from "@/lib/workspaces/queries/entities";
import { invalidateEveryEntity } from "@/lib/workspaces/queries/entity-refresh.logic";
import { entityVersionsOptions } from "@/lib/workspaces/queries/entity-versions";
import { propertiesOptions } from "@/lib/workspaces/queries/properties";
import { entityTaskLinksOptions } from "@/lib/workspaces/queries/tasks";
import { useIsWorkflowRunning } from "@/lib/workspaces/queries/workspace";
import {
  selectJustificationByFieldId,
  useWorkspaceStore,
} from "@/lib/workspaces/store";

// Off the startup path: the panel opens with every document, while the
// section is a collapsed list most readers never expand.
const loadSimilarDocuments = async () => {
  const m = await import("@/components/inspector/similar-documents-section");
  return { default: m.SimilarDocumentsSection };
};

type AiFieldClickArgs = {
  fieldId: string;
  propertyId: string;
};

type EntityMetadataPanelProps = {
  workspaceId: string;
  entityId: string;
  currentFilePropertyId?: string | null;
  /** Field id of the file this panel is anchored to. Used to scope
   *  inline justification citations to the visible PDF. */
  fileFieldId?: string | null;
  /** When set, the matching AI field is highlighted as active and
   *  its long-form justification renders inline below the value. */
  activeJustificationFieldId?: string | null;
  /** Called when a user clicks an AI-extracted field. Used by the
   *  parent to drive the PDF justification (bbox highlights). */
  onAiFieldClick?: (args: AiFieldClickArgs) => void;
};

type EntityMetadataContentProps = {
  workspaceId: string;
  entityId: string;
  currentFilePropertyId: string | null;
  fileFieldId: string | null;
  activeJustificationFieldId: string | null;
  onAiFieldClick: ((args: AiFieldClickArgs) => void) | undefined;
  entity: {
    extractionFileFieldId?: string | null;
    currentVersionId?: string | null;
    citations?:
      ComponentProps<typeof DocumentCitations>["citations"] | undefined;
    citationsStatus?:
      ComponentProps<typeof DocumentCitations>["citationsStatus"] | undefined;
    citationsRetry?: ComponentProps<typeof DocumentCitations>["citationsRetry"];
    hasMoreCitations?: boolean | undefined;
    nextCitationsCursor?: string | null | undefined;
    kind: EntityKind;
    entityId: EntityId;
    fields: EntityField[];
  };
};

type FieldInfoRow = {
  id: string;
  propertyId: PropertyId;
  content: EntityField["content"] | undefined;
};

const EMPTY_PROPERTIES: WorkspaceProperty[] = [];

export const EntityMetadataPanel = (props: EntityMetadataPanelProps) => (
  // Self-contained boundary — the inner content suspends on
  // useSuspenseQuery while the entity loads, and we don't want a
  // transient API failure here to blank the whole inspector by
  // bubbling up to a higher error boundary.
  <QuerySuspenseBoundary
    area="entity-metadata-panel"
    errorFallback={MetadataPanelErrorFallback}
    resetKeys={[props.workspaceId, props.entityId]}
    suspenseFallback={<MetadataPanelSkeleton />}
  >
    <EntityMetadataPanelSuspenseInner {...props} />
  </QuerySuspenseBoundary>
);

const EntityMetadataPanelSuspenseInner = ({
  workspaceId,
  entityId,
  currentFilePropertyId = null,
  fileFieldId = null,
  activeJustificationFieldId = null,
  onAiFieldClick,
}: EntityMetadataPanelProps) => {
  const { data: entity } = useSuspenseQuery(
    entityOptions(workspaceId, entityId),
  );

  return (
    <EntityMetadataContent
      activeJustificationFieldId={activeJustificationFieldId}
      currentFilePropertyId={currentFilePropertyId}
      entity={entity}
      entityId={entityId}
      fileFieldId={fileFieldId}
      onAiFieldClick={onAiFieldClick}
      workspaceId={workspaceId}
    />
  );
};

const MetadataPanelErrorFallback = ({ reset }: { reset: () => void }) => {
  const t = useTranslations();
  return (
    <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 px-6 py-8 text-center">
      <span className="text-muted-foreground text-sm">
        {t("common.somethingWentWrong")}
      </span>
      <Button onClick={reset} variant="plain">
        <span className="text-primary text-sm hover:underline">
          {t("common.tryAgain")}
        </span>
      </Button>
    </div>
  );
};

const EntityMetadataContent = ({
  workspaceId,
  currentFilePropertyId,
  fileFieldId,
  activeJustificationFieldId,
  onAiFieldClick,
  entity,
}: EntityMetadataContentProps) => {
  const t = useTranslations();
  const queryClient = useQueryClient();
  const workflowView = useIsWorkflowRunning(workspaceId);
  let knownWorkflowRunning: boolean | null = null;
  switch (workflowView.type) {
    case "pending":
    case "error":
    case "empty":
      break;
    case "items":
      knownWorkflowRunning = workflowView.items;
      break;
    default:
      workflowView satisfies never;
      panic("Unhandled workflow query state");
  }
  // A property save gives the file a fresh field and remounts this panel.
  // Keep the disclosure with its tab, while editor drafts stay field-local.
  const propertiesOpen = useInspectorTabsStore((state) =>
    state.tabs.some(
      (tab) =>
        tab.type === "pdf" && tab.id === fileFieldId && tab.filePropertiesOpen,
    ),
  );
  const filePropertiesOpenState = [
    propertiesOpen,
    (open: boolean) => {
      if (fileFieldId !== null) {
        useInspectorTabsStore
          .getState()
          .setFilePropertiesOpen(fileFieldId, open);
      }
    },
  ] as const;
  const hiddenTextOpenState = useState(false);
  const filePropertiesFold = useRef<HTMLDivElement>(null);
  const hiddenTextFold = useRef<HTMLDivElement>(null);
  const unusual = useUnusualFileProperties({
    entityId: entity.entityId,
    fields: entity.fields,
    fileFieldId,
    workspaceId,
  });
  const sawWorkflowRunning = useRef(false);
  const propertiesQuery = useQuery(propertiesOptions(workspaceId));
  const properties = propertiesQuery.data ?? EMPTY_PROPERTIES;
  // Version metadata renders in shared chrome (sidepeek + fullscreen);
  // use a non-suspending query so a cache miss does not collapse the
  // surrounding layout.
  const versionsDataQuery = useQuery(
    entityVersionsOptions({ workspaceId, entityId: entity.entityId }),
  );
  const versionsDataView = queryView(versionsDataQuery);
  useQueryViewError(versionsDataView, "EntityMetadataContent:query");
  const versionsData =
    versionsDataView.type === "items" ? versionsDataView.items : undefined;
  // `useOptimistic` keeps any newly created property visible until the
  // wrapping transition completes (i.e., until the entity/property
  // queries invalidate and the server-side row shows up). React then
  // resyncs to the passthrough `properties` value.
  const [optimisticProperties, addOptimisticProperty] = useOptimistic(
    properties,
    (current, action: WorkspaceProperty) =>
      current.some((property) => property.id === action.id)
        ? current
        : [...current, action],
  );
  const [, startOptimisticTransition] = useTransition();
  // Track property ids that were just created from this panel and are
  // still awaiting their first `entity.fields` row. `properties` can
  // refetch before extraction adds the field, so we can't derive the
  // pending placeholder from `useOptimistic` alone — once the real
  // property arrives, React resyncs to the passthrough and the
  // optimistic-only set empties. The placeholder must persist until
  // `entity.fields` actually contains the property id.
  const [pendingPlaceholderIds, setPendingPlaceholderIds] = useState<
    readonly PropertyId[]
  >([]);
  const activeJustification = useWorkspaceStore(
    (s) =>
      selectJustificationByFieldId(
        s.justifications,
        activeJustificationFieldId,
      ) ?? null,
  );

  // oxlint-disable-next-line no-manual-memo/no-manual-memo -- react/exhaustive-deps cannot see compiler memoization, and this value is an effect dependency
  const refreshEntityFields = useCallback(async () => {
    await Promise.all([
      // The run fills columns across the matter, not only this entity's.
      invalidateEveryEntity({ queryClient, workspaceId }),
      queryClient.invalidateQueries({
        queryKey: propertiesOptions(workspaceId).queryKey,
      }),
    ]);
  }, [queryClient, workspaceId]);

  useExternalSyncEffect(() => {
    if (knownWorkflowRunning === null) {
      return;
    }
    if (knownWorkflowRunning) {
      sawWorkflowRunning.current = true;
      return;
    }

    if (!sawWorkflowRunning.current) {
      return;
    }

    sawWorkflowRunning.current = false;
    detached(
      refreshEntityFields(),
      "entity-metadata-panel.refresh-entity-fields",
    );
  }, [knownWorkflowRunning, refreshEntityFields]);

  const entityFieldPropertyIds = new Set(
    entity.fields.map((field) => field.propertyId),
  );
  const entityFieldPropertyIdsKey = [...entityFieldPropertyIds]
    .toSorted()
    .join(",");

  // Prune optimistic placeholders whose real fields have now arrived. Adjusting
  // state during render (instead of in an effect) drops the placeholder in the
  // same commit the field lands in and avoids the cascading-render warning.
  const [lastArrivedKey, setLastArrivedKey] = useState(
    entityFieldPropertyIdsKey,
  );
  if (entityFieldPropertyIdsKey !== lastArrivedKey) {
    setLastArrivedKey(entityFieldPropertyIdsKey);
    const arrivedIds = new Set(
      entityFieldPropertyIdsKey.split(",").filter((id) => id.length > 0),
    );
    setPendingPlaceholderIds((prev) =>
      prev.every((id) => !arrivedIds.has(id))
        ? prev
        : prev.filter((id) => !arrivedIds.has(id)),
    );
  }

  if (propertiesQuery.isError) {
    return null;
  }
  if (propertiesQuery.data === undefined) {
    return null;
  }

  const serverPropertyIds = new Set(properties.map((property) => property.id));
  const optimisticOnlyProperties = optimisticProperties.filter(
    (property) => !serverPropertyIds.has(property.id),
  );
  const visibleProperties = [...properties, ...optimisticOnlyProperties];
  const visiblePropertyById = new Map(
    visibleProperties.map((property) => [property.id, property]),
  );
  const optimisticFields = pendingPlaceholderIds.flatMap((propertyId) => {
    if (entityFieldPropertyIds.has(propertyId)) {
      return [];
    }
    const property = visiblePropertyById.get(propertyId);
    if (!property) {
      return [];
    }

    return [
      {
        id: `optimistic:${property.id}`,
        propertyId: property.id,
        content:
          property.tool.type === "ai-model"
            ? ({
                type: "pending",
                version: 1,
              } satisfies EntityField["content"])
            : undefined,
      },
    ];
  }) satisfies FieldInfoRow[];

  const propertyIndex = new Map(visibleProperties.map((p, i) => [p.id, i]));
  const visibleFields: FieldInfoRow[] = [...entity.fields, ...optimisticFields]
    .filter((field) => field.content?.type !== "file")
    .toSorted(
      (a, b) =>
        (propertyIndex.get(a.propertyId) ?? Infinity) -
        (propertyIndex.get(b.propertyId) ?? Infinity),
    );

  const handleExtractionCreated = ({
    property,
  }: {
    property: WorkspaceProperty;
  }) => {
    // The dialog already triggered the workflow itself (entity-scoped
    // when a file source is set, whole-matter otherwise). We dispatch
    // the optimistic property inside a transition and await the
    // invalidations in the same body — React keeps the optimistic
    // property visible until the server queries refresh, then drops it
    // because the passthrough now contains the real row. The pending
    // placeholder field is tracked separately so it persists until
    // `entity.fields` actually contains the new property (extraction
    // can complete after the properties query refetches).
    setPendingPlaceholderIds((prev) =>
      prev.includes(property.id) ? prev : [...prev, property.id],
    );
    startOptimisticTransition(async () => {
      addOptimisticProperty(property);
      await refreshEntityFields();
    });
  };

  const extractionAction = (
    <CreateProperty
      extractionContext={{
        entityId: entity.entityId,
        filePropertyId: currentFilePropertyId,
      }}
      onCreated={handleExtractionCreated}
      triggerVariant="panel"
      workspaceId={workspaceId}
    />
  );

  // Resolve the current version (if loaded) for the stella record section.
  // We never block render on this — the section just shows a muted dash
  // until the versions query resolves.
  const currentVersion =
    versionsData?.versions.find(
      (v) => v.id === versionsData.currentVersionId,
    ) ?? null;
  const versionLabel = currentVersion
    ? t("inspector.metadata.versionCurrent", {
        version: String(currentVersion.versionNumber),
      })
    : null;
  const updatedAtIso = currentVersion?.createdAt ?? null;
  // The frozen reference this version carries. Null until the matter has a
  // reference number, and null for every version stamped before it got one.
  const documentReference = currentVersion?.stamp ?? null;

  // A verdict is one fact with the value it grades, so it is never listed on
  // its own. `playbook-verdicts` owns that rule for every surface; this panel
  // used to rediscover it and got it wrong, rendering each grade as a row
  // stranded from its answer.
  const verdictPropertyByAskId = playbookVerdictByAskId(optimisticProperties);
  const isVerdictField = (field: FieldInfoRow) => {
    const property = visiblePropertyById.get(field.propertyId);
    return property !== undefined && isPlaybookVerdictProperty(property);
  };

  /** The verdict row grading a given ASK property, if this entity has one. */
  const verdictFieldByAskId = new Map<string, FieldInfoRow>();
  for (const field of visibleFields) {
    const property = visiblePropertyById.get(field.propertyId);
    if (property !== undefined && isPlaybookVerdictProperty(property)) {
      verdictFieldByAskId.set(property.tool.askPropertyId, field);
    }
  }

  // The groups answer different questions and must not be mixed: what stella
  // recorded, what the file says about itself, and the matter's own columns.
  // Whether AI or a person filled a column is not a different question — it is
  // an attribute of the row — so both live in one list.
  const columnFields = visibleFields.filter((field) => !isVerdictField(field));

  const renderField = (field: FieldInfoRow) => {
    const property = visiblePropertyById.get(field.propertyId);
    if (!property) {
      return null;
    }
    const isPending = field.content?.type === "pending";
    const isAiField = property.tool.type === "ai-model";
    const canJustify =
      isAiField &&
      onAiFieldClick !== undefined &&
      field.content !== undefined &&
      field.content.type !== "pending" &&
      field.content.type !== "error";
    const isActive = isAiField && field.id === activeJustificationFieldId;
    const handleJustifyClick = canJustify
      ? () =>
          onAiFieldClick({
            fieldId: field.id,
            propertyId: field.propertyId,
          })
      : undefined;
    // The grade belongs beside the value it grades, not in a row of its own:
    // "missing" means nothing without the answer it was reached from.
    const verdictField = verdictFieldByAskId.get(property.id);
    const verdictProperty = verdictPropertyByAskId.get(property.id);
    const fieldBody = (
      <MetadataRow
        label={
          <span className={cn(isPending && "opacity-60")}>
            {property.name}
            {/* Which columns AI filled is a fact about the column, not a
                separate kind of metadata. */}
            {isAiField && (
              <Sparkles
                aria-label={t("inspector.metadata.aiExtractedHeading")}
                className="ms-1 inline size-3 align-[-0.0625rem]"
              />
            )}
          </span>
        }
      >
        {/* Spans: this body can sit inside the justification button. The
            field brings its own padding for its hover box; the negative
            margin keeps its text on the edge every value shares. */}
        <span className="-mx-2 -my-1 block">
          <EditableField
            content={field.content}
            entityKind={entity.kind}
            entityId={entity.entityId}
            property={property}
            propertyId={field.propertyId}
            readonly={isAiField}
            workspaceId={workspaceId}
          />
        </span>
        {verdictField !== undefined && verdictProperty !== undefined && (
          <span className="-mx-2 mt-1 block">
            <EditableField
              content={verdictField.content}
              entityId={entity.entityId}
              entityKind={entity.kind}
              property={verdictProperty}
              propertyId={verdictField.propertyId}
              readonly
              workspaceId={workspaceId}
            />
          </span>
        )}
      </MetadataRow>
    );
    if (handleJustifyClick) {
      return (
        <div
          className={cn(
            "col-span-full grid grid-cols-subgrid rounded-md",
            isActive && "bg-accent",
          )}
          key={field.id + field.propertyId}
        >
          <Button
            aria-pressed={isActive}
            className="col-span-full grid w-full grid-cols-subgrid"
            onClick={handleJustifyClick}
            variant="plain"
          >
            <span
              className={cn(
                "col-span-full grid w-full grid-cols-subgrid rounded-md",
                !isActive && "hover:bg-accent",
              )}
            >
              {fieldBody}
            </span>
          </Button>
          {isActive && activeJustification && fileFieldId !== null && (
            <div className="col-span-full mx-2 mb-2 max-h-48 overflow-y-auto ps-3">
              <div className="text-muted-foreground mb-1 text-xs font-medium">
                {t("workspaces.justification")}
              </div>
              <div className="text-foreground-strong-muted text-xs leading-relaxed wrap-break-word">
                <Justification
                  source={{
                    kind: "field",
                    justification: activeJustification,
                    workspaceId,
                  }}
                />
              </div>
            </div>
          )}
        </div>
      );
    }
    return (
      <div
        className="col-span-full grid grid-cols-subgrid"
        key={field.id + field.propertyId}
      >
        {fieldBody}
      </div>
    );
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {/* The rows below are drawn already: only a failure stands over them. */}
      {workflowView.type !== "pending" && (
        <WorkflowQueryFeedback view={workflowView} />
      )}
      {versionsDataView.type === "pending" && <LoadingAnnouncement />}
      <SettledQueryViewFeedback view={versionsDataView} />
      <div className="min-h-0 flex-1 overflow-y-auto">
        <UnusualFileProperties
          onOpen={({ type }) => {
            const [[, setOpen], fold] =
              type === "hidden-text"
                ? [hiddenTextOpenState, hiddenTextFold]
                : [filePropertiesOpenState, filePropertiesFold];
            detached(
              revealFold(fold.current, () => setOpen(true)),
              "entity-metadata-panel.reveal-fold",
            );
          }}
          unusual={unusual}
        />
        <MetadataGrid>
          <div className="grid grid-cols-subgrid px-2 py-3">
            {/* A person is shown as a person here, the same as everywhere else
              in the app; a bare name in a panel of machine fields read as one
              more string. Version and its timestamp answer the same question
              ("which revision am I looking at, and when"), so they share a
              row instead of being read as two unrelated facts. */}
            <PersonRow
              label={t("inspector.metadata.lastUpdatedBy")}
              isPending={versionsDataView.type === "pending"}
              person={currentVersion?.author ?? null}
            />
            <ReadOnlyRow
              isPending={versionsDataView.type === "pending"}
              label={t("common.version")}
              title={
                updatedAtIso === null
                  ? undefined
                  : formatFullTimestamp(updatedAtIso)
              }
              trailing={
                documentReference === null ? null : (
                  <DocumentReferenceChip reference={documentReference} />
                )
              }
              value={
                versionLabel === null || updatedAtIso === null
                  ? versionLabel
                  : `${versionLabel} · ${formatRelativeTime(updatedAtIso)}`
              }
            />
            {currentVersion?.browserDownload ? (
              <BrowserDownloadRows origin={currentVersion.browserDownload} />
            ) : null}
          </div>

          {/* What the matter records about the document is what people come
            for, so it stands above what the file says about itself. One list:
            the sparkle says which columns AI filled. */}
          {columnFields.length > 0 && (
            <section className="grid grid-cols-subgrid border-t py-3">
              <Heading
                className="col-span-full mx-4 mb-1.5"
                level={3}
                variant="label"
              >
                {t("inspector.metadata.matterColumnsHeading")}
              </Heading>
              <div className="col-span-full grid grid-cols-subgrid px-2">
                {columnFields.map(renderField)}
              </div>
            </section>
          )}
        </MetadataGrid>
        {entity.kind === "document" && (
          <DocumentTaskLinks
            workspaceId={workspaceId}
            entityId={entity.entityId}
          />
        )}
        <DocumentCitationsPanelSection
          entity={entity}
          fileFieldId={fileFieldId}
          workspaceId={workspaceId}
        />
        {fileFieldId !== null && (
          <>
            <FramePart
              load={loadSimilarDocuments}
              place="quiet"
              pending={
                <MetadataFold
                  title={t("inspector.metadata.similarDocuments.heading")}
                >
                  {null}
                </MetadataFold>
              }
              props={{ entityId: entity.entityId, workspaceId }}
            />
            <HiddenTextSection
              entityId={entity.entityId}
              fieldId={fileFieldId}
              foldRef={hiddenTextFold}
              openState={hiddenTextOpenState}
              workspaceId={workspaceId}
            />
            <DocumentPropertiesSection
              fileFieldId={fileFieldId}
              foldRef={filePropertiesFold}
              openState={filePropertiesOpenState}
              unusual={unusual}
              workspaceId={workspaceId}
            />
          </>
        )}
      </div>
      <div
        className={cn(
          "flex shrink-0 items-center border-t",
          TOOLBAR_ROW_HEIGHT,
        )}
      >
        {extractionAction}
      </div>
    </div>
  );
};

const DocumentTaskLinks = ({
  workspaceId,
  entityId,
}: {
  workspaceId: string;
  entityId: string;
}) => {
  const t = useTranslations();
  const links = useInfiniteQuery(entityTaskLinksOptions(workspaceId, entityId));
  const view = queryView(links);
  useQueryViewError(view, "DocumentTaskLinks:links");
  if (view.type !== "items") {
    return null;
  }
  const rows = view.items.pages.flatMap((page) => page.items);
  if (rows.length === 0) {
    return null;
  }
  return (
    <section aria-label={t("tasks.links")}>
      <Heading level={3} variant="label" className="mx-4 my-2">
        {t("tasks.links")}
      </Heading>
      <LinksSection
        workspaceId={workspaceId}
        linkedTo={rows.flatMap(({ targetEntityId, sourceEntity }) =>
          targetEntityId === entityId && sourceEntity ? [{ sourceEntity }] : [],
        )}
        linkedFrom={rows.flatMap(({ sourceEntityId, targetEntity }) =>
          sourceEntityId === entityId && targetEntity ? [{ targetEntity }] : [],
        )}
      />
      {links.hasNextPage && (
        <Button
          variant="ghost"
          size="sm"
          disabled={links.isFetching}
          disabledReason={t("common.loading")}
          loading={links.isFetchingNextPage}
          onClick={() =>
            detached(links.fetchNextPage(), "document-task-links.next-page")
          }
        >
          {t("common.loadMore")}
        </Button>
      )}
    </section>
  );
};

const DocumentCitationsPanelSection = ({
  entity,
  fileFieldId,
  workspaceId,
}: {
  entity: EntityMetadataContentProps["entity"];
  fileFieldId: string | null;
  workspaceId: string;
}) => {
  const queryClient = useQueryClient();
  const retryCitations = useMutation({
    mutationFn: async () => {
      await queryClient.invalidateQueries({
        queryKey: entitiesKeys.detail(workspaceId, entity.entityId),
      });
    },
  });
  if (
    entity.kind !== "document" ||
    (fileFieldId !== null && entity.extractionFileFieldId !== fileFieldId)
  ) {
    return null;
  }
  const loadMoreCitations = async (cursor: string) =>
    await fetchEntityCitationsPage({
      workspaceId,
      entityId: entity.entityId,
      cursor,
    });
  const readAgain = async () => await retryCitations.mutateAsync();
  return (
    <DocumentCitations
      citations={entity.citations}
      citationsRetry={entity.citationsRetry}
      citationsStatus={entity.citationsStatus ?? "not_indexed"}
      hasMore={entity.hasMoreCitations === true}
      key={entity.entityId}
      nextCursor={entity.nextCitationsCursor ?? null}
      onLoadMore={loadMoreCitations}
      onRetry={readAgain}
    />
  );
};

/** A value on its way, on the value's own line. */
const ValuePending = () => <Skeleton className="h-5 w-28" />;

type PersonRowProps = {
  isPending: boolean;
  label: string;
  person: { id: string; name: string; image: string | null } | null;
};

const PersonRow = ({ isPending, label, person }: PersonRowProps) => {
  const blank = isPending ? <ValuePending /> : <MetadataBlank />;
  return (
    <MetadataRow label={label}>
      {person === null ? (
        blank
      ) : (
        <UserIdentity
          avatarClassName="size-5 shrink-0 text-(length:--avatar-initials-xs)"
          className="min-w-0"
          image={person.image}
          name={person.name}
          nameClassName="text-sm"
        />
      )}
    </MetadataRow>
  );
};

type ReadOnlyRowProps = {
  isPending?: boolean;
  label: string;
  value: ReactNode;
  title?: string | undefined;
  /** Rendered beside the value, for chips that belong to the same fact. */
  trailing?: ReactNode;
};

const ReadOnlyRow = ({
  isPending = false,
  label,
  value,
  title,
  trailing,
}: ReadOnlyRowProps) => {
  const content = value ?? (isPending ? <ValuePending /> : <MetadataBlank />);
  return (
    <MetadataRow label={label}>
      <span className="flex flex-wrap items-center gap-1.5">
        {title === undefined ? (
          <span>{content}</span>
        ) : (
          <Tooltip content={title} render={<span>{content}</span>} />
        )}
        {trailing}
      </span>
    </MetadataRow>
  );
};

/**
 * An address a document came from, opened outside stella. Only a web
 * address is a link; anything else is shown as text.
 */
const OriginLink = ({ href }: { href: string }) => {
  const isWebAddress =
    /^https?:\/\//iu.test(href) && sanitizeHref(href) !== undefined;
  return isWebAddress ? (
    <a
      className="break-all underline-offset-2 hover:underline"
      href={sanitizeHref(href)}
      rel="noopener noreferrer"
      target="_blank"
    >
      <BidiText>{href}</BidiText>
    </a>
  ) : (
    <BidiText className="break-all">{href}</BidiText>
  );
};

/**
 * Where a document the member's browser downloaded for a chat came from:
 * the page (a dash when it is not known), the file's own address, and when
 * it arrived.
 */
const BrowserDownloadRows = ({
  origin,
}: {
  origin: { sourceUrl: string; pageUrl: string | null; downloadedAt: string };
}) => {
  const t = useTranslations();
  // Shown by the row's tooltip, as the version row's timestamp is.
  const arrivedAt = formatFullTimestamp(origin.downloadedAt);
  return (
    <>
      <ReadOnlyRow
        label={t("inspector.metadata.browserDownload.page")}
        value={
          origin.pageUrl === null ? null : <OriginLink href={origin.pageUrl} />
        }
      />
      <ReadOnlyRow
        label={t("inspector.metadata.browserDownload.file")}
        value={<OriginLink href={origin.sourceUrl} />}
      />
      <ReadOnlyRow
        label={t("inspector.metadata.browserDownload.downloaded")}
        title={arrivedAt}
        value={formatRelativeTime(origin.downloadedAt)}
      />
    </>
  );
};

const CHIP_SWAP_CLASS =
  "col-start-1 row-start-1 transition-opacity duration-200 ease-out motion-reduce:transition-none";

/**
 * The document reference the current version was stamped with. Monospace
 * because it is quoted verbatim into filings and correspondence, and copyable
 * because that is the only thing anyone does with it.
 */
const DocumentReferenceChip = ({ reference }: { reference: string }) => {
  const t = useTranslations();
  const { copied, copy } = useCopyControl({ payload: reference });
  const label = copied ? t("common.copied") : t("common.copyDocumentReference");

  return (
    <Button
      aria-label={label}
      data-copied={copied ? "" : undefined}
      onClick={() => {
        detached(
          copy(reference),
          "entity-metadata-panel.copy-document-reference",
        );
      }}
      tooltip={label}
      variant="plain"
    >
      {/* The reference and the confirmation share one cell, as in
          CopyButton, so the chip keeps its width while it confirms. The
          button's shared touch reach is the chip's. */}
      <span className="bg-muted-subtle text-foreground-strong-muted hover:bg-muted hover:text-foreground text-2xs relative grid rounded-sm px-1.5 py-0.5 font-mono">
        <span
          aria-hidden={copied}
          className={cn(CHIP_SWAP_CLASS, copied ? "opacity-0" : "opacity-100")}
        >
          <BidiText direction="ltr">{reference}</BidiText>
        </span>
        <span
          aria-hidden={!copied}
          className={cn(
            CHIP_SWAP_CLASS,
            "inline-flex items-center justify-center gap-1 font-sans",
            copied ? "opacity-100" : "opacity-0",
          )}
        >
          <CheckIcon aria-hidden="true" className="size-3" />
          {t("common.copied")}
        </span>
      </span>
      <span aria-live="polite" className="sr-only">
        {copied ? t("common.copied") : ""}
      </span>
    </Button>
  );
};
