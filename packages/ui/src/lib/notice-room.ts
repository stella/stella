// Where notices go while a dialog is open. A dialog keeps its main buttons at
// its lower edge, the corner notices otherwise use, so notices move to the top
// and the dialog gives them the room they take there.

import { requireDialogName } from "./require-dialog-name";
import {
  fadeScrollBlock,
  inTransition,
  SCROLL_BLOCK_FADE_CLASS,
} from "./scroll-edge-fade";

/**
 * The one line both sides keep to, measured from the top edge of the screen,
 * its inset included: notices stay above it, dialogs below. Unset without
 * notices.
 */
export const NOTICE_ROOM_VAR = "--stella-notice-room";

// The gap above and below the notices, their `--toast-inset` beside a dialog.
const NOTICE_GAP = "1rem";

type NoticeRoomOptions = {
  /** What the notices would take spread out, in px, and how many they are. */
  height: number;
  count: number;
  /** What a phone's keyboard leaves of the screen, in px. */
  screen: number;
};

/**
 * Room for the notices spread out, as pointing at them shows them, unless the
 * dialog needs it: they get at most two fifths of the usable screen, and leave
 * what a dialog's title and buttons take (`--stella-dialog-floor`). 4rem, one
 * line of a notice, always stays, also on a screen too low for both.
 */
export const noticeRoom = ({ height, count, screen }: NoticeRoomOptions) => {
  const usable = `${String(screen)}px - var(--safe-area-top) - var(--safe-area-bottom)`;
  const wanted = `${String(height)}px + ${String(count - 1)} * 0.75rem + 2 * ${NOTICE_GAP}`;
  return `calc(var(--safe-area-top) + max(4rem, min(${wanted}, (${usable}) * 0.4, ${usable} - var(--stella-dialog-floor))))`;
};

/**
 * The stack ends above the line and scrolls inside, folded or spread out. A
 * notice scrolled to stands clear of the fade at either end.
 */
export const NOTICE_STACK_CLASS_NAME = `${SCROLL_BLOCK_FADE_CLASS} scroll-py-6 h-[calc(var(--stella-notice-room,40dvh)-var(--safe-area-top)-2*var(--toast-inset))] scrollbar-subtle overflow-x-hidden overflow-y-auto overscroll-contain`;

/**
 * A centred dialog keeps its place while its own share of the free space above
 * it holds the notices. The viewport's own gutter is part of that room.
 */
export const NOTICE_ROOM_CENTERED_CLASS_NAME =
  "grid-rows-[minmax(max(0px,calc(var(--stella-notice-room,0px)-max(1rem,var(--safe-area-top)))),1fr)_auto_3fr]";

/** A bottom sheet leaves the page visible above it, or the notices. */
export const NOTICE_ROOM_BOTTOM_SHEET_CLASS_NAME =
  "max-sm:grid-rows-[1fr_auto] max-sm:p-0 max-sm:pt-[max(--spacing(12),var(--stella-notice-room,0px))]";

export const NOTICE_ROOM_FULLSCREEN_CLASS_NAME =
  "max-sm:grid-rows-[0_1fr_0] max-sm:p-0 max-sm:pt-[var(--stella-notice-room,0px)]";

/** Below the notices a surface is off the top edge, whose inset they hold. */
export const NOTICE_ROOM_TOP_EDGE_CLASS_NAME =
  "pt-[max(0px,calc(var(--safe-area-top)-var(--stella-notice-room,0px)))]";

export const NOTICE_ROOM_FULLSCREEN_POPUP_CLASS_NAME =
  "max-sm:pt-[max(0px,calc(var(--safe-area-top)-var(--stella-notice-room,0px)))]";

/** The corner button of such a surface. */
export const NOTICE_ROOM_CORNER_CLASS_NAME =
  "top-[calc(--spacing(2)+max(0px,var(--safe-area-top)-var(--stella-notice-room,0px)))]";

/**
 * The ref of the stack: keeps its fade, and shows the whole notice the
 * keyboard reaches. Focus spreads the stack out, so the notice is followed to
 * its place rather than scrolled to once.
 */
export const noticeStackRef = (stack: HTMLElement | null) => {
  if (stack === null) {
    return undefined;
  }
  const stopFade = fadeScrollBlock(stack);
  let frame = 0;
  const onFocus = ({ target }: FocusEvent) => {
    if (!(target instanceof HTMLElement) || !target.matches(":focus-visible")) {
      return;
    }
    const notice = [...stack.children].find((child) => child.contains(target));
    const reveal = () => {
      if (!notice?.contains(stack.ownerDocument.activeElement)) {
        return;
      }
      notice.scrollIntoView({ block: "nearest" });
      if (inTransition(stack)) {
        frame = requestAnimationFrame(reveal);
      }
    };
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(reveal);
  };
  stack.addEventListener("focusin", onFocus);
  return () => {
    cancelAnimationFrame(frame);
    stack.removeEventListener("focusin", onFocus);
    stopFade?.();
  };
};

const openViewports = new Set<HTMLElement>();
const listeners = new Set<() => void>();

const setOpen = (viewport: HTMLElement, open: boolean) => {
  if (openViewports.has(viewport) === open) {
    return;
  }
  if (open) {
    openViewports.add(viewport);
  } else {
    openViewports.delete(viewport);
  }
  for (const listener of listeners) {
    listener();
  }
};

/**
 * The ref of every dialog's viewport: checks the dialog's name and tells the
 * notices that a dialog is open. A closing dialog stays mounted for its exit,
 * so the open state is read from the attribute rather than from the mount.
 */
export const dialogViewportRef = (viewport: HTMLElement | null) => {
  requireDialogName(viewport);
  if (viewport === null) {
    return undefined;
  }
  const read = () => {
    setOpen(viewport, "open" in viewport.dataset);
  };
  read();
  const observer = new MutationObserver(read);
  observer.observe(viewport, { attributeFilter: ["data-open"] });
  return () => {
    observer.disconnect();
    setOpen(viewport, false);
  };
};

export const subscribeDialogOpen = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

// The visual viewport is what a phone's keyboard leaves; unlike `dvh` it
// shrinks with the keyboard everywhere. Pinching must not count as less.
export const subscribeScreenHeight = (listener: () => void) => {
  const target = window.visualViewport ?? window;
  target.addEventListener("resize", listener);
  return () => {
    target.removeEventListener("resize", listener);
  };
};

export const readScreenHeight = () => {
  const visual = window.visualViewport;
  return Math.round(visual ? visual.height * visual.scale : window.innerHeight);
};

export const readServerScreenHeight = () => 0;

export const readDialogOpen = () => openViewports.size > 0;

export const readServerDialogOpen = () => false;
