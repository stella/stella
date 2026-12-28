import { SCROLL_EDGE_FADE_CLASS } from "@stll/ui/scroll-edge-fade";

// The places and sizes the Clips window shares with its outline
// (`ClipboardWindowOutline`), which stands in for it until the clips are
// there: nothing may move when the window takes over.

// Only macOS gives the window a native material; elsewhere the page paints the
// surface its rounded corners clip.
const CLIPBOARD_WINDOW_CLASS = navigator.userAgent.includes("Mac")
  ? "clipboard-window"
  : "clipboard-window clipboard-window-painted";

export const CLIPBOARD_FRAME_CLASS = `${CLIPBOARD_WINDOW_CLASS} text-foreground relative flex min-h-dvh flex-col overflow-hidden outline-none`;

/** The room above the toolbar, which the rail fills. */
export const CLIPBOARD_STAGE_CLASS = "relative min-h-0 flex-1";

export const CLIPBOARD_RAIL_CLASS = `absolute inset-0 flex items-stretch gap-3 px-5 py-1 [--fade-size:3rem] ${SCROLL_EDGE_FADE_CLASS}`;
export const CLIPBOARD_RAIL_PADDING = 20;
export const CLIPBOARD_CARD_GAP = 12;

export const CLIPBOARD_CARD_CLASS =
  "w-[246px] shrink-0 self-stretch rounded-3xl";
const CLIPBOARD_CARD_WIDTH = 246;
export const CLIPBOARD_CARD_STRIDE = CLIPBOARD_CARD_WIDTH + CLIPBOARD_CARD_GAP;

export const CLIPBOARD_CONTROLS_CLASS =
  "clipboard-controls grid h-14 shrink-0 grid-cols-[auto_minmax(8rem,22rem)_minmax(0,1fr)_auto_auto] items-center gap-2 px-3";

export const CLIPBOARD_SEARCH_CLASS =
  "clipboard-search h-11 w-full rounded-full border not-dark:bg-clip-padding";

/** The box of the buttons that end the toolbar: the shared icon button's own
 *  size, which it takes on a window this wide whatever its class asks for. */
export const CLIPBOARD_TOOLBAR_BUTTON_CLASS = "size-8 shrink-0 rounded-full";
