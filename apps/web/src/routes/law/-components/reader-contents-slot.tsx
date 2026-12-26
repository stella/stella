import { useState } from "react";

import { useObservedValue } from "@stll/ui/effects-dom";

import { ChromeHeaderContentsSlot } from "@/lib/chrome-header-actions";
import {
  findLawNumber,
  roomBesideLawNumber,
} from "@/routes/law/-law-crumb-row";

/** What names the contents button: its word, or an icon where that is long. */
type ContentsButtonShows = "icon" | "word";

const ROUNDING_SLACK = 1;

/**
 * Where the reader's contents button stands, beside the text settings. It
 * shows its word only where the document's number still stands whole beside
 * it; a row without that room shows the button's icon.
 */
export const ReaderContentsSlot = () => {
  const [slot, setSlot] = useState<HTMLElement | null>(null);
  const shows = useObservedValue<HTMLElement, ContentsButtonShows>(
    slot,
    (node, emit) => {
      const header = node.closest("header");
      if (header === null) {
        return () => undefined;
      }
      // What the button adds around its word, read while the word shows.
      let surround = 0;
      const update = () => {
        const found = findLawNumber(header);
        const button = node.querySelector("button");
        const word = button?.querySelector<HTMLElement>(
          '[data-slot="truncated-text"]',
        );
        if (found === null || !button || !word) {
          return;
        }
        const width = button.getBoundingClientRect().width;
        const room = roomBesideLawNumber(found);
        const iconShown =
          (button.querySelector("svg")?.getClientRects().length ?? 0) > 0;
        if (!iconShown) {
          surround = width - word.clientWidth;
          emit(room >= 0 ? "word" : "icon");
          return;
        }
        // Not back at the very edge, where a rounded pixel would flip it.
        const grows = surround + word.scrollWidth - width + ROUNDING_SLACK;
        emit(room >= grows ? "word" : "icon");
      };
      const resized = new ResizeObserver(update);
      // The header keeps its width while a late font widens the text in it.
      const watched = new Set<Element>();
      const watch = () => {
        const found = findLawNumber(header);
        const parts = found === null ? [] : [found.number, found.row];
        for (const part of [...parts, ...node.querySelectorAll("button")]) {
          if (!watched.has(part)) {
            watched.add(part);
            resized.observe(part);
          }
        }
        update();
      };
      // The number arrives with its document, the button with its contents.
      const changed = new MutationObserver(watch);
      changed.observe(header, {
        characterData: true,
        childList: true,
        subtree: true,
      });
      watch();
      return () => {
        resized.disconnect();
        changed.disconnect();
      };
    },
    [],
    "word",
  );

  return (
    <div
      className="group/reader-contents contents"
      data-contents={shows}
      ref={setSlot}
    >
      <ChromeHeaderContentsSlot />
    </div>
  );
};
