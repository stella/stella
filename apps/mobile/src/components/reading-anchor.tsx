import { createContext, use, useImperativeHandle, useRef } from "react";
import type { Ref } from "react";

import { FlatList, useWindowDimensions, View } from "react-native";
import type {
  FlatListProps,
  NativeScrollEvent,
  NativeSyntheticEvent,
} from "react-native";

import { useLatestCallback } from "@stll/ui/effects";

import {
  readingPosition,
  restoredOffset,
} from "@/components/reading-anchor.logic";
import type {
  ReadingPosition,
  RowFrame,
} from "@/components/reading-anchor.logic";

/** How far from the start (newest message in an inverted list) before showing a jump button. */
const AWAY_FROM_START_OFFSET = 180;

/** Controls exposed to a caller of `ReadingAnchoredList`. */
export type ReadingAnchoredListHandle = {
  readonly scrollToStart: () => void;
  /** Brings the end of a row nearest the list's start into view. */
  readonly scrollToRow: (id: string) => void;
};

/** A row the list can find again: its key along the content. */
type Keyed = { readonly id: string };

/** The list's handlers the anchor answers; the list takes no others. */
type AnchorHandled =
  | "CellRendererComponent"
  | "onContentSizeChange"
  | "onLayout"
  | "onMomentumScrollEnd"
  | "onScroll"
  | "onScrollToIndexFailed"
  | "onScrollEndDrag";

/**
 * A FlatList that keeps its reader on the same passage when its rows are
 * measured anew at another column width or text size, as when the list
 * beside a chat is put away or shown: the row under the middle and how far
 * into it, or the very start or end, which stay pinned. It reads where the
 * reader is when a scroll comes to rest, so a row growing as an answer
 * streams in, or a page of older rows, moves nothing.
 */
export const ReadingAnchoredList = <T extends Keyed>({
  handle,
  onAwayFromStartChange,
  ...props
}: Omit<FlatListProps<T>, AnchorHandled> & {
  handle?: Ref<ReadingAnchoredListHandle> | undefined;
  onAwayFromStartChange?: ((away: boolean) => void) | undefined;
}) => {
  const { fontScale } = useWindowDimensions();
  const list = useRef<FlatList<T>>(null);
  const frames = useRef(new Map<string, RowFrame>());
  const metrics = useRef({ content: 0, viewport: 0, width: 0 });
  const away = useRef(false);
  /** Where the reader is, and the width and text size it was read at. */
  const anchor = useRef<{
    fontScale: number;
    position: ReadingPosition;
    width: number;
  } | null>(null);
  const frame = useRef<number | null>(null);

  const rowIndex = (id: string) =>
    Array.from(props.data ?? []).findIndex((row) => row.id === id);

  useImperativeHandle(handle, () => ({
    scrollToStart: () => {
      list.current?.scrollToOffset({ animated: true, offset: 0 });
    },
    scrollToRow: (id) => {
      const index = rowIndex(id);
      if (index !== -1) {
        list.current?.scrollToIndex({ animated: true, index });
      }
    },
  }));

  // A row the list has not drawn yet: move toward it, then ask again while
  // each move draws rows further on.
  const furthest = useRef(-1);
  const seekRow = useLatestCallback(
    ({
      averageItemLength,
      highestMeasuredFrameIndex,
      index,
    }: {
      averageItemLength: number;
      highestMeasuredFrameIndex: number;
      index: number;
    }) => {
      if (highestMeasuredFrameIndex <= furthest.current) {
        furthest.current = -1;
        return;
      }
      furthest.current = highestMeasuredFrameIndex;
      list.current?.scrollToOffset({
        animated: false,
        offset: averageItemLength * index,
      });
      requestAnimationFrame(() => {
        list.current?.scrollToIndex({ animated: false, index });
      });
    },
  );

  const reportAway = useLatestCallback(
    ({ nativeEvent }: NativeSyntheticEvent<NativeScrollEvent>) => {
      const next = nativeEvent.contentOffset.y > AWAY_FROM_START_OFFSET;
      if (next !== away.current) {
        away.current = next;
        onAwayFromStartChange?.(next);
      }
    },
  );

  const restore = useLatestCallback(() => {
    frame.current = null;
    const kept = anchor.current;
    const { content, viewport, width } = metrics.current;
    if (
      kept === null ||
      (kept.width === width && kept.fontScale === fontScale)
    ) {
      return;
    }
    anchor.current = { ...kept, fontScale, width };
    const offset = restoredOffset(kept.position, frames.current, {
      content,
      viewport,
    });
    if (offset !== undefined) {
      list.current?.scrollToOffset({ animated: false, offset });
    }
  });

  // The rows' new frames arrive one by one; restore once they have all
  // landed, on the next frame.
  const settle = useLatestCallback(() => {
    if (frame.current !== null) {
      cancelAnimationFrame(frame.current);
    }
    frame.current = requestAnimationFrame(restore);
  });

  const read = useLatestCallback(
    ({ nativeEvent }: NativeSyntheticEvent<NativeScrollEvent>) => {
      const position = readingPosition(
        {
          content: nativeEvent.contentSize.height,
          offset: nativeEvent.contentOffset.y,
          viewport: nativeEvent.layoutMeasurement.height,
        },
        frames.current,
      );
      if (position !== undefined) {
        anchor.current = {
          fontScale,
          position,
          width: metrics.current.width,
        };
      }
    },
  );

  const measureRow = useLatestCallback((id: string, layout: RowFrame) => {
    frames.current.set(id, { height: layout.height, y: layout.y });
    settle();
  });

  return (
    <RowFrames value={measureRow}>
      <FlatList
        {...props}
        CellRendererComponent={MeasuredCell}
        onContentSizeChange={(_width, height) => {
          metrics.current.content = height;
          settle();
        }}
        onLayout={({ nativeEvent }) => {
          metrics.current.viewport = nativeEvent.layout.height;
          metrics.current.width = nativeEvent.layout.width;
          settle();
        }}
        onMomentumScrollEnd={read}
        onScroll={onAwayFromStartChange === undefined ? undefined : reportAway}
        onScrollEndDrag={read}
        onScrollToIndexFailed={seekRow}
        ref={list}
        scrollEventThrottle={16}
      />
    </RowFrames>
  );
};

/** Where a row's cell reports its frame along the content. */
const RowFrames = createContext<((id: string, frame: RowFrame) => void) | null>(
  null,
);

/** What the list hands the component that draws each of its cells. */
/** What the list hands a cell; the list's own typing leaves `item` untyped. */
type CellProps = Omit<
  React.ComponentProps<
    NonNullable<FlatListProps<Keyed>["CellRendererComponent"]>
  >,
  "item"
> & { readonly item: Keyed };

/**
 * A list cell as the list draws it, which also tells the anchor its frame;
 * the list's own layout handler still runs, so its windowing is untouched.
 */
const MeasuredCell = ({
  children,
  item,
  onFocusCapture,
  onLayout,
  style,
}: CellProps) => {
  const measureRow = use(RowFrames);
  return (
    <View
      onFocusCapture={onFocusCapture}
      onLayout={(event) => {
        onLayout?.(event);
        measureRow?.(item.id, event.nativeEvent.layout);
      }}
      style={style}
    >
      {children}
    </View>
  );
};
