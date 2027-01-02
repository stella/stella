import { useId, useState } from "react";
import type {
  CSSProperties,
  KeyboardEvent,
  PointerEvent,
  PropsWithChildren,
  ReactElement,
  ReactNode,
} from "react";

import { panic } from "better-result";
import { Temporal } from "temporal-polyfill/full";

import { BidiText } from "../components/bidi-text";
import { MatterIcon, type MatterIdentity } from "../components/matter-icon";
import { Popover, PopoverPopup, PopoverTrigger } from "../components/popover";
import { Skeleton } from "../components/skeleton";
import {
  Tooltip,
  TOOLTIP_OPEN_DELAY_MS,
  TooltipPopup,
  TooltipTrigger,
} from "../components/tooltip";
import { TruncatedText } from "../components/truncated-text";
import { resolveMatterColor } from "../lib/matter-colors";
import { cn } from "../lib/utils";
import {
  boundsHeight,
  DAY_CALENDAR_ONE_LINE_BLOCK_MIN_PX,
  DAY_CALENDAR_SLOT_HEIGHT_PX,
  extendRange,
  getDayBounds,
  getHourTicks,
  isRepeatedWallTime,
  layoutOverlaps,
  moveRange,
  offsetToTime,
  rangeFromDrag,
  slotAt,
  timeToOffset,
} from "./day-calendar.logic";
import type {
  DayCalendarGranularity,
  DayCalendarLanePlacement,
  DayCalendarRange,
} from "./day-calendar.logic";
import { getTopicColor } from "./topic-colors";

export {
  DayCalendarTimeline,
  type TimelineBlock,
} from "./day-calendar-timeline";

/** A matter tile and its surface share the same swatch. */
export type DayCalendarTone =
  | { matter: MatterIdentity; type: "matter" }
  | { key: string; type: "topic" }
  | { type: "neutral" };

/**
 * Whether an entry is final, still provisional (outlined), or only proposed:
 * a suggestion is an outlined button the caller acts on.
 */
export type DayCalendarEntryState = "draft" | "final" | "suggestion";

/**
 * What a block shows on hover, for example the apps a `mixed` block merged.
 * `actions` holds controls: it is a popover that also opens on focus or
 * press and stays open while the pointer is on it, so its block is a button.
 */
export type DayCalendarBlockTooltip =
  | { content: ReactNode; type: "actions" }
  | { content: ReactNode; type: "text" };

type DayCalendarBlockFields = DayCalendarRange & {
  accessibleLabel: string;
  caption?: ReactNode;
  id: string;
  title: ReactNode;
  tone: DayCalendarTone;
  tooltip?: DayCalendarBlockTooltip;
};

export type DayCalendarBlock =
  | (DayCalendarBlockFields & {
      kind: "entry";
      state: Exclude<DayCalendarEntryState, "suggestion">;
    })
  | (Omit<DayCalendarBlockFields, "tooltip"> & {
      /** Why it cannot be acted on now; set, pressing it does nothing. */
      disabledReason?: string | undefined;
      kind: "entry";
      onActivate: () => void;
      state: "suggestion";
      /** A suggestion is already a button; its hover only describes it. */
      tooltip?: Extract<DayCalendarBlockTooltip, { type: "text" }>;
    })
  | (DayCalendarBlockFields & { kind: "mixed" })
  | (DayCalendarBlockFields & { kind: "segment" })
  /** Time that should have been recorded and was not: drawn hatched. */
  | (DayCalendarBlockFields & { kind: "unrecorded" })
  /** Time that was only scheduled, such as a calendar event: drawn as an
   * outline, never as recorded or entered time. */
  | (DayCalendarBlockFields & { kind: "scheduled" });

export type DayCalendarRangeSelection =
  { label: string; type: "enabled" } | { type: "disabled" };

type DayCalendarColumnHeader = {
  badge?: ReactNode;
  id: string;
  label: ReactNode;
  /** `narrow` for a lane that only annotates the columns beside it. */
  width?: "narrow";
};

const COLUMN_TRACKS = {
  narrow: "minmax(0, 0.6fr)",
  regular: "minmax(0, 1fr)",
} as const;

/**
 * A `locked` column has no blocks field, so caller data cannot reach it: it
 * paints synthetic placeholder bars behind the caller's `action`. A `pending`
 * column's blocks are not known yet: it shimmers where the caller already
 * knows something was recorded, and takes no selection meanwhile.
 */
export type DayCalendarColumn =
  | (DayCalendarColumnHeader & {
      blocks: readonly DayCalendarBlock[];
      rangeSelection: DayCalendarRangeSelection;
      type: "blocks";
    })
  | (DayCalendarColumnHeader & { action: ReactNode; type: "locked" })
  | (DayCalendarColumnHeader & {
      placeholders: readonly DayCalendarRange[];
      type: "pending";
    });

/**
 * The committed range the caller is acting on. `panel` anchors caller content
 * (an entry form) at the range's start, in the column it names.
 */
export type DayCalendarSelection = {
  columnId: string;
  panel?: { columnId: string; content: ReactNode };
  range: DayCalendarRange;
};

type DayCalendarProps = {
  ariaLabel: string;
  columns: readonly DayCalendarColumn[];
  /** The calendar day, `YYYY-MM-DD`, in `timeZone`. */
  date: string;
  granularity: DayCalendarGranularity;
  /** Whole wall-clock hours the view covers, `0 <= startHour < endHour <= 24`. */
  hours: { endHour: number; startHour: number };
  /** The reader's formatting locale; it decides 12- or 24-hour labels. */
  locale: string;
  /** The current instant; the now-line shows only while it falls inside the day. */
  nowMs: number;
  onSelectRange: (columnId: string, range: DayCalendarRange) => void;
  selection: DayCalendarSelection | null;
  timeZone: string;
};

/** The props a draft's range was computed against. */
type DraftView = {
  date: string;
  endHour: number;
  granularity: DayCalendarGranularity;
  startHour: number;
  timeZone: string;
};

type DraftSelection = {
  columnId: string;
  range: DayCalendarRange;
  view: DraftView;
} & (
  | { anchorMs: number; pointerId: number; type: "pointer" }
  | { type: "keyboard" }
);

const isSameDraftView = (left: DraftView, right: DraftView): boolean =>
  left.date === right.date &&
  left.endHour === right.endHour &&
  left.granularity === right.granularity &&
  left.startHour === right.startHour &&
  left.timeZone === right.timeZone;

/**
 * A draft's range belongs to the day and grid it was made on; once they
 * change, committing it would select a stale range, so it is discarded.
 */
const useDraftSelection = (view: DraftView) => {
  const viewKey = `${view.date}:${view.startHour}:${view.endHour}:${view.granularity}:${view.timeZone}`;
  const [prevViewKey, setPrevViewKey] = useState(viewKey);
  const [stored, setDraft] = useState<DraftSelection | null>(null);
  if (prevViewKey !== viewKey) {
    setPrevViewKey(viewKey);
    setDraft(null);
  }
  const draft =
    stored !== null && isSameDraftView(stored.view, view) ? stored : null;
  return [draft, setDraft] as const;
};

const GUTTER_WIDTH = "4rem";

/**
 * Two instants on different days. They differ in a field a time-only format
 * lacks, so formatting them as a range falls back to the locale's generic
 * interval pattern ("{0} – {1}", "{0}～{1}"), whose only shared part is the
 * separator.
 */
const SEPARATOR_PROBE = {
  endMs: Temporal.Instant.from("2000-01-03T00:00:00Z").epochMilliseconds,
  startMs: Temporal.Instant.from("2000-01-01T00:00:00Z").epochMilliseconds,
} as const;

type TimeLabels = {
  formatRange: (range: DayCalendarRange) => string;
  formatTime: Intl.DateTimeFormat;
  timeFormatFor: (range: DayCalendarRange) => Intl.DateTimeFormat;
};

/**
 * A range touching a fall-back day's repeated hour labels its ends with
 * their UTC offsets, or the two runs of that hour read the same. Interval
 * formats drop the zone name, so each end is formatted on its own.
 */
const createTimeLabels = ({
  locale,
  timeZone,
}: {
  locale: string;
  timeZone: string;
}): TimeLabels => {
  const options = { hour: "numeric", minute: "2-digit", timeZone } as const;
  const formatTime = new Intl.DateTimeFormat(locale, options);
  const formatOffsetTime = new Intl.DateTimeFormat(locale, {
    ...options,
    timeZoneName: "shortOffset",
  });
  const touchesRepeatedHour = (range: DayCalendarRange) =>
    isRepeatedWallTime(range.startMs, timeZone) ||
    isRepeatedWallTime(range.endMs, timeZone);
  const rangeSeparator = () =>
    formatTime
      .formatRangeToParts(SEPARATOR_PROBE.startMs, SEPARATOR_PROBE.endMs)
      .filter(({ source }) => source === "shared")
      .map(({ value }) => value)
      .join("");
  return {
    formatRange: (range) =>
      touchesRepeatedHour(range)
        ? [
            formatOffsetTime.format(range.startMs),
            formatOffsetTime.format(range.endMs),
          ].join(rangeSeparator())
        : formatTime.formatRange(range.startMs, range.endMs),
    formatTime,
    timeFormatFor: (range) =>
      touchesRepeatedHour(range) ? formatOffsetTime : formatTime,
  };
};

export const DayCalendar = ({
  ariaLabel,
  columns,
  date,
  granularity,
  hours,
  locale,
  nowMs,
  onSelectRange,
  selection,
  timeZone,
}: DayCalendarProps): ReactElement => {
  assertDayCalendarContract(columns);
  const view = {
    date,
    endHour: hours.endHour,
    granularity,
    startHour: hours.startHour,
    timeZone,
  } satisfies DraftView;
  const [draft, setDraft] = useDraftSelection(view);

  const bounds = getDayBounds({ date, ...hours, timeZone });
  const grid = { granularity, bounds };
  const height = boundsHeight(grid);
  const { formatRange, formatTime, timeFormatFor } = createTimeLabels({
    locale,
    timeZone,
  });
  const minutesFromStart = (ms: number) =>
    Math.round((ms - bounds.startMs) / 60_000);
  const nowVisible = nowMs >= bounds.startMs && nowMs < bounds.endMs;

  const timeAt = (event: PointerEvent<HTMLElement>) =>
    offsetToTime(
      event.clientY - event.currentTarget.getBoundingClientRect().top,
      grid,
    );

  const handlePointerDown = (
    columnId: string,
    event: PointerEvent<HTMLElement>,
  ) => {
    if (event.button !== 0 || !isWithinColumn(event)) {
      return;
    }
    event.currentTarget.setPointerCapture(event.pointerId);
    const anchorMs = timeAt(event);
    setDraft({
      anchorMs,
      columnId,
      pointerId: event.pointerId,
      range: rangeFromDrag({ anchorMs, pointerMs: anchorMs }, grid),
      type: "pointer",
      view,
    });
  };

  const handlePointerMove = (event: PointerEvent<HTMLElement>) => {
    if (draft?.type !== "pointer" || draft.pointerId !== event.pointerId) {
      return;
    }
    setDraft({
      anchorMs: draft.anchorMs,
      columnId: draft.columnId,
      pointerId: draft.pointerId,
      range: rangeFromDrag(
        { anchorMs: draft.anchorMs, pointerMs: timeAt(event) },
        grid,
      ),
      type: "pointer",
      view,
    });
  };

  const handlePointerUp = (event: PointerEvent<HTMLElement>) => {
    if (draft?.type !== "pointer" || draft.pointerId !== event.pointerId) {
      return;
    }
    const range = rangeFromDrag(
      { anchorMs: draft.anchorMs, pointerMs: timeAt(event) },
      grid,
    );
    setDraft(null);
    onSelectRange(draft.columnId, range);
  };

  const handlePointerCancel = (event: PointerEvent<HTMLElement>) => {
    if (draft?.type === "pointer" && draft.pointerId === event.pointerId) {
      setDraft(null);
    }
  };

  const initialKeyboardRange = (columnId: string): DayCalendarRange => {
    if (selection?.columnId === columnId) {
      return selection.range;
    }
    return slotAt(nowVisible ? nowMs : bounds.startMs, grid);
  };

  const handleKeyDown = (
    columnId: string,
    event: KeyboardEvent<HTMLElement>,
  ) => {
    // Keys from a block or its popover are not the column's.
    if (event.target !== event.currentTarget) {
      return;
    }
    const current = draft?.columnId === columnId ? draft : null;
    switch (event.key) {
      case "ArrowDown":
      case "ArrowUp": {
        event.preventDefault();
        const slots = event.key === "ArrowDown" ? 1 : -1;
        if (current === null) {
          setDraft({
            columnId,
            range: initialKeyboardRange(columnId),
            type: "keyboard",
            view,
          });
          return;
        }
        setDraft({
          columnId,
          range: event.shiftKey
            ? extendRange(current.range, slots, grid)
            : moveRange(current.range, slots, grid),
          type: "keyboard",
          view,
        });
        return;
      }
      case "Enter": {
        if (current === null) {
          return;
        }
        event.preventDefault();
        setDraft(null);
        onSelectRange(columnId, current.range);
        return;
      }
      case "Escape": {
        if (current === null) {
          return;
        }
        event.preventDefault();
        event.stopPropagation();
        setDraft(null);
        return;
      }
      default:
    }
  };

  const gridStyle = {
    gridTemplateColumns: [
      GUTTER_WIDTH,
      ...columns.map(({ width }) => COLUMN_TRACKS[width ?? "regular"]),
    ].join(" "),
  } satisfies CSSProperties;
  const bodyStyle = { blockSize: height } satisfies CSSProperties;
  const slotHeight = DAY_CALENDAR_SLOT_HEIGHT_PX[granularity];
  // Hour lines over lighter slot lines; an hour is 60 real minutes, which
  // matches the hour labels on a daylight-saving day as well.
  const slotLinesStyle = {
    backgroundImage: [
      "linear-gradient(to bottom, var(--border) 1px, transparent 1px)",
      "linear-gradient(to bottom, color-mix(in srgb, var(--border) 45%, transparent) 1px, transparent 1px)",
    ].join(", "),
    backgroundSize: `100% ${String((slotHeight * 60) / granularity)}px, 100% ${String(slotHeight)}px`,
  } satisfies CSSProperties;
  const hourTicks = getHourTicks(bounds);

  return (
    <section
      aria-label={ariaLabel}
      className="bg-card border-border grid rounded-xl border"
      data-granularity={granularity}
      data-slot="day-calendar"
      style={gridStyle}
    >
      <div
        aria-hidden="true"
        className="bg-card border-border sticky top-0 z-30 rounded-ss-xl border-b"
      />
      {columns.map((column, index) => (
        <ColumnHeader
          column={column}
          key={column.id}
          last={index === columns.length - 1}
        />
      ))}

      <div
        aria-hidden="true"
        className="text-muted-foreground text-2xs relative tabular-nums"
        style={bodyStyle}
      >
        {hourTicks.map((tick) => (
          <span
            className="absolute end-2 pt-0.5"
            data-slot="day-calendar-hour"
            key={tick}
            style={{ insetBlockStart: timeToOffset(tick, grid) }}
          >
            {formatTime.format(tick)}
          </span>
        ))}
      </div>

      {columns.map((column) => {
        const columnSelection =
          selection?.columnId === column.id ? selection.range : null;
        const columnDraft = draft?.columnId === column.id ? draft.range : null;
        const panel =
          selection?.panel?.columnId === column.id
            ? { content: selection.panel.content, range: selection.range }
            : null;

        return (
          <div
            className="border-border relative min-w-0 border-s"
            data-column-id={column.id}
            data-slot="day-calendar-column"
            data-type={column.type}
            key={column.id}
            style={bodyStyle}
          >
            {column.type === "locked" ? (
              <LockedColumnBody action={column.action} />
            ) : null}
            {column.type === "pending" ? (
              <PendingColumnBody
                grid={grid}
                placeholders={column.placeholders}
                slotLinesStyle={slotLinesStyle}
              />
            ) : null}
            {column.type === "blocks" &&
            column.rangeSelection.type === "enabled" ? (
              <div
                aria-keyshortcuts="ArrowUp ArrowDown Shift+ArrowUp Shift+ArrowDown Enter Escape"
                aria-label={column.rangeSelection.label}
                aria-orientation="vertical"
                aria-valuemax={minutesFromStart(bounds.endMs)}
                aria-valuemin={0}
                aria-valuenow={minutesFromStart(
                  (columnDraft ?? initialKeyboardRange(column.id)).startMs,
                )}
                aria-valuetext={formatRange(
                  columnDraft ?? initialKeyboardRange(column.id),
                )}
                className="focus-visible:ring-ring absolute inset-0 touch-none outline-none select-none focus-visible:ring-2 focus-visible:ring-inset"
                data-slot="day-calendar-surface"
                onKeyDown={(event) => handleKeyDown(column.id, event)}
                onPointerCancel={handlePointerCancel}
                onPointerDown={(event) => handlePointerDown(column.id, event)}
                onPointerMove={handlePointerMove}
                onPointerUp={handlePointerUp}
                role="slider"
                style={slotLinesStyle}
                tabIndex={0}
              >
                <ColumnBlocks blocks={column.blocks} grid={grid} />
                <RangeOutline
                  committed={columnSelection}
                  draft={columnDraft}
                  grid={grid}
                  timeFormatFor={timeFormatFor}
                />
              </div>
            ) : null}
            {column.type === "blocks" &&
            column.rangeSelection.type === "disabled" ? (
              <div
                className="absolute inset-0"
                data-slot="day-calendar-surface"
                style={slotLinesStyle}
              >
                <ColumnBlocks blocks={column.blocks} grid={grid} />
                <RangeOutline
                  committed={columnSelection}
                  draft={null}
                  grid={grid}
                  timeFormatFor={timeFormatFor}
                />
              </div>
            ) : null}
            {nowVisible && column.type !== "locked" ? (
              <div
                aria-hidden="true"
                className="bg-destructive pointer-events-none absolute inset-x-0 z-20 h-0.5"
                data-slot="day-calendar-now"
                style={{ insetBlockStart: timeToOffset(nowMs, grid) }}
              />
            ) : null}
            {panel === null ? null : (
              <div
                className="absolute inset-x-2 z-40"
                data-slot="day-calendar-panel"
                style={{
                  insetBlockStart: timeToOffset(panel.range.startMs, grid),
                }}
              >
                {panel.content}
              </div>
            )}
          </div>
        );
      })}
    </section>
  );
};

const ColumnHeader = ({
  column,
  last,
}: {
  column: DayCalendarColumnHeader;
  last: boolean;
}) => (
  <header
    className={cn(
      "bg-card border-border text-muted-foreground sticky top-0 z-30 flex min-w-0 items-center gap-2 border-s border-b px-3 py-2.5 text-xs font-medium",
      last && "rounded-se-xl",
    )}
    data-slot="day-calendar-column-header"
  >
    <TruncatedText className="shrink-0">{column.label}</TruncatedText>
    {column.badge === undefined ? null : (
      <TruncatedText className="bg-muted text-muted-foreground text-2xs rounded-full px-2 py-0.5">
        {column.badge}
      </TruncatedText>
    )}
  </header>
);

type GridOptions = {
  granularity: DayCalendarGranularity;
  bounds: DayCalendarRange;
};

const ColumnBlocks = ({
  blocks,
  grid,
}: {
  blocks: readonly DayCalendarBlock[];
  grid: GridOptions;
}) => {
  const visible = blocks.flatMap((block) => {
    const startMs = Math.max(block.startMs, grid.bounds.startMs);
    const endMs = Math.min(block.endMs, grid.bounds.endMs);
    return endMs > startMs ? [{ block, endMs, id: block.id, startMs }] : [];
  });
  const lanes = layoutOverlaps(visible);

  return visible.map(({ block, endMs, startMs }) => {
    const lane = lanes.get(block.id);
    if (lane === undefined) {
      panic(`Day calendar layout lost block ${block.id}`);
    }
    return (
      <DayCalendarBlockView
        block={block}
        key={block.id}
        lane={lane}
        range={{ endMs, startMs }}
        grid={grid}
      />
    );
  });
};

/** A block's popover is portalled out of the column, yet its events still
 * bubble to the column through React. */
function isWithinColumn({
  currentTarget,
  target,
}: {
  currentTarget: HTMLElement;
  target: EventTarget;
}) {
  return target instanceof Node && currentTarget.contains(target);
}

/** Below this height a block puts its title and caption on one line. */
const TWO_LINE_BLOCK_MIN_PX = 44;

/** A brief block paints at least this tall, unless the grid ends sooner. */
const BLOCK_MIN_PX = 6;

const BLOCK_KIND_CLASSES = {
  entry: "font-medium",
  mixed: "text-muted-foreground",
  scheduled: "text-muted-foreground border border-current/40",
  segment: "",
  unrecorded:
    "text-muted-foreground border border-dashed border-current/30 bg-[repeating-linear-gradient(135deg,transparent_0_6px,color-mix(in_oklab,currentColor_12%,transparent)_6px_12px)]",
} as const satisfies Record<DayCalendarBlock["kind"], string>;

const ENTRY_STATE_CLASSES = {
  draft: "border border-solid border-current/40",
  final: "",
  suggestion:
    "border border-solid border-current/45 outline-none hover:ring-1 hover:ring-ring/50 focus-visible:ring-2 focus-visible:ring-ring",
} as const satisfies Record<DayCalendarEntryState, string>;

/** Where a block of `range` is drawn: at least {@link BLOCK_MIN_PX} tall,
 * unless the grid ends sooner. */
const blockExtent = (range: DayCalendarRange, grid: GridOptions) => {
  const top = timeToOffset(range.startMs, grid);
  return {
    blockSize: Math.min(
      Math.max(timeToOffset(range.endMs, grid) - top, BLOCK_MIN_PX),
      boundsHeight(grid) - top,
    ),
    top,
  };
};

/** Plain text takes its own direction. A composed label keeps the page's, so
 * its icon and time stay on their sides; its caller isolates the names in it. */
const textDirection = (content: ReactNode) =>
  typeof content === "string" ? { render: <BidiText as="span" /> } : {};

const DayCalendarBlockView = ({
  block,
  grid,
  lane,
  range,
}: {
  block: DayCalendarBlock;
  grid: GridOptions;
  lane: DayCalendarLanePlacement;
  range: DayCalendarRange;
}) => {
  const { blockSize, top } = blockExtent(range, grid);
  const placement = {
    blockSize,
    inlineSize: `${String(100 / lane.laneCount)}%`,
    insetBlockStart: top,
    insetInlineStart: `${String((lane.lane * 100) / lane.laneCount)}%`,
  } satisfies CSSProperties;
  const oneLine = blockSize < TWO_LINE_BLOCK_MIN_PX;
  const className = cn(
    "text-foreground flex h-full w-full min-w-0 gap-1.5 overflow-hidden rounded-md px-2.5 text-start text-xs",
    oneLine ? "items-center" : "py-1",
    BLOCK_KIND_CLASSES[block.kind],
    block.kind === "entry" && ENTRY_STATE_CLASSES[block.state],
  );
  // The block carries its whole text as its accessible name, so a cut line
  // adds no hint.
  const title = (
    <TruncatedText
      className={cn("font-medium", oneLine ? "shrink" : "shrink-0")}
      hint={false}
      {...textDirection(block.title)}
    >
      {block.title}
    </TruncatedText>
  );
  const caption =
    block.caption === undefined ? null : (
      <TruncatedText
        className="text-muted-foreground tabular-nums"
        hint={false}
        {...textDirection(block.caption)}
      >
        {block.caption}
      </TruncatedText>
    );
  // The label measures only the space left after the tile. A short
  // suggestion drops its range before its duration would be clipped.
  const content = (
    <>
      {block.tone.type === "matter" && (
        <MatterIcon
          matter={block.tone.matter}
          className="size-3.5 max-h-full shrink-0"
        />
      )}
      {blockSize >= DAY_CALENDAR_ONE_LINE_BLOCK_MIN_PX && (
        <div
          className={cn(
            "@container flex min-w-0 flex-1 overflow-hidden",
            // On a single line an oversized caption wraps out of sight.
            oneLine
              ? "h-[1lh] flex-wrap items-center gap-x-2"
              : "flex-col gap-0.5",
          )}
          data-slot={oneLine ? "day-calendar-block-line" : undefined}
        >
          {title}
          {caption}
        </div>
      )}
    </>
  );
  const shared = {
    "aria-label": block.accessibleLabel,
    className,
    "data-block-id": block.id,
    "data-kind": block.kind,
    "data-slot": "day-calendar-block",
    style: blockSurfaceStyle(block),
  };

  return (
    <div
      className={cn(
        "absolute px-1.5",
        // Keep a gap without taking the label away from a short block.
        blockSize >= DAY_CALENDAR_ONE_LINE_BLOCK_MIN_PX + 4
          ? "py-0.5"
          : "py-px",
        block.tooltip === undefined &&
          !(block.kind === "entry" && block.state === "suggestion") &&
          "pointer-events-none",
      )}
      style={placement}
    >
      <BlockSurface block={block} content={content} shared={shared} />
    </div>
  );
};

type BlockSurfaceProps = {
  block: DayCalendarBlock;
  content: ReactNode;
  shared: {
    "aria-label": string;
    className: string;
    "data-block-id": string;
    "data-kind": DayCalendarBlock["kind"];
    "data-slot": string;
    style: CSSProperties;
  };
};

/** A block whose hover holds actions answers hover, focus and an open
 * popover like a suggestion does. */
const ACTIONS_BLOCK_CLASSES =
  "focus-visible:ring-ring data-popup-open:ring-ring/50 hover:ring-ring/50 outline-none hover:ring-1 focus-visible:ring-2 data-popup-open:ring-1";

type ActionsPopoverProps = PropsWithChildren<{
  trigger: ReactElement;
}>;

/** A block's actions, opened by hover, focus or press. Once something in
 * them is pressed they stay open until dismissed: a press can move the
 * layout under a pointer that never moved (a notice above the calendar
 * goes away), and a hover popover would close as if the pointer had left,
 * taking the action's confirmation with it. */
const ActionsPopover = ({ children, trigger }: ActionsPopoverProps) => {
  const [open, setOpen] = useState(false);
  const [held, setHeld] = useState(false);
  return (
    <Popover
      onOpenChange={(next, { reason }) => {
        if (!next && held && reason === "trigger-hover") {
          return;
        }
        setOpen(next);
        if (!next) {
          setHeld(false);
        }
      }}
      open={open}
    >
      <PopoverTrigger
        delay={TOOLTIP_OPEN_DELAY_MS}
        openOnHover
        render={trigger}
      />
      <PopoverPopup
        className="max-w-72"
        onPointerDown={() => setHeld(true)}
        side="top"
        tooltipStyle
      >
        {children}
      </PopoverPopup>
    </Popover>
  );
};

/** A block whose hover holds actions is a button that opens them; a
 * suggestion is a button the caller acts on; any other block is read. */
const BlockSurface = ({ block, content, shared }: BlockSurfaceProps) => {
  const reasonId = useId();
  const state = block.kind === "entry" ? block.state : undefined;
  if (block.tooltip?.type === "actions") {
    const trigger = (
      <button
        {...shared}
        className={cn(shared.className, ACTIONS_BLOCK_CLASSES)}
        data-state={state}
        // Pressing the block opens its actions; it must not start a range.
        onPointerDown={(event) => event.stopPropagation()}
        type="button"
      >
        {content}
      </button>
    );
    return (
      <ActionsPopover trigger={trigger}>{block.tooltip.content}</ActionsPopover>
    );
  }
  const tooltipContent = block.tooltip?.content;
  if (block.kind !== "entry" || block.state !== "suggestion") {
    const surface = (
      <article {...shared} data-state={state}>
        {content}
      </article>
    );
    return tooltipContent === undefined ? (
      surface
    ) : (
      <Tooltip>
        <TooltipTrigger render={surface} />
        <TooltipPopup className="max-w-72">{tooltipContent}</TooltipPopup>
      </Tooltip>
    );
  }
  const { disabledReason } = block;
  const popupContent = disabledReason ?? tooltipContent;
  // The tooltip wraps the button even with nothing to show, so a reason that
  // comes or goes never replaces the button and its focus.
  return (
    <>
      <Tooltip disabled={popupContent === undefined}>
        <TooltipTrigger
          render={
            <button
              {...shared}
              aria-describedby={
                disabledReason === undefined ? undefined : reasonId
              }
              aria-disabled={disabledReason === undefined ? undefined : true}
              className={cn(
                shared.className,
                disabledReason !== undefined && "cursor-not-allowed opacity-64",
              )}
              data-state={state}
              onClick={
                disabledReason === undefined ? block.onActivate : undefined
              }
              // A suggestion is acted on, not dragged across: the column's
              // range selection must not start under it, and its keys must not
              // reach the column's range slider (Enter would commit a keyboard
              // range).
              onKeyDown={(event) => event.stopPropagation()}
              onPointerDown={(event) => event.stopPropagation()}
              type="button"
            >
              {content}
            </button>
          }
        />
        {popupContent === undefined ? null : (
          <TooltipPopup className="max-w-72">{popupContent}</TooltipPopup>
        )}
      </Tooltip>
      {disabledReason === undefined ? null : (
        <span hidden id={reasonId}>
          {disabledReason}
        </span>
      )}
    </>
  );
};

/** Mix over the opaque card so hour lines stay behind the blocks. */
const TOPIC_TINT_PERCENT = 30;

/** A block's surface. Its tone's colour is a custom property the tint reads,
 * so the swatch a block took can be read back from its style. */
type BlockSurfaceStyle = CSSProperties & { "--day-calendar-tone"?: string };

function blockSurfaceStyle(block: DayCalendarBlock): BlockSurfaceStyle {
  const tone = block.tone;
  if (block.kind === "entry" && block.state !== "final") {
    return { backgroundColor: "var(--card)" };
  }
  switch (tone.type) {
    case "matter": {
      return {
        "--day-calendar-tone": resolveMatterColor(
          tone.matter.id,
          tone.matter.color,
        ),
        backgroundColor:
          "color-mix(in srgb, var(--day-calendar-tone) 16%, var(--card))",
      };
    }
    case "neutral": {
      if (block.kind === "scheduled") {
        return { backgroundColor: "transparent" };
      }
      return {
        "--day-calendar-tone": "var(--foreground)",
        backgroundColor:
          "color-mix(in srgb, var(--day-calendar-tone) 6%, var(--card))",
      };
    }
    case "topic": {
      return {
        "--day-calendar-tone": getTopicColor(tone.key),
        backgroundColor: `color-mix(in srgb, var(--day-calendar-tone) ${String(TOPIC_TINT_PERCENT)}%, var(--card))`,
      };
    }
    default: {
      tone satisfies never;
      return panic("Unhandled day calendar tone");
    }
  }
}

const RangeOutline = ({
  committed,
  draft,
  grid,
  timeFormatFor,
}: {
  committed: DayCalendarRange | null;
  draft: DayCalendarRange | null;
  grid: GridOptions;
  timeFormatFor: (range: DayCalendarRange) => Intl.DateTimeFormat;
}) => {
  const range = draft ?? committed;
  if (range === null) {
    return null;
  }
  const formatTime = timeFormatFor(range);
  const top = timeToOffset(range.startMs, grid);

  return (
    <div
      className="border-info bg-info/10 pointer-events-none absolute inset-x-1 z-10 rounded-lg border-2"
      data-slot="day-calendar-selection"
      data-state={draft === null ? "committed" : "draft"}
      style={{
        blockSize: timeToOffset(range.endMs, grid) - top,
        insetBlockStart: top,
      }}
    >
      <span className="text-info-foreground text-2xs absolute end-1 bottom-full mb-0.5 tabular-nums">
        {formatTime.format(range.startMs)}
      </span>
      <span className="text-info-foreground text-2xs absolute end-1 top-full mt-0.5 tabular-nums">
        {formatTime.format(range.endMs)}
      </span>
    </div>
  );
};

/**
 * Placeholder geometry for a locked column, as fractions of the column. It is
 * fixed so that nothing about the hidden data (count, timing, length) leaks.
 */
const LOCKED_PLACEHOLDER_BARS = [
  { blockSize: "7%", inlineEnd: "30%", start: "1%", tone: "tinted" },
  { blockSize: "5%", inlineEnd: "12%", start: "9%", tone: "neutral" },
  { blockSize: "5%", inlineEnd: "40%", start: "15%", tone: "neutral" },
  { blockSize: "8%", inlineEnd: "18%", start: "21%", tone: "tinted" },
  { blockSize: "7%", inlineEnd: "25%", start: "30%", tone: "neutral" },
  { blockSize: "8%", inlineEnd: "35%", start: "42%", tone: "tinted" },
  { blockSize: "6%", inlineEnd: "22%", start: "55%", tone: "neutral" },
] as const;

const LOCKED_BAR_TONES = {
  neutral: "bg-muted-foreground/15",
  tinted: "bg-muted-foreground/25",
} as const satisfies Record<
  (typeof LOCKED_PLACEHOLDER_BARS)[number]["tone"],
  string
>;

/** Shimmers at each range the caller knows something was recorded in, placed
 * as a block there would be, until the column's blocks are known. */
const PendingColumnBody = ({
  grid,
  placeholders,
  slotLinesStyle,
}: {
  grid: GridOptions;
  placeholders: readonly DayCalendarRange[];
  slotLinesStyle: CSSProperties;
}) => (
  <div
    aria-busy="true"
    className="absolute inset-0"
    data-slot="day-calendar-surface"
    style={slotLinesStyle}
  >
    {placeholders.flatMap((placeholder) => {
      const startMs = Math.max(placeholder.startMs, grid.bounds.startMs);
      const endMs = Math.min(placeholder.endMs, grid.bounds.endMs);
      if (endMs <= startMs) {
        return [];
      }
      const { blockSize, top } = blockExtent({ endMs, startMs }, grid);
      const placement = {
        blockSize,
        insetBlockStart: top,
      } satisfies CSSProperties;
      return [
        <div
          className="absolute inset-x-0 px-1.5 py-px"
          key={startMs}
          style={placement}
        >
          <Skeleton
            className="h-full rounded-md"
            data-slot="day-calendar-pending-block"
          />
        </div>,
      ];
    })}
  </div>
);

const LockedColumnBody = ({ action }: { action: ReactNode }) => (
  <div className="absolute inset-0 overflow-hidden">
    <div
      aria-hidden="true"
      className="absolute inset-0 opacity-70 blur-sm"
      data-slot="day-calendar-locked-placeholder"
      inert
    >
      {LOCKED_PLACEHOLDER_BARS.map((bar) => (
        <div
          className={cn(
            "absolute start-2.5 rounded-lg",
            LOCKED_BAR_TONES[bar.tone],
          )}
          key={bar.start}
          style={{
            blockSize: bar.blockSize,
            insetBlockStart: bar.start,
            insetInlineEnd: bar.inlineEnd,
          }}
        />
      ))}
    </div>
    <div
      className="absolute inset-x-3 top-16 flex justify-center"
      data-slot="day-calendar-locked-action"
    >
      {action}
    </div>
  </div>
);

function assertDayCalendarContract(
  columns: readonly DayCalendarColumn[],
): void {
  const ids = new Set(columns.map(({ id }) => id));
  if (ids.size !== columns.length) {
    panic("Day calendar column ids must be unique");
  }
}
