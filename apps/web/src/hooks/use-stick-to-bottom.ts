import { createContext, use, useRef, useState } from "react";
import type { RefCallback, RefObject } from "react";

import { panic } from "better-result";

import { useLatestCallback, useLayoutSyncEffect } from "@stll/ui/effects";
import { useComposedRefs } from "@stll/ui/effects-refs";

import {
  attachFollowState,
  decideContentResize,
  followAfterHold,
  followAfterOwnScroll,
  followAfterScroll,
  followAfterScrollToBottomRequest,
  followAfterWheel,
} from "@/hooks/use-stick-to-bottom.logic";
import type {
  ContentResizeDecision,
  FollowState,
  FollowTransition,
} from "@/hooks/use-stick-to-bottom.logic";

type StickToBottomContextValue = {
  scrollRef: RefCallback<HTMLDivElement>;
  /** The element `scrollRef` is attached to, for consumers that read or
   *  adjust scroll metrics directly (e.g. load-older anchoring and the
   *  IntersectionObserver root in the chat transcript). */
  scrollElementRef: RefObject<HTMLDivElement | null>;
  contentRef: RefCallback<HTMLDivElement>;
  isAtBottom: boolean;
  isScrollable: boolean;
  /** Moves the view to `element` at once and holds it there: a link opened
   *  the transcript at it, so its end no longer has a claim on the view. */
  holdAt: (element: HTMLElement, block?: ScrollLogicalPosition) => void;
  scrollToBottom: () => void;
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
const isSelectingInside = (scrollEl: HTMLElement | null): boolean => {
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

type FollowedScroller = {
  viewport: HTMLElement;
  /** The one record of whether its reader stays at the end. */
  state: { current: FollowState };
};

/** Tells what the reader does in `viewport`, by scrolling or by the wheel. */
export const listenToReader = ({
  onTransition,
  state,
  viewport,
}: FollowedScroller & {
  onTransition: (transition: FollowTransition) => void;
}) => {
  const onScroll = () => {
    onTransition(
      followAfterScroll(state.current, viewport, () =>
        isSelectingInside(viewport),
      ),
    );
  };
  // Wheel-escape detection, mirroring `handleWheel` in the original
  // library: see `followAfterWheel`.
  const onWheel = (event: WheelEvent) => {
    onTransition(followAfterWheel(state.current, event.deltaY, viewport));
  };
  viewport.addEventListener("scroll", onScroll, { passive: true });
  viewport.addEventListener("wheel", onWheel, { passive: true });
  return () => {
    viewport.removeEventListener("scroll", onScroll);
    viewport.removeEventListener("wheel", onWheel);
  };
};

/**
 * Keeps `viewport` at its end as `content` or the viewport changes size, while
 * the reader stays there. Whatever arrives last is in view for them, a
 * question that waits on an answer included.
 */
export const followGrowth = ({
  content,
  onResize,
  state,
  viewport,
}: FollowedScroller & {
  content: Element;
  onResize?: (decision: ContentResizeDecision) => void;
}) => {
  let raf = 0;
  const observer = new ResizeObserver(() => {
    // Defer to rAF to avoid layout thrashing; the
    // ResizeObserver callback fires between style
    // recalc and paint, so reading scroll metrics here
    // can force a synchronous layout. Matching the
    // original library's synchronization approach.
    cancelAnimationFrame(raf);
    raf = requestAnimationFrame(() => {
      const decision = decideContentResize(state.current, viewport, () =>
        isSelectingInside(viewport),
      );
      if (decision.scrollToBottom) {
        viewport.scrollTo({ top: viewport.scrollHeight, behavior: "instant" });
        state.current = followAfterOwnScroll(state.current, viewport);
      }
      onResize?.(decision);
    });
  });
  // The content's padding is the room a docked composer covers. It grows
  // with a notice above the bar, and resizes the border box alone.
  observer.observe(content, { box: "border-box" });
  // An in-flow composer changes the viewport height instead.
  observer.observe(viewport, { box: "border-box" });
  return () => {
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

  const scrollToBottom = () => {
    const el = scrollElementRef.current;
    if (!el) {
      return;
    }
    followState.current = followAfterScrollToBottomRequest(followState.current);
    el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
    setIsAtBottom(true);
  };

  const applyTransition = useLatestCallback((transition: FollowTransition) => {
    followState.current = transition.state;
    if (transition.isAtBottom !== undefined) {
      setIsAtBottom(transition.isAtBottom);
    }
  });

  const holdAt = useLatestCallback(
    (element: HTMLElement, block: ScrollLogicalPosition = "center") => {
      element.scrollIntoView({ behavior: "instant", block });
      const el = scrollElementRef.current;
      if (el === null) {
        return;
      }
      followed.current = el;
      applyTransition(followAfterHold(el));
    },
  );

  useLayoutSyncEffect(() => {
    const el = scrollElement;
    if (!el) {
      return undefined;
    }
    // A freshly attached viewport starts pinned, wherever the previous
    // thread's scroll offset happened to be.
    if (followed.current !== el) {
      followed.current = el;
      followState.current = attachFollowState(el.scrollTop);
    }

    return listenToReader({
      onTransition: applyTransition,
      state: followState,
      viewport: el,
    });
  }, [applyTransition, scrollElement]);

  useLayoutSyncEffect(() => {
    if (!content || !scrollElement) {
      return undefined;
    }

    return followGrowth({
      content,
      onResize: (decision) => {
        setIsScrollable(decision.isScrollable);
        if (decision.scrollToBottom) {
          setIsAtBottom(true);
        }
      },
      state: followState,
      viewport: scrollElement,
    });
  }, [content, scrollElement]);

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
