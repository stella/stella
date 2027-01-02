import { type ReactNode, useRef, useState } from "react";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { panic, Result } from "better-result";
import { useTranslations } from "use-intl";

import { WORKFLOW_REASON_MAX_LENGTH } from "@stll/api-contract/domain-schemas";
import { INBOX_ITEM_TYPE } from "@stll/api-contract/inbox";
import { Button } from "@stll/ui/button";
import { useExternalSyncEffect, useLatestCallback } from "@stll/ui/effects";
import { Heading } from "@stll/ui/heading";
import {
  HistoryIcon,
  InboxIcon,
  RotateCcwIcon,
  ShieldAlertIcon,
  XIcon,
} from "@stll/ui/icons";
import { Input } from "@stll/ui/input";
import { ScrollArea } from "@stll/ui/scroll-area";
import { Skeleton } from "@stll/ui/skeleton";
import { TaskName } from "@stll/ui/task-name";
import { TruncatedText } from "@stll/ui/truncated-text";

import { DatePickerPopover as InlineDatePicker } from "@/components/date-picker-popover";
import {
  InspectorPhoneNavigation,
  InspectorTabHeaderFrame,
  InspectorTabSwitcherTrigger,
} from "@/components/inspector/inspector-tab-header-frame";
import {
  closeInspectorTabsForEntities,
  useInspectorTabsStore,
} from "@/components/inspector/inspector-tabs-store";
import {
  MetadataGrid,
  MetadataRow,
} from "@/components/inspector/metadata-section";
import {
  discardTabDraft,
  endSavedTabDraft,
  updateTabDraft,
  useTabDrafts,
} from "@/components/inspector/tab-drafts";
import { taskTabDetailOptions } from "@/components/inspector/task-tab-query";
import { MatterRef } from "@/components/matter-ref";
import { PersonMentionLabel } from "@/components/person-mention-label";
import { QueryViewFeedback } from "@/components/query-view-feedback";
import { ItemTypeSelect } from "@/components/workspaces/tasks/item-type-select";
import { ParentTaskRow } from "@/components/workspaces/tasks/parent-task-row";
import {
  TaskActionRow,
  TaskAddMenu,
  TaskFacts,
  TaskLinkPicker,
} from "@/components/workspaces/tasks/task-add-menu";
import { TaskComments } from "@/components/workspaces/tasks/task-comments";
import { notifyTaskCompletion } from "@/components/workspaces/tasks/task-completion-toast";
import {
  isListItemType,
  isTaskPriority,
  isTaskStatus,
  toISODate,
} from "@/components/workspaces/tasks/task-detail-constants";
import {
  captureReasonDraft,
  chosenWorkflowValues,
  getTaskDetailInstanceKey,
  getTaskStatusUpdate,
  hardDeadlineUpdate,
  isWorkflowUpdate,
  shownOwner,
  taskUpdateBody,
  versionAfterSaves,
  workflowUpdateBody,
} from "@/components/workspaces/tasks/task-detail-panel.logic";
import type {
  SeenTaskUpdate,
  TaskSave,
  TaskUpdate,
  WorkflowUpdate,
} from "@/components/workspaces/tasks/task-detail-panel.logic";
import { LinksSection } from "@/components/workspaces/tasks/task-links";
import {
  AssigneePicker,
  DatePickerPopover,
  OwnerPicker,
  PrioritySelect,
  StatusSelect,
  WorkTypeSelect,
} from "@/components/workspaces/tasks/task-metadata";
import { TaskNameField } from "@/components/workspaces/tasks/task-name-field";
import { useTaskQuickAdd } from "@/components/workspaces/tasks/task-quick-add";
import { SubtasksSection } from "@/components/workspaces/tasks/task-subtasks";
import { UnsavedTaskText } from "@/components/workspaces/tasks/unsaved-task-text";
import { env } from "@/env";
import { AgendaItemFooter } from "@/features/inbox/components/agenda-item-footer";
import { usePermissions } from "@/hooks/use-permissions";
import { useFormatter } from "@/i18n/formatting-context";
import { clientKeyedState } from "@/lib/account/query-client-state";
import { useAnalytics } from "@/lib/analytics/provider";
import { api } from "@/lib/api";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { detached } from "@/lib/detached";
import {
  APIError,
  isUnconfirmedWriteError,
  toAPIError,
  unwrapApiResponse,
} from "@/lib/errors/api";
import { userErrorFromThrown } from "@/lib/errors/user-safe";
import { notifyUserError } from "@/lib/errors/user-toast";
import { useIdempotentMutation } from "@/lib/idempotency/use-idempotent-mutation";
import type { IdempotentRequest } from "@/lib/idempotency/use-idempotent-submit";
import { useObservedMutationState } from "@/lib/idempotency/use-observed-mutation-state";
import { useCallerFeatureEnabled } from "@/lib/organization/feature-access/access";
import { CALLER_FEATURE } from "@/lib/organization/feature-access/surfaces";
import { useOrganizationToday } from "@/lib/organization/organization-today";
import { queryView } from "@/lib/query-view.logic";
import { DAY_AND_MONTH_FORMAT } from "@/lib/relative-time";
import { toSafeId } from "@/lib/safe-id";
import { useQueryViewError } from "@/lib/use-query-view";
import { resourceMutation } from "@/lib/workspace-realtime";
import { useCreateNamedTask } from "@/lib/workspaces/mutations/tasks";
import { workspaceOptions, workspacesKeys } from "@/lib/workspaces/queries";
import { invalidateChangedEntities } from "@/lib/workspaces/queries/entity-refresh.logic";
import { legalListKeys } from "@/lib/workspaces/queries/legal-lists";
import { myWorkKeys } from "@/lib/workspaces/queries/my-work";
import { taskDetailOptions, taskKeys } from "@/lib/workspaces/queries/tasks";

import type {
  ListItemType,
  TaskPriority,
  TaskStatus,
} from "./task-detail-constants";

// -- Component --

type TaskDetailPanelProps = {
  workspaceId: string;
  taskId: string;
};

export const TaskDetailPanel = (props: TaskDetailPanelProps) => (
  <TaskDetailPanelContent key={getTaskDetailInstanceKey(props)} {...props} />
);

const TaskDueDate = ({
  value,
  status,
  onChange,
  disabled,
}: {
  value: string | null;
  status: TaskStatus;
  onChange: (value: string | null) => void;
  disabled: boolean;
}) => {
  const today = useOrganizationToday();
  const t = useTranslations();
  const date = toISODate(value);
  const active = status !== "done" && status !== "cancelled";
  const dueToday = active && today.type === "items" && date === today.items;
  return (
    <MetadataRow as="div" label={t("inbox.evidence.dueAt")}>
      <div className="-ms-1.5 flex items-center">
        <InlineDatePicker
          overdueLabel={t("tasks.overdue")}
          disabled={disabled}
          day="organization"
          dateInputLabel={t("tasks.dueDate")}
          yearlessDate="next"
          isOverdue={
            active &&
            date.length > 0 &&
            today.type === "items" &&
            date < today.items
          }
          isToday={dueToday}
          onChange={onChange}
          value={value}
          showIcon={false}
          showChevron
          placeholderLabel={t("workspaces.lists.addDate")}
          {...(dueToday ? { triggerLabel: t("common.today") } : {})}
        />
      </div>
    </MetadataRow>
  );
};

const isHardDeadlineOverdue = (
  date: string,
  status: string | undefined,
  today: ReturnType<typeof useOrganizationToday>,
) =>
  date.length > 0 &&
  status !== "completed" &&
  status !== "cancelled" &&
  today.type === "items" &&
  date < today.items;

/** One value, so that an unchanged reason stays the submitted one. */
const NO_REASON = { text: "" };

const taskMissing = (error: unknown) =>
  APIError.is(error) && error.status === 404;

/** What the Agenda offers on a task opened from it. It reads the item itself:
 *  a task that fails to load can still be answered. */
const TaskAgendaFooter = ({
  query: { data, error },
  taskId,
}: {
  query: { data: unknown; error: unknown };
  taskId: string;
}) => {
  const list = useInspectorTabsStore((s) => {
    const tab = s.tabs.find((item) => item.id === taskId);
    return tab?.type === "task" ? tab.agenda?.list : undefined;
  });
  return list === undefined || taskMissing(error) ? null : (
    <AgendaItemFooter
      item={{ type: INBOX_ITEM_TYPE.TASK, id: taskId }}
      list={list}
      taskView={data === undefined && error !== null ? "failed" : "shown"}
    />
  );
};

const TaskHeader = ({
  children,
  onClose,
}: {
  children: ReactNode;
  onClose: () => void;
}) => {
  const t = useTranslations("common");
  return (
    <InspectorTabHeaderFrame
      clipLead
      lead={
        <>
          <InspectorPhoneNavigation
            switcher={<InspectorTabSwitcherTrigger />}
          />
          {children}
        </>
      }
      trailing={
        <Button
          aria-label={t("close")}
          onClick={onClose}
          size="icon-xs"
          title={t("close")}
          variant="ghost"
        >
          <XIcon className="size-3.5" />
        </Button>
      }
    />
  );
};

/** In place of a task that is gone or could not be read. */
const UnreadTask = ({
  onClose,
  query,
  taskId,
}: {
  onClose: () => void;
  query: Parameters<typeof queryView>[0];
  taskId: string;
}) => {
  const t = useTranslations();
  const isMissing = taskMissing(query.error);
  return (
    <>
      <TaskHeader onClose={onClose}>
        <div className="text-muted-foreground text-sm font-medium">
          {isMissing ? (
            t("tasks.notFound")
          ) : (
            <QueryViewFeedback view={queryView(query)} />
          )}
        </div>
      </TaskHeader>
      {isMissing && <UnsavedTaskText taskId={taskId} />}
      <div className="flex-1" />
    </>
  );
};

/** A panel opened again during a save goes on from what it was answered. */
const taskSaves = clientKeyedState<TaskSave[]>(() => []);

const TaskDetailPanelContent = ({
  workspaceId,
  taskId,
}: TaskDetailPanelProps) => {
  const t = useTranslations("tasks");
  const legalListsEnabled = useCallerFeatureEnabled(CALLER_FEATURE.legalLists);
  const tCommon = useTranslations("common");
  const format = useFormatter();
  const closeTab = useInspectorTabsStore((s) => s.closeTab);
  const openedFromList = useInspectorTabsStore((s) => {
    const tab = s.tabs.find((item) => item.id === taskId);
    return tab?.type === "task" && tab.openedFrom === "list";
  });
  const isNewTask = useInspectorTabsStore((s) => {
    const found = s.tabs.find((tab) => tab.id === taskId);
    return found?.type === "task" && found.isNew;
  });
  const creationStatus = useInspectorTabsStore((s) => {
    const found = s.tabs.find((tab) => tab.id === taskId);
    return found?.type === "task" ? found.creationStatus : "ready";
  });
  const clearNewFlag = useInspectorTabsStore((s) => s.clearTaskNewFlag);
  const handleClose = () => closeTab(taskId);
  const queryClient = useQueryClient();
  const analytics = useAnalytics();
  const { id: userId, activeOrganizationId } = useAuthenticatedUser();
  const today = useOrganizationToday();
  const canUpdate = usePermissions({ entity: ["update"] });
  const labels = useTranslations();
  const matter = queryView(useQuery(workspaceOptions(workspaceId)));
  useQueryViewError(matter, "TaskDetailPanel:matter");
  const [section, setSection] = useState<
    "subtasks" | "details" | "pickLink" | null
  >(null);
  const createSubtask = useCreateNamedTask();
  const subtaskQuickAdd = useTaskQuickAdd(
    async (typed) =>
      await createSubtask.mutateAsync({
        ...typed,
        workspaceId,
        parentId: taskId,
      }),
  );
  const toggle = (next: NonNullable<typeof section>) =>
    setSection((current) => (current === next ? null : next));

  const taskQuery = useQuery(
    taskTabDetailOptions(
      { creationStatus, id: taskId, workspaceId },
      activeOrganizationId,
    ),
  );

  const { data: task, error: taskError, isLoading } = taskQuery;
  useExternalSyncEffect(() => {
    if (taskMissing(taskError)) {
      closeInspectorTabsForEntities([taskId]);
    }
  }, [taskError, taskId]);

  const reasonDraft =
    useTabDrafts((drafts) => drafts[taskId]?.workflowReason) ?? NO_REASON;
  const setReasonDraft = (draft: { text: string }) =>
    draft.text === ""
      ? discardTabDraft(taskId, "workflowReason")
      : updateTabDraft(taskId, { workflowReason: draft });
  const endReasonDraft = (workflowReason: { text: string } | undefined) =>
    endSavedTabDraft(taskId, { workflowReason });
  const workflowReason = reasonDraft.text;
  const captureReason = (update: TaskUpdate | WorkflowUpdate) =>
    captureReasonDraft(update, reasonDraft);

  /**
   * Taken from the task on screen when the person edits. What was read since,
   * even if it is not drawn yet, may hold a change they have not seen.
   */
  const withSeenVersion = (update: TaskUpdate): SeenTaskUpdate => {
    if (update.expectedUpdatedAt !== undefined) {
      return { ...update, seenVersion: update.expectedUpdatedAt };
    }
    if (update.taskId === taskId) {
      return {
        ...update,
        seenVersion:
          task?.updatedAt ??
          task?.createdAt ??
          panic("Task must be open before editing"),
      };
    }
    const child =
      task?.children.find((item) => item.id === update.taskId) ??
      panic("Subtask must belong to this task");
    return { ...update, seenVersion: child.updatedAt ?? null };
  };

  // During a rolling upgrade older detail responses omit the child version.
  const readChildVersion = async (childId: string) => {
    const child = task?.children.find((item) => item.id === childId);
    const current = await queryClient.query({
      ...taskDetailOptions({
        workspaceId,
        taskId: childId,
        organizationId: activeOrganizationId,
      }),
      staleTime: 0,
    });
    if (current.parentId !== taskId || current.status !== child?.status) {
      await taskQuery.refetch();
      return null;
    }
    return current.updatedAt ?? current.createdAt;
  };

  const saveTask = resourceMutation({
    mutation: "updateTask",
    queryClient,
    mutationFn: async ({
      update,
      expectedUpdatedAt,
    }: {
      update: TaskUpdate;
      expectedUpdatedAt: string;
      workspaceId: string;
      entityId: string;
    }) => {
      const response = await api
        .tasks({ workspaceId: toSafeId<"workspace">(workspaceId) })
        .patch({
          ...taskUpdateBody(update),
          expectedUpdatedAt,
          taskId: toSafeId<"entity">(update.taskId),
        });
      return unwrapApiResponse(response);
    },
  });
  const savesOfTasks = () =>
    taskSaves(queryClient, [activeOrganizationId, userId, workspaceId]);
  // Saves are sent in the order they were made, each on the version the one
  // before it was answered with.
  const updateScope = { id: `task-update:${workspaceId}:${taskId}` };
  const updateMutation = useMutation({
    scope: updateScope,
    mutationFn: async (update: SeenTaskUpdate): Promise<TaskSave | null> => {
      const version =
        update.seenVersion ?? (await readChildVersion(update.taskId));
      if (version === null) {
        return null;
      }
      const saves = savesOfTasks();
      const from = versionAfterSaves(saves, {
        taskId: update.taskId,
        version,
      });
      const { updatedAt } = await saveTask({
        update,
        workspaceId,
        entityId: update.taskId,
        expectedUpdatedAt: from,
      });
      const save = { taskId: update.taskId, from, to: updatedAt };
      saves.push(save);
      return save;
    },
    meta: { showsAhead: [] },
    onMutate: captureReason,
    onSuccess: async (_data, _variables, submitted) => {
      endReasonDraft(submitted);
      await Promise.all([
        invalidateChangedEntities({
          queryClient,
          workspaceId,
          entityIds: [taskId],
        }),
        queryClient.invalidateQueries({
          queryKey: taskKeys.detail(workspaceId, taskId),
        }),
        queryClient.invalidateQueries({
          queryKey: workspacesKeys.overview(workspaceId),
        }),
        queryClient.invalidateQueries({ queryKey: myWorkKeys.all }),
        queryClient.invalidateQueries({
          queryKey: legalListKeys.all(workspaceId),
        }),
      ]);
    },
    onError: async (error) => {
      if (
        APIError.is(error) &&
        (error.status === 409 || error.status === 404)
      ) {
        await queryClient.invalidateQueries({
          queryKey: taskKeys.detail(workspaceId, taskId),
        });
      }
      analytics.captureError(error, {
        fingerprintKey: "TaskDetailPanelContent:failure",
        scope: { type: "handler", handlerId: "TaskDetailPanelContent:failure" },
      });
      notifyUserError(error, tCommon("unexpectedError"));
    },
  });

  // The controls stay locked until the saved work is read back. Joining the
  // fetch the resource mutation started avoids a second request.
  const readWorkflowBack = async () =>
    await queryClient.invalidateQueries(
      { queryKey: taskKeys.detail(workspaceId, taskId) },
      { cancelRefetch: false },
    );

  const saveWorkflow = resourceMutation({
    mutation: "updateWorkObligation",
    queryClient,
    mutationFn: async ({
      update,
    }: {
      update: WorkflowUpdate;
      workspaceId: string;
      entityId: string;
    }) => {
      const response = await api["work-obligations"]({
        workspaceId: toSafeId<"workspace">(workspaceId),
      })({ entityId: toSafeId<"entity">(taskId) }).patch({
        ...workflowUpdateBody(update),
      });
      return unwrapApiResponse(response);
    },
  });
  // Changes to one task's work are sent in the order they were made.
  const workflowScope = { id: `work-obligation:${workspaceId}:${taskId}` };
  // The choices belong to the task: a panel opened again during a save still
  // shows them.
  const workflowKey = ["work-obligation-update", workspaceId, taskId];
  const chosen = chosenWorkflowValues(
    useObservedMutationState({
      filters: { mutationKey: workflowKey, exact: true, status: "pending" },
      select: ({ variables }) => variables,
    }).filter(isWorkflowUpdate),
  );
  const workflowMutation = useMutation({
    mutationKey: workflowKey,
    scope: workflowScope,
    mutationFn: async (update: WorkflowUpdate) =>
      await saveWorkflow({ update, workspaceId, entityId: taskId }),
    meta: { showsAhead: [] },
    onMutate: captureReason,
    onSuccess: (_data, _variables, submitted) => {
      endReasonDraft(submitted);
    },
    // The controls show what was chosen until the task is read back.
    onSettled: async (_data, error) => {
      if (error === null || isUnconfirmedWriteError(error)) {
        await readWorkflowBack();
      }
    },
    onError: (error) => {
      analytics.captureError(error, {
        fingerprintKey: "TaskDetailPanelContent:failure-2",
        scope: {
          type: "handler",
          handlerId: "TaskDetailPanelContent:failure-2",
        },
      });
      notifyUserError(error, tCommon("unexpectedError"));
    },
  });

  const advanceWorkflow = resourceMutation({
    mutation: "advanceWorkObligation",
    queryClient,
    mutationFn: async (
      {
        action,
      }: {
        action:
          | { type: "acknowledge" }
          | {
              type: "transition";
              action: "reopen";
            };
        workspaceId: string;
        entityId: string;
      },
      request: IdempotentRequest,
    ) => {
      const endpoint = api["work-obligations"]({
        workspaceId: toSafeId<"workspace">(workspaceId),
      })({ entityId: toSafeId<"entity">(taskId) });
      if (action.type === "acknowledge") {
        return unwrapApiResponse(await endpoint.acknowledge.post({}, request));
      }
      return unwrapApiResponse(
        await endpoint.transition.post({
          action: action.action,
        }),
      );
    },
  });
  const workflowActionMutation = useIdempotentMutation({
    scope: workflowScope,
    idempotencyScope: `tasks.${workspaceId}.${taskId}.workflow`,
    mutationFn: advanceWorkflow,
    onSuccess: readWorkflowBack,
    onError: (error) => {
      analytics.captureError(error, {
        fingerprintKey: "TaskDetailPanelContent:failure-3",
        scope: {
          type: "handler",
          handlerId: "TaskDetailPanelContent:failure-3",
        },
      });
      notifyUserError(error, tCommon("unexpectedError"));
    },
  });

  // Auto-assign current user and focus name for new tasks
  const didAutoAssign = useRef(false);
  useExternalSyncEffect(() => {
    if (isNewTask && task) {
      clearNewFlag(taskId);

      // Auto-assign the signed-in user
      if (!didAutoAssign.current) {
        didAutoAssign.current = true;
        const alreadyAssigned = task.assignees.some(
          (a) => a.user?.id === userId,
        );
        if (!alreadyAssigned) {
          detached(
            (async () => {
              try {
                const response = await api
                  .tasks({ workspaceId: toSafeId<"workspace">(workspaceId) })
                  .assignees.post({
                    taskId: toSafeId<"entity">(taskId),
                    userId: toSafeId<"user">(userId),
                  });
                if (response.error) {
                  analytics.captureError(toAPIError(response.error), {
                    fingerprintKey: "TaskDetailPanelContent:failure-4",
                    scope: {
                      type: "handler",
                      handlerId: "TaskDetailPanelContent:failure-4",
                    },
                  });
                  await queryClient.invalidateQueries({
                    queryKey: taskKeys.detail(workspaceId, taskId),
                  });
                  return;
                }
                await Promise.all([
                  queryClient.invalidateQueries({
                    queryKey: taskKeys.detail(workspaceId, taskId),
                  }),
                  queryClient.invalidateQueries({
                    queryKey: workspacesKeys.overview(workspaceId),
                  }),
                  queryClient.invalidateQueries({
                    queryKey: myWorkKeys.all,
                  }),
                ]);
              } catch (error: unknown) {
                analytics.captureError(error, {
                  fingerprintKey: "TaskDetailPanelContent:failure-5",
                  scope: {
                    type: "handler",
                    handlerId: "TaskDetailPanelContent:failure-5",
                  },
                });
                detached(
                  queryClient.invalidateQueries({
                    queryKey: taskKeys.detail(workspaceId, taskId),
                  }),
                  "task-detail-panel.invalidate",
                );
              }
            })(),
            "task-detail-panel.auto-assign",
          );
        } else {
          detached(
            queryClient.invalidateQueries({ queryKey: myWorkKeys.all }),
            "task-detail-panel.invalidate",
          );
        }
      }
    }
  }, [
    isNewTask,
    task,
    isLoading,
    clearNewFlag,
    taskId,
    userId,
    workspaceId,
    queryClient,
    analytics,
  ]);

  const handleRename = async (value: string, expectedUpdatedAt: string) => {
    // `mutateAsync`, not a per-call `onError`: that one is dropped when another
    // edit starts first, and the refused name would lose its reason.
    const saved = await Result.tryPromise(
      async () =>
        await updateMutation.mutateAsync(
          withSeenVersion({ taskId, type: "name", value, expectedUpdatedAt }),
        ),
    );
    return Result.isError(saved)
      ? userErrorFromThrown(saved.error.cause, tCommon("unexpectedError"))
      : null;
  };

  /** Whether the task on screen holds every save made here, also by a panel
   *  closed since. */
  const showsEverySave = () => {
    const isSaving = queryClient
      .getMutationCache()
      .getAll()
      .some(
        ({ options, state }) =>
          options.scope?.id === updateScope.id && state.status === "pending",
      );
    const version = task?.updatedAt ?? task?.createdAt;
    return (
      !isSaving &&
      version !== undefined &&
      versionAfterSaves(savesOfTasks(), { taskId, version }) === version
    );
  };

  // The toast outlives the edit: Undo starts from the task then on screen.
  const restoreStatus = useLatestCallback((status: TaskStatus) =>
    updateMutation.mutate(
      withSeenVersion(getTaskStatusUpdate(taskId, status, "")),
    ),
  );

  const handleStatusChange = (value: TaskStatus | null) => {
    if (!value) {
      return;
    }
    const previous = isTaskStatus(task?.status) ? task.status : "open";
    const previousKnown = showsEverySave();
    const { queryKey } = taskDetailOptions({
      workspaceId,
      taskId,
      organizationId: activeOrganizationId,
    });
    // The returned promise, not a per-call `onSuccess`: that one is dropped
    // when the panel closes or another edit starts, and the toast with it. A
    // failure is reported by the mutation's own `onError`.
    const saveStatus = async () => {
      const saved = await Result.tryPromise(
        async () =>
          await updateMutation.mutateAsync(
            withSeenVersion(getTaskStatusUpdate(taskId, value, workflowReason)),
          ),
      );
      if (Result.isOk(saved)) {
        notifyTaskCompletion({
          currentStatus: () => queryClient.getQueryData(queryKey)?.status,
          next: value,
          previous: previousKnown ? previous : null,
          restore: restoreStatus,
        });
      }
    };
    detached(saveStatus(), "task-detail-panel.status");
  };

  const handlePriorityChange = (value: TaskPriority | null) => {
    if (!value) {
      return;
    }
    updateMutation.mutate(withSeenVersion({ taskId, type: "priority", value }));
  };

  const handleDueDateChange = (value: string | null) => {
    if (env.VITE_FEATURE_GOVERNED_WORKFLOW) {
      workflowMutation.mutate({ type: "workingTargetDate", value });
      return;
    }
    updateMutation.mutate(withSeenVersion({ taskId, type: "dueDate", value }));
  };

  const handleItemTypeChange = (value: ListItemType | null) => {
    if (!value) {
      return;
    }
    updateMutation.mutate(
      withSeenVersion({ taskId, type: "listItemType", value }),
    );
  };

  const handleSubtaskToggle = (
    subtaskId: string,
    currentStatus: string | null,
  ) => {
    const newStatus = currentStatus === "done" ? "open" : "done";
    updateMutation.mutate(
      withSeenVersion({
        taskId: subtaskId,
        type: "status",
        value: { status: newStatus },
      }),
    );
  };

  // Sync task status to the inspector tab icon so the vertical
  // tab bar reflects the current status color.
  let resolvedStatus: TaskStatus | null = null;
  if (task) {
    resolvedStatus = isTaskStatus(task.status) ? task.status : "open";
  }
  useExternalSyncEffect(() => {
    if (resolvedStatus !== null) {
      useInspectorTabsStore.getState().updateTaskStatus(taskId, resolvedStatus);
    }
  }, [taskId, resolvedStatus]);

  // One footer through loading and reading, by its key: a menu opened in it
  // stays open when the task arrives.
  const agendaFooter = (
    <TaskAgendaFooter key="agenda-footer" query={taskQuery} taskId={taskId} />
  );

  if (creationStatus === "pending" || isLoading) {
    return (
      <div className="bg-background flex h-full min-w-0 flex-1 flex-col">
        <TaskHeader onClose={handleClose}>
          <Skeleton className="h-4 w-32" />
        </TaskHeader>
        <div className="space-y-3 px-4 py-3">
          <Skeleton className="h-7 w-full" />
          <Skeleton className="h-7 w-full" />
          <Skeleton className="h-7 w-3/4" />
        </div>
        <div className="flex-1" />
        {agendaFooter}
      </div>
    );
  }

  // Read before it was deleted, the task still sits in the cache.
  if (!task || taskMissing(taskError)) {
    return (
      <div className="bg-background flex h-full min-w-0 flex-1 flex-col">
        <UnreadTask onClose={handleClose} query={taskQuery} taskId={taskId} />
        {agendaFooter}
      </div>
    );
  }

  const currentStatus = isTaskStatus(task.status) ? task.status : "open";
  const currentPriority = isTaskPriority(task.priority)
    ? task.priority
    : "none";
  const currentItemType = isListItemType(task.listItemType)
    ? task.listItemType
    : "task";

  const dueDate =
    chosen.workingTargetDate === undefined
      ? task.dueDate
      : chosen.workingTargetDate;
  const editable = canUpdate && !task.readOnly;

  // Drop assignees/links whose related record is null (e.g. a deleted user or
  // entity) so downstream components can rely on a non-null relation.
  const assignees = task.assignees.filter(
    (a): a is typeof a & { user: NonNullable<typeof a.user> } =>
      a.user !== null,
  );
  const linkedFrom = task.linksAsSource.filter(
    (
      link,
    ): link is typeof link & {
      targetEntity: NonNullable<typeof link.targetEntity>;
    } => link.targetEntity !== null,
  );
  const linkedTo = task.linksAsTarget.filter(
    (
      link,
    ): link is typeof link & {
      sourceEntity: NonNullable<typeof link.sourceEntity>;
    } => link.sourceEntity !== null,
  );
  const workflow = env.VITE_FEATURE_GOVERNED_WORKFLOW
    ? task.workObligation
    : null;
  const shownHardDeadline =
    chosen.hardDeadline === undefined
      ? (workflow?.hardDeadlineDate ?? null)
      : chosen.hardDeadline.hardDeadlineDate;
  const hardDeadlineOverdue = isHardDeadlineOverdue(
    toISODate(shownHardDeadline),
    workflow?.status,
    today,
  );
  const sourceLabel = (() => {
    if (!workflow) {
      return "";
    }
    if (workflow.sourceDescription) {
      return workflow.sourceDescription;
    }
    switch (workflow.sourceType) {
      case "manual":
        return t("sourceTypeValues.manual");
      case "calendar":
        return t("sourceTypeValues.calendar");
      case "email":
        return tCommon("email");
      case "document":
        return tCommon("document");
      case "court":
        return tCommon("court");
      case "import":
        return tCommon("import");
      case "api":
        return t("sourceTypeValues.api");
      case "flow":
        return tCommon("workflow");
      default: {
        workflow.sourceType satisfies never;
        return panic(`Unhandled source type: ${String(workflow.sourceType)}`);
      }
    }
  })();

  return (
    <div className="bg-background flex h-full min-w-0 flex-1 flex-col">
      <TaskHeader onClose={handleClose}>
        <TruncatedText className="text-sm font-medium">
          {isNewTask ? t("newTask") : t("workTypeValues.task")}
        </TruncatedText>
      </TaskHeader>

      <ScrollArea className="flex-1">
        {taskQuery.isRefetchError && (
          <QueryViewFeedback view={queryView(taskQuery)} />
        )}
        {/* Editable task name */}
        <div className="px-4 pt-3 pb-2">
          {editable ? (
            <TaskNameField
              autoEdit={isNewTask || (!!task.parentId && !task.name.trim())}
              tabId={taskId}
              name={task.name}
              updatedAt={task.updatedAt ?? task.createdAt}
              onRename={handleRename}
            />
          ) : (
            <TaskName className="wrap-anywhere" name={task.name} />
          )}
        </div>

        <div className="flex flex-wrap gap-2 px-4 pb-4">
          <StatusSelect
            disabled={!editable}
            onChange={handleStatusChange}
            value={currentStatus}
          />
          <PrioritySelect
            disabled={!editable}
            onChange={handlePriorityChange}
            value={currentPriority}
          />
        </div>
        <MetadataGrid>
          <TaskFacts>
            <ParentTaskRow task={task} workspaceId={workspaceId} />
            <TaskDueDate
              disabled={!editable}
              value={dueDate}
              status={currentStatus}
              onChange={handleDueDateChange}
            />
            <MetadataRow as="div" label={tCommon("matter")}>
              {matter.type === "items" && (
                <MatterRef
                  matter={matter.items}
                  className="flex items-baseline text-sm"
                  iconClassName="self-center"
                />
              )}
              <QueryViewFeedback view={matter} />
            </MetadataRow>
            <MetadataRow
              as="div"
              label={labels("internalLibrary.contributors.people")}
            >
              <AssigneePicker
                readOnly={!editable}
                assignees={assignees}
                taskId={taskId}
                workspaceId={workspaceId}
              />
            </MetadataRow>
          </TaskFacts>
          {workflow &&
            ((workflow.status === "awaiting_acknowledgement" &&
              workflow.ownerUserId === userId) ||
              workflow.status === "completed" ||
              workflow.status === "cancelled" ||
              hardDeadlineOverdue) && (
              <div className="border-t px-4 py-3">
                {workflow.status === "awaiting_acknowledgement" &&
                  workflow.ownerUserId === userId && (
                    <div className="bg-warning/10 mb-3 flex items-center gap-2 rounded-md p-2 text-sm">
                      <InboxIcon className="text-warning size-4 shrink-0" />
                      <span className="min-w-0 flex-1">
                        {t("acknowledgementRequired")}
                      </span>
                      <Button
                        disabled={workflowActionMutation.isPending}
                        disabledReason={tCommon("saving")}
                        onClick={() =>
                          workflowActionMutation.mutate({
                            action: { type: "acknowledge" },
                            workspaceId,
                            entityId: taskId,
                          })
                        }
                        size="sm"
                      >
                        {t("acknowledge")}
                      </Button>
                    </div>
                  )}

                <div className="flex flex-wrap gap-2">
                  {(workflow.status === "completed" ||
                    workflow.status === "cancelled") && (
                    <Button
                      disabled={workflowActionMutation.isPending}
                      disabledReason={tCommon("saving")}
                      onClick={() =>
                        workflowActionMutation.mutate({
                          action: { type: "transition", action: "reopen" },
                          workspaceId,
                          entityId: taskId,
                        })
                      }
                      size="sm"
                      variant="outline"
                    >
                      <RotateCcwIcon />
                      {t("reopenWork")}
                    </Button>
                  )}
                  {hardDeadlineOverdue && (
                    <span className="text-destructive flex items-center gap-1 text-xs">
                      <ShieldAlertIcon className="size-3.5" />
                      {t("hardDeadlineOverdue")}
                    </span>
                  )}
                </div>
              </div>
            )}

          <TaskActionRow
            // A first subtask still being saved, or refused, stays reachable.
            subtasks={Math.max(
              task.children.length,
              subtaskQuickAdd.typed.length > 0 ? 1 : 0,
            )}
            links={linkedFrom.length + linkedTo.length}
            section={section}
            toggle={toggle}
          >
            {!task.readOnly && (
              <TaskAddMenu
                triggerId={subtaskQuickAdd.triggerId}
                onAddSubtask={() => {
                  setSection("subtasks");
                  subtaskQuickAdd.open();
                }}
                onPickLink={() => setSection("pickLink")}
              />
            )}
          </TaskActionRow>
          {section === "pickLink" && editable && (
            <TaskLinkPicker
              workspaceId={workspaceId}
              taskId={taskId}
              linkedIds={
                new Set([
                  ...linkedFrom.map((link) => link.targetEntity.id),
                  ...linkedTo.map((link) => link.sourceEntity.id),
                ])
              }
              onLinked={() => setSection("details")}
              onCancel={() => setSection(null)}
            />
          )}
          {section === "subtasks" && (
            <SubtasksSection
              workspaceId={workspaceId}
              onToggle={handleSubtaskToggle}
              editable={editable}
              subtasks={task.children}
              quickAdd={subtaskQuickAdd}
            />
          )}
          {section === "details" && (
            <MetadataGrid>
              <LinksSection
                workspaceId={workspaceId}
                linkedFrom={linkedFrom}
                linkedTo={linkedTo}
              />
              <div className="grid grid-cols-subgrid gap-y-2 border-t px-4 py-3">
                <MetadataRow as="div" label={tCommon("edited")}>
                  <time className="text-sm">
                    {format.dateTime(
                      new Date(task.updatedAt ?? task.createdAt).getTime(),
                      {
                        dateStyle: "medium",
                      },
                    )}
                  </time>
                </MetadataRow>
                {legalListsEnabled && openedFromList && (
                  <MetadataRow as="div" label={tCommon("type")}>
                    <ItemTypeSelect
                      placement="inspector"
                      ariaLabel={tCommon("type")}
                      onChange={handleItemTypeChange}
                      value={currentItemType}
                    />
                  </MetadataRow>
                )}

                {workflow && (
                  <>
                    <MetadataRow as="div" label={tCommon("type")}>
                      <WorkTypeSelect
                        onChange={(type) => {
                          if (type) {
                            workflowMutation.mutate({
                              type: "type",
                              value: type,
                            });
                          }
                        }}
                        value={chosen.type ?? workflow.type}
                      />
                    </MetadataRow>

                    <MetadataRow as="div" label={t("owner")}>
                      <OwnerPicker
                        disabled={workflowMutation.isPending}
                        onChange={(ownerUserId) => {
                          const reason = workflowReason.trim();
                          workflowMutation.mutate({
                            type: "owner",
                            value: {
                              ownerUserId,
                              ...(reason ? { reason } : {}),
                            },
                          });
                        }}
                        owner={shownOwner(chosen.owner, workflow.owner)}
                        reason={workflowReason}
                        workspaceId={workspaceId}
                      />
                    </MetadataRow>

                    <MetadataRow as="div" label={t("hardDeadline")}>
                      <DatePickerPopover
                        day="organization"
                        dateInputLabel={t("hardDeadline")}
                        isOverdue={hardDeadlineOverdue}
                        onChange={(next) =>
                          workflowMutation.mutate(
                            hardDeadlineUpdate({
                              saved: workflow.hardDeadlineDate ?? null,
                              chosen: chosen.hardDeadline,
                              next,
                              reason: workflowReason,
                            }),
                          )
                        }
                        value={shownHardDeadline}
                        yearlessDate="next"
                        variant="field"
                      />
                    </MetadataRow>

                    <MetadataRow as="div" label={tCommon("source")}>
                      <span className="text-muted-foreground text-sm">
                        <span dir="auto">{sourceLabel}</span>
                      </span>
                    </MetadataRow>

                    <MetadataRow as="div" label={t("delegationReason")}>
                      <Input
                        aria-label={t("delegationReason")}
                        className="min-h-11"
                        maxLength={WORKFLOW_REASON_MAX_LENGTH}
                        onChange={(event) =>
                          setReasonDraft({ text: event.target.value })
                        }
                        value={workflowReason}
                      />
                    </MetadataRow>
                  </>
                )}
              </div>
              {workflow && workflow.events.length > 0 && (
                <div className="border-t px-4 py-3">
                  <div className="mb-2 flex items-center gap-1.5">
                    <HistoryIcon className="size-3.5" />
                    <Heading level={3} variant="note">
                      {t("activity")}
                    </Heading>
                  </div>
                  <div className="flex flex-col gap-2">
                    {workflow.events.slice(0, 10).map((event) => {
                      const eventLabel = (() => {
                        switch (event.type) {
                          case "created":
                            return t("activityTypes.created");
                          case "owner_assigned":
                            return t("activityTypes.ownerAssigned");
                          case "acknowledged":
                            return t("activityTypes.acknowledged");
                          case "delegated":
                            return t("activityTypes.delegated");
                          case "working_target_changed":
                            return t("activityTypes.workingTargetChanged");
                          case "hard_deadline_changed":
                            return t("activityTypes.hardDeadlineChanged");
                          case "type_changed":
                            return t("activityTypes.typeChanged");
                          case "provenance_changed":
                            return t("activityTypes.provenanceChanged");
                          case "completed":
                            return t("activityTypes.completed");
                          case "reopened":
                            return t("activityTypes.reopened");
                          case "cancelled":
                            return t("activityTypes.cancelled");
                          default: {
                            event.type satisfies never;
                            return panic(
                              `Unhandled type: ${String(event.type)}`,
                            );
                          }
                        }
                      })();
                      return (
                        <div className="flex gap-2 text-xs" key={event.id}>
                          <span className="bg-muted mt-1 size-1.5 shrink-0 rounded-full" />
                          <div className="min-w-0 flex-1">
                            <p>
                              {eventLabel}
                              {event.actor?.name && (
                                <>
                                  {" · "}
                                  <PersonMentionLabel
                                    className="inline-flex align-middle"
                                    mention={event.actor}
                                  />
                                </>
                              )}
                            </p>
                            {event.reason && (
                              <p
                                className="text-muted-foreground wrap-break-word"
                                dir="auto"
                              >
                                {event.reason}
                              </p>
                            )}
                          </div>
                          <time className="text-muted-foreground shrink-0">
                            {format.dateTime(
                              new Date(event.occurredAt).getTime(),
                              DAY_AND_MONTH_FORMAT,
                            )}
                          </time>
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}
            </MetadataGrid>
          )}
        </MetadataGrid>
        <TaskComments taskId={taskId} workspaceId={workspaceId} />
      </ScrollArea>
      {agendaFooter}
    </div>
  );
};
