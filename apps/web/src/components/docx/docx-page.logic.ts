import type {
  FIT_TO_WIDTH_MAX_ZOOM,
  FIT_TO_WIDTH_PADDING_PX,
} from "@stll/folio-core/paged-layout/fitWidthZoom";

// The full width of a Letter page at 96 DPI (8.5 inches). Callers fitting the whole page
// — margins included — divide their available width by DOCX_PAGE_WIDTH instead of
// the text area, so the page sits centred rather than overflowing its side margins.
export const DOCX_PAGE_WIDTH = 816;
/**
 * The shape of a page that is not read yet: an A4 sheet, which most filed
 * documents are. Fitted to a width, every paper is as wide.
 */
export const DOCX_PENDING_PAGE_ASPECT_RATIO = "210 / 297";
/** The room the editor's viewport keeps above the first page, at 100%. */
export const DOCX_PAGE_TOP_SPACE = 24;

/** The zoom range a document preview allows. */
export const DOCX_MIN_ZOOM = 0.25;
export const DOCX_MAX_ZOOM = 2;

// Folio's fit-width constants, held here by value so a loading view drawn
// before any editor code loads can use them; `satisfies` against Folio's
// declared literal types fails the build the day Folio changes either.
const EDITOR_FIT_PADDING_PX = 16 satisfies typeof FIT_TO_WIDTH_PADDING_PX;
const EDITOR_FIT_MAX_ZOOM = 1 satisfies typeof FIT_TO_WIDTH_MAX_ZOOM;

/**
 * The page width the editor's fit gives a page, as CSS, for a view that
 * cannot measure before it paints: the measured box's width (`100cqw`, the
 * nearest inline-size query container, which must be as wide as the box the
 * editor fits to) less the editor's fit padding, up to the page at the
 * editor's largest fitted zoom. The editor rounds its zoom to hundredths and
 * reserves a classic scrollbar once one shows, so the two can differ by under
 * one percent of the page.
 */
export const DOCX_EDITOR_FIT_PAGE_WIDTH_CSS = `min(${String(
  EDITOR_FIT_MAX_ZOOM * DOCX_PAGE_WIDTH,
)}px, calc(100cqw - ${String(EDITOR_FIT_PADDING_PX)}px))`;

/**
 * The same page width with the reader's zoom nudge added, held to the zoom
 * range the preview allows, as `useDocxFitZoom` adds and holds it.
 */
export const docxPageWidthCss = (scaleOffset: number): string =>
  scaleOffset === 0
    ? DOCX_EDITOR_FIT_PAGE_WIDTH_CSS
    : `clamp(${String(DOCX_MIN_ZOOM * DOCX_PAGE_WIDTH)}px, calc(${DOCX_EDITOR_FIT_PAGE_WIDTH_CSS} + ${String(scaleOffset * DOCX_PAGE_WIDTH)}px), ${String(DOCX_MAX_ZOOM * DOCX_PAGE_WIDTH)}px)`;
