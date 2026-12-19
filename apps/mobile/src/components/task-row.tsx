import { Link, useRouter } from "expo-router";
import { View } from "react-native";
import { useFormatter, useTranslations } from "use-intl";

import { TASK_STATUS } from "@stll/api-contract/entity-options";
import { Button } from "@stll/ui/button";
import { Separator } from "@stll/ui/separator";
import { TaskName } from "@stll/ui/task-name";
import { Text } from "@stll/ui/text";

import { useCan } from "@/components/role";
import { useLayout, useSelection } from "@/components/selection";
import { SwipeRow } from "@/components/swipe-row";
import { useTaskStatus } from "@/components/use-task-status";
import { WriteFailureNotice } from "@/components/write-failure";
import type { AccessTokenSource } from "@/connection/session";
import { CircleCheckIcon, CircleIcon, RotateCcwIcon } from "@/icons.gen";
import type { TaskSummary } from "@/state/tasks";
import { useUiColors } from "@/theme";

/**
 * One task: its name, then its matter and the day it is due, the day
 * in the destructive colour once it has passed. Tapping it opens the task
 * over its matter, as a matter's own list does, or beside the list where
 * the window has two columns. Swiping it marks it done, or open again once
 * done; holding it offers that too, or opening its matter.
 */
export const TaskRow = ({
  last = false,
  overdue,
  showMatter,
  source,
  task,
}: {
  last?: boolean;
  overdue: boolean;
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
  });
  const statusLabel = closed ? t("reopen") : t("markDone");
  // A role that cannot edit tasks sees them, without the change.
  const canEdit = useCan({ entity: ["update"] });
  const selection = useSelection();
  const open = layout.usesSplitView && selection.task?.entityId === task.id;
  const ui = useUiColors();
  const due =
    task.dueDate === null || task.dueDate === undefined
      ? undefined
      : t("dueOn", {
          // A calendar day: read at noon so no time zone moves it.
          day: format.dateTime(new Date(`${task.dueDate}T12:00:00`), {
            day: "numeric",
            month: "short",
          }),
        });

  return (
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
            if (layout.usesSplitView) {
              event.preventDefault();
              selection.select("task", {
                entityId: task.id,
                workspaceId: task.matterId,
              });
            }
          }}
        >
          <Link.Trigger>
            <Button
              {...accessibility}
              accessibilityState={{ selected: open }}
              size="row"
              variant="ghost"
            >
              {last ? null : (
                <Separator className="absolute inset-x-0 bottom-0" />
              )}
              <View className="flex-1 flex-row gap-3">
                <Button
                  accessibilityLabel={statusLabel}
                  accessibilityRole="checkbox"
                  accessibilityState={{ checked: closed }}
                  className="self-start border-0 pt-0.5"
                  disabled={saving || !canEdit}
                  hitSlop={10}
                  onPress={(event) => {
                    event.stopPropagation();
                    change();
                  }}
                  variant="plain"
                >
                  {closed ? (
                    <CircleCheckIcon color={ui.successForeground} size={18} />
                  ) : (
                    <CircleIcon color={ui.mutedForeground} size={18} />
                  )}
                </Button>
                <View className="flex-1 gap-0.5">
                  <TaskName
                    name={task.name}
                    numberOfLines={2}
                    variant="rowTitle"
                  />
                  <Text numberOfLines={1} variant="caption">
                    {showMatter ? task.matterName : null}
                    {due === undefined ? null : (
                      <>
                        {showMatter ? " · " : null}
                        <Text
                          style={
                            overdue
                              ? { color: ui.destructiveForeground }
                              : undefined
                          }
                          variant="caption"
                        >
                          {due}
                        </Text>
                      </>
                    )}
                  </Text>
                  <WriteFailureNotice
                    failure={failure}
                    message={t("statusFailed")}
                  />
                </View>
              </View>
            </Button>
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
};
