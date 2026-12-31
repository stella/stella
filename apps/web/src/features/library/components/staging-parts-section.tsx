import { type KeyboardEvent, type RefObject, useRef, useState } from "react";
import { flushSync } from "react-dom";

import { combine } from "@atlaskit/pragmatic-drag-and-drop/utils/combine";
import { preserveOffsetOnSource } from "@atlaskit/pragmatic-drag-and-drop/utils/preserve-offset-on-source";
import { setCustomNativeDragPreview } from "@atlaskit/pragmatic-drag-and-drop/utils/set-custom-native-drag-preview";
import { panic } from "better-result";
import { useTranslations } from "use-intl";

import type {
  LibraryImportPlannedPart,
  LibraryImportWarning,
} from "@stll/api-contract/library-import-plan";
import { Badge } from "@stll/ui/badge";
import { Button } from "@stll/ui/button";
import { useExternalSyncEffect, useLatestCallback } from "@stll/ui/effects";
import {
  AlertTriangleIcon,
  FileTextIcon,
  GripVerticalIcon,
  XIcon,
} from "@stll/ui/icons";
import { Input } from "@stll/ui/input";
import { ScrollArea } from "@stll/ui/scroll-area";
import { TruncatedText } from "@stll/ui/truncated-text";
import { cn } from "@stll/ui/utils";

import { useAnnounceMovedItem } from "@/components/drag-and-drop-live-region";
import {
  withDragAnnouncementData,
  withDropAnnouncementData,
} from "@/components/drag-and-drop-live-region.logic";
import { filenameAddsToLabel } from "@/features/library/book-files";
import { useFormatter } from "@/i18n/formatting-context";
import {
  draggable,
  dropTargetForElements,
} from "@/lib/drag-and-drop/element-registration";

type StagedPart = Pick<
  LibraryImportPlannedPart,
  "fileIndex" | "logicalPartId" | "filename" | "partLabel" | "warnings"
>;

/** The payload of a dragged row: the file, which keeps its number for good. */
const PART_DRAG_TYPE = "stella/library-import-part";

const nameOfPart = ({ partLabel, filename }: StagedPart) =>
  partLabel.trim() || filename;

const keyOfWarning = (warning: LibraryImportWarning) =>
  warning.kind === "duplicate_file"
    ? `${warning.kind}:${warning.existingWorkTitle}`
    : `${warning.kind}:${String(warning.number)}`;

const WarningText = ({ warning }: { warning: LibraryImportWarning }) => {
  const t = useTranslations();
  switch (warning.kind) {
    case "duplicate_file":
      return t("internalLibrary.importWarningDuplicateFile", {
        title: warning.existingWorkTitle,
      });
    case "duplicate_number":
      return t("internalLibrary.importWarningDuplicateNumber", {
        number: warning.number,
      });
    case "missing_number":
      return t("internalLibrary.importWarningMissingNumber", {
        number: warning.number,
      });
    default:
      warning satisfies never;
      return panic("Unhandled import warning");
  }
};

const PartWarnings = ({ warnings }: { warnings: StagedPart["warnings"] }) =>
  warnings.length > 0 ? (
    <div className="flex flex-wrap gap-1">
      {warnings.map((warning) => (
        <Badge key={keyOfWarning(warning)}>
          <WarningText warning={warning} />
        </Badge>
      ))}
    </div>
  ) : null;

type StagedPartRowProps = {
  part: StagedPart;
  index: number;
  onDropPart: (fileIndex: number, index: number) => void;
  onStepPart: (index: number, delta: -1 | 1) => void;
  onRenamePart: (index: number, nextLabel: string) => void;
  onRemovePart: (index: number) => void;
};

/**
 * The handle, the name and the removal share the line of the field; the file
 * name and the warnings stand under the field.
 */
const StagedPartRow = ({
  part,
  index,
  onDropPart,
  onStepPart,
  onRenamePart,
  onRemovePart,
}: StagedPartRowProps) => {
  const t = useTranslations();
  const [row, setRow] = useState<HTMLLIElement | null>(null);
  const [handle, setHandle] = useState<HTMLButtonElement | null>(null);
  const [isDropTarget, setIsDropTarget] = useState(false);
  const { fileIndex } = part;
  const name = nameOfPart(part);
  const handleDrop = useLatestCallback((dragged: number) =>
    onDropPart(dragged, index),
  );
  useExternalSyncEffect(() => {
    if (!row || !handle) {
      return undefined;
    }
    return combine(
      draggable({
        element: row,
        dragHandle: handle,
        getInitialData: () =>
          withDragAnnouncementData({ type: PART_DRAG_TYPE, fileIndex }, name),
        onGenerateDragPreview: ({ location, nativeSetDragImage }) => {
          setCustomNativeDragPreview({
            nativeSetDragImage,
            getOffset: preserveOffsetOnSource({
              element: row,
              input: location.current.input,
            }),
            render: ({ container }) => {
              const clone = row.cloneNode(true);
              if (!(clone instanceof HTMLElement)) {
                return;
              }
              clone.style.width = `${row.getBoundingClientRect().width}px`;
              container.append(clone);
            },
          });
        },
      }),
      dropTargetForElements({
        element: row,
        canDrop: ({ source }) =>
          source.data["type"] === PART_DRAG_TYPE &&
          source.data["fileIndex"] !== fileIndex,
        getData: () => withDropAnnouncementData({}, { type: "reorder", name }),
        onDragEnter: () => setIsDropTarget(true),
        onDragLeave: () => setIsDropTarget(false),
        onDrop: ({ source }) => {
          setIsDropTarget(false);
          const dragged = source.data["fileIndex"];
          if (typeof dragged === "number") {
            handleDrop(dragged);
          }
        },
      }),
    );
  }, [row, handle, fileIndex, name, handleDrop]);

  const handleKeyDown = (event: KeyboardEvent) => {
    if (event.key === "ArrowUp") {
      event.preventDefault();
      onStepPart(index, -1);
    }
    if (event.key === "ArrowDown") {
      event.preventDefault();
      onStepPart(index, 1);
    }
  };

  const showsFilename = filenameAddsToLabel(part);
  return (
    <li
      className={cn(
        "bg-popover grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-x-1 px-2 py-2 text-xs first:rounded-t-md last:rounded-b-md",
        isDropTarget && "ring-primary ring-2 ring-inset",
      )}
      ref={setRow}
    >
      <Button
        aria-label={t("internalLibrary.reorderPart", { name })}
        className="cursor-grab touch-none"
        data-part-action="reorder"
        onKeyDown={handleKeyDown}
        ref={setHandle}
        size="icon-sm"
        variant="ghost"
      >
        <GripVerticalIcon />
      </Button>
      <Input
        aria-label={t("internalLibrary.partTitlePlaceholder")}
        onChange={(event) => onRenamePart(index, event.target.value)}
        placeholder={t("internalLibrary.partTitlePlaceholder")}
        size="sm"
        value={part.partLabel}
      />
      <Button
        aria-label={t("common.delete")}
        data-part-action="remove"
        onClick={() => onRemovePart(index)}
        size="icon-sm"
        variant="ghost"
      >
        <XIcon />
      </Button>
      {showsFilename || part.warnings.length > 0 ? (
        <div className="col-[2/-1] mt-1 flex min-w-0 flex-col items-start gap-1 px-2.5">
          {showsFilename ? (
            <TruncatedText className="text-muted-foreground text-2xs">
              {part.filename}
            </TruncatedText>
          ) : null}
          <PartWarnings warnings={part.warnings} />
        </div>
      ) : null}
    </li>
  );
};

type StagingPartsSectionProps = {
  parts: readonly StagedPart[];
  warnings: readonly LibraryImportWarning[];
  /** What stands after the parts; it takes the focus when the list goes. */
  followingRef: RefObject<HTMLElement | null>;
  onMovePart: (from: number, to: number) => void;
  onRenamePart: (index: number, nextLabel: string) => void;
  onRemovePart: (index: number) => void;
};

export const StagingPartsSection = ({
  parts,
  warnings,
  onMovePart,
  onRenamePart,
  onRemovePart,
  followingRef,
}: StagingPartsSectionProps) => {
  const t = useTranslations();
  const format = useFormatter();
  const onlyPart = parts.length === 1 ? parts.at(0) : undefined;
  const announceMoved = useAnnounceMovedItem();
  const listRef = useRef<HTMLUListElement>(null);

  const focusAction = (index: number, action: "reorder" | "remove") =>
    listRef.current?.children
      .item(index)
      ?.querySelector<HTMLElement>(`[data-part-action="${action}"]`)
      ?.focus();

  const dropPart = (fileIndex: number, index: number) => {
    const from = parts.findIndex((part) => part.fileIndex === fileIndex);
    if (from !== -1) {
      onMovePart(from, index);
    }
  };
  // A moved or removed row takes the focus with it, so the change is on the
  // page before the focus is given to what stands there.
  const stepPart = (index: number, delta: -1 | 1) => {
    const part = parts.at(index);
    const target = index + delta;
    if (part === undefined || target < 0 || target >= parts.length) {
      return;
    }
    flushSync(() => onMovePart(index, target));
    focusAction(target, "reorder");
    announceMoved({
      name: nameOfPart(part),
      index: target,
      total: parts.length,
    });
  };
  const removePart = (index: number) => {
    const left = parts.length - 1;
    flushSync(() => onRemovePart(index));
    if (left > 1) {
      focusAction(Math.min(index, left - 1), "remove");
      return;
    }
    followingRef.current
      ?.querySelector<HTMLElement>("button, input:not(:disabled)")
      ?.focus();
  };

  return (
    <>
      {warnings.length > 0 ? (
        <div className="bg-muted-subtle flex flex-col gap-1 rounded-md border px-3 py-2 text-xs">
          {warnings.slice(0, 4).map((warning) => (
            <div
              key={keyOfWarning(warning)}
              className="flex items-center gap-1.5"
            >
              <AlertTriangleIcon className="text-muted-foreground size-3.5 shrink-0" />
              <span>
                <WarningText warning={warning} />
              </span>
            </div>
          ))}
        </div>
      ) : null}

      {onlyPart ? (
        <div className="flex min-w-0 flex-col gap-1.5 text-xs">
          <div className="text-muted-foreground flex min-w-0 items-center gap-2">
            <FileTextIcon className="size-3.5 shrink-0" />
            <TruncatedText>{onlyPart.filename}</TruncatedText>
          </div>
          <PartWarnings warnings={onlyPart.warnings} />
        </div>
      ) : (
        <div className="flex flex-col gap-2">
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium">
              {t("internalLibrary.partsHeading")} ({format.number(parts.length)}
              )
            </span>
            <span className="text-muted-foreground text-2xs">
              {t("internalLibrary.partsOrderHint")}
            </span>
          </div>
          <div className="rounded-md border">
            <ScrollArea className="max-h-56">
              <ul className="divide-y" ref={listRef}>
                {parts.map((part, index) => (
                  <StagedPartRow
                    index={index}
                    key={part.fileIndex}
                    onDropPart={dropPart}
                    onRemovePart={removePart}
                    onRenamePart={onRenamePart}
                    onStepPart={stepPart}
                    part={part}
                  />
                ))}
              </ul>
            </ScrollArea>
          </div>
        </div>
      )}
    </>
  );
};
