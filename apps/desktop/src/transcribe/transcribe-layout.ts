/** A recording and the sidebar share a header row and a pane title row. */
export const RECORDING_HEADER_HEIGHT = "h-17.5";
export const PANE_HEADER_HEIGHT = "h-11";

/** The older system WebView can size each column independently. Newer
 * ones share any extra space needed by a wrapped message across columns. */
export const TRANSCRIPT_COLUMN =
  "row-span-3 grid min-h-0 grid-cols-[minmax(0,1fr)] grid-rows-[auto_minmax(0,1fr)_auto] supports-[grid-template-rows:subgrid]:grid-rows-subgrid";
