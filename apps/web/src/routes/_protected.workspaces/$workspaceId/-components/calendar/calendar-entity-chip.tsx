import { useRef } from "react";

import { centerUnderPointer } from "@atlaskit/pragmatic-drag-and-drop/utils/center-under-pointer";
import { setCustomNativeDragPreview } from "@atlaskit/pragmatic-drag-and-drop/utils/set-custom-native-drag-preview";
import { useTranslations } from "use-intl";

import { isTaskStatus } from "@stll/api-contract";
import { CalendarEntryButton } from "@stll/ui/calendar-primitives";
import { useExternalSyncEffect } from "@stll/ui/effects";
import { TaskName, useTaskDisplayName } from "@stll/ui/task-name";
import { Tooltip, TooltipPopup, TooltipTrigger } from "@stll/ui/tooltip";
import { TruncatedText } from "@stll/ui/truncated-text";
import { containedEventHandler } from "@stll/ui/use-contained-handler";
import { cn } from "@stll/ui/utils";

import { withDragAnnouncementData } from "@/components/drag-and-drop-live-region.logic";
import type { DragPreviewData } from "@/components/drag-preview";
import { renderDragPreview } from "@/components/drag-preview";
import { useInspectorTabsStore } from "@/components/inspector/inspector-tabs-store";
import { useFormatter } from "@/i18n/formatting-context";
import { formatDecisionDate } from "@/lib/decision-date";
import { draggable } from "@/lib/drag-and-drop/element-registration";
import { captureInvalidTaskOption } from "@/lib/task-option-telemetry";
import { ENTITY_DRAG_TYPE } from "@/lib/workspaces/drag-constants";
import type { CalendarTask } from "@/lib/workspaces/queries/calendar-tasks";
import { useInspectorFlash } from "@/routes/_protected.workspaces/$workspaceId/-components/hooks/use-inspector-flash";

type CalendarEntityChipProps = {
  entity: CalendarTask;
  isEditable: boolean;
  workspaceId: string;
};

export const CalendarEntityChip = ({
  entity,
  isEditable,
  workspaceId,
}: CalendarEntityChipProps) => {
  const t = useTranslations();
  const format = useFormatter();
  const { label: name } = useTaskDisplayName(entity.name);
  const openTask = useInspectorTabsStore((s) => s.openTask);
  const status = isTaskStatus(entity.status) ? entity.status : null;

  const dragRef = useRef<HTMLButtonElement>(null);

  useInspectorFlash(entity.taskId, dragRef);

  useExternalSyncEffect(() => {
    if (status === null) {
      captureInvalidTaskOption("status");
    }
  }, [status]);

  useExternalSyncEffect(() => {
    const el = dragRef.current;
    if (!el || !isEditable) {
      return undefined;
    }
    return draggable({
      element: el,
      getInitialData: () =>
        withDragAnnouncementData(
          {
            type: ENTITY_DRAG_TYPE,
            entityId: entity.taskId,
            name: entity.name ?? "",
            kind: "task",
            mimeType: null,
          },
          name,
        ),
      onGenerateDragPreview: ({ nativeSetDragImage }) => {
        setCustomNativeDragPreview({
          nativeSetDragImage,
          getOffset: centerUnderPointer,
          render: ({ container }) => {
            const data: DragPreviewData = {
              name,
              kind: "task",
              mimeType: null,
            };
            renderDragPreview(container, data);
          },
        });
      },
    });
  }, [entity.name, entity.taskId, isEditable, name]);

  const handleClick = () => {
    openTask({ taskId: entity.taskId, workspaceId, label: entity.name ?? "" });
  };

  const createdLabel = formatDecisionDate(entity.createdAt, format) ?? "";

  const card = (
    <CalendarEntryButton
      ref={dragRef}
      className={cn(
        "bg-card w-full rounded-sm border px-1.5 py-0.5",
        "hover:bg-accent text-start text-xs",
        isEditable && "cursor-grab active:cursor-grabbing",
      )}
      onClick={containedEventHandler(handleClick)}
    >
      <span className="flex min-w-0 items-center gap-1">
        <TruncatedText hint={false}>
          <TaskName name={entity.name} />
        </TruncatedText>
        {status !== null && (
          <TruncatedText
            className="text-muted-foreground text-2xs ms-auto max-w-1/2 shrink-0"
            hint={false}
          >
            {t(`tasks.statusValues.${status}`)}
          </TruncatedText>
        )}
      </span>
    </CalendarEntryButton>
  );

  return (
    <Tooltip>
      <TooltipTrigger render={<span className="w-full" />}>
        {card}
      </TooltipTrigger>
      <TooltipPopup side="top">
        <div className="flex flex-col gap-0.5 py-0.5">
          <span className="font-medium">
            <TaskName name={entity.name} />
          </span>
          {status !== null && <span>{t(`tasks.statusValues.${status}`)}</span>}
          <span className="text-muted-foreground">
            {t("workspaces.views.calendar.createdAt")}: {createdLabel}
          </span>
        </div>
      </TooltipPopup>
    </Tooltip>
  );
};
