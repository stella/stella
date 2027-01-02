/**
 * Fades a horizontal scroller's edges while content continues past them.
 *
 * A mask, not a painted gradient: it works over any background, including
 * translucent windows. `--fade-size` sets the width (as in `ScrollArea`); the
 * measured overflow at each physical edge narrows it, so an edge with nothing
 * behind it stays sharp.
 */
export const SCROLL_EDGE_FADE_CLASS =
  "mask-l-from-[calc(100%-min(var(--fade-size,1.5rem),var(--scroll-fade-left,0px)))] mask-r-from-[calc(100%-min(var(--fade-size,1.5rem),var(--scroll-fade-right,0px)))]";

/** The same fade at the top and bottom of a vertical scroller. */
export const SCROLL_BLOCK_FADE_CLASS =
  "mask-t-from-[calc(100%-min(var(--fade-size,1.5rem),var(--scroll-fade-top,0px)))] mask-b-from-[calc(100%-min(var(--fade-size,1.5rem),var(--scroll-fade-bottom,0px)))]";

/** Above any `--fade-size` in use; CSS takes the smaller of the two. */
const MAX_FADE_PX = 64;

const fadeWidth = (overflow: number) =>
  `${Math.min(Math.max(overflow, 0), MAX_FADE_PX)}px`;

const writeProperty = (node: HTMLElement, name: string, value: string) => {
  // Widths are capped, so scrolling through the middle writes nothing and the
  // mask is not recomputed on every frame.
  if (node.style.getPropertyValue(name) !== value) {
    node.style.setProperty(name, value);
  }
};

/** What `SCROLL_EDGE_FADE_CLASS` reads: how far content goes on past an edge. */
export type ScrollEdgeFade = Record<
  "--scroll-fade-left" | "--scroll-fade-right",
  string
>;

/**
 * Measures `node` for its `SCROLL_EDGE_FADE_CLASS` and writes nothing, so many
 * scrollers can be read in one layout before any of them changes.
 */
export const scrollEdgeFadeOf = (node: HTMLElement): ScrollEdgeFade => {
  const maximum = node.scrollWidth - node.clientWidth;
  // A right-to-left scroller runs from 0 at its right edge down to -maximum.
  const fromLeft =
    getComputedStyle(node).direction === "rtl"
      ? maximum + node.scrollLeft
      : node.scrollLeft;
  return {
    "--scroll-fade-left": fadeWidth(fromLeft),
    "--scroll-fade-right": fadeWidth(maximum - fromLeft),
  };
};

/**
 * Measures `node` and writes the overflow its `SCROLL_EDGE_FADE_CLASS` reads.
 * For a scroller that already measures itself on scroll and resize.
 */
export const writeScrollEdgeFade = (node: HTMLElement) => {
  for (const [name, value] of Object.entries(scrollEdgeFadeOf(node))) {
    writeProperty(node, name, value);
  }
};

/** Measures `node` for its `SCROLL_BLOCK_FADE_CLASS`. */
export const writeScrollBlockFade = (node: HTMLElement) => {
  const maximum = node.scrollHeight - node.clientHeight;
  writeProperty(node, "--scroll-fade-top", fadeWidth(node.scrollTop));
  writeProperty(
    node,
    "--scroll-fade-bottom",
    fadeWidth(maximum - node.scrollTop),
  );
};

/** Whether anything in `node` is on its way to another place or size. */
export const inTransition = (node: HTMLElement) =>
  node
    .getAnimations({ subtree: true })
    .some(
      (animation) =>
        animation instanceof CSSTransition && animation.playState === "running",
    );

const followScroller = (
  node: HTMLElement,
  write: (node: HTMLElement) => void,
) => {
  let frame = 0;
  const measure = () => {
    frame = 0;
    write(node);
  };
  const schedule = () => {
    if (frame === 0) {
      frame = requestAnimationFrame(measure);
    }
  };
  // Content on the move has no mutation to tell its way by.
  let following = 0;
  const follow = () => {
    write(node);
    if (inTransition(node)) {
      following = requestAnimationFrame(follow);
    }
  };
  const moved = () => {
    cancelAnimationFrame(following);
    following = requestAnimationFrame(follow);
  };
  measure();
  node.addEventListener("scroll", schedule, { passive: true });
  node.addEventListener("transitionrun", moved);
  const resizes = new ResizeObserver(schedule);
  resizes.observe(node);
  const mutations = new MutationObserver(schedule);
  // Inline styles carry virtualized spacer widths; a stack that spreads out
  // says so on its items.
  mutations.observe(node, {
    attributeFilter: ["style", "data-expanded"],
    characterData: true,
    childList: true,
    subtree: true,
  });
  return () => {
    cancelAnimationFrame(frame);
    cancelAnimationFrame(following);
    node.removeEventListener("scroll", schedule);
    node.removeEventListener("transitionrun", moved);
    resizes.disconnect();
    mutations.disconnect();
  };
};

/**
 * Ref callback keeping `writeScrollEdgeFade` current for a scroller that does
 * not measure itself. Content can move the end without a scroll or resize (an
 * item added, removed or relabelled), so mutations re-measure too, once per
 * frame.
 */
export const fadeScrollEdges = (node: HTMLElement | null) =>
  node ? followScroller(node, writeScrollEdgeFade) : undefined;

/** `fadeScrollEdges` for a vertical scroller. */
export const fadeScrollBlock = (node: HTMLElement | null) =>
  node ? followScroller(node, writeScrollBlockFade) : undefined;
