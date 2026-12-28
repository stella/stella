export type ReaderCopyMenuBox = {
  bottom?: number;
  left: number;
  opensUp: boolean;
  top?: number;
  width: number;
};

/** The gap a floating menu keeps from both sides of the screen. */
export const READER_COPY_MENU_MARGIN_PX = 8;

/**
 * Starts the copy menu at its toolbar's left edge, at least `menuWidth` wide
 * so the preview fits beside the options, and shifts or narrows it to keep the
 * margin on both sides of the viewport.
 */
export const readerCopyMenuBox = ({
  bar,
  menuHeight,
  menuWidth,
  viewport,
}: {
  bar: Pick<DOMRect, "bottom" | "left" | "top" | "width">;
  menuHeight: number;
  menuWidth: number;
  viewport: { height: number; width: number };
}): ReaderCopyMenuBox => {
  const width = Math.max(
    0,
    Math.min(
      Math.max(bar.width, menuWidth),
      viewport.width - 2 * READER_COPY_MENU_MARGIN_PX,
    ),
  );
  const left = Math.max(
    READER_COPY_MENU_MARGIN_PX,
    Math.min(bar.left, viewport.width - READER_COPY_MENU_MARGIN_PX - width),
  );
  const opensUp =
    bar.bottom + menuHeight > viewport.height &&
    bar.top >= viewport.height - bar.bottom;
  return {
    ...(opensUp
      ? { bottom: viewport.height - bar.top + 4 }
      : { top: bar.bottom + 4 }),
    left,
    opensUp,
    width,
  };
};
