import { createContext, use } from "react";

import { textMarkBoxClass } from "@stll/ui/text-mark";
import { cn } from "@stll/ui/utils";

import { usePDFStore } from "@/lib/pdf/pdf-context";
import { displayedBoxRect } from "@/lib/pdf/pdf-page-scroll.logic";
import type { HiddenTextFinding } from "@/lib/workspaces/queries/hidden-text";

type HiddenTextOnPages = {
  findingsByPage: ReadonlyMap<number, readonly HiddenTextFinding[]>;
  pageNumberOf: (pageId: string) => number | null;
};

/** The findings the pages outline; null until the reader asks to see them. */
export const HiddenTextContext = createContext<HiddenTextOnPages | null>(null);

const OUTLINE_CLASS = textMarkBoxClass({
  variant: "tint",
  tone: "warning",
  state: "active",
});

/** Where one page's hidden text sits, over its canvas and under every press. */
export const HiddenTextPageLayer = ({ pageId }: { pageId: string }) => {
  const surface = use(HiddenTextContext);
  const scale = usePDFStore((state) => state.pages.get(pageId)?.viewport.scale);
  const pageNumber = surface?.pageNumberOf(pageId) ?? null;
  if (surface === null || scale === undefined || pageNumber === null) {
    return null;
  }
  const findings = surface.findingsByPage.get(pageNumber);
  if (findings === undefined) {
    return null;
  }
  return (
    <div
      aria-hidden={true}
      className="pointer-events-none absolute inset-0 z-2 overflow-hidden"
      data-hidden-text-layer={true}
    >
      {findings.map(({ box }, index) => (
        <div
          className={cn("absolute", OUTLINE_CLASS)}
          data-hidden-text-box={true}
          // One page's findings never reorder, and two may be equal.
          key={`${String(pageNumber)}:${String(index)}`}
          style={displayedBoxRect(box, scale)}
        />
      ))}
    </div>
  );
};
