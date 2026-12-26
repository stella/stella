import {
  readerBlockByAnchor,
  scrollReaderToBlock,
} from "@stll/decision-reader/reader-landing";
import { useObservedValue } from "@stll/ui/effects-dom";
import type { OutlineItem } from "@stll/ui/outline-rail";

import { observeReaderBreadcrumb } from "@/components/legal-reader/reader-breadcrumb-scroll";
import type { ReaderOutline } from "@/components/legal-reader/reader-outline.logic";
import { forceReflow } from "@/lib/utils";

export type ReaderSectionSource = {
  /** The element that holds the text's blocks, once it has mounted. */
  content: HTMLElement | null;
  outline: ReaderOutline;
  /** The reader's scroll container, once it has mounted. */
  viewport: HTMLElement | null;
};

export type CurrentReaderSection = {
  current: OutlineItem | null;
  /** Scrolls back to where the current section starts and marks it. */
  jumpBack: () => void;
  parent: OutlineItem | null;
};

/**
 * The outline entry the reader is in, from the entries the rail shows, so the
 * two never name different sections. Null until a heading has scrolled past
 * the top, and always for a document without headings.
 */
export const useCurrentReaderSection = ({
  content,
  outline,
  viewport,
}: ReaderSectionSource): CurrentReaderSection => {
  const { anchorById, items } = outline;
  const anchorId = useObservedValue<HTMLElement, string | null>(
    viewport,
    (container, emit) => {
      const anchors = new Set(
        items
          .map(({ id }) => anchorById.get(id))
          .filter((anchor) => anchor !== undefined),
      );
      if (content === null || anchors.size === 0) {
        emit(null);
        return () => undefined;
      }
      return observeReaderBreadcrumb({
        anchors: [...anchors],
        content,
        onAnchorChange: emit,
        // The document opens on its first heading, in full view: naming it
        // again above would only repeat it.
        silentAtStart: true,
        viewport: container,
      });
    },
    [anchorById, content, items],
    null,
  );

  // A section and its first subsection can start on one paragraph; the
  // reader is then in the inner one.
  const index =
    anchorId === null
      ? -1
      : items.findLastIndex(({ id }) => anchorById.get(id) === anchorId);
  const current = index === -1 ? null : (items.at(index) ?? null);
  const parent =
    current === null
      ? null
      : (items.slice(0, index).findLast(({ level }) => level < current.level) ??
        null);

  const jumpBack = () => {
    if (content === null || viewport === null || anchorId === null) {
      return;
    }
    const element = readerBlockByAnchor(content, anchorId);
    if (element === null) {
      return;
    }
    scrollReaderToBlock(element, viewport);
    delete element.dataset["highlight"];
    forceReflow(element);
    element.dataset["highlight"] = "";
  };

  return { current, jumpBack, parent };
};
