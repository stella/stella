import { Link, useRouter } from "expo-router";
import { useFormatter, useTranslations } from "use-intl";

import { TASK_STATUS } from "@stll/api-contract/entity-options";
import { Button } from "@stll/ui/button";
import {
  ListItem,
  ListItemContent,
  ListLead,
  ListSurface,
} from "@stll/ui/list";
import type { ListPlace } from "@stll/ui/list";
import { TaskName } from "@stll/ui/task-name";
import { Text } from "@stll/ui/text";

import { useCan } from "@/components/role";
import { useLayout, useSelection } from "@/components/selection";
import { SwipeRow } from "@/components/swipe-row";
import { useTaskStatus } from "@/components/use-task-status";
import { WriteFailureNotice } from "@/components/write-failure";
import type { AccessTokenSource } from "@/connection/session";
import { CircleCheckIcon, CircleIcon, RotateCcwIcon } from "@/icons.gen";
import type { TaskDue, TaskSummary } from "@/state/tasks";
import { useUiColors } from "@/theme";

/**
 * One task: its name, its matter under it and at its end the day it is due,
 * in the destructive colour once it has passed. Tapping it opens the task
 * over its matter, as a matter's own list does, or beside the list where
 * the window has two columns. Swiping it marks it done, or open again once
 * done; holding it offers that too, or opening its matter.
 */
export const TaskRow = ({
  due,
  place,
  showMatter,
  source,
  task,
}: {
  /** When it falls due, as the list groups it. */
  due: TaskDue;
  /** Its place in its list, or `lead` as the one task the screen opens with. */
  place: ListPlace | "lead";
  /** Whether it names its matter: not in the matter's own list. */
  showMatter: boolean;
  source: AccessTokenSource;
  task: TaskSummary;
}) => {
  const t = useTranslations("tasks");
  const format = useFormatter();
  const router = useRouter();
  const layout = useLayout();
  const { change, closed, failure, saving } = useTaskStatus({
    from: task,
    matterId: task.matterId,
    source,
    status: task.status ?? TASK_STATUS.OPEN,
    taskId: task.id,
    version: task.updatedAt,
  });
  const statusLabel = closed ? t("reopen") : t("markDone");
  // A role that cannot edit tasks sees them, without the change.
  const canEdit = useCan({ entity: ["update"] });
  const selection = useSelection();
  // Beside the list only on the tasks' own tab; inside a matter, which stands
  // in another tab's columns, a task opens on its own screen.
  const besideList = layout.usesSplitView && showMatter;
  const open = besideList && selection.task?.entityId === task.id;
  const day =
    task.dueDate === null || task.dueDate === undefined
      ? undefined
      : // A calendar day: read at noon so no time zone moves it.
        format.dateTime(new Date(`${task.dueDate}T12:00:00`), {
          day: "numeric",
          month: "short",
        });

  const overdue = due === "overdue";
  const saveFailure = (
    <WriteFailureNotice failure={failure} message={t("statusFailed")} />
  );

  const row = (
    <SwipeRow
      actions={{
        leading:
          saving || !canEdit
            ? null
            : {
                icon: closed ? RotateCcwIcon : CircleCheckIcon,
                label: statusLabel,
                name: "changeStatus",
                run: change,
              },
        trailing: null,
      }}
    >
      {(accessibility) => (
        <Link
          asChild
          href={{
            pathname: "/matter/[workspaceId]/[entityId]",
            params: { entityId: task.id, workspaceId: task.matterId },
          }}
          onPress={(event) => {
            if (besideList) {
              event.preventDefault();
              selection.select("task", {
                entityId: task.id,
                workspaceId: task.matterId,
              });
            }
          }}
        >
          <Link.Trigger>
            {place === "lead" ? (
              <ListLead
                {...accessibility}
                accessibilityState={{ selected: open }}
                description={
                  <>
                    <Text
                      className={overdue ? "text-destructive-foreground" : ""}
                      variant="caption"
                    >
                      {day === undefined
                        ? null
                        : t(overdue ? "overdueOn" : "dueOn", { day })}
                    </Text>
                    {showMatter ? (
                      <Text numberOfLines={1} variant="caption">
                        {task.matterName}
                      </Text>
                    ) : null}
                  </>
                }
                media={
                  <TaskCheck
                    closed={closed}
                    disabled={saving || !canEdit}
                    label={statusLabel}
                    onPress={change}
                  />
                }
                title={
                  <TaskName
                    accessibilityRole="header"
                    name={task.name}
                    variant="title"
                  />
                }
              >
                {saveFailure}
              </ListLead>
            ) : (
              <ListItem
                {...accessibility}
                accessibilityState={{ selected: open }}
                media={
                  <TaskCheck
                    closed={closed}
                    disabled={saving || !canEdit}
                    label={statusLabel}
                    onPress={change}
                  />
                }
              >
                <ListItemContent
                  description={showMatter ? task.matterName : undefined}
                  title={
                    <TaskName
                      name={task.name}
                      numberOfLines={2}
                      variant="rowTitle"
                    />
                  }
                  trailing={
                    day === undefined ? undefined : (
                      <Text
                        accessibilityLabel={t("dueOn", { day })}
                        className={overdue ? "text-destructive-foreground" : ""}
                        variant="caption"
                      >
                        {day}
                      </Text>
                    )
                  }
                >
                  {saveFailure}
                </ListItemContent>
              </ListItem>
            )}
          </Link.Trigger>
          <Link.Menu>
            {canEdit ? (
              <Link.MenuAction
                disabled={saving}
                icon={
                  closed ? "arrow.uturn.backward.circle" : "checkmark.circle"
                }
                onPress={change}
              >
                {statusLabel}
              </Link.MenuAction>
            ) : null}
            <Link.MenuAction
              icon="folder"
              onPress={() => {
                router.push({
                  pathname: "/matter/[workspaceId]",
                  params: { name: task.matterName, workspaceId: task.matterId },
                });
              }}
            >
              {t("openMatter")}
            </Link.MenuAction>
          </Link.Menu>
        </Link>
      )}
    </SwipeRow>
  );
  return place === "lead" ? (
    row
  ) : (
    <ListSurface place={place}>{row}</ListSurface>
  );
};

/**
 * The circle that marks a task done, or open again, in the place other rows
 * have their tile.
 */
const TaskCheck = ({
  closed,
  disabled,
  label,
  onPress,
}: {
  closed: boolean;
  disabled: boolean;
  label: string;
  onPress: () => void;
}) => {
  const ui = useUiColors();
  return (
    <Button
      accessibilityLabel={label}
      accessibilityRole="checkbox"
      accessibilityState={{ checked: closed }}
      className="size-8 items-center justify-center border-0"
      disabled={disabled}
      hitSlop={10}
      onPress={(event) => {
        event.stopPropagation();
        onPress();
      }}
      variant="plain"
    >
      {closed ? (
        <CircleCheckIcon color={ui.successForeground} size={22} />
      ) : (
        <CircleIcon color={ui.mutedForeground} size={22} />
      )}
    </Button>
  );
};
