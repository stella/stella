import type { ReactNode } from "react";

import { Link } from "expo-router";
import { Alert, Platform, View } from "react-native";
import { useFormatter, useTranslations } from "use-intl";

import { TASK_STATUS } from "@stll/api-contract/entity-options";
import type { TaskStatus } from "@stll/api-contract/entity-options";
import {
  ListItem,
  ListItemContent,
  ListItemMedia,
  ListSurface,
} from "@stll/ui/list";
import type { ListPlace } from "@stll/ui/list";
import { TaskName } from "@stll/ui/task-name";
import { Text } from "@stll/ui/text";

import { DisclosureIcon } from "@/components/direction-icons";
import { EntityKindIcon } from "@/components/entity-kind-icon";
import type { FileAction } from "@/components/file-action-sheet";
import { FileName } from "@/components/file-name";
import { isKnownEntityKind } from "@/state/matter-entities";
import type { MatterEntity } from "@/state/matter-entities";
import { useUiColors } from "@/theme";

const TASK_STATUSES: ReadonlySet<string> = new Set(Object.values(TASK_STATUS));

const isTaskStatus = (status: string): status is TaskStatus =>
  TASK_STATUSES.has(status);

/** How far each folder level indents its contents. */
const DEPTH_INDENT = 20;

/**
 * One document, folder or task: its name, one fact under it and, at its end,
 * the day it last changed. A date, not "2 days ago": Hermes, the app's
 * JavaScript engine, cannot format relative times. A row inside folders is
 * indented by its depth; a folder shows whether it is open.
 */
export const EntityRow = ({
  depth,
  description,
  entity,
  folder,
  leadingIcon,
  fileActions,
  onPress,
  place,
}: {
  depth: number;
  /** The one fact under the name: the matter it sits in, where the list spans
   *  matters, or who changed it. A task without one says its status. */
  description?: string | null | undefined;
  entity: MatterEntity;
  folder: { open: boolean } | null;
  leadingIcon?: ReactNode;
  fileActions?:
    { workspaceId: string; show: (action: FileAction) => void } | undefined;
  onPress: () => void;
  place: ListPlace;
}) => {
  const t = useTranslations("matter");
  const tabs = useTranslations("tabs");
  const ui = useUiColors();
  const format = useFormatter();
  const changedAt = entity.updatedAt ?? entity.createdAt;
  const { kind, status } = entity;
  const taskStatus =
    kind === "task" && typeof status === "string" && isTaskStatus(status)
      ? t(`status.${status}`)
      : undefined;
  // Its icon shows what kind of file it is; a screen reader is told.
  const spokenKind =
    entity.format?.label ??
    (isKnownEntityKind(kind) ? t(`kind.${kind}`) : undefined);
  const changed = format.dateTime(new Date(changedAt), {
    day: "numeric",
    month: "short",
  });

  const rename = () => fileActions?.show({ type: "rename", file: entity });
  const move = () => fileActions?.show({ type: "move", file: entity });
  const nativeMenu = Platform.OS === "ios" && fileActions !== undefined;
  const row = (
    <ListItem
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
      accessibilityValue={{ text: spokenKind }}
      media={
        <View style={{ marginStart: depth * DEPTH_INDENT }}>
          {leadingIcon ?? (
            <ListItemMedia>
              <EntityKindIcon
                color={ui.mutedForeground}
                format={entity.format}
                kind={entity.kind}
              />
            </ListItemMedia>
          )}
        </View>
      }
    >
      <ListItemContent
        description={description || taskStatus}
        title={
          entity.kind === "task" ? (
            <TaskName name={entity.name} numberOfLines={2} variant="rowTitle" />
          ) : (
            <EntityName kind={entity.kind} name={entity.name} />
          )
        }
        trailing={
          <View className="flex-row items-center gap-1.5">
            <Text
              accessibilityLabel={t("updated", { time: changed })}
              variant="caption"
            >
              {changed}
            </Text>
            {folder === null ? null : <Fold open={folder.open} />}
          </View>
        }
      />
    </ListItem>
  );
  if (!nativeMenu) {
    return <ListSurface place={place}>{row}</ListSurface>;
  }
  return (
    <ListSurface place={place}>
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
    </ListSurface>
  );
};

/** Only a document's name ends in an extension. */
const EntityName = ({ kind, name }: Pick<MatterEntity, "kind" | "name">) => {
  const t = useTranslations("matter");
  if (kind === "document" && name !== null && name !== "") {
    return <FileName name={name} variant="rowTitle" />;
  }
  return (
    <Text numberOfLines={2} variant="rowTitle">
      {name || t("untitled")}
    </Text>
  );
};

const Fold = ({ open }: { open: boolean }) => {
  const ui = useUiColors();
  return <DisclosureIcon open={open} color={ui.mutedForeground} size={16} />;
};
