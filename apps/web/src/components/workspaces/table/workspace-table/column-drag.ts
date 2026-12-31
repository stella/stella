import { dropTargetForElements } from "@/lib/drag-and-drop/element-registration";

import type { ColumnDropPosition } from "./internals";
import { getColumnDragData, getScrollableAncestor } from "./internals-helpers";
import type { ColumnDragData } from "./internals-helpers";

type Track = {
  id: string;
  width: number;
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
        cells: [header],
      });
    }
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
  return [...byIndex.values()];
};

const startColumnPreview = (
  element: HTMLElement,
  drag: ColumnDragData,
  initialX: number,
) => {
  const tracks = readTracks(element, drag);
  const from = tracks.findIndex((track) => track.id === drag.columnId);
  const source = tracks[from];
  if (!source) {
    return null;
  }
  const direction = getComputedStyle(element).direction === "rtl" ? -1 : 1;
  const scroll =
    drag.pinning === "center"
      ? getScrollableAncestor(source.cells[0] ?? element)
      : null;
  const initialScroll = scroll?.scrollLeft ?? 0;
  let previous = from;
  for (const track of tracks) {
    for (const cell of track.cells) {
      cell.dataset["columnMotion"] = track === source ? "lifted" : "neighbor";
    }
  }
  const move = (clientX: number): ColumnDropPosition | null => {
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
  return {
    move,
    clear: () => {
      for (const track of tracks) {
        for (const cell of track.cells) {
          delete cell.dataset["columnMotion"];
          cell.style.removeProperty("translate");
        }
      }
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
        preview = startColumnPreview(
          element,
          drag,
          location.initial.input.clientX,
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
