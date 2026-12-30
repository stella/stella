import { useState } from "react";
import type { ReactNode } from "react";
import { createPortal } from "react-dom";

import { holdReferencePeeks } from "@stll/decision-reader/reference-peek-layering";
import { useMountEffect } from "@stll/ui/effects";
import { useElementSize } from "@stll/ui/effects-dom";
import { useComposedRefs } from "@stll/ui/effects-refs";
import { cn } from "@stll/ui/utils";

import {
  SELECTION_TOOLBAR_EDGE_MARGIN_PX,
  selectionToolbarPosition,
} from "@/components/selection-toolbar.logic";
import type { SelectionToolbarExtent } from "@/components/selection-toolbar.logic";

type SelectionToolbarProps = {
  /** The selected words (or the clicked mark) the bar floats over, in
   *  viewport coordinates. */
  anchorRect: DOMRect;
  /** Intersection of the scroll container and the visible viewport. */
  boundaryRect: DOMRect;
  /** The visible selected lines the bar keeps clear of, when the host has
   *  them (see `SelectionToolbarAnchor.extent`). */
  anchorExtent?: SelectionToolbarExtent | undefined;
  overlap?: "allow" | "hide";
  /** Names the bar for assistive technology. */
  ariaLabel?: string | undefined;
  children: ReactNode;
  className?: string | undefined;
  /** The document the selection lives in; the bar portals into its body.
   *  Null until the host has mounted, and the bar renders nothing until then. */
  doc: Document | null;
  /** Receives the bar's node, for hosts that must tell a press on the bar
   *  from a press on the text under it. */
  onAttach?: ((node: HTMLDivElement | null) => void) | undefined;
};

const UNMEASURED_BAR = { width: 0, height: 0 };

/**
 * The floating bar over selected text, shared by the document reader's
 * mark-up bar, the PDF viewer's selection bar and the chat's selection
 * actions. It owns placement only: reading the selection and choosing the
 * actions stay with each host, because what counts as a selection differs
 * between them. The actions they share live in `selection-toolbar-actions`.
 *
 * While it is mounted no reference peek opens and an open one closes: the
 * bar the reader asked for wins (see `reference-peek-layering`).
 */
export const SelectionToolbar = ({
  anchorRect,
  anchorExtent,
  overlap = "allow",
  boundaryRect,
  ariaLabel,
  children,
  className,
  doc,
  onAttach,
}: SelectionToolbarProps) => {
  const [bar, setBar] = useState<HTMLDivElement | null>(null);
  const barSize = useElementSize(bar) ?? UNMEASURED_BAR;
  useMountEffect(holdReferencePeeks);
  const attachBar = useComposedRefs(setBar, onAttach);

  const host = doc?.body ?? null;
  if (host === null) {
    return null;
  }

  const position = selectionToolbarPosition({
    anchor: anchorRect,
    barWidth: barSize.width,
    barHeight: barSize.height,
    bounds: boundaryRect,
    extent: anchorExtent,
  });

  // `w-max`: a fixed box without a width shrinks to the room between its
  // `left` and the viewport's edge, before the translate centres it. Near
  // the right edge that squeezed the bar into rows, and the squeezed width
  // then fed the clamp above. The bar takes its own width; `maxWidth` alone
  // decides when it wraps.
  return createPortal(
    <div
      aria-label={ariaLabel}
      className={cn(
        "soft-surface text-popover-foreground fixed z-[100] w-max -translate-x-1/2 rounded-md p-1 text-xs [--soft-surface-fill:var(--popover)]",
        className,
      )}
      data-slot="selection-toolbar"
      ref={attachBar}
      role={ariaLabel === undefined ? undefined : "toolbar"}
      style={{
        ...position,
        visibility:
          overlap === "hide" &&
          (barSize.height === 0 ||
            (anchorExtent !== undefined &&
              position.top < anchorExtent.bottom &&
              position.top + barSize.height > anchorExtent.top))
            ? "hidden"
            : undefined,
        maxWidth: Math.max(
          0,
          boundaryRect.width - 2 * SELECTION_TOOLBAR_EDGE_MARGIN_PX,
        ),
        maxHeight: Math.max(
          0,
          boundaryRect.height - 2 * SELECTION_TOOLBAR_EDGE_MARGIN_PX,
        ),
      }}
    >
      {children}
    </div>,
    host,
  );
};
