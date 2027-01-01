import { useRef, useState } from "react";

import { useLatest, useLayoutSyncEffect } from "@stll/ui/effects";

import {
  followChat,
  readChatView,
  readerOf,
  requestEnd,
} from "@/hooks/use-stick-to-bottom";
import type { ScrollToEnd } from "@/hooks/use-stick-to-bottom";
import {
  attachFollowState,
  decideContentResize,
  followAfterOwnScroll,
} from "@/hooks/use-stick-to-bottom.logic";
import type { ChatView, FollowState } from "@/hooks/use-stick-to-bottom.logic";

/** `data-slot` of the box a document's chat scrolls in. */
export const CHAT_THREAD_SCROLL_SLOT = "chat-thread-scroll";

type ShownThread = {
  /** The chat, across the versions of its document. */
  threadKey: string;
  /** The version's file the chat stands over, if it stands over one. */
  file: { entityId: string; fileFieldId?: string | undefined } | undefined;
  lastMessageId: string | null;
};

/** A box's reader, read where it is needed: the state changes as they scroll. */
type Reader = { readonly current: FollowState };

/** The chat last read, and its reader. Another version on screen builds the
 * chat anew, and it goes on from here. */
let lastRead: (ShownThread & { reader: Reader }) | null = null;

/** Where a box that was scrolled anew puts its reader: back where they were,
 * or at what they follow, which a narrower place moves. */
const goOn = (state: FollowState, view: ChatView) => {
  const scrollTop = state.lastScrollTop;
  const decision = decideContentResize(
    state,
    { ...view, scrollTop },
    () => false,
  );
  return { state: decision.state, top: decision.scrollTo ?? scrollTop };
};

/** Scrolls the chat in `container` back after the container moved: a box taken
 * out of the page forgets how far it was scrolled without a word. */
export const restoreThreadScroll = (container: HTMLElement) => {
  const viewport = container.querySelector<HTMLElement>(
    `[data-slot="${CHAT_THREAD_SCROLL_SLOT}"]`,
  );
  const content = viewport?.firstElementChild;
  const reader = viewport === null ? undefined : readerOf(viewport);
  if (viewport !== null && content && reader !== undefined) {
    viewport.scrollTop = goOn(
      reader.current,
      readChatView({ content, viewport }),
    ).top;
  }
};

/** What is known of the reader of `shown` as its box opens. */
const readerStateFor = ({
  threadKey,
  file,
  lastMessageId,
}: ShownThread): FollowState => {
  if (
    lastRead === null ||
    lastRead.threadKey !== threadKey ||
    lastRead.lastMessageId !== lastMessageId ||
    lastRead.file?.entityId !== file?.entityId
  ) {
    return attachFollowState(0);
  }
  const state = lastRead.reader.current;
  // The same file opened again starts at the newest message.
  return lastRead.file?.fileFieldId === file?.fileFieldId
    ? { ...state, userScrolledUp: false }
    : state;
};

/** Keeps a docked chat at its newest message, or where the member reads. */
export const useThreadScroll = (shown: ShownThread) => {
  // State, not a ref: the thread is drawn into a slot that can come after the
  // chat, and closing and opening the thread makes a new box.
  const [viewport, setScrollBox] = useState<HTMLDivElement | null>(null);
  const scrollBoxRef = useLatest(viewport);
  const followState = useRef(attachFollowState(0));
  // What the scroll-to-bottom button shows of that state: the box whose reader
  // is further up, so that a new box starts without the button.
  const [leftBox, setLeftBox] = useState<HTMLDivElement | null>(null);
  const [isScrollable, setIsScrollable] = useState(false);
  const shownRef = useLatest(shown);
  const { lastMessageId } = shown;
  // A new message (the user's send, or a fresh assistant turn) re-pins the
  // transcript to the bottom and jumps there, regardless of where the user had
  // scrolled.
  useLayoutSyncEffect(() => {
    const content = viewport?.firstElementChild;
    if (viewport === null || !content) {
      return;
    }
    const { state, top } = goOn(
      readerStateFor(shownRef.current),
      readChatView({ content, viewport }),
    );
    viewport.scrollTo({ behavior: "instant", top });
    followState.current = followAfterOwnScroll(state, viewport);
    lastRead = { ...shownRef.current, reader: followState };
  }, [lastMessageId, shownRef, viewport]);
  // While the member stays at the end, follow every growth: streaming tokens,
  // a reasoning block that opens, a question's answers that take more rows, the
  // follow-up chips after the answer. Scrolling up pauses it until they return.
  useLayoutSyncEffect(() => {
    const content = viewport?.firstElementChild;
    if (viewport === null || !content) {
      return undefined;
    }
    return followChat({
      content,
      onChange: () => {
        setLeftBox(followState.current.userScrolledUp ? viewport : null);
        setIsScrollable(viewport.scrollHeight > viewport.clientHeight);
        lastRead = { ...shownRef.current, reader: followState };
      },
      state: followState,
      viewport,
    });
  }, [shownRef, viewport]);
  const scrollToEnd: ScrollToEnd = {
    isAtBottom: leftBox !== viewport,
    // A closed thread has nothing to scroll.
    isScrollable: viewport !== null && isScrollable,
    scrollToBottom: (press) => {
      const content = viewport?.firstElementChild;
      if (viewport === null || !content) {
        return;
      }
      requestEnd({ content, press, state: followState, viewport });
      setLeftBox(null);
    },
  };
  return { scrollBoxRef, scrollToEnd, setScrollBox };
};
