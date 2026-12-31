import { useRef, useState } from "react";

import { useLatest, useLayoutSyncEffect } from "@stll/ui/effects";

/** `data-slot` of the box a document's chat scrolls in. */
export const CHAT_THREAD_SCROLL_SLOT = "chat-thread-scroll";

const NEAR_BOTTOM_PX = 160;

type ShownThread = {
  /** The chat, across the versions of its document. */
  threadKey: string;
  /** The version's file the chat stands over. */
  file: { entityId: string; fileFieldId?: string | undefined } | undefined;
  lastMessageId: string | null;
};

type ReadingPlace = ShownThread & { scrollTop: number };

/** Where the member last read above a chat's newest message. Another version on
 * screen builds the chat anew, and it goes on from here. */
let readingPlace: ReadingPlace | null = null;

const AT_NEWEST = "newest";

/** How far each box was scrolled when that was last known: a box taken out of
 * the page forgets it without a word. The newest message is no number, since
 * the same chat is longer in a narrower place. */
const scrolledTo = new WeakMap<Element, number | typeof AT_NEWEST>();

/** Scrolls the chat in `container` back after the container moved. */
export const restoreThreadScroll = (container: HTMLElement) => {
  const scrollBox = container.querySelector(
    `[data-slot="${CHAT_THREAD_SCROLL_SLOT}"]`,
  );
  const place = scrollBox === null ? undefined : scrolledTo.get(scrollBox);
  if (scrollBox !== null && place !== undefined) {
    scrollBox.scrollTop = place === AT_NEWEST ? scrollBox.scrollHeight : place;
  }
};

const placeToGoOnFrom = ({
  threadKey,
  file,
  lastMessageId,
}: ShownThread): number | null =>
  readingPlace !== null &&
  file !== undefined &&
  readingPlace.file?.entityId === file.entityId &&
  readingPlace.file.fileFieldId !== file.fileFieldId &&
  readingPlace.threadKey === threadKey &&
  readingPlace.lastMessageId === lastMessageId
    ? readingPlace.scrollTop
    : null;

/** Keeps a document's chat at its newest message, or where the member reads. */
export const useThreadScroll = (shown: ShownThread) => {
  // State, not a ref: the thread is drawn into a slot that can come after the
  // chat, and closing and opening the thread makes a new box.
  const [scrollBox, setScrollBox] = useState<HTMLDivElement | null>(null);
  const scrollBoxRef = useLatest(scrollBox);
  const stickToBottomRef = useRef(true);
  const shownRef = useLatest(shown);
  const { lastMessageId } = shown;
  // A new message (the user's send, or a fresh assistant turn) re-pins the
  // transcript to the bottom and jumps there, regardless of where the user had
  // scrolled.
  useLayoutSyncEffect(() => {
    if (scrollBox === null) {
      return;
    }
    const scrollTop = placeToGoOnFrom(shownRef.current);
    readingPlace =
      scrollTop === null ? null : { ...shownRef.current, scrollTop };
    stickToBottomRef.current = scrollTop === null;
    scrollBox.scrollTo({
      behavior: "instant",
      top: scrollTop ?? scrollBox.scrollHeight,
    });
    scrolledTo.set(scrollBox, scrollTop ?? AT_NEWEST);
  }, [lastMessageId, scrollBox, shownRef]);
  // While pinned to the bottom, follow every content growth — streaming tokens
  // during "preparation" steps, the reasoning block expanding, and the async
  // follow-up chips arriving after the answer — so the view tracks the content
  // smoothly instead of doing nothing mid-stream and then jumping at the end
  // (which left the late-loading chips stranded below the fold). Scrolling up
  // unpins; returning near the bottom re-pins, so history reading isn't yanked.
  useLayoutSyncEffect(() => {
    if (scrollBox === null) {
      return undefined;
    }
    let frame = 0;
    const onScroll = () => {
      const { clientHeight, scrollHeight, scrollTop } = scrollBox;
      stickToBottomRef.current =
        scrollHeight - scrollTop - clientHeight <= NEAR_BOTTOM_PX;
      scrolledTo.set(
        scrollBox,
        stickToBottomRef.current ? AT_NEWEST : scrollTop,
      );
      readingPlace = stickToBottomRef.current
        ? null
        : { ...shownRef.current, scrollTop };
    };
    const stick = () => {
      if (!stickToBottomRef.current || frame !== 0) {
        return;
      }
      frame = requestAnimationFrame(() => {
        frame = 0;
        scrollBox.scrollTo({
          behavior: "instant",
          top: scrollBox.scrollHeight,
        });
      });
    };
    scrollBox.addEventListener("scroll", onScroll, { passive: true });
    const observer = new MutationObserver(stick);
    observer.observe(scrollBox, {
      characterData: true,
      childList: true,
      subtree: true,
    });
    return () => {
      scrollBox.removeEventListener("scroll", onScroll);
      observer.disconnect();
      if (frame !== 0) {
        cancelAnimationFrame(frame);
      }
    };
  }, [scrollBox, shownRef]);
  return { scrollBoxRef, setScrollBox };
};
