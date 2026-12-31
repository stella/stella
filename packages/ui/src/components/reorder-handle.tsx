"use client";

import { createContext, use, useMemo, useRef, useState } from "react";
import type { PointerEvent, ReactNode, RefObject } from "react";

import { panic } from "better-result";

import {
  useExternalSyncEffect,
  useKeyedState,
  useLayoutSyncEffect,
} from "../effects/effects";
import { GripVerticalIcon } from "../icons";
import { Button } from "./button";
import { Menu, MenuAnchor, MenuItem, MenuPopup } from "./menu";

/** Wrap the keyed siblings without adding an element to their list. */
export const ReorderList = ({
  children,
  itemIds,
  onMove,
  moveUpLabel,
  moveDownLabel,
  disabled,
  disabledReason,
  confirmedMove,
}: ReorderListProps) => {
  const [rows] = useState(() => new Map<string, RowRef>());
  const sortedIds = [...itemIds];
  sortedIds.sort();
  // A move belongs only to the same set of rows, even across a single-item state.
  const [request, setRequest] = useKeyedState<MoveRequest | null>(
    JSON.stringify(sortedIds),
    null,
  );
  const value = useMemo(
    () => ({
      itemIds,
      onMove,
      moveUpLabel,
      moveDownLabel,
      disabled,
      disabledReason,
      confirmedMove,
      rows,
      request,
      setRequest,
    }),
    [
      itemIds,
      onMove,
      moveUpLabel,
      moveDownLabel,
      disabled,
      disabledReason,
      confirmedMove,
      rows,
      request,
      setRequest,
    ],
  );
  return <OrderContext value={value}>{children}</OrderContext>;
};

export const ReorderHandle = (props: ReorderHandleProps) => {
  const order = use(OrderContext);
  if (!order) {
    return panic("ReorderHandle requires a ReorderList");
  }
  const index = order.itemIds.indexOf(props.itemId);
  if (index === -1 || order.itemIds.length < 2) {
    return null;
  }
  return <Handle {...props} index={index} order={order} />;
};

type RowRef = RefObject<HTMLElement | null>;
type Order = {
  itemIds: readonly string[];
  /** Zero-based source and final insertion indices. */
  onMove: (from: number, to: number) => void;
  moveUpLabel: string;
  moveDownLabel: string;
  disabled?: boolean | undefined;
  disabledReason?: string | undefined;
  /** Omit for local moves. For persisted moves start at null, then supply
   * a new object for each successful save and its confirmed position label. */
  confirmedMove?: { itemId: string } | null | undefined;
};
type ReorderListProps = Order & { children: ReactNode };
type ReorderHandleProps = {
  itemId: string;
  rowRef: RowRef;
  label: string;
  /** Localized description of this row's current place in the rendered order. */
  positionLabel: string;
};
type MoveRequest = { itemId: string; to: number };
type ListState = Order & {
  rows: Map<string, RowRef>;
  request: MoveRequest | null;
  setRequest: (request: MoveRequest) => void;
};
const OrderContext = createContext<ListState | null>(null);

const Handle = ({
  itemId,
  rowRef,
  label,
  positionLabel,
  order,
  index,
}: ReorderHandleProps & { order: ListState; index: number }) => {
  const { itemIds, rows, disabled } = order;
  const button = useRef<HTMLButtonElement>(null);
  const drag = useRef<Gesture | null>(null);
  const suppressClick = useRef(false);
  const [open, setOpen] = useKeyedState(disabled, false);
  const requested = order.request?.itemId === itemId ? order.request : null;
  const announcement = useRef<HTMLSpanElement>(null);
  const focused = useRef<MoveRequest | null>(null);
  const lastConfirmation = useRef(order.confirmedMove);
  const handled = useRef<MoveRequest | null>(null);
  const revision = JSON.stringify(itemIds);
  // The row may contain the grip several levels down. Its ref is attached
  // after the child's layout effects, so mark it once refs are in place.
  useExternalSyncEffect(() => {
    const row = rowRef.current;
    if (!row || disabled) {
      return undefined;
    }
    row.dataset["reorderRow"] = "";
    return () => {
      delete row.dataset["reorderRow"];
    };
  }, [rowRef, disabled]);
  useLayoutSyncEffect(() => {
    rows.set(itemId, rowRef);
    return () => {
      rows.delete(itemId);
      drag.current?.restore();
      drag.current = null;
    };
  }, [rows, itemId, rowRef, revision, disabled]);
  useLayoutSyncEffect(() => {
    const target = button.current;
    const live = announcement.current;
    if (!live || !target) {
      return;
    }
    const confirmation = order.confirmedMove;
    if (confirmation !== undefined) {
      if (confirmation !== lastConfirmation.current) {
        live.textContent = confirmation?.itemId === itemId ? positionLabel : "";
        lastConfirmation.current = confirmation;
      } else if (live.textContent !== positionLabel) {
        live.textContent = "";
      }
      return;
    }
    if (requested?.to !== index) {
      live.textContent = "";
    } else if (handled.current !== requested) {
      handled.current = requested;
      live.textContent = positionLabel;
    } else if (live.textContent !== positionLabel) {
      live.textContent = "";
    }
  }, [index, requested, positionLabel, order.confirmedMove, itemId]);
  useLayoutSyncEffect(() => {
    const target = button.current;
    if (!target || requested?.to !== index || focused.current === requested) {
      return;
    }
    focused.current = requested;
    const { activeElement, body } = target.ownerDocument;
    if (activeElement === body || activeElement === target) {
      target.focus({ preventScroll: true });
      target.scrollIntoView({ block: "nearest", inline: "nearest" });
    }
  }, [index, requested]);
  const move = (to: number) => {
    if (disabled || index === to || to < 0 || to >= itemIds.length) {
      return;
    }
    order.setRequest({ itemId, to });
    button.current?.focus({ preventScroll: true });
    order.onMove(index, to);
  };
  const cancel = () => {
    drag.current?.restore();
    drag.current = null;
  };
  const start = (event: PointerEvent<HTMLButtonElement>) => {
    const row = rowRef.current;
    if (
      !row ||
      disabled ||
      event.button !== 0 ||
      !event.isPrimary ||
      drag.current
    ) {
      return;
    }
    event.stopPropagation();
    suppressClick.current = false;
    button.current = event.currentTarget;
    event.currentTarget.setPointerCapture(event.pointerId);
    drag.current = beginGesture(event, row, cancel);
  };
  const update = (event: PointerEvent<HTMLButtonElement>) => {
    const current = drag.current;
    if (!current || current.pointerId !== event.pointerId || disabled) {
      return;
    }
    const threshold = event.pointerType === "touch" ? 12 : 5;
    if (
      !current.active &&
      Math.abs(event.clientY - current.origin) < threshold
    ) {
      return;
    }
    if (!current.active) {
      setOpen(false);
    }
    current.active = true;
    suppressClick.current = true;
    current.draw(event, order, index);
  };
  return (
    <>
      <Button
        data-reorder-handle={disabled || open ? undefined : ""}
        aria-expanded={open}
        aria-haspopup="menu"
        aria-label={label}
        disabled={disabled}
        disabledReason={order.disabledReason}
        className="shrink-0 cursor-grab touch-none active:cursor-grabbing"
        onClick={(event) => {
          button.current = event.currentTarget;
          event.stopPropagation();
          if (!disabled && (!suppressClick.current || event.detail === 0)) {
            setOpen(!open);
          }
          suppressClick.current = false;
        }}
        onKeyDown={(event) => {
          if (event.key === "Escape" && drag.current) {
            event.stopPropagation();
            event.preventDefault();
            cancel();
            return;
          }
          if (event.key !== "ArrowUp" && event.key !== "ArrowDown") {
            return;
          }
          event.stopPropagation();
          event.preventDefault();
          button.current = event.currentTarget;
          if (!drag.current) {
            move(index + (event.key === "ArrowUp" ? -1 : 1));
          }
        }}
        onBlur={cancel}
        onPointerDown={start}
        onPointerMove={update}
        onLostPointerCapture={(event) => {
          if (drag.current?.pointerId === event.pointerId) {
            cancel();
          }
        }}
        onPointerCancel={(event) => {
          if (drag.current?.pointerId === event.pointerId) {
            cancel();
          }
        }}
        onPointerUp={(event) => {
          const current = drag.current;
          if (!current || current.pointerId !== event.pointerId) {
            return;
          }
          if (current.active) {
            update(event);
          }
          const to = current.active ? current.destination : null;
          cancel();
          if (to !== null) {
            move(to);
          }
        }}
        size="icon-xs"
        type="button"
        variant="ghost"
      >
        <GripVerticalIcon />
      </Button>
      <span ref={announcement} aria-live="polite" className="sr-only" />
      <Menu
        modal={false}
        open={open && !disabled}
        onOpenChange={(next, details) => {
          // The grip toggles on click. Its pointer-down must not close the menu
          // earlier in the very same press.
          const target = details.event.target;
          if (
            details.reason === "outside-press" &&
            target instanceof Node &&
            button.current?.contains(target)
          ) {
            details.cancel();
            return;
          }
          setOpen(next);
        }}
      >
        <MenuAnchor />
        <MenuPopup anchor={rowRef} align="start" finalFocus={button}>
          <MenuItem disabled={index === 0} onClick={() => move(index - 1)}>
            {order.moveUpLabel}
          </MenuItem>
          <MenuItem
            disabled={index === itemIds.length - 1}
            onClick={() => move(index + 1)}
          >
            {order.moveDownLabel}
          </MenuItem>
        </MenuPopup>
      </Menu>
    </>
  );
};

type Gesture = {
  pointerId: number;
  origin: number;
  active: boolean;
  destination: number | null;
  draw: (
    event: PointerEvent<HTMLButtonElement>,
    order: ListState,
    from: number,
  ) => void;
  restore: () => void;
};

const beginGesture = (
  event: PointerEvent<HTMLButtonElement>,
  row: HTMLElement,
  cancel: () => void,
): Gesture => {
  const { pointerId, clientY: origin } = event;
  const { translate, zIndex, position, boxShadow } = row.style;
  const view = row.ownerDocument.defaultView;
  view?.addEventListener("blur", cancel);
  // A row normally shows its list through it. While lifted it needs its own
  // surface. Leave solid fills alone and keep any translucent tint over it.
  let restoreSurface: (() => void) | undefined;
  let clearTarget: (() => void) | undefined;
  const state: Gesture = {
    pointerId,
    origin,
    active: false,
    destination: null,
    draw: (point, order, from) => {
      clearTarget?.();
      state.destination = null;
      if (!restoreSurface) {
        row.dataset["reordering"] = "";
        restoreSurface = liftSurface(row);
      }
      Object.assign(row.style, {
        position: "relative",
        zIndex: "1",
        translate: `0 ${point.clientY - origin}px`,
        boxShadow: "0 2px 12px var(--border)",
      });
      for (const [to, id] of order.itemIds.entries()) {
        if (to === from) {
          continue;
        }
        const target = order.rows.get(id)?.current;
        if (!target) {
          continue;
        }
        const { left, right, top, bottom } = target.getBoundingClientRect();
        if (
          point.clientX < left ||
          point.clientX > right ||
          point.clientY < top ||
          point.clientY > bottom
        ) {
          continue;
        }
        const previous = target.style.boxShadow;
        target.style.boxShadow = `inset 0 ${to < from ? 2 : -2}px var(--ring)`;
        clearTarget = () => {
          target.style.boxShadow = previous;
        };
        state.destination = to;
        break;
      }
    },
    restore: () => {
      view?.removeEventListener("blur", cancel);
      restoreSurface?.();
      clearTarget?.();
      delete row.dataset["reordering"];
      if (state.active) {
        Object.assign(row.style, { translate, zIndex, position, boxShadow });
      }
    },
  };
  return state;
};

const liftSurface = (row: HTMLElement) => {
  const { style } = row;
  const { backgroundColor, backgroundImage } = style;
  const colorPriority = style.getPropertyPriority("background-color");
  const imagePriority = style.getPropertyPriority("background-image");
  const computed = getComputedStyle(row);
  const color = computed.backgroundColor;
  const clear =
    !color ||
    color === "transparent" ||
    (color.startsWith("rgba(") && color.endsWith(", 0)")) ||
    color.endsWith(" / 0)");
  if (!clear && !color.startsWith("rgba(") && !color.includes(" / ")) {
    return () => undefined;
  }
  if (!clear) {
    const layers = computed.backgroundImage;
    const tint = `linear-gradient(${color}, ${color})`;
    row.style.backgroundImage =
      layers && layers !== "none" ? `${layers}, ${tint}` : tint;
  }
  row.style.backgroundColor = "var(--card)";
  return () => {
    style.setProperty("background-color", backgroundColor, colorPriority);
    if (!clear) {
      style.setProperty("background-image", backgroundImage, imagePriority);
    }
  };
};
