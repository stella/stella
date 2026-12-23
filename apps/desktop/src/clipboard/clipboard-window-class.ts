// Only macOS gives the window a native material; elsewhere the page paints the
// surface its rounded corners clip.
export const CLIPBOARD_WINDOW_CLASS = navigator.userAgent.includes("Mac")
  ? "clipboard-window"
  : "clipboard-window clipboard-window-painted";
