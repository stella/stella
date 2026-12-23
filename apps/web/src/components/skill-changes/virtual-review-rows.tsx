import { type ReactNode, type Ref, useImperativeHandle, useState } from "react";

import { defaultRangeExtractor, useVirtualizer } from "@tanstack/react-virtual";

import { useElementSize } from "@stll/ui/effects-dom";
import { ScrollArea } from "@stll/ui/scroll-area";
import { cn } from "@stll/ui/utils";

import type { FileTextSource } from "./file-comparison-query";
import {
  type ReviewColumns,
  ReviewRow,
  type ReviewRowActions,
} from "./review-rows";
import {
  nextStop,
  type ReviewedFile,
  type ReviewItem,
} from "./skill-changes.logic";

const HEADER_HEIGHT_PX = 40;
const LINE_HEIGHT_PX = 22;
const CHAR_WIDTH_PX = 7;
/** Line numbers and padding beside the text of a line. */
const LINE_GUTTER_PX = 110;
const OVERSCAN_ROWS = 12;

const ROW_HEIGHT_PX = {
  closed: 40,
  end: 16,
  fold: 32,
  header: HEADER_HEIGHT_PX,
  moved: 40,
  other: 40,
  pending: 128,
  replaced: 40,
} as const satisfies Record<Exclude<ReviewItem["type"], "line">, number>;

const estimateRowHeight = (item: ReviewItem | undefined, textWidth: number) => {
  if (item === undefined) {
    return 0;
  }
  if (item.type !== "line") {
    return ROW_HEIGHT_PX[item.type];
  }
  let chars = 0;
  for (const { text } of item.line.segments) {
    chars += text.length;
  }
  const perLine = Math.max(20, textWidth / CHAR_WIDTH_PX);
  return LINE_HEIGHT_PX * Math.max(1, Math.ceil(chars / perLine));
};

/** What the tree and the toolbar around the rows ask of them. */
export type ReviewRowsHandle = {
  goTo: (direction: "next" | "previous") => void;
  goToFile: (fileKey: string) => void;
  /** Closing a file from its sticky header must not lose the reader's place. */
  keepHeader: (file: ReviewedFile) => void;
};

type ReviewRowsProps = {
  actions: ReviewRowActions;
  children?: ReactNode;
  columns: ReviewColumns;
  isViewed: (file: ReviewedFile) => boolean;
  items: readonly ReviewItem[];
  onActiveFile: (fileKey: string | null) => void;
  ref: Ref<ReviewRowsHandle>;
  source: FileTextSource;
  stops: readonly number[];
  width: number;
};

/** Draws anew with every scrolled row, so nothing but the rows lives here. */
export const ReviewRows = ({
  actions,
  children,
  columns,
  isViewed,
  items,
  onActiveFile,
  ref,
  source,
  stops,
  width,
}: ReviewRowsProps) => {
  const [scrollElement, setScrollElement] = useState<HTMLDivElement | null>(
    null,
  );
  const [introElement, setIntroElement] = useState<HTMLDivElement | null>(null);
  const [currentKey, setCurrentKey] = useState<string | null>(null);
  const introHeight = useElementSize(introElement)?.height ?? 0;
  const viewportHeight = useElementSize(scrollElement)?.height ?? 0;
  const textWidth = (columns === "two" ? width / 2 : width) - LINE_GUTTER_PX;

  const headerBefore = (index: number) =>
    items.findLastIndex(
      ({ type }, position) => type === "header" && position <= index,
    );
  const virtualizer = useVirtualizer({
    count: items.length,
    enabled: scrollElement !== null,
    // Files read above the reader must not move the line they are reading.
    anchorTo: "end",
    scrollEndThreshold: -1,
    estimateSize: (index) => estimateRowHeight(items[index], textWidth),
    getItemKey: (index) => items[index]?.key ?? index,
    getScrollElement: () => scrollElement,
    onChange: ({ range }) =>
      onActiveFile(
        items[headerBefore(range?.startIndex ?? 0)]?.file.key ?? null,
      ),
    overscan: OVERSCAN_ROWS,
    // Room for the last file to stand at the top once the reader jumps, or the
    // files read above it would push it out of view.
    paddingEnd:
      currentKey === null ? 0 : Math.max(0, viewportHeight - HEADER_HEIGHT_PX),
    rangeExtractor: (range) => {
      const header = headerBefore(range.startIndex);
      const rows = defaultRangeExtractor(range);
      return header === -1 || rows.includes(header) ? rows : [header, ...rows];
    },
    scrollMargin: introHeight,
  });
  const visible = virtualizer.range ?? { endIndex: 0, startIndex: 0 };
  const stickyIndex = headerBefore(visible.startIndex);

  useImperativeHandle(ref, () => ({
    goTo: (direction) => {
      const from = items.findIndex(({ key }) => key === currentKey);
      const stop = nextStop({
        direction,
        from: from === -1 ? null : from,
        stops,
        visible,
      });
      if (stop === null) {
        return;
      }
      setCurrentKey(items[stop]?.key ?? null);
      virtualizer.scrollToIndex(stop, {
        align: items[stop]?.type === "header" ? "start" : "center",
      });
    },
    goToFile: (fileKey) => {
      const header = items.findIndex(
        ({ file, type }) => type === "header" && file.key === fileKey,
      );
      setCurrentKey(items[header]?.key ?? null);
      virtualizer.scrollToIndex(header, { align: "start" });
    },
    keepHeader: (file) => {
      if (items[stickyIndex]?.file.key === file.key) {
        virtualizer.scrollToIndex(stickyIndex, { align: "start" });
      }
    },
  }));

  return (
    <ScrollArea
      axis="vertical"
      className="min-h-0 flex-1"
      viewportRef={setScrollElement}
    >
      <div className="flow-root" ref={setIntroElement}>
        {children}
      </div>
      <div
        className="relative"
        data-slot="reviewed-files"
        style={{ height: virtualizer.getTotalSize() }}
      >
        {virtualizer.getVirtualItems().map((row) => {
          const item = items[row.index];
          if (item === undefined) {
            return null;
          }
          const sticky = row.index === stickyIndex;
          return (
            <div
              className={cn(
                "top-0",
                sticky ? "sticky z-10" : "absolute inset-x-0",
              )}
              data-index={row.index}
              key={row.key}
              ref={virtualizer.measureElement}
              style={
                sticky
                  ? undefined
                  : {
                      transform: `translateY(${String(row.start - introHeight)}px)`,
                    }
              }
            >
              <ReviewRow
                actions={actions}
                columns={columns}
                current={item.key === currentKey}
                item={item}
                source={source}
                viewed={isViewed(item.file)}
              />
            </div>
          );
        })}
      </div>
    </ScrollArea>
  );
};
