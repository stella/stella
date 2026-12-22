/**
 * Width arithmetic for a docked inspector pane.
 *
 * The pane is a fixed overlay backed by an in-flow spacer, so nothing in
 * the layout pushes back when it grows: whatever the pane takes comes
 * straight out of the content column. Without a clamp against the space
 * actually available, shrinking the window (or expanding the sidebar)
 * leaves the content column a few dozen pixels wide instead of folding.
 *
 * The host application's sidebar width is a parameter rather than an
 * import, so the policy carries no coupling to any particular shell.
 */

export const INSPECTOR_PANE_DEFAULT_WIDTH = 512;
export const INSPECTOR_PANE_MIN_WIDTH = 320;

/**
 * Absolute ceiling, reached only on a very wide viewport. Past this the pane
 * is no longer a reading column, and the two documents it compares stop
 * being scannable side by side.
 */
export const INSPECTOR_PANE_MAX_WIDTH = 1400;

/**
 * Floor for the content column beside the pane. Below this the content
 * surface stops being usable, so the pane yields space first.
 */
export const INSPECTOR_CONTENT_MIN_WIDTH = 400;

/**
 * Comfortable measure for the document editor beside the pane, distinct from
 * {@link INSPECTOR_CONTENT_MIN_WIDTH}: that one is the hard floor any content
 * surface must keep (and the width the sidebar collapses to protect), this
 * one is the width a page of prose still reads at. The pane's *ceiling*
 * respects the readable measure; the hard floor still wins when the viewport
 * cannot give both.
 */
export const INSPECTOR_EDITOR_MIN_WIDTH = 560;

/** Inline size of the collapsed icon rail, in CSS pixels. */
export const INSPECTOR_RAIL_WIDTH = 48;

type ForceSidebarCollapsedInput = {
  /** Inline size the expanded sidebar takes out of the layout row. */
  expandedSidebarWidth: number;
  inspectorPaneOpen: boolean;
  /** Viewport width in CSS pixels; 0 before the viewport is known. */
  viewportWidth: number;
};

/**
 * The expanded sidebar yields its optional width before either docked pane
 * can violate its minimum. The collapsed rail plus both minimums fit at the
 * desktop breakpoint, so this policy keeps every desktop width usable.
 */
export const shouldForceSidebarCollapsed = ({
  expandedSidebarWidth,
  inspectorPaneOpen,
  viewportWidth,
}: ForceSidebarCollapsedInput) =>
  inspectorPaneOpen &&
  viewportWidth > 0 &&
  viewportWidth <
    expandedSidebarWidth +
      INSPECTOR_CONTENT_MIN_WIDTH +
      INSPECTOR_PANE_MIN_WIDTH;

type InspectorPaneWidthInput = {
  /** Width the user dragged the pane to. */
  desiredWidth: number;
  /** Inline size the sidebar takes out of the same layout row. */
  sidebarWidth: number;
  /** Viewport width in CSS pixels; 0 before the viewport is known. */
  viewportWidth: number;
};

/**
 * The pane's two viewport-relative ceilings, as what each leaves out of the
 * viewport's width. Both bind. The readable one ignores the sidebar, which
 * yields its width before the pane has to (see `shouldForceSidebarCollapsed`);
 * the available one is what is actually left in the row once the sidebar has
 * taken its share.
 */
const paneCeilingOffsets = (sidebarWidth: number) => [
  INSPECTOR_EDITOR_MIN_WIDTH,
  sidebarWidth + INSPECTOR_CONTENT_MIN_WIDTH,
];

/**
 * Largest width the pane may take without starving the content column.
 * Never returns less than {@link INSPECTOR_PANE_MIN_WIDTH}: a pane too
 * narrow to read is no better than a content column too narrow to read,
 * and collapsing the sidebar is the escape hatch for a genuinely small
 * viewport.
 */
export const resolveInspectorPaneMaxWidth = ({
  sidebarWidth,
  viewportWidth,
}: Omit<InspectorPaneWidthInput, "desiredWidth">) => {
  if (viewportWidth <= 0) {
    return INSPECTOR_PANE_MIN_WIDTH;
  }

  let ceiling = INSPECTOR_PANE_MAX_WIDTH;
  for (const offset of paneCeilingOffsets(sidebarWidth)) {
    ceiling = Math.min(ceiling, viewportWidth - offset);
  }
  return Math.max(INSPECTOR_PANE_MIN_WIDTH, ceiling);
};

/**
 * A width inside the pane's own bounds, independent of any viewport.
 *
 * Every width the pane keeps goes through this, because the kept width is
 * also the persisted one and the host persistence boundary rejects —
 * and so resets — anything outside these bounds. A raw cursor position is
 * routinely outside them, so a drag past the edge has to be remembered as
 * the bound it stopped at rather than as the pixel the pointer reached.
 */
export const clampInspectorPaneWidth = (width: number): number =>
  Number.isFinite(width)
    ? Math.min(
        Math.max(width, INSPECTOR_PANE_MIN_WIDTH),
        INSPECTOR_PANE_MAX_WIDTH,
      )
    : INSPECTOR_PANE_DEFAULT_WIDTH;

/** Width the pane renders at, given the width the user asked for. */
export const resolveInspectorPaneWidth = ({
  desiredWidth,
  sidebarWidth,
  viewportWidth,
}: InspectorPaneWidthInput) =>
  Math.min(
    clampInspectorPaneWidth(desiredWidth),
    resolveInspectorPaneMaxWidth({ sidebarWidth, viewportWidth }),
  );

/**
 * `resolveInspectorPaneWidth` as CSS, for a frame drawn before the viewport
 * is known (a server's paint, and the hydration of it): the same bounds and
 * ceilings with `100vw` for the viewport's width, so the pane the frame
 * reserves is the width the measured pane takes at any viewport.
 */
export const inspectorPaneWidthCss = ({
  desiredWidth,
  sidebarWidth,
}: Omit<InspectorPaneWidthInput, "viewportWidth">): string => {
  const ceilings = paneCeilingOffsets(sidebarWidth)
    .map((offset) => `100vw - ${String(offset)}px`)
    .join(", ");
  return `min(${String(clampInspectorPaneWidth(desiredWidth))}px, max(${String(
    INSPECTOR_PANE_MIN_WIDTH,
  )}px, min(${String(INSPECTOR_PANE_MAX_WIDTH)}px, ${ceilings})))`;
};

/**
 * Width the dock reserves in the layout: the full pane while content is
 * shown, the bare rail while it is collapsed or minimized.
 */
export const resolveInspectorDockWidth = ({
  paneWidth,
  showPaneContent,
}: {
  paneWidth: number;
  showPaneContent: boolean;
}) => (showPaneContent ? paneWidth : INSPECTOR_RAIL_WIDTH);
