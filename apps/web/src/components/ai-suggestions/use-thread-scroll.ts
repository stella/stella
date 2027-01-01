import { useRef, useState } from "react";

import { useLatest, useLayoutSyncEffect } from "@stll/ui/effects";

import { followGrowth, listenToReader } from "@/hooks/use-stick-to-bottom";
import { attachFollowState } from "@/hooks/use-stick-to-bottom.logic";

/** `data-slot` of the box a document's chat scrolls in. */
export const CHAT_THREAD_SCROLL_SLOT = "chat-thread-scroll";

type ShownThread = {
  /** The chat, across the versions of its document. */
  threadKey: string;
  /** The version's file the chat stands over, if it stands over one. */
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

/** Keeps a docked chat at its newest message, or where the member reads. */
export const useThreadScroll = (shown: ShownThread) => {
  // State, not a ref: the thread is drawn into a slot that can come after the
  // chat, and closing and opening the thread makes a new box.
  const [scrollBox, setScrollBox] = useState<HTMLDivElement | null>(null);
  const scrollBoxRef = useLatest(scrollBox);
  const followState = useRef(attachFollowState(0));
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
    scrollBox.scrollTo({
      behavior: "instant",
      top: scrollTop ?? scrollBox.scrollHeight,
    });
    followState.current = {
      lastScrollTop: scrollBox.scrollTop,
      userScrolledUp: scrollTop !== null,
    };
    scrolledTo.set(scrollBox, scrollTop ?? AT_NEWEST);
  }, [lastMessageId, scrollBox, shownRef]);
  // While the member stays at the end, follow every growth: streaming tokens,
  // a reasoning block that opens, a question's answers that take more rows, the
  // follow-up chips after the answer. Scrolling up pauses it until they return.
  useLayoutSyncEffect(() => {
    const content = scrollBox?.firstElementChild;
    if (scrollBox === null || !content) {
      return undefined;
    }
    const follow = { state: followState, viewport: scrollBox };
    const stopListening = listenToReader({
      ...follow,
      onTransition: ({ state }) => {
        followState.current = state;
        const { scrollTop } = scrollBox;
        scrolledTo.set(scrollBox, state.userScrolledUp ? scrollTop : AT_NEWEST);
        readingPlace = state.userScrolledUp
          ? { ...shownRef.current, scrollTop }
          : null;
      },
    });
    const stopFollowing = followGrowth({ ...follow, content });
    return () => {
      stopListening();
      stopFollowing();
    };
  }, [scrollBox, shownRef]);
  return { scrollBoxRef, setScrollBox };
};
