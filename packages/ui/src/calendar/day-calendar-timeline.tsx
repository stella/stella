import {
  type CSSProperties,
  type KeyboardEvent,
  type PointerEvent,
  type ReactNode,
  useRef,
  useState,
} from "react";

import type { MatterIdentity } from "../components/matter-icon";
import {
  useKeyedState,
  useLayoutSyncEffect,
  useMountLayoutEffect,
} from "../effects/effects";
import { resolveMatterColor } from "../lib/matter-colors";
import { cn } from "../lib/utils";
import {
  editTimelineRange,
  intersectRanges,
  projectTimeline,
  stackTimeline,
  type TimelinePart,
} from "./day-calendar-timeline.logic";
import { type DayCalendarRange, getHourTicks } from "./day-calendar.logic";

export type TimelineBlock = DayCalendarRange & {
  id: string;
  accessibleLabel: string;
  matter: MatterIdentity | null;
  state: "suggestion" | "draft" | "final";
};

type TimelineRow = {
  id: string;
  content: ReactNode;
  blocks: readonly TimelineBlock[];
};

type TimelineProps = {
  day: DayCalendarRange;
  view: DayCalendarRange;
  stepMinutes: number;
  rows: readonly TimelineRow[];
  header: ReactNode;
  formatTick: (instant: number) => string;
  formatRange: (range: DayCalendarRange) => string;
  onEdit: (id: string, range: DayCalendarRange) => void;
  onOpen: (id: string) => void;
};

const percent = (ratio: number) => `${String(ratio * 100)}%`;
const horizontal = ({ left, width }: { left: number; width: number }) => ({
  left: percent(left),
  width: percent(width),
});

const paint = (block: TimelineBlock): CSSProperties => {
  const color =
    block.matter === null
      ? "var(--muted-foreground)"
      : resolveMatterColor(block.matter.id, block.matter.color);
  if (block.state === "suggestion") {
    return {
      borderColor: color,
      borderWidth: 2,
      backgroundColor: "var(--card)",
    };
  }
  const strength = block.state === "final" ? "16%" : "48%";
  return {
    backgroundColor: `color-mix(in srgb, ${color} ${strength}, var(--card))`,
  };
};

type Drag = {
  pointerId: number;
  block: TimelineBlock;
  part: TimelinePart;
  originX: number;
  originY: number;
  moved: boolean;
  stepPx: number;
  preview: DayCalendarRange;
};
const changed = (a: DayCalendarRange, b: DayCalendarRange) =>
  a.startMs !== b.startMs || a.endMs !== b.endMs;
const editPart = (event: KeyboardEvent): TimelinePart => {
  if (event.shiftKey) {
    return "start";
  }
  if (event.altKey) {
    return "end";
  }
  return "move";
};
const partAt = (
  event: PointerEvent<HTMLButtonElement>,
  block: TimelineBlock,
  view: DayCalendarRange,
): TimelinePart => {
  const rect = event.currentTarget.getBoundingClientRect();
  const grip = Math.min(16, rect.width / 3);
  if (block.startMs >= view.startMs && event.clientX < rect.left + grip) {
    return "start";
  }
  if (block.endMs <= view.endMs && event.clientX > rect.right - grip) {
    return "end";
  }
  return "move";
};

function useTimelineEdit({
  day,
  view,
  stepMinutes,
  onEdit,
  rows,
  onOpen,
}: TimelineProps) {
  // A refresh can finalize or remove a captured block before release.
  const geometry = JSON.stringify([
    day.startMs,
    day.endMs,
    view.startMs,
    view.endMs,
    stepMinutes,
    rows.flatMap((row) =>
      row.blocks.map((block) => [
        block.id,
        block.startMs,
        block.endMs,
        block.state,
      ]),
    ),
  ]);
  const [focused, setFocused] = useState<string | null>(null);
  const [drag, setDrag] = useKeyedState<Drag | null>(geometry, null);
  const cancel = () => setDrag(null);
  const previewAt = (active: Drag, x: number) => {
    const distance = x - active.originX;
    const steps =
      Math.sign(distance) * Math.round(Math.abs(distance) / active.stepPx);
    return editTimelineRange(active.block, {
      day,
      part: active.part,
      steps,
      stepMinutes,
    });
  };
  const handlers = (block: TimelineBlock) => ({
    onKeyDown: (event: KeyboardEvent<HTMLButtonElement>) => {
      if (event.key === "Escape" && drag) {
        event.preventDefault();
        cancel();
        return;
      }
      if (
        drag ||
        event.ctrlKey ||
        event.metaKey ||
        !["ArrowLeft", "ArrowRight"].includes(event.key)
      ) {
        return;
      }
      event.preventDefault();
      const range = editTimelineRange(block, {
        day,
        part: editPart(event),
        steps: event.key === "ArrowLeft" ? -1 : 1,
        stepMinutes,
      });
      if (changed(block, range)) {
        onEdit(block.id, range);
      }
    },
    onPointerDown: (event: PointerEvent<HTMLButtonElement>) => {
      if (drag || event.button !== 0) {
        return;
      }
      const width =
        event.currentTarget.parentElement?.getBoundingClientRect().width;
      if (width === undefined || width <= 0) {
        return;
      }
      event.currentTarget.focus({ preventScroll: true });
      event.currentTarget.setPointerCapture(event.pointerId);
      setDrag({
        block,
        pointerId: event.pointerId,
        originX: event.clientX,
        originY: event.clientY,
        part: partAt(event, block, view),
        moved: false,
        preview: block,
        stepPx: (width * stepMinutes * 60_000) / (view.endMs - view.startMs),
      });
    },
    onPointerMove: (event: PointerEvent<HTMLButtonElement>) => {
      if (drag?.pointerId !== event.pointerId) {
        return;
      }
      if (
        !drag.moved &&
        Math.hypot(event.clientX - drag.originX, event.clientY - drag.originY) <
          3
      ) {
        return;
      }
      setDrag({
        ...drag,
        moved: true,
        preview: previewAt(drag, event.clientX),
      });
    },
    onPointerUp: (event: PointerEvent<HTMLButtonElement>) => {
      if (drag?.pointerId !== event.pointerId) {
        return;
      }
      cancel();
      if (block.id !== drag.block.id || changed(drag.block, block)) {
        return;
      }
      if (
        !drag.moved &&
        Math.hypot(event.clientX - drag.originX, event.clientY - drag.originY) <
          3
      ) {
        onOpen(block.id);
        return;
      }
      const next = previewAt(drag, event.clientX);
      if (changed(block, next)) {
        onEdit(block.id, next);
      }
    },
    onLostPointerCapture: cancel,
    onPointerCancel: cancel,
  });
  const focusHandlers = (block: TimelineBlock) => ({
    onFocus: () => setFocused(block.id),
    onBlur: () => {
      cancel();
      setFocused(null);
    },
  });
  return { drag, handlers, focused, focusHandlers };
}

const rowClass =
  "grid grid-cols-[minmax(0,1.56fr)_minmax(0,1fr)] items-stretch gap-3 border-b";
const gripClass =
  "absolute inset-y-0 w-1/3 max-w-4 cursor-ew-resize opacity-0 pointer-coarse:opacity-100 group-hover:opacity-100 group-focus-visible:opacity-100 after:absolute after:inset-y-1.5 after:start-1/2 after:border-s after:border-current";

/** A shared elapsed-time axis. Each block belongs to a single line and
 * keeps its own duration even where other lines cover the same interval. */
export const DayCalendarTimeline = (props: TimelineProps) => {
  const { rows, view, header, formatTick, formatRange, onOpen } = props;
  const { drag, handlers, focused, focusHandlers } = useTimelineEdit(props);
  const active = drag?.block.id;
  const display = (block: TimelineBlock) =>
    drag && block.id === active
      ? { ...block, startMs: drag.preview.startMs, endMs: drag.preview.endMs }
      : block;
  const blocks = rows.flatMap((row) => row.blocks.map(display));
  const strip = stackTimeline(blocks, view);
  const axis = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(320);
  useMountLayoutEffect(() => {
    const node = axis.current;
    if (!node) {
      return undefined;
    }
    const measure = () => setWidth(node.getBoundingClientRect().width);
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  });
  const ticks = [...getHourTicks(view), view.endMs];
  // Measure the localized text itself. Edge labels sit inside the track,
  // so their occupied space differs from that of centered ticks.
  const labels = ticks.map((tick) => ({ tick, text: formatTick(tick) }));
  const signature = JSON.stringify(labels);
  useLayoutSyncEffect(() => {
    const node = axis.current;
    if (!node) {
      return undefined;
    }
    const markers = Array.from(
      node.querySelectorAll<HTMLElement>("[data-time-label]"),
    );
    const fit = () => {
      const bounds = node.getBoundingClientRect();
      let next = bounds.left;
      const boxes = markers.map((marker) => marker.getBoundingClientRect());
      const last = boxes.at(-1);
      for (const [i, marker] of markers.entries()) {
        const box = boxes[i];
        if (!box || !last) {
          continue;
        }
        const limit =
          i === 0 || i === boxes.length - 1 ? bounds.right : last.left - 6;
        const show = box.left >= next - 0.5 && box.right <= limit + 0.5;
        marker.style.visibility = show ? "visible" : "hidden";
        if (show) {
          next = box.right + 6;
        }
      }
    };
    const observer = new ResizeObserver(fit);
    observer.observe(node);
    for (const marker of markers) {
      observer.observe(marker);
    }
    fit();
    return () => observer.disconnect();
  }, [signature]);
  const position = (tick: number) =>
    percent((tick - view.startMs) / (view.endMs - view.startMs));
  const guides = drag
    ? blocks.flatMap((block) => {
        if (block.id === active) {
          return [];
        }
        const overlap = intersectRanges(block, drag.preview);
        const positionInView = overlap && projectTimeline(overlap, view);
        return positionInView
          ? [
              <span
                key={block.id}
                className="border-foreground/30 pointer-events-none absolute inset-y-0 border-x border-dashed"
                style={horizontal(positionInView)}
              />,
            ]
          : [];
      })
    : null;
  return (
    <div>
      <div className={rowClass}>
        <div className="min-w-0">{header}</div>
        <div
          ref={axis}
          aria-hidden="true"
          dir="ltr"
          className="text-muted-foreground relative h-12 overflow-clip text-xs tabular-nums"
        >
          {labels.map(({ tick, text }) => (
            <span
              className={cn(
                "absolute whitespace-nowrap",
                tick === view.endMs && "-translate-x-full",
                tick !== view.endMs &&
                  tick !== view.startMs &&
                  "-translate-x-1/2",
              )}
              key={tick}
              data-time-label=""
              style={{ left: position(tick) }}
            >
              {text}
            </span>
          ))}
          <div className="absolute inset-x-0 top-5 h-5">
            {strip.map(({ block, lane, laneCount, ...projection }) => (
              <span
                key={block.id}
                className="absolute rounded-xs"
                style={{
                  ...horizontal(projection),
                  ...paint(block),
                  top: percent(lane / laneCount),
                  height: `calc(${percent(1 / laneCount)} - 1px)`,
                }}
              />
            ))}
          </div>
        </div>
      </div>
      {rows.map((row) => (
        <div key={row.id} className={rowClass}>
          <div className="min-w-0">{row.content}</div>
          <div
            dir="ltr"
            className="relative flex min-h-12 flex-col justify-center gap-1 py-2"
          >
            {ticks.map((tick) => (
              <span
                aria-hidden="true"
                key={tick}
                className="border-border-subtle pointer-events-none absolute inset-y-0 border-s"
                style={{ left: position(tick) }}
              />
            ))}
            {guides}
            {row.blocks.map((block) => {
              const current = display(block);
              const projection = projectTimeline(current, view);
              if (!projection && active !== block.id && focused !== block.id) {
                return null;
              }
              const editable = block.state !== "final";
              const label = block.accessibleLabel;
              const visible = projection ?? {
                left: current.endMs <= view.startMs ? 0 : 1,
                width: 0,
              };
              const target = Math.min(
                1,
                Math.max(visible.width, 56 / Math.max(1, width)),
              );
              const left = Math.max(
                0,
                Math.min(
                  1 - target,
                  visible.left - (target - visible.width) / 2,
                ),
              );
              return (
                <div key={block.id} className="relative h-8">
                  <span
                    aria-hidden="true"
                    className="pointer-events-none absolute top-1/2 h-6.5 min-w-px -translate-y-1/2 rounded-sm"
                    style={{ ...horizontal(visible), ...paint(block) }}
                  />
                  <button
                    type="button"
                    aria-label={label}
                    title={label}
                    aria-keyshortcuts={
                      editable
                        ? "ArrowLeft ArrowRight Shift+ArrowLeft Shift+ArrowRight Alt+ArrowLeft Alt+ArrowRight"
                        : undefined
                    }
                    className={cn(
                      "group focus-visible:outline-ring absolute top-1/2 h-8 -translate-y-1/2 rounded-sm focus-visible:outline-2",
                      editable &&
                        "cursor-grab touch-none active:cursor-grabbing",
                    )}
                    style={horizontal({ left, width: target })}
                    onClick={(event) => {
                      if (event.detail === 0 || !editable) {
                        onOpen(block.id);
                      }
                    }}
                    {...focusHandlers(block)}
                    {...(editable ? handlers(block) : {})}
                  >
                    {editable ? (
                      <>
                        {current.startMs >= view.startMs ? (
                          <span className={cn(gripClass, "start-0")} />
                        ) : null}
                        {current.endMs <= view.endMs ? (
                          <span className={cn(gripClass, "end-0")} />
                        ) : null}
                      </>
                    ) : null}
                  </button>
                </div>
              );
            })}
            {drag && row.blocks.some((block) => block.id === active) ? (
              <span className="bg-card pointer-events-none absolute inset-x-0 top-0 text-center text-xs tabular-nums">
                {formatRange(drag.preview)}
              </span>
            ) : null}
          </div>
        </div>
      ))}
    </div>
  );
};
