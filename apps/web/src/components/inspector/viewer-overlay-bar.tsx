import type { PropsWithChildren } from "react";

import { cn } from "@stll/ui/utils";

import { FLOATING_SURFACE_CLASS } from "@/components/floating-surface";

/**
 * The glass bar a viewer's controls float in, pinned to the top inline-end
 * corner of the document: the PDF and DOCX preview, the search preview, and
 * the legal readers. One owner of the corner, the glass and the spacing, so
 * the surfaces cannot drift apart.
 *
 * Positioned against the nearest positioned ancestor, so the caller mounts it
 * as a sibling of the scroll container inside a `relative` box. It sits under
 * the annotation toolbar and the chat composer, which anchor to the opposite
 * edge and win any overlap.
 */
export const ViewerOverlayBar = ({
  children,
  className,
}: PropsWithChildren<{ className?: string | undefined }>) => (
  <div
    className={cn(
      FLOATING_SURFACE_CLASS,
      "absolute end-2 top-2 z-10 flex items-center gap-1 rounded-md p-0.5",
      className,
    )}
    data-slot="viewer-overlay-bar"
  >
    {children}
  </div>
);

/**
 * Block-start space a reader's document column leaves above its first row,
 * so at the top of the scroll nothing the reader prints sits under the bar,
 * whatever that row is and however it aligns. The bar's inset plus its own
 * height, with a gap; the text scrolls under the glass after that. Every
 * reader that floats the bar starts its column with this, not a number of
 * its own.
 */
export const VIEWER_OVERLAY_BAR_TOP_CLEARANCE = "pt-12";

/**
 * Inline-end space beside the bar with a PDF's zoom and colour controls, for
 * a row above the pages that starts at the same edge as the bar.
 */
export const VIEWER_OVERLAY_BAR_END_CLEARANCE = "pe-34";

/**
 * Room for the bar with the zoom controls in the corner of a notice above the
 * pages. Placed before the notice's first words: its first lines end before
 * the bar, the rest runs full width.
 */
export const ViewerOverlayBarCorner = () => (
  <span aria-hidden className="float-end h-7 w-20" />
);
