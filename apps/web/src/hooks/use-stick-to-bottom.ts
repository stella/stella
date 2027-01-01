import { createContext, use, useRef, useState } from "react";
import type { RefCallback, RefObject } from "react";

import { panic } from "better-result";

import { useLatestCallback, useLayoutSyncEffect } from "@stll/ui/effects";
import { useComposedRefs } from "@stll/ui/effects-refs";

import { DOCKED_COMPOSER_CLEARANCE } from "@/components/ai-suggestions/composer-geometry";
import {
  firstWaitingCard,
  focusChatEnd,
  giveFocusToQuestions,
} from "@/hooks/chat-question-focus";
import {
  attachFollowState,
  decideContentResize,
  followAfterHold,
  followAfterOwnScroll,
  followAfterRequest,
  followAfterScroll,
  followAfterWheel,
  followTarget,
  showsQuestion,
} from "@/hooks/use-stick-to-bottom.logic";
import type { ChatView, FollowState } from "@/hooks/use-stick-to-bottom.logic";

/** What pressed the button: from the keyboard, the focus goes along. */
export type ButtonPress = "keyboard" | "pointer";

/** What the scroll-to-bottom button needs of the chat it stands under. */
export type ScrollToEnd = {
  isAtBottom: boolean;
  isScrollable: boolean;
  scrollToBottom: (press: ButtonPress) => void;
};

type StickToBottomContextValue = ScrollToEnd & {
  scrollRef: RefCallback<HTMLDivElement>;
  /** The element `scrollRef` is attached to, for consumers that read or
   *  adjust scroll metrics directly (e.g. load-older anchoring and the
   *  IntersectionObserver root in the chat transcript). */
  scrollElementRef: RefObject<HTMLDivElement | null>;
  contentRef: RefCallback<HTMLDivElement>;
  /** Moves the view to `element` at once and holds it there: a link opened
   *  the transcript at it, so its end no longer has a claim on the view. */
  holdAt: (element: HTMLElement, block?: ScrollLogicalPosition) => void;
};

export const StickToBottomContext =
  createContext<StickToBottomContextValue | null>(null);

export const useStickToBottomContext = (): StickToBottomContextValue => {
  const ctx = use(StickToBottomContext);
  if (!ctx) {
    panic(
      "useStickToBottomContext must be used within a StickToBottom provider",
    );
  }
  return ctx;
};

/**
 * Like {@link useStickToBottomContext} but returns null instead of
 * panicking when no provider is present. For components that may
 * render both inside a `Conversation` and inside a bespoke scroll
 * container (e.g. the file-chat overlay).
 */
export const useMaybeStickToBottomContext =
  (): StickToBottomContextValue | null => use(StickToBottomContext);

/**
 * Checks whether the user is actively selecting text inside
 * the scroll container. Based on the original
 * `use-stick-to-bottom` library's `isSelecting()` logic:
 * a selection is in progress when the mouse is held down and
 * the selection range overlaps the scroll element.
 */
const isSelectingInside = (scrollEl: Element | null): boolean => {
  const selection = document.getSelection();
  if (!selection || selection.isCollapsed) {
    return false;
  }

  if (!scrollEl || !selection.rangeCount) {
    return false;
  }

  const ancestor = selection.getRangeAt(0).commonAncestorContainer;
  return ancestor.contains(scrollEl) || scrollEl.contains(ancestor);
};

/** Room between a question's card and the end of the view: as much as a chat
 *  leaves below its last card, so that there the two ends are one. */
const QUESTION_GAP_PX = 24;

const DOCKED_CLEARANCE = Object.keys(DOCKED_COMPOSER_CLEARANCE)
  .map((attribute) => `[${attribute}]`)
  .join("");

type FollowedChat = {
  content: Element;
  /** The one record of whether its reader stays at the end. */
  state: { current: FollowState };
  viewport: HTMLElement;
};

/** The reader of each chat on the page, by the element it scrolls in. */
const readers = new WeakMap<Element, FollowedChat["state"]>();

export const readerOf = (viewport: Element) => readers.get(viewport);

const metricsOf = ({ clientHeight, scrollHeight, scrollTop }: HTMLElement) => ({
  clientHeight,
  scrollHeight,
  scrollTop,
});

export const readChatView = ({
  content,
  viewport,
}: Omit<FollowedChat, "state">): ChatView => {
  const view = metricsOf(viewport);
  const waiting = firstWaitingCard(content);
  if (waiting === null) {
    return { ...view, question: null };
  }
  const { card, id } = waiting;
  const box = viewport.getBoundingClientRect();
  // A thread card that opens is drawn smaller than it is laid out.
  const scale = box.height / viewport.offsetHeight || 1;
  const offsetOf = (y: number) => view.scrollTop + (y - box.top) / scale;
  const { bottom, top } = card.getBoundingClientRect();
  const room =
    content.getBoundingClientRect().bottom -
    (content.lastElementChild ?? card).getBoundingClientRect().bottom;
  // A docked composer covers the room below the last thing in the content;
  // elsewhere that room is only space.
  const covered = content.matches(DOCKED_CLEARANCE) ? room : 0;
  return {
    ...view,
    question: {
      answersEnd: offsetOf(bottom + covered),
      id,
      start: offsetOf(top),
      viewEnd: offsetOf(bottom + room) + QUESTION_GAP_PX,
    },
  };
};

/** The reader asks for the end, or for what waits on them: the view goes there
 *  and follows it again. */
export const requestEnd = ({
  press,
  state,
  ...chat
}: FollowedChat & { press: ButtonPress }) => {
  const view = readChatView(chat);
  state.current = followAfterRequest(state.current, view);
  chat.viewport.scrollTo({ top: followTarget(view), behavior: "smooth" });
  if (press === "keyboard") {
    focusChatEnd(chat.content);
  }
};

/**
 * Keeps `viewport` at its end, or at a question that waits on the reader, as
 * `content` or the viewport changes size, until the reader leaves it by
 * scrolling or by the wheel. `onChange` comes after the state may have changed.
 */
export const followChat = ({
  onChange,
  state,
  ...chat
}: FollowedChat & { onChange: () => void }) => {
  const { content, viewport } = chat;
  readers.set(viewport, state);
  const isSelecting = () => isSelectingInside(viewport);
  // Scrolling looks for a question only where one has waited.
  const readOnScroll = (): ChatView =>
    state.current.question === null
      ? { ...metricsOf(viewport), question: null }
      : readChatView(chat);
  const onScroll = () => {
    state.current = followAfterScroll(
      state.current,
      readOnScroll(),
      isSelecting,
    );
    onChange();
  };
  // Wheel-escape detection, mirroring `handleWheel` in the original
  // library: see `followAfterWheel`.
  const onWheel = ({ deltaY }: WheelEvent) => {
    state.current = followAfterWheel(state.current, deltaY, readOnScroll());
    onChange();
  };
  viewport.addEventListener("scroll", onScroll, { passive: true });
  viewport.addEventListener("wheel", onWheel, { passive: true });

  let raf = 0;
  const observer = new ResizeObserver(() => {
    // Defer to rAF to avoid layout thrashing; the
    // ResizeObserver callback fires between style
    // recalc and paint, so reading scroll metrics here
    // can force a synchronous layout. Matching the
    // original library's synchronization approach.
    cancelAnimationFrame(raf);
    raf = requestAnimationFrame(() => {
      const decision = decideContentResize(
        state.current,
        readChatView(chat),
        isSelecting,
      );
      state.current = decision.state;
      if (decision.scrollTo !== null) {
        viewport.scrollTo({ top: decision.scrollTo, behavior: "instant" });
        state.current = followAfterOwnScroll(state.current, viewport);
      }
      onChange();
    });
  });
  // The content's padding is the room a docked composer covers. It grows
  // with a notice above the bar, and resizes the border box alone.
  observer.observe(content, { box: "border-box" });
  // An in-flow composer changes the viewport height instead.
  observer.observe(viewport, { box: "border-box" });
  const stopGivingFocus = giveFocusToQuestions({
    content,
    showsQuestion: () =>
      showsQuestion(state.current, readChatView(chat), isSelecting),
  });
  return () => {
    stopGivingFocus();
    viewport.removeEventListener("scroll", onScroll);
    viewport.removeEventListener("wheel", onWheel);
    cancelAnimationFrame(raf);
    observer.disconnect();
  };
};

/**
 * Minimal stick-to-bottom hook for chat UIs.
 *
 * Watches a scroll container for content resizes and keeps
 * it pinned to the bottom while the user has not scrolled
 * away. Replaces the `use-stick-to-bottom` npm package.
 *
 * Includes wheel-escape detection, text-selection awareness,
 * and rAF-synchronized ResizeObserver callbacks.
 */
export const useStickToBottom = () => {
  const scrollElementRef = useRef<HTMLDivElement | null>(null);
  const [scrollElement, setScrollElement] = useState<HTMLDivElement | null>(
    null,
  );
  const [content, setContent] = useState<HTMLDivElement | null>(null);
  // The ref object is set as the element attaches, for consumers that read
  // it from their own layout effects; the state drives the listeners below.
  const scrollRef = useComposedRefs(scrollElementRef, setScrollElement);
  // Whether the view is pinned, for the element it was decided on. The
  // escape state belongs to the scroll element, not the provider: the
  // provider outlives a thread switch (the chat page keeps one instance
  // across `/chat/$threadId` navigations, and its composer reads this
  // context), so a freshly mounted viewport reads as pinned until it says
  // otherwise, and `isScrollable && !isAtBottom` cannot flash the scroll
  // button over a transcript that is already pinned.
  const [bottom, setBottom] = useState<{
    element: HTMLDivElement | null;
    value: boolean;
  }>({ element: null, value: true });
  const isAtBottom = bottom.element === scrollElement ? bottom.value : true;
  /** Whether the scroll container has more content than fits the viewport. */
  const [isScrollable, setIsScrollable] = useState(false);
  /** Escape state of the attached element; the transitions live in
   *  `use-stick-to-bottom.logic.ts`. */
  const followState = useRef<FollowState>(attachFollowState(0));
  /** The element that state is of; a hold may come before its listeners. */
  const followed = useRef<HTMLDivElement | null>(null);

  const setIsAtBottom = (value: boolean) => {
    const element = scrollElementRef.current;
    setBottom((current) =>
      current.element === element && current.value === value
        ? current
        : { element, value },
    );
  };

  const onChange = useLatestCallback(() => {
    const el = scrollElementRef.current;
    setIsAtBottom(!followState.current.userScrolledUp);
    setIsScrollable(el !== null && el.scrollHeight > el.clientHeight);
  });

  const scrollToBottom = (press: ButtonPress) => {
    const viewport = scrollElementRef.current;
    if (!viewport || !content) {
      return;
    }
    requestEnd({ content, press, state: followState, viewport });
    onChange();
  };

  const holdAt = useLatestCallback(
    (element: HTMLElement, block: ScrollLogicalPosition = "center") => {
      element.scrollIntoView({ behavior: "instant", block });
      const el = scrollElementRef.current;
      if (el === null) {
        return;
      }
      followed.current = el;
      followState.current = followAfterHold(followState.current, el);
      onChange();
    },
  );

  useLayoutSyncEffect(() => {
    if (!content || !scrollElement) {
      return undefined;
    }
    // A freshly attached viewport starts pinned, wherever the previous
    // thread's scroll offset happened to be.
    if (followed.current !== scrollElement) {
      followed.current = scrollElement;
      followState.current = attachFollowState(scrollElement.scrollTop);
    }

    return followChat({
      content,
      onChange,
      state: followState,
      viewport: scrollElement,
    });
  }, [content, onChange, scrollElement]);

  return {
    scrollRef,
    scrollElementRef,
    contentRef: setContent,
    isAtBottom,
    isScrollable,
    holdAt,
    scrollToBottom,
  };
};
