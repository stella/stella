import { useMemo, useRef, useState } from "react";
import type { ComponentProps, ReactNode } from "react";

import { extractClosestEdge } from "@atlaskit/pragmatic-drag-and-drop-hitbox/closest-edge/extract-closest-edge";
import type { Edge } from "@atlaskit/pragmatic-drag-and-drop-hitbox/types";
import { monitorForElements } from "@atlaskit/pragmatic-drag-and-drop/adapter/element-adapter";
import { combine } from "@atlaskit/pragmatic-drag-and-drop/utils/combine";
import {
  useInfiniteQuery,
  useQueryClient,
  useSuspenseQuery,
} from "@tanstack/react-query";
import { panic, Result } from "better-result";
import { useTranslations } from "use-intl";

import { isClosedTaskStatus } from "@stll/api-contract/entity-options";
import { useLatestCallback, useMountEffect } from "@stll/ui/effects";
import { KanbanIcon } from "@stll/ui/icons";
import type { KanbanGroup } from "@stll/ui/kanban";
import {
  buildKanbanBoardMatrix,
  getKanbanGroupingPropertyId,
  getKanbanGroups,
  isKanbanGroupingRenderable,
  KANBAN_BOARD_AUTO_SCROLL_SOURCES,
  orderKanbanCellsByColumns,
  registerKanbanBoardAutoScroll,
  resolveKanbanGroupOptions,
} from "@stll/ui/kanban";
import { stellaToast } from "@stll/ui/toast";

import { useInspectorTabsStore } from "@/components/inspector/inspector-tabs-store";
import {
  QueryViewFeedback,
  SettledQueryViewFeedback,
} from "@/components/query-view-feedback";
import { getInternalPropertyId } from "@/components/workspaces/entity-utils";
import { useFormatter } from "@/i18n/formatting-context";
import { useAnalytics } from "@/lib/analytics/provider";
import { api } from "@/lib/api";
import type { PropertyOptionColor } from "@/lib/api-contract";
import { detached } from "@/lib/detached";
import { toAPIError, unwrapApiResponse } from "@/lib/errors/api";
import { ClientOperationError } from "@/lib/errors/client";
import { notifyUserError } from "@/lib/errors/user-toast";
import {
  ATTACHED_TEMPLATE_UPLOAD_PREFLIGHT,
  preflightAttachedTemplateUpload,
} from "@/lib/files/attached-template-upload-preflight";
import {
  exactDuplicateLookup,
  resolveExactDuplicates,
} from "@/lib/files/exact-duplicate-queries";
import { useExactDuplicateUploadStore } from "@/lib/files/exact-duplicate-upload-store";
import { useIdempotentSubmit } from "@/lib/idempotency/use-idempotent-submit";
import { queryView } from "@/lib/query-view.logic";
import { toSafeId } from "@/lib/safe-id";
import type { WorkspaceEntity, WorkspaceView } from "@/lib/types";
import {
  calculationKindsForProperty,
  isCalculableProperty,
  propertyAppliesToKinds,
} from "@/lib/workspaces/calculations";
import { COLUMN_DRAG_TYPE } from "@/lib/workspaces/drag-constants";
// -- Auto-scrolling board container with forgiving column drop --
import {
  usePendingEntityDeletes,
  visibleEntityRows,
} from "@/lib/workspaces/entity-deletion-store";
import {
  updateKanbanPlacementRequest,
  upsertFieldRequest,
  useRenameEntity,
  useUpsertField,
} from "@/lib/workspaces/mutations/entities";
import { useUpdateProperty } from "@/lib/workspaces/mutations/properties";
import {
  invalidateTaskQueries,
  moveTaskAssigneeRequest,
} from "@/lib/workspaces/mutations/tasks";
import {
  uploadFileEntitiesBatched,
  useBatchUploadLabels,
} from "@/lib/workspaces/mutations/use-create-file-entities";
import { useUpdateView } from "@/lib/workspaces/mutations/views";
import {
  isGradableProperty,
  isPlaybookVerdictProperty,
} from "@/lib/workspaces/playbook-verdicts";
import {
  entitiesWindowOptions,
  useKanbanGroupOptions,
  visibleEntityFieldIds,
} from "@/lib/workspaces/queries/entities";
import { invalidateChangedEntities } from "@/lib/workspaces/queries/entity-refresh.logic";
import { propertiesOptions } from "@/lib/workspaces/queries/properties";
import { moveKanbanCards } from "@/routes/_protected.workspaces/$workspaceId/-components/kanban/kanban-card-moves.logic";
import { KanbanColumn } from "@/routes/_protected.workspaces/$workspaceId/-components/kanban/kanban-column";
import type { KanbanCalculations } from "@/routes/_protected.workspaces/$workspaceId/-components/kanban/kanban-column";
import { kanbanNullBucketLabelKey } from "@/routes/_protected.workspaces/$workspaceId/-components/kanban/kanban-null-bucket.logic";
import { useKanbanSelectionOwner } from "@/routes/_protected.workspaces/$workspaceId/-components/kanban/kanban-selection";
import { KanbanSelectionSurface } from "@/routes/_protected.workspaces/$workspaceId/-components/kanban/kanban-selection-surface";
import type { KanbanDraggedCard } from "@/routes/_protected.workspaces/$workspaceId/-components/kanban/kanban-selection.logic";
import { KanbanSubgroupBoard } from "@/routes/_protected.workspaces/$workspaceId/-components/kanban/kanban-subgroup-board";
import {
  buildKanbanAssigneeMatrix,
  canMoveCardToSubgroupLane,
  isKanbanSubgroupProperty,
  resolveAssigneeLaneDropIntent,
  resolveWorkspaceKanbanDynamicSubgroup,
  resolveWorkspaceKanbanGrouping,
  resolveWorkspaceKanbanGroupValue,
  resolveWorkspaceKanbanSubgroup,
  windowIncludesAssignees,
} from "@/routes/_protected.workspaces/$workspaceId/-components/kanban/kanban-view.logic";
import {
  canRenderKanbanBoard,
  KANBAN_BOARD_CLASS,
} from "@/routes/_protected.workspaces/$workspaceId/-components/kanban/kanban-view.pending";
import { useWorkspaceKanbanSchema } from "@/routes/_protected.workspaces/$workspaceId/-components/kanban/use-kanban-schema";
import { ViewSetupPrompt } from "@/routes/_protected.workspaces/$workspaceId/-components/view-setup-prompt";
import { viewEntityKinds } from "@/routes/_protected.workspaces/$workspaceId/-components/view/view-kind-filters";

type KanbanViewProps = {
  view: WorkspaceView;
  workspaceId: string;
};

type SettleCardMovesOptions = {
  cards: readonly KanbanDraggedCard[];
  moveCard: (card: KanbanDraggedCard) => Promise<Result<unknown, unknown>>;
  /** Whether a move writes task state (status, assignees). */
  touchesTasks: boolean;
};

export const KanbanView = ({ view, workspaceId }: KanbanViewProps) => {
  const idempotentSubmit = useIdempotentSubmit();
  const t = useTranslations();
  const format = useFormatter();
  const labels = useBatchUploadLabels();
  const analytics = useAnalytics();
  const askAboutDuplicateFiles = useExactDuplicateUploadStore(
    (store) => store.ask,
  );
  const { data: properties } = useSuspenseQuery(propertiesOptions(workspaceId));
  const upsertField = useUpsertField();
  const renameEntity = useRenameEntity();
  const updateProperty = useUpdateProperty();
  const selection = useKanbanSelectionOwner(view.id);
  const updateView = useUpdateView(workspaceId);
  const queryClient = useQueryClient();
  const [hiddenGroups, setHiddenGroups] = useState(new Set());
  const [localColumnOrder, setLocalColumnOrder] = useState<string[]>([]);
  const [isTaskCreationPending, setIsTaskCreationPending] = useState(false);
  const taskCreationPendingRef = useRef(false);

  const handleCreate = async (
    taskStatus: string | undefined,
  ): Promise<string | null> => {
    if (taskCreationPendingRef.current) {
      return null;
    }
    const inspector = useInspectorTabsStore.getState();
    const pendingTaskId = inspector.openPendingTask({
      workspaceId,
      label: t("tasks.newTask"),
    });
    taskCreationPendingRef.current = true;
    setIsTaskCreationPending(true);
    const body = taskStatus
      ? {
          name: "",
          status: taskStatus,
        }
      : {
          name: "",
        };

    const createResult = await Result.tryPromise(async () =>
      idempotentSubmit.run({
        operation: JSON.stringify([
          'api.tasks({workspaceId:toSafeId<"workspace">(workspaceId)})',
          { workspaceId: toSafeId<"workspace">(workspaceId) },
        ]),
        body,
        send: async (creationPayload, request) =>
          api
            .tasks({ workspaceId: toSafeId<"workspace">(workspaceId) })
            .put(creationPayload, request),
      }),
    );

    taskCreationPendingRef.current = false;
    setIsTaskCreationPending(false);

    if (Result.isError(createResult)) {
      inspector.closeTab(pendingTaskId);
      analytics.captureError(createResult.error, {
        fingerprintKey: "KanbanView.handleCreate:failure",
        scope: {
          type: "handler",
          handlerId: "KanbanView.handleCreate:failure",
        },
      });
      notifyUserError(createResult.error, t("errors.actionFailed"));
      return null;
    }

    const { data: taskData, error: taskError } = createResult.value;

    const entityId = taskData?.entityId;
    if (taskError || !entityId) {
      analytics.captureError(
        taskError
          ? toAPIError(taskError)
          : new ClientOperationError({
              action: "create-task",
              message: "Task creation returned no entity ID",
            }),
        {
          fingerprintKey: "KanbanView.handleCreate:failure-2",
          scope: {
            type: "handler",
            handlerId: "KanbanView.handleCreate:failure-2",
          },
        },
      );
      inspector.closeTab(pendingTaskId);
      notifyUserError(
        taskError ? toAPIError(taskError) : undefined,
        t("errors.actionFailed"),
      );
      return null;
    }

    stellaToast.add({
      title: t("success.taskCreated"),
      type: "success",
    });
    inspector.resolvePendingTask({ pendingTaskId, taskId: entityId });
    return entityId;
  };

  const { hiddenProperties } = view.layout;
  const configuredGroupBy =
    view.layout.type === "kanban" ? (view.layout.groupByPropertyId ?? "") : "";
  const configuredSubgroupBy =
    view.layout.type === "kanban"
      ? (view.layout.subgroupByPropertyId ?? "")
      : "";

  // Reset local column order when the groupBy property changes so stale
  // column positions from the previous grouping don't leak through.
  // A `key` on the parent would remount the whole view and also wipe
  // `hiddenGroups` (which must survive a groupBy change), so this stays a
  // scoped reset. Adjust state during render (the React-sanctioned pattern)
  // instead of a lift-to-key.
  const [prevGroupBy, setPrevGroupBy] = useState(configuredGroupBy);
  if (prevGroupBy !== configuredGroupBy) {
    setPrevGroupBy(configuredGroupBy);
    setLocalColumnOrder([]);
  }

  const schema = useWorkspaceKanbanSchema(properties);
  // oxlint-disable-next-line no-manual-memo/no-manual-memo -- load-bearing, without this memo boundary the React Compiler does not cache this value
  const grouping = useMemo(
    () => resolveWorkspaceKanbanGrouping(configuredGroupBy, schema),
    [configuredGroupBy, schema],
  );
  const groupByPropertyId = getKanbanGroupingPropertyId(grouping);
  // oxlint-disable-next-line no-manual-memo/no-manual-memo -- load-bearing, without this memo boundary the React Compiler does not cache this value
  const subgroupDefinition = useMemo(
    () =>
      resolveWorkspaceKanbanSubgroup(
        configuredSubgroupBy,
        groupByPropertyId,
        schema,
      ),
    [configuredSubgroupBy, groupByPropertyId, schema],
  );
  const subgroupByPropertyId = getKanbanGroupingPropertyId(subgroupDefinition);
  const isStatusGrouping =
    grouping.type === "built-in" &&
    grouping.group.id === getInternalPropertyId("status");
  const isBuiltInGrouping = grouping.type === "built-in";
  const isAssigneeSubgroup =
    subgroupDefinition.type === "built-in" &&
    subgroupDefinition.group.id === getInternalPropertyId("assignee");
  const groupByProperty =
    grouping.type === "property" ? grouping.property : null;
  const subgroupByProperty =
    subgroupDefinition.type === "property" ? subgroupDefinition.property : null;
  // Verdict tiers are system-computed; card moves and uploads into a verdict
  // column must not overwrite the graded value.
  const isReadOnlyVerdictGrouping =
    groupByProperty !== null && isPlaybookVerdictProperty(groupByProperty);

  // Fields to show on each card: all properties minus hidden ones.
  const allPropertyIds = properties.map((p) => p.id);
  const allFieldIds = [
    ...allPropertyIds,
    getInternalPropertyId("status"),
    getInternalPropertyId("priority"),
    getInternalPropertyId("due-date"),
    getInternalPropertyId("created-by"),
    getInternalPropertyId("updated-at"),
    getInternalPropertyId("version"),
  ];
  const cardFields = allFieldIds.filter(
    (id) =>
      id !== groupByPropertyId &&
      id !== subgroupByPropertyId &&
      id !== getInternalPropertyId("kind") &&
      !hiddenProperties.includes(id),
  );

  const fieldIds = visibleEntityFieldIds({
    hiddenProperties,
    properties,
    requiredPropertyIds: [groupByProperty, subgroupByProperty]
      .filter((property) => property !== null)
      .map((property) => property.id),
  });

  const { filters, sorts } = view.layout;
  const hasSupportedSubgroup =
    subgroupDefinition.type === "property"
      ? isKanbanSubgroupProperty(subgroupDefinition.property)
      : subgroupDefinition.type === "built-in" &&
        (isKanbanGroupingRenderable(subgroupDefinition) ||
          subgroupDefinition.group.id === getInternalPropertyId("created-by") ||
          subgroupDefinition.group.id === getInternalPropertyId("assignee"));
  const subgroupQuery = useInfiniteQuery({
    ...entitiesWindowOptions({
      workspaceId,
      filters,
      sorts,
      limit: KANBAN_GROUP_PAGE_SIZE,
      fieldMode: "visible",
      fieldIds,
      // Derived from the raw layout, same as the route loader's preload, so
      // the two agree and a preloaded assignee-subgroup board never
      // discards its preload for lacking this flag.
      includeAssignees: windowIncludesAssignees(view),
    }),
    enabled:
      hasSupportedSubgroup &&
      isKanbanGroupingRenderable(grouping) &&
      subgroupByPropertyId !== null,
  });
  const subgroupView = queryView(subgroupQuery);
  const subgroupQueryData =
    subgroupView.type === "items" ? subgroupView.items : undefined;
  // oxlint-disable-next-line no-manual-memo/no-manual-memo -- inlining this conditional pushes the component past the complexity limit
  const subgroupEntities = useMemo(
    () =>
      subgroupQueryData
        ? subgroupQueryData.pages.flatMap((page) => page.entities)
        : [],
    [subgroupQueryData],
  );
  // oxlint-disable-next-line no-manual-memo/no-manual-memo -- load-bearing, without this memo boundary the React Compiler does not cache this value
  const subgroup = useMemo(
    () =>
      resolveWorkspaceKanbanDynamicSubgroup(
        subgroupDefinition,
        subgroupEntities,
      ),
    [subgroupDefinition, subgroupEntities],
  );
  const uncategorizedLabel = (propertyId: string) =>
    t(kanbanNullBucketLabelKey(propertyId));
  const subgroupMatrix = (() => {
    if (
      !hasSupportedSubgroup ||
      !isKanbanGroupingRenderable(subgroup) ||
      !isKanbanGroupingRenderable(grouping) ||
      subgroupByPropertyId === null
    ) {
      return null;
    }
    if (isAssigneeSubgroup) {
      return buildKanbanAssigneeMatrix({
        group: grouping,
        assigneeSubgroup: subgroup,
        rows: subgroupEntities,
        uncategorizedLabel,
      });
    }
    return buildKanbanBoardMatrix({
      group: grouping,
      subgroup,
      rows: subgroupEntities,
      uncategorizedLabel,
      resolveGroupValue: ({ grouping: axis, row }) =>
        resolveWorkspaceKanbanGroupValue(axis, row),
    });
  })();

  // A view scoped to a kind (a task list, a message board) only ever shows
  // that kind, so it offers totals only over the properties that kind
  // carries; a document-only property would count nothing here.
  const viewKinds = viewEntityKinds(view.layout.filters);
  const calculations: KanbanCalculations = {
    selections: view.layout.calculations,
    properties: properties
      .filter(
        (property) =>
          isCalculableProperty(property) &&
          propertyAppliesToKinds(property, viewKinds) &&
          !hiddenProperties.includes(property.id),
      )
      .map((property) => ({
        id: property.id,
        name: property.name,
        kinds: calculationKindsForProperty(property),
      })),
    onChange: (next) => {
      updateView.mutate({
        viewId: view.id,
        layout: { type: view.layout.type, calculations: next },
      });
    },
  };

  const patchTaskStatus = async (
    taskId: string,
    status: string,
    expectedUpdatedAt: string | undefined,
  ) => {
    if (!expectedUpdatedAt) {
      return Result.err(
        new ClientOperationError({
          action: "move-kanban-card",
          message: "Reopen the card before moving it.",
        }),
      );
    }
    const response = await api
      .tasks({ workspaceId: toSafeId<"workspace">(workspaceId) })
      .patch({
        taskId: toSafeId<"entity">(taskId),
        expectedUpdatedAt,
        status,
      });
    unwrapApiResponse(response);
    return Result.ok(undefined);
  };

  // A drop moves one card or a whole selection the same way: every card is
  // attempted, the board refreshes once, and failures surface as one toast.
  const settleCardMoves = async ({
    cards,
    moveCard,
    touchesTasks,
  }: SettleCardMovesOptions) => {
    const { failures } = await moveKanbanCards({ cards, moveCard });
    // A failed move can still have been saved when only its reply was lost, so
    // every attempted card is read again.
    const cardIds = cards.map(({ entityId }) => entityId);
    await (touchesTasks
      ? invalidateTaskQueries({ queryClient, workspaceId, taskIds: cardIds })
      : invalidateChangedEntities({
          queryClient,
          workspaceId,
          entityIds: cardIds,
        }));
    const firstFailure = failures.at(0);
    if (firstFailure === undefined) {
      return;
    }
    for (const failure of failures) {
      analytics.captureError(failure, {
        fingerprintKey: "KanbanView.moveCards:failure",
        scope: { type: "handler", handlerId: "KanbanView.moveCards:failure" },
      });
    }
    notifyUserError(
      firstFailure,
      t("errors.actionFailed"),
      cards.length > 1
        ? {
            description: t("workspaces.kanban.moveFailed", {
              failed: failures.length,
              total: format.number(cards.length),
            }),
          }
        : {},
    );
  };

  if (!canRenderKanbanBoard(groupByPropertyId, grouping)) {
    return (
      <ViewSetupPrompt
        hint={t("workspaces.kanban.usePropertyHint")}
        icon={KanbanIcon}
        message={t("workspaces.kanban.selectPropertyHint")}
      />
    );
  }

  // -- Unified grouping: resolve options, then render one board --

  const options = resolveKanbanGroupOptions(grouping);

  const groups = getKanbanGroups(
    options,
    uncategorizedLabel(groupByPropertyId),
  );

  const handleDrop = async (
    targetValue: string | null,
    cards: readonly KanbanDraggedCard[],
  ) => {
    if (isStatusGrouping && targetValue !== null) {
      const status = targetValue;
      await settleCardMoves({
        cards,
        moveCard: async ({ entityId, openedAt }) =>
          await patchTaskStatus(entityId, status, openedAt),
        touchesTasks: true,
      });
      return;
    }
    if (isBuiltInGrouping || isReadOnlyVerdictGrouping) {
      stellaToast.add({
        title: t("workspaces.kanban.readOnlyGrouping"),
        type: "info",
      });
      return;
    }
    await settleCardMoves({
      cards,
      moveCard: async ({ entityId, fieldIds: openedFields }) =>
        Result.ok(
          await upsertFieldRequest({
            expectedFieldId: openedFields?.[groupByPropertyId] ?? "empty",
            workspaceId,
            propertyId: groupByPropertyId,
            entityId,
            content: {
              version: 1,
              type: "single-select",
              value: targetValue,
            },
          }),
        ),
      touchesTasks: false,
    });
  };

  const handleFileUpload = async (
    columnValue: string | null,
    files: File[],
  ) => {
    if (isReadOnlyVerdictGrouping) {
      stellaToast.add({
        title: t("workspaces.kanban.readOnlyGrouping"),
        type: "info",
      });
      return;
    }

    const filePropertyId = properties.find(
      (p) => p.content.type === "file",
    )?.id;

    if (!filePropertyId) {
      stellaToast.add({
        title: t("workspaces.files.addFilePropertyToUpload"),
        type: "warning",
      });
      return;
    }

    const preflight = await preflightAttachedTemplateUpload(files);
    let filesToUpload: File[];
    switch (preflight.type) {
      case ATTACHED_TEMPLATE_UPLOAD_PREFLIGHT.cancelled:
        return;
      case ATTACHED_TEMPLATE_UPLOAD_PREFLIGHT.ready:
        filesToUpload = files.map(
          (file) => preflight.replacements.get(file) ?? file,
        );
        break;
      default:
        preflight satisfies never;
        panic(`Unhandled attached-template preflight: ${String(preflight)}`);
    }

    const duplicates = await resolveExactDuplicates({
      files: filesToUpload,
      lookup: exactDuplicateLookup(workspaceId),
      onError: (error) =>
        analytics.captureError(error, {
          fingerprintKey: "KanbanView.handleFileUpload.duplicates:failure",
          scope: {
            type: "handler",
            handlerId: "KanbanView.handleFileUpload.duplicates:failure",
          },
        }),
    });
    if (duplicates.length > 0) {
      const uploadAnyway = new Set(
        await new Promise<readonly File[]>((resolve) => {
          askAboutDuplicateFiles({ duplicates, onResolved: resolve });
        }),
      );
      const skipped = new Set(
        duplicates
          .map(({ file }) => file)
          .filter((file) => !uploadAnyway.has(file)),
      );
      filesToUpload = filesToUpload.filter((file) => !skipped.has(file));
    }

    const results = await uploadFileEntitiesBatched({
      files: filesToUpload,
      workspaceId,
      propertyId: filePropertyId,
      parentId: null,
      labels,
      onError: (error) =>
        analytics.captureError(error, {
          fingerprintKey: "KanbanView.handleFileUpload:failure",
          scope: {
            type: "handler",
            handlerId: "KanbanView.handleFileUpload:failure",
          },
        }),
    });

    if (columnValue === null) {
      return;
    }

    for (const result of results) {
      const { entityId } = result;
      const content = {
        version: 1 as const,
        type: "single-select" as const,
        value: columnValue,
      };

      upsertField.mutate({
        expectedFieldId: "empty",
        workspaceId,
        propertyId: groupByPropertyId,
        entityId,
        content,
      });
    }
  };

  const handleChangeColor = (() => {
    if (groupByProperty) {
      return (optionValue: string, newColor: PropertyOptionColor) => {
        if (
          groupByProperty.content.type !== "single-select" &&
          groupByProperty.content.type !== "multi-select"
        ) {
          return;
        }
        // Verdict tiers are system-defined; their colors are not user-editable.
        if (!isGradableProperty(groupByProperty)) {
          return;
        }
        const updatedOptions = groupByProperty.content.options.map((opt) =>
          opt.value === optionValue
            ? {
                ...opt,
                color: newColor,
              }
            : opt,
        );
        updateProperty.mutate({
          workspaceId,
          propertyId: groupByPropertyId,
          name: groupByProperty.name,
          expectedUpdatedAt:
            groupByProperty.updatedAt ?? groupByProperty.createdAt,
          content: {
            ...groupByProperty.content,
            options: updatedOptions,
          },
          tool: groupByProperty.tool,
        });
      };
    }
    return null;
  })();

  const handleRenameColumn = (() => {
    if (groupByProperty) {
      return (oldValue: string, newValue: string) => {
        if (
          groupByProperty.content.type !== "single-select" &&
          groupByProperty.content.type !== "multi-select"
        ) {
          return;
        }
        // Verdict tiers are system-defined; their labels are not user-editable.
        if (!isGradableProperty(groupByProperty)) {
          return;
        }
        const updatedOptions = groupByProperty.content.options.map((opt) =>
          opt.value === oldValue
            ? {
                ...opt,
                value: newValue,
              }
            : opt,
        );
        updateProperty.mutate({
          workspaceId,
          propertyId: groupByPropertyId,
          name: groupByProperty.name,
          expectedUpdatedAt:
            groupByProperty.updatedAt ?? groupByProperty.createdAt,
          content: {
            ...groupByProperty.content,
            options: updatedOptions,
          },
          tool: groupByProperty.tool,
        });
      };
    }
    return null;
  })();

  const handleHideColumn = (value: string) => {
    setHiddenGroups((prev) => {
      const next = new Set(prev);
      next.add(value);
      return next;
    });
  };

  const handleRenameEntity = (entityId: string, newName: string) => {
    renameEntity.mutate({ workspaceId, entityId, name: newName });
  };

  const canCreateTaskInLane = (laneValue: string | null) => {
    if (!isStatusGrouping) {
      return false;
    }
    if (subgroup.type === "property") {
      return true;
    }
    return (
      subgroup.type === "built-in" &&
      subgroup.group.id === getInternalPropertyId("kind") &&
      laneValue === "task"
    );
  };

  const subgroupFieldContent = (laneValue: string | null) => {
    if (subgroup.type !== "property") {
      return null;
    }
    if (subgroup.property.content.type === "single-select") {
      return {
        version: 1 as const,
        type: "single-select" as const,
        value: laneValue,
      };
    }
    if (subgroup.property.content.type === "person") {
      if (laneValue === null) {
        return {
          version: 1 as const,
          type: "person" as const,
          userId: null,
          name: "",
          image: null,
        };
      }
      const sourceEntity = subgroupEntities.find(
        (row) => resolveWorkspaceKanbanGroupValue(subgroup, row) === laneValue,
      );
      const sourceContent = sourceEntity?.fields[subgroup.property.id]?.content;
      if (sourceContent?.type !== "person") {
        return panic("Kanban person lane has no source identity");
      }
      return {
        version: 1 as const,
        type: "person" as const,
        userId: sourceContent.userId,
        name: sourceContent.name,
        image: sourceContent.image,
      };
    }
    return panic("Kanban subgroup property is not writable");
  };

  const handleCreateTaskInCell = async (
    status: string,
    laneValue: string | null,
  ) => {
    const entityId = await handleCreate(status);
    if (!entityId || subgroup.type !== "property" || laneValue === null) {
      return;
    }

    const content = subgroupFieldContent(laneValue);
    if (content === null) {
      return;
    }

    await upsertField.mutateAsync({
      expectedFieldId: "empty",
      workspaceId,
      propertyId: subgroup.property.id,
      entityId,
      content,
    });
    await invalidateChangedEntities({
      queryClient,
      workspaceId,
      entityIds: [entityId],
    });
  };

  // The dragged card supplies its own source lane (the subgroup cell it was
  // rendered in, threaded through the drag payload as `subgroupValue`) so a
  // task with several assignees removes the one it was actually dragged away
  // from rather than always the first. `undefined` means the payload carried
  // no lane at all (the card never declared one) — only then do we fall back
  // to this module's usual single-value read for the axis, the first
  // assignee. The remove and the add run as a single atomic request
  // (tasks.assignees-move) so a failed add can never leave the task with
  // neither assignee; staying in the same lane is a no-op.
  const handleAssigneeLaneDrop = async (
    sourceEntity: WorkspaceEntity,
    targetLaneValue: string | null,
    sourceSubgroupValue: string | null | undefined,
  ) => {
    const sourceLaneValue =
      sourceSubgroupValue === undefined
        ? resolveWorkspaceKanbanGroupValue(subgroup, sourceEntity)
        : sourceSubgroupValue;
    const { removeUserId, addUserId } = resolveAssigneeLaneDropIntent(
      sourceLaneValue,
      targetLaneValue,
    );
    if (removeUserId === null && addUserId === null) {
      return;
    }
    await moveTaskAssigneeRequest({
      workspaceId,
      taskId: sourceEntity.entityId,
      fromUserId: removeUserId,
      toUserId: addUserId,
    });
  };

  // One card into one subgroup cell. A rejection marks that card as failed;
  // `settleCardMoves` refreshes and reports the whole drop.
  const moveCardToCell = async (
    {
      entityId,
      subgroupValue: sourceSubgroupValue,
      openedAt,
      fieldIds: openedFields,
    }: KanbanDraggedCard,
    columnValue: string,
    laneValue: string | null,
  ) => {
    if (subgroup.type !== "property") {
      const sourceEntity = subgroupEntities.find(
        (entity) => entity.entityId === entityId,
      );
      if (!sourceEntity) {
        // A selected card can leave the loaded rows (a filter now hides it,
        // someone deleted it) between being selected and being dropped.
        return Result.err(
          new ClientOperationError({
            action: "move-kanban-card",
            message: "Dragged Kanban card is no longer loaded",
          }),
        );
      }
      if (isAssigneeSubgroup) {
        await handleAssigneeLaneDrop(
          sourceEntity,
          laneValue,
          sourceSubgroupValue,
        );
      }
      if (isStatusGrouping) {
        return await patchTaskStatus(entityId, columnValue, openedAt);
      }
      if (isBuiltInGrouping || isReadOnlyVerdictGrouping) {
        panic("Read-only Kanban primary grouping accepted a drag");
      }
      await upsertFieldRequest({
        expectedFieldId: openedFields?.[groupByPropertyId] ?? "empty",
        workspaceId,
        propertyId: groupByPropertyId,
        entityId,
        content: {
          version: 1,
          type: "single-select",
          value: columnValue,
        },
      });
      return Result.ok(undefined);
    }

    const subgroupContent = subgroupFieldContent(laneValue);
    if (subgroupContent === null) {
      panic("Writable Kanban subgroup has no field content");
    }
    if (!openedAt) {
      return Result.err(
        new ClientOperationError({
          action: "move-kanban-card",
          message: "Reopen the card before moving it.",
        }),
      );
    }
    await updateKanbanPlacementRequest({
      expectedUpdatedAt: openedAt,
      workspaceId,
      entityId,
      ...(isStatusGrouping && { status: columnValue }),
      fields: [
        ...(!isStatusGrouping
          ? [
              {
                propertyId: groupByPropertyId,
                expectedFieldId: openedFields?.[groupByPropertyId] ?? "empty",
                content: {
                  version: 1 as const,
                  type: "single-select" as const,
                  value: columnValue,
                },
              },
            ]
          : []),
        {
          propertyId: subgroup.property.id,
          expectedFieldId: openedFields?.[subgroup.property.id] ?? "empty",
          content: subgroupContent,
        },
      ],
    });
    return Result.ok(undefined);
  };

  const handleDropCardInCell = async (
    cards: readonly KanbanDraggedCard[],
    columnValue: string,
    laneValue: string | null,
  ) => {
    // A built-in lane accepts only some cards (a kind lane takes only its own
    // kind); those stay put and the rest of the selection still moves.
    const movable =
      subgroup.type === "property"
        ? cards
        : cards.filter((card) => {
            const entity = subgroupEntities.find(
              (row) => row.entityId === card.entityId,
            );
            return (
              entity === undefined ||
              canMoveCardToSubgroupLane({
                subgroup,
                entity,
                targetLaneValue: laneValue,
              })
            );
          });
    if (movable.length < cards.length) {
      stellaToast.add({
        title: t("workspaces.kanban.readOnlyGrouping"),
        type: "info",
      });
    }
    if (movable.length === 0) {
      return;
    }
    await settleCardMoves({
      cards: movable,
      moveCard: async (card) =>
        await moveCardToCell(card, columnValue, laneValue),
      touchesTasks: isStatusGrouping || isAssigneeSubgroup,
    });
  };

  const handleReorderColumn = (
    sourceValue: string,
    targetValue: string,
    edge: Edge | null,
  ) => {
    if (
      groupByProperty &&
      (groupByProperty.content.type === "single-select" ||
        groupByProperty.content.type === "multi-select")
    ) {
      // Verdict tiers are system-defined; their order is not user-editable.
      if (!isGradableProperty(groupByProperty)) {
        return;
      }
      const opts = [...groupByProperty.content.options];
      const srcIdx = opts.findIndex((o) => o.value === sourceValue);
      const tgtIdx = opts.findIndex((o) => o.value === targetValue);
      if (srcIdx === -1 || tgtIdx === -1) {
        return;
      }
      const insertBeforeTarget = edge === "left";
      const rawDestIdx = insertBeforeTarget ? tgtIdx : tgtIdx + 1;
      const destIdx = srcIdx < rawDestIdx ? rawDestIdx - 1 : rawDestIdx;
      if (destIdx === srcIdx) {
        return;
      }
      const [moved] = opts.splice(srcIdx, 1);
      if (!moved) {
        return;
      }
      opts.splice(destIdx, 0, moved);
      updateProperty.mutate({
        workspaceId,
        propertyId: groupByPropertyId,
        name: groupByProperty.name,
        expectedUpdatedAt:
          groupByProperty.updatedAt ?? groupByProperty.createdAt,
        content: { ...groupByProperty.content, options: opts },
        tool: groupByProperty.tool,
      });
      return;
    }

    setLocalColumnOrder((previous) => {
      const current =
        previous.length > 0
          ? previous
          : groups.map((group) => group.value ?? "");
      const sourceIndex = current.indexOf(sourceValue);
      const targetIndex = current.indexOf(targetValue);
      if (sourceIndex === -1 || targetIndex === -1) {
        return previous;
      }
      const next = [...current];
      const rawDestinationIndex =
        edge === "left" ? targetIndex : targetIndex + 1;
      const destinationIndex =
        sourceIndex < rawDestinationIndex
          ? rawDestinationIndex - 1
          : rawDestinationIndex;
      if (destinationIndex === sourceIndex) {
        return previous;
      }
      const [moved] = next.splice(sourceIndex, 1);
      if (!moved) {
        return previous;
      }
      next.splice(destinationIndex, 0, moved);
      return next;
    });
  };

  const filteredGroups = groups.filter(
    (group) => group.value === null || !hiddenGroups.has(group.value),
  );
  const visibleGroups =
    localColumnOrder.length > 0
      ? localColumnOrder
          .map((value) => filteredGroups.find((group) => group.value === value))
          .filter((group): group is KanbanGroup => group !== undefined)
          .concat(
            filteredGroups.filter(
              (group) =>
                group.value === null || !localColumnOrder.includes(group.value),
            ),
          )
      : filteredGroups;

  const visibleSubgroupMatrix =
    subgroupMatrix === null
      ? null
      : {
          ...subgroupMatrix,
          columns: visibleGroups.map((group) => ({
            group,
            type: "group" as const,
          })),
          cells: orderKanbanCellsByColumns({
            cells: subgroupMatrix.cells,
            columns: visibleGroups.map((group) => ({
              group,
              type: "group" as const,
            })),
          }),
        };

  if (
    hasSupportedSubgroup &&
    isKanbanGroupingRenderable(grouping) &&
    subgroupByPropertyId !== null &&
    subgroupView.type === "error"
  ) {
    return <QueryViewFeedback view={subgroupView} />;
  }

  if (visibleSubgroupMatrix !== null) {
    return (
      <>
        <SettledQueryViewFeedback view={subgroupView} />
        <KanbanSelectionSurface className="h-full" selection={selection}>
          <KanbanSubgroupBoard
            canCreateTaskInLane={canCreateTaskInLane}
            cardFields={cardFields}
            hasMore={subgroupQuery.hasNextPage}
            isLoadingMore={subgroupQuery.isFetchingNextPage}
            isTaskCreationPending={isTaskCreationPending}
            loadedEntityCount={subgroupEntities.length}
            matrix={visibleSubgroupMatrix}
            canMoveCards={
              isStatusGrouping ||
              (grouping.type === "property" && !isReadOnlyVerdictGrouping)
            }
            onChangeColumnColor={
              handleChangeColor
                ? (columnValue, color) => handleChangeColor(columnValue, color)
                : undefined
            }
            onCreateTask={(status, laneValue) => {
              detached(
                handleCreateTaskInCell(status, laneValue),
                "kanban-view.create-task-in-cell",
              );
            }}
            onDropCard={(cards, columnValue, laneValue) => {
              detached(
                handleDropCardInCell(cards, columnValue, laneValue),
                "kanban-view.drop-card-in-cell",
              );
            }}
            onHideColumn={handleHideColumn}
            onLoadMore={() => {
              if (
                subgroupQuery.hasNextPage &&
                !subgroupQuery.isFetchingNextPage
              ) {
                detached(
                  subgroupQuery.fetchNextPage(),
                  "kanban-view.fetch-subgroups-next-page",
                );
              }
            }}
            onRenameColumn={
              handleRenameColumn
                ? (columnValue, newValue) =>
                    handleRenameColumn(columnValue, newValue)
                : undefined
            }
            onRenameEntity={handleRenameEntity}
            onReorderColumn={handleReorderColumn}
            properties={properties}
            selection={selection}
            workspaceId={workspaceId}
          />
        </KanbanSelectionSurface>
      </>
    );
  }

  return (
    <KanbanSelectionSurface className="h-full" selection={selection}>
      <KanbanBoard onReorderColumn={handleReorderColumn}>
        {visibleGroups.map((group) => {
          const { value } = group;
          return (
            <KanbanGroupColumn
              calculations={calculations}
              cardFields={cardFields}
              color={group.color}
              columnValue={value}
              fieldIds={fieldIds}
              filters={filters}
              groupByPropertyId={groupByPropertyId}
              key={value ?? "__uncategorized__"}
              onChangeColor={
                value !== null && handleChangeColor
                  ? (c) => handleChangeColor(value, c)
                  : undefined
              }
              onCreate={
                isStatusGrouping && isClosedTaskStatus(value)
                  ? undefined
                  : () => {
                      detached(
                        handleCreate(
                          isStatusGrouping && value !== null
                            ? value
                            : undefined,
                        ),
                        "kanban-view.create",
                      );
                    }
              }
              onDrop={(cards) => {
                detached(handleDrop(value, cards), "kanban-view.drop-card");
              }}
              onFileUpload={(files) => {
                detached(
                  (async () => await handleFileUpload(value, files))(),
                  "kanban-view.file-upload",
                );
              }}
              onHideColumn={
                value !== null ? () => handleHideColumn(value) : undefined
              }
              onRenameColumn={
                value !== null && handleRenameColumn
                  ? (newName) => handleRenameColumn(value, newName)
                  : undefined
              }
              onRenameEntity={handleRenameEntity}
              onReorderColumn={handleReorderColumn}
              optionColor={group.optionColor}
              properties={properties}
              selection={selection}
              sorts={sorts}
              taskOnly={isStatusGrouping}
              title={group.label}
              workspaceId={workspaceId}
            />
          );
        })}
      </KanbanBoard>
    </KanbanSelectionSurface>
  );
};

type KanbanGroupColumnProps = Omit<
  ComponentProps<typeof KanbanColumn>,
  "entities"
> & {
  workspaceId: string;
  filters: WorkspaceView["layout"]["filters"];
  sorts: WorkspaceView["layout"]["sorts"];
  fieldIds: string[];
  groupByPropertyId: string;
};

const KANBAN_GROUP_PAGE_SIZE = 200;

const KanbanGroupColumn = ({
  workspaceId,
  filters,
  sorts,
  fieldIds,
  groupByPropertyId,
  columnValue,
  ...props
}: KanbanGroupColumnProps) => {
  const query = useInfiniteQuery(
    useKanbanGroupOptions({
      workspaceId,
      filters,
      sorts,
      limit: KANBAN_GROUP_PAGE_SIZE,
      fieldMode: "visible",
      fieldIds,
      groupByPropertyId,
      groupValue: columnValue,
    }),
  );
  const columnView = queryView(query);
  const pendingDeletes = usePendingEntityDeletes(workspaceId);
  const queryData = columnView.type === "items" ? columnView.items : undefined;
  const entities = queryData
    ? visibleEntityRows(queryData.pages, pendingDeletes)
    : [];

  // A column whose page is on its way stands with its header and card
  // placeholders; only a failed read says so above it.
  return (
    <>
      <SettledQueryViewFeedback view={columnView} />
      <KanbanColumn
        {...props}
        columnValue={columnValue}
        entities={entities}
        entitiesPending={columnView.type === "pending"}
        hasMore={query.hasNextPage}
        isLoadingMore={query.isFetchingNextPage}
        onLoadMore={() => {
          if (query.hasNextPage && !query.isFetchingNextPage) {
            detached(query.fetchNextPage(), "kanban-view.fetch-next-page");
          }
        }}
        workspaceId={workspaceId}
      />
    </>
  );
};

type ColumnDragPosition = {
  sourceValue: string;
  targetValue: string;
  edge: Edge;
};

type KanbanBoardProps = {
  children: ReactNode;
  onReorderColumn?: (
    sourceValue: string,
    targetValue: string,
    edge: Edge | null,
  ) => void;
};

const KanbanBoard = ({ children, onReorderColumn }: KanbanBoardProps) => {
  const scrollRef = useRef<HTMLDivElement>(null);
  // Track the last valid drop position so drops in the
  // gap between columns still work (monitors always fire).
  const lastPosition = useRef<ColumnDragPosition | null>(null);
  const handleColumnReorder = useLatestCallback(
    (sourceValue: string, targetValue: string, edge: Edge | null) => {
      onReorderColumn?.(sourceValue, targetValue, edge);
    },
  );

  useMountEffect(() => {
    const el = scrollRef.current;
    if (!el) {
      return undefined;
    }
    return combine(
      registerKanbanBoardAutoScroll({
        element: el,
        sources: KANBAN_BOARD_AUTO_SCROLL_SOURCES.elementsAndExternal,
      }),
      monitorForElements({
        canMonitor: ({ source }) => source.data["type"] === COLUMN_DRAG_TYPE,
        onDragStart: () => {
          lastPosition.current = null;
        },
        onDrag: ({ source, location }) => {
          const target = location.current.dropTargets.at(0);
          if (!target) {
            return;
          }
          const edge = extractClosestEdge(target.data);
          const targetValue = target.data["columnValue"];
          const sourceValue = source.data["columnValue"];
          if (
            edge &&
            typeof targetValue === "string" &&
            typeof sourceValue === "string" &&
            targetValue !== sourceValue
          ) {
            lastPosition.current = {
              sourceValue,
              targetValue,
              edge,
            };
          }
        },
        onDrop: () => {
          const pos = lastPosition.current;
          lastPosition.current = null;
          if (pos) {
            handleColumnReorder(pos.sourceValue, pos.targetValue, pos.edge);
          }
        },
      }),
    );
  });

  return (
    <div className={KANBAN_BOARD_CLASS} ref={scrollRef}>
      {children}
    </div>
  );
};
