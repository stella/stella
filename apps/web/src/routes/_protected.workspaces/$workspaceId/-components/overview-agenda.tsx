import { Link } from "@tanstack/react-router";
import { useTranslations } from "use-intl";

import { TASK_STATUS } from "@stll/api-contract";
import { Temporal } from "@stll/time";
import { Button } from "@stll/ui/button";
import { EntityActions, EntityActionsButton } from "@stll/ui/entity-actions";
import { HEADING_VARIANT_CLASS_NAMES } from "@stll/ui/heading";
import { CheckCircle2Icon, PlusIcon, SquareCheckIcon } from "@stll/ui/icons";
import {
  ListEmpty,
  ListGroupCount,
  ListItem,
  ListItemActions,
  ListItemContent,
} from "@stll/ui/list";
import {
  List,
  ListGroup,
  ListGroupAction,
  ListGroupHeader,
  ListGroupHeading,
  ListGroupTitle,
} from "@stll/ui/list-shell";
import { TaskName, useTaskDisplayName } from "@stll/ui/task-name";
import { TruncatedText } from "@stll/ui/truncated-text";
import { cn } from "@stll/ui/utils";

import { useInspectorTabsStore } from "@/components/inspector/inspector-tabs-store";
import { PersonMentionLabel } from "@/components/person-mention-label";
import Tooltip from "@/components/tooltip";
import { EntityKindIcon } from "@/components/workspaces/entity-kind-icon";
import { isTaskStatus } from "@/components/workspaces/tasks/task-detail-constants";
import {
  useTaskStatusAction,
  useTaskStatusChange,
} from "@/components/workspaces/tasks/task-status-menu";
import { usePermissions } from "@/hooks/use-permissions";
import { useSingleFlight } from "@/hooks/use-single-flight";
import { useFormatter } from "@/i18n/formatting-context";
import { detached } from "@/lib/detached";
import { useIsPastOrganizationDay } from "@/lib/organization/organization-today";
import { DAY_AND_MONTH_FORMAT } from "@/lib/relative-time";
import { useCreateTask } from "@/lib/workspaces/mutations/tasks";
import { OVERVIEW_AGENDA_LEAD_CLASS } from "@/routes/_protected.workspaces/$workspaceId/-components/overview-view.pending";

type AgendaTask = {
  updatedAt: string;
  assignedTo: string | null;
  assignedToDeletedAt: string | null;
  assignedToImage: string | null;
  dueDate: string | null;
  entityId: string;
  name: string;
  status: string | null;
};

const toDateTimeEpoch = (value: string): number => {
  if (/^\d{4}-\d{2}-\d{2}$/u.test(value)) {
    return Temporal.PlainDate.from(value).toZonedDateTime({
      plainTime: Temporal.PlainTime.from("00:00"),
      timeZone: "UTC",
    }).epochMilliseconds;
  }
  return Temporal.Instant.from(value).epochMilliseconds;
};

type OverviewAgendaProps = {
  tasks: readonly AgendaTask[];
  /** The matter's Tasks view; absent when the matter has none. */
  tasksViewId: string | undefined;
  totalCount: number;
  workspaceId: string;
};

export const OverviewAgenda = ({
  tasks,
  tasksViewId,
  totalCount,
  workspaceId,
}: OverviewAgendaProps) => {
  const t = useTranslations();
  const format = useFormatter();
  const createTask = useCreateTask();
  const createTaskOnce = useSingleFlight();
  const canCreate = usePermissions({ entity: ["create"] });
  const canUpdate = usePermissions({ entity: ["update"] });
  const create = () => {
    detached(
      createTaskOnce.runSettled((onSettled) => {
        createTask.mutate(workspaceId, { onSettled });
      }),
      "overview-agenda.create-task",
    );
  };
  return (
    <EntityActions
      actions={
        canCreate
          ? [
              {
                label: t("tasks.newTask"),
                icon: <EntityKindIcon kind="task" />,
                disabled: createTaskOnce.pending,
                onClick: create,
              },
            ]
          : []
      }
      label={t("tasks.newTask")}
      render={<ListGroup />}
    >
      <ListGroupHeader>
        <ListGroupHeading>
          <ListGroupTitle>
            {t("workspaces.overview.upcomingTasks")}
            {totalCount > 0 && (
              <ListGroupCount count={format.number(totalCount)} />
            )}
          </ListGroupTitle>
        </ListGroupHeading>
        <ListGroupAction>
          {tasksViewId !== undefined && totalCount > tasks.length && (
            <Button
              render={
                <Link
                  params={{ workspaceId, viewId: tasksViewId }}
                  to="/workspaces/$workspaceId/$viewId"
                />
              }
              size="sm"
              variant="ghost"
            >
              {t("common.showAll")}
            </Button>
          )}
          {canCreate && (
            <Button
              disabled={createTaskOnce.pending}
              disabledReason={t("common.creating")}
              onClick={create}
              size="sm"
              variant="ghost"
            >
              <PlusIcon />
              {t("common.add")}
            </Button>
          )}
        </ListGroupAction>
      </ListGroupHeader>
      <List>
        {tasks.length === 0 && (
          <ListEmpty>{t("workspaces.overview.noUpcomingTasks")}</ListEmpty>
        )}
        {tasks.map((task, index) => (
          <AgendaRow
            canUpdate={canUpdate}
            isLead={index === 0}
            key={task.entityId}
            task={task}
            workspaceId={workspaceId}
          />
        ))}
      </List>
    </EntityActions>
  );
};

type AgendaRowProps = {
  canUpdate: boolean;
  /** The agenda is ordered by deadline, so its first row leads the page. */
  isLead: boolean;
  task: AgendaTask;
  workspaceId: string;
};

const AgendaRow = ({
  canUpdate,
  isLead,
  task,
  workspaceId,
}: AgendaRowProps) => {
  const t = useTranslations();
  const format = useFormatter();
  const isPast = useIsPastOrganizationDay();
  const statusAction = useTaskStatusAction(workspaceId);
  const { label } = useTaskDisplayName(task.name);
  const open = () =>
    useInspectorTabsStore.getState().openTask({
      taskId: task.entityId,
      workspaceId,
      label: task.name,
    });
  const shownStatus = isTaskStatus(task.status) ? task.status : "open";
  const changeStatus = useTaskStatusChange(workspaceId);
  const completing = useSingleFlight();
  const complete = () =>
    detached(
      completing.run(
        async () =>
          await changeStatus(
            task.entityId,
            TASK_STATUS.DONE,
            shownStatus,
            task.updatedAt,
          ),
      ),
      "overview-agenda.complete-task",
    );
  const isOverdue = task.dueDate !== null && isPast(task.dueDate);
  const status = statusAction(task.entityId, shownStatus, task.updatedAt);
  const due = task.dueDate !== null && (
    <span
      className={cn(
        "shrink-0 text-sm",
        isOverdue ? "text-destructive-foreground" : "text-muted-foreground",
      )}
    >
      {format.dateTime(toDateTimeEpoch(task.dueDate), {
        ...DAY_AND_MONTH_FORMAT,
        timeZone: "UTC",
      })}
      {isOverdue && ` · ${t("tasks.overdue")}`}
    </span>
  );
  return (
    <EntityActions
      actions={[
        { label, icon: <SquareCheckIcon />, onClick: open },
        ...(canUpdate ? [status] : []),
      ]}
      label={t("common.actions")}
    >
      <ListItem className="relative isolate" surface="pressable">
        {canUpdate ? (
          <Tooltip
            content={t("tasks.markDone")}
            render={
              <Button
                aria-label={t("tasks.markDone")}
                // Above the title's click area, which covers the whole row.
                className="group/done relative z-10"
                onClick={complete}
                size="icon"
                variant="ghost"
              >
                <span className="contents group-hover/done:hidden">
                  {status.icon}
                </span>
                <CheckCircle2Icon className="text-success hidden size-4 group-hover/done:block" />
              </Button>
            }
          />
        ) : (
          <span className="grid size-9 shrink-0 place-items-center sm:size-8">
            {status.icon}
          </span>
        )}
        <ListItemContent>
          <div
            className={cn(
              isLead ? OVERVIEW_AGENDA_LEAD_CLASS : "flex min-w-0 flex-col",
            )}
          >
            <Button
              className="static min-w-0 justify-start after:absolute after:inset-0"
              onClick={open}
              variant="plain"
            >
              <TruncatedText
                className={cn(
                  "min-w-0",
                  isLead
                    ? HEADING_VARIANT_CLASS_NAMES.title
                    : "text-sm font-medium",
                )}
                lines={isLead ? 2 : 1}
                render={<span />}
              >
                <TaskName name={task.name} />
              </TruncatedText>
            </Button>
            {isLead && due}
          </div>
        </ListItemContent>
        <ListItemActions className="relative">
          {task.assignedTo !== null && (
            <span className="text-muted-foreground hidden text-sm @xl/overview:block">
              <PersonMentionLabel
                mention={{
                  name: task.assignedTo,
                  image: task.assignedToImage,
                  deletedAt: task.assignedToDeletedAt,
                }}
              />
            </span>
          )}
          {!isLead && due}
          <EntityActionsButton />
        </ListItemActions>
      </ListItem>
    </EntityActions>
  );
};
