import { createContext, use, useRef, useState } from "react";
import type { RefCallback, RefObject } from "react";

import { panic } from "better-result";

import { useLatestCallback, useLayoutSyncEffect } from "@stll/ui/effects";
import { useComposedRefs } from "@stll/ui/effects-refs";

import {
  attachFollowState,
  decideContentResize,
  followAfterHold,
  followAfterReveal,
  followAfterScroll,
  followAfterScrollToBottomRequest,
  followAfterWheel,
} from "@/hooks/use-stick-to-bottom.logic";
import type {
  FollowState,
  FollowTransition,
} from "@/hooks/use-stick-to-bottom.logic";
import { getScrollableAncestor } from "@/lib/scrollable-ancestor";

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
  /** Brings `element` into view and keeps it there until the cleanup runs. */
  reveal: (element: HTMLElement) => (() => void) | undefined;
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

type RevealOptions = {
  element: HTMLElement;
  viewport: HTMLElement | null;
  /** Runs right before each scroll. */
  beforeScroll?: (viewport: HTMLElement) => void;
};

/**
 * Brings an element of a transcript into view and keeps its end there while
 * its own height or the view's changes, until the returned cleanup runs. A
 * reader who is further up, or scrolls up meanwhile, is left there until they
 * return to the end. The element's own scroll margins keep it clear of what
 * floats over the transcript's edges. The focus never moves.
 */
const keepRevealed = ({ beforeScroll, element, viewport }: RevealOptions) => {
  if (viewport === null) {
    element.scrollIntoView({ behavior: "smooth", block: "nearest" });
    return undefined;
  }
  const endsBelowView = () =>
    element.getBoundingClientRect().bottom >
    viewport.getBoundingClientRect().bottom;
  let reader: FollowState = {
    lastScrollTop: viewport.scrollTop,
    userScrolledUp:
      element.getBoundingClientRect().top >
      viewport.getBoundingClientRect().bottom,
  };
  const reveal = () => {
    if (reader.userScrolledUp) {
      return;
    }
    reader = followAfterReveal(reader, viewport).state;
    beforeScroll?.(viewport);
    // By its end when that is what is hidden: "nearest" shows the start of an
    // element higher than the view, and its answers stand at the end.
    element.scrollIntoView({
      behavior: "smooth",
      block: endsBelowView() ? "end" : "nearest",
    });
  };
  reveal();

  const observer = new ResizeObserver(() => {
    if (endsBelowView()) {
      reveal();
    }
  });
  observer.observe(element, { box: "border-box" });
  observer.observe(viewport, { box: "border-box" });
  const onScroll = () => {
    reader = followAfterScroll(reader, viewport, () => false).state;
  };
  viewport.addEventListener("scroll", onScroll, { passive: true });
  return () => {
    observer.disconnect();
    viewport.removeEventListener("scroll", onScroll);
  };
};

/** For a transcript in a scroll container of its own (the docked chats). */
const revealInOwnScroller = (element: HTMLElement) =>
  keepRevealed({
    element,
    viewport: getScrollableAncestor(element),
  });

/**
 * The one way content asks for the reader's eyes: call the result with an
 * element that waits on them, and its cleanup once it no longer does.
 */
export const useRevealTranscriptElement = () =>
  useMaybeStickToBottomContext()?.reveal ?? revealInOwnScroller;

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

  const reveal = useLatestCallback((element: HTMLElement) =>
    keepRevealed({
      beforeScroll: (el) =>
        applyTransition(followAfterReveal(followState.current, el)),
      element,
      viewport: scrollElementRef.current,
    }),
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

    const onScroll = () => {
      applyTransition(
        followAfterScroll(followState.current, el, () => isSelectingInside(el)),
      );
    };

    // Wheel-escape detection, mirroring `handleWheel` in the original
    // library: see `followAfterWheel`.
    const onWheel = (event: WheelEvent) => {
      applyTransition(followAfterWheel(followState.current, event.deltaY, el));
    };

    el.addEventListener("scroll", onScroll, { passive: true });
    el.addEventListener("wheel", onWheel, { passive: true });
    return () => {
      el.removeEventListener("scroll", onScroll);
      el.removeEventListener("wheel", onWheel);
    };
  }, [applyTransition, scrollElement]);

  useLayoutSyncEffect(() => {
    if (!content || !scrollElement) {
      return undefined;
    }

    let raf = 0;
    const observer = new ResizeObserver(() => {
      // Defer to rAF to avoid layout thrashing; the
      // ResizeObserver callback fires between style
      // recalc and paint, so reading scroll metrics here
      // can force a synchronous layout. Matching the
      // original library's synchronization approach.
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(() => {
        const el = scrollElementRef.current;
        if (!el) {
          return;
        }
        const decision = decideContentResize(followState.current, el, () =>
          isSelectingInside(el),
        );
        setIsScrollable(decision.isScrollable);
        if (!decision.scrollToBottom) {
          return;
        }
        el.scrollTo({
          top: el.scrollHeight,
          behavior: "instant",
        });
        setIsAtBottom(true);
      });
    });

    // The content's padding is the room a docked composer covers. It grows
    // with a notice above the bar, and resizes the border box alone.
    observer.observe(content, { box: "border-box" });
    // An in-flow composer changes the viewport height instead.
    observer.observe(scrollElement, { box: "border-box" });
    return () => {
      cancelAnimationFrame(raf);
      observer.disconnect();
    };
  }, [content, scrollElement]);

  return {
    scrollRef,
    scrollElementRef,
    contentRef: setContent,
    isAtBottom,
    isScrollable,
    holdAt,
    reveal,
    scrollToBottom,
  };
};
