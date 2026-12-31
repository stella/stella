import { dropTargetForElements } from "@/lib/drag-and-drop/element-registration";
import { getScrollableAncestor } from "@/lib/scrollable-ancestor";

import type { ColumnDropPosition } from "./internals";
import { getColumnDragData } from "./internals-helpers";
import type { ColumnDragData } from "./internals-helpers";

type Track = {
  id: string;
  width: number;
  header: HTMLElement;
  cells: HTMLElement[];
};

// Work from the original tracks, never the moving hit boxes. Each neighbor
// gives up its slot when the leading edge crosses its original midpoint.
export const columnMotion = (
  tracks: readonly { width: number }[],
  from: number,
  distance: number,
) => {
  const step = Math.sign(distance);
  let to = from;
  let travel = 0;
  if (step !== 0) {
    for (let i = from + step; i >= 0 && i < tracks.length; i += step) {
      const track = tracks[i];
      if (!track) {
        break;
      }
      if (Math.abs(distance) >= travel + track.width / 2) {
        to = i;
      }
      travel += track.width;
    }
  }
  return { to, offset: step * Math.min(travel, Math.abs(distance)) };
};

const readTracks = (element: HTMLElement, drag: ColumnDragData) => {
  const byIndex = new Map<string, Track>();
  for (const header of element.querySelectorAll<HTMLElement>(
    "[data-reorder-column]",
  )) {
    const index = header.getAttribute("aria-colindex");
    const id = header.dataset["reorderColumn"];
    if (index && id && header.dataset["reorderGroup"] === drag.pinning) {
      byIndex.set(index, {
        id,
        width: header.getBoundingClientRect().width,
        header,
        cells: [],
      });
    }
  }
  return byIndex;
};

const collectCells = (element: HTMLElement, byIndex: Map<string, Track>) => {
  for (const track of byIndex.values()) {
    track.cells = [track.header];
  }
  for (const cell of element.querySelectorAll<HTMLElement>(
    '[role="gridcell"][aria-colindex]',
  )) {
    // Merged folder and filler cells span several tracks.
    if (
      !cell.style.gridColumn.includes("/") &&
      cell.closest('[role="grid"]') === element.firstElementChild
    ) {
      byIndex.get(cell.getAttribute("aria-colindex") ?? "")?.cells.push(cell);
    }
  }
};

const startColumnPreview = (
  element: HTMLElement,
  drag: ColumnDragData,
  initialX: number,
  initialScroll: number,
) => {
  const byIndex = readTracks(element, drag);
  const tracks = [...byIndex.values()];
  const from = tracks.findIndex((track) => track.id === drag.columnId);
  const source = tracks[from];
  if (!source) {
    return null;
  }
  const direction = getComputedStyle(element).direction === "rtl" ? -1 : 1;
  const scroll =
    drag.pinning === "center" ? getScrollableAncestor(source.header) : null;
  let previous = -1;
  let lastX = initialX;
  const reset = () => {
    for (const track of tracks) {
      for (const cell of track.cells) {
        delete cell.dataset["columnMotion"];
        cell.style.removeProperty("translate");
      }
    }
  };
  const refresh = () => {
    collectCells(element, byIndex);
    for (const track of tracks) {
      for (const cell of track.cells) {
        cell.dataset["columnMotion"] = track === source ? "lifted" : "neighbor";
      }
    }
  };
  refresh();
  const move = (clientX: number): ColumnDropPosition | null => {
    lastX = clientX;
    const distance =
      clientX - initialX + (scroll?.scrollLeft ?? 0) - initialScroll;
    const { to, offset } = columnMotion(tracks, from, distance * direction);
    for (const cell of source.cells) {
      cell.style.translate = `${offset * direction}px`;
    }
    if (previous !== to) {
      for (const [index, track] of tracks.entries()) {
        if (index === from) {
          continue;
        }
        const displaced =
          index >= Math.min(from, to) && index <= Math.max(from, to);
        const shift = displaced
          ? Math.sign(from - to) * source.width * direction
          : 0;
        for (const cell of track.cells) {
          cell.style.translate = `${shift}px`;
        }
      }
      previous = to;
    }
    const target = tracks[to];
    return to === from || !target
      ? null
      : {
          sourceId: drag.columnId,
          targetId: target.id,
          edge: to > from ? "right" : "left",
        };
  };
  // Virtual scrolling can replace rows without moving the pointer.
  const observer = new MutationObserver(() => {
    reset();
    refresh();
    previous = -1;
    move(lastX);
  });
  observer.observe(element, { childList: true, subtree: true });
  return {
    move,
    clear: () => {
      observer.disconnect();
      reset();
    },
  };
};

export const registerColumnReorder = (
  element: HTMLElement,
  commit: (
    sourceId: string,
    targetId: string,
    edge: ColumnDropPosition["edge"],
  ) => void,
) => {
  // Keep the original baseline across leave and re-entry for this drag.
  let initialScroll = 0;
  let preview: ReturnType<typeof startColumnPreview> = null;
  const clear = () => {
    preview?.clear();
    preview = null;
  };
  const unregister = dropTargetForElements({
    element,
    canDrop: ({ source }) =>
      element.contains(source.element) &&
      getColumnDragData(source.data) !== null,
    onDragStart: ({ source, location }) => {
      const drag = getColumnDragData(source.data);
      if (drag) {
        initialScroll =
          drag.pinning === "center"
            ? (getScrollableAncestor(source.element)?.scrollLeft ?? 0)
            : 0;
        preview = startColumnPreview(
          element,
          drag,
          location.initial.input.clientX,
          initialScroll,
        );
      }
    },
    onDrag: ({ source, location }) => {
      const drag = getColumnDragData(source.data);
      if (!drag) {
        return;
      }
      preview ??= startColumnPreview(
        element,
        drag,
        location.initial.input.clientX,
        initialScroll,
      );
      preview?.move(location.current.input.clientX);
    },
    onDragLeave: clear,
    onDrop: ({ location }) => {
      const position = preview?.move(location.current.input.clientX);
      clear();
      if (
        position &&
        location.current.dropTargets.some(
          (target) => target.element === element,
        )
      ) {
        commit(position.sourceId, position.targetId, position.edge);
      }
    },
  });
  return () => {
    clear();
    unregister();
  };
};
