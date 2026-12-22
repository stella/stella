import type { ReactNode } from "react";

import { Link } from "expo-router";
import { Alert, Platform, View } from "react-native";
import { useFormatter, useTranslations } from "use-intl";

import { TASK_STATUS } from "@stll/api-contract/entity-options";
import type { TaskStatus } from "@stll/api-contract/entity-options";
import { Button } from "@stll/ui/button";
import { Separator } from "@stll/ui/separator";
import { TaskName } from "@stll/ui/task-name";
import { Text } from "@stll/ui/text";

import { EntityKindIcon } from "@/components/entity-kind-icon";
import type { FileAction } from "@/components/file-action-sheet";
import { ChevronDownIcon, ChevronRightIcon } from "@/icons.gen";
import { isKnownEntityKind } from "@/state/matter-entities";
import type { MatterEntity } from "@/state/matter-entities";
import { useUiColors } from "@/theme";

const TASK_STATUSES: ReadonlySet<string> = new Set(Object.values(TASK_STATUS));

const isTaskStatus = (status: string): status is TaskStatus =>
  TASK_STATUSES.has(status);

/** How far each folder level indents its contents. */
const DEPTH_INDENT = 20;

/**
 * One document, folder or task: its name, then its kind (or a task's
 * status) and the day it last changed. A date, not "2 days ago": Hermes,
 * the app's JavaScript engine, cannot format relative times. A row inside
 * folders is indented by its depth; a folder shows whether it is open. A
 * list that spans matters, such as search, names the matter first.
 */
export const EntityRow = ({
  context,
  depth,
  entity,
  folder,
  leadingIcon,
  fileActions,
  onPress,
}: {
  /** The matter the row sits in, where the list spans matters. */
  context?: string | null | undefined;
  depth: number;
  entity: MatterEntity;
  folder: { open: boolean } | null;
  leadingIcon?: ReactNode;
  fileActions?:
    { workspaceId: string; show: (action: FileAction) => void } | undefined;
  onPress: () => void;
}) => {
  const t = useTranslations("matter");
  const tabs = useTranslations("tabs");
  const ui = useUiColors();
  const format = useFormatter();
  const changedAt = entity.updatedAt ?? entity.createdAt;
  const label = (() => {
    const { kind, status } = entity;
    if (kind === "task" && typeof status === "string" && isTaskStatus(status)) {
      return t(`status.${status}`);
    }
    // A document names its file's format ("PDF", "DOCX") rather than its kind.
    if (entity.format?.label !== undefined) {
      return entity.format.label;
    }
    return isKnownEntityKind(kind) ? t(`kind.${kind}`) : undefined;
  })();
  const details = [
    context === null || context === "" ? undefined : context,
    label,
    t("updated", {
      time: format.dateTime(new Date(changedAt), {
        day: "numeric",
        month: "short",
      }),
    }),
  ].filter((detail): detail is string => detail !== undefined);

  const rename = () => fileActions?.show({ type: "rename", file: entity });
  const move = () => fileActions?.show({ type: "move", file: entity });
  const nativeMenu = Platform.OS === "ios" && fileActions !== undefined;
  const row = (
    <Button
      accessibilityActions={
        fileActions
          ? [
              { name: "rename", label: t("fileActions.rename") },
              { name: "move", label: t("fileActions.move") },
            ]
          : undefined
      }
      onAccessibilityAction={({ nativeEvent }) => {
        if (nativeEvent.actionName === "rename") {
          rename();
        }
        if (nativeEvent.actionName === "move") {
          move();
        }
      }}
      onLongPress={
        !fileActions || nativeMenu
          ? undefined
          : () =>
              Alert.alert(entity.name || t("untitled"), undefined, [
                { text: t("fileActions.rename"), onPress: rename },
                { text: t("fileActions.move"), onPress: move },
                { text: tabs("close"), style: "cancel" },
              ])
      }
      accessibilityState={
        folder === null ? undefined : { expanded: folder.open }
      }
      {...(nativeMenu ? {} : { onPress })}
      size="row"
      variant="ghost"
    >
      <Separator className="absolute inset-x-0 bottom-0" />
      <View
        className="flex-1 flex-row gap-3"
        style={{ paddingStart: depth * DEPTH_INDENT }}
      >
        <View className="pt-0.5">
          {leadingIcon ?? (
            <EntityKindIcon
              color={ui.mutedForeground}
              format={entity.format}
              kind={entity.kind}
            />
          )}
        </View>
        <View className="flex-1 gap-0.5">
          {entity.kind === "task" ? (
            <TaskName name={entity.name} numberOfLines={2} variant="rowTitle" />
          ) : (
            <Text numberOfLines={2} variant="rowTitle">
              {entity.name === null || entity.name === ""
                ? t("untitled")
                : entity.name}
            </Text>
          )}
          <Text numberOfLines={1} variant="caption">
            {details.join(" · ")}
          </Text>
        </View>
        {folder === null ? null : (
          <View className="self-center">
            {folder.open ? (
              <ChevronDownIcon color={ui.mutedForeground} size={16} />
            ) : (
              <ChevronRightIcon color={ui.mutedForeground} size={16} />
            )}
          </View>
        )}
      </View>
    </Button>
  );
  if (!nativeMenu) {
    return row;
  }
  return (
    <Link
      asChild
      href={{
        pathname: "/document/[workspaceId]/[entityId]",
        params: {
          workspaceId: fileActions.workspaceId,
          entityId: entity.entityId,
          ...(entity.name === null ? {} : { name: entity.name }),
        },
      }}
    >
      <Link.Trigger>{row}</Link.Trigger>
      <Link.Menu>
        <Link.MenuAction icon="pencil" onPress={rename}>
          {t("fileActions.rename")}
        </Link.MenuAction>
        <Link.MenuAction icon="folder" onPress={move}>
          {t("fileActions.move")}
        </Link.MenuAction>
      </Link.Menu>
    </Link>
  );
};
