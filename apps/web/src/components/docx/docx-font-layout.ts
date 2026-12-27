export const docxFontsLoading = (doc: Document) =>
  "fonts" in doc && doc.fonts.status === "loading";

// Folio repaginates on loadingdone. Read the resulting layout before the
// next paint, without holding the first opening or relying on a timeout.
export const afterDocxFontLayout = (
  container: HTMLElement,
  settle: () => void,
  dispose?: () => void,
) => {
  const doc = container.ownerDocument;
  const fonts = doc.fonts;
  // Painting the destination itself can start a new unicode-range request.
  if (!("fonts" in doc)) {
    return undefined;
  }
  let frame: number | undefined;
  // A new interaction anywhere in the document supersedes this opening.
  const inputs = [
    "wheel",
    "pointerdown",
    "touchstart",
    "keydown",
    "beforeinput",
  ];
  const cancel = () => {
    if (frame !== undefined) {
      cancelAnimationFrame(frame);
    }
    dispose?.();
    fonts.removeEventListener("loadingdone", done);
    for (const input of inputs) {
      doc.removeEventListener(input, cancel, true);
    }
  };
  const done = () => {
    if (frame !== undefined) {
      cancelAnimationFrame(frame);
    }
    frame = requestAnimationFrame(() => {
      frame = undefined;
      if (fonts.status === "loading") {
        return;
      }
      cancel();
      if (container.isConnected) {
        settle();
      }
    });
  };
  fonts.addEventListener("loadingdone", done);
  for (const input of inputs) {
    doc.addEventListener(input, cancel, true);
  }
  return cancel;
};

const markPosition = (root: HTMLElement) => {
  const mark = root.querySelector(".folio-passage-highlight");
  if (!mark) {
    return undefined;
  }
  const rect = mark.getBoundingClientRect();
  const top = rect.top - root.getBoundingClientRect().top - root.clientTop;
  return { top, bottom: top + rect.height, contentTop: top + root.scrollTop };
};

/** Preserve the location the initial jump gave the marked line. If reflow
 * virtualized it away, Folio can materialize its page from the block again. */
export const keepDocxPassage = (container: HTMLElement, reveal: () => void) => {
  const root = container.querySelector<HTMLElement>("[data-folio-scroll]");
  if (!root || !("fonts" in root.ownerDocument)) {
    return undefined;
  }
  const height = root.scrollHeight;
  let before: ReturnType<typeof markPosition>;
  let destination: number | undefined;
  const capture = (event?: Event) => {
    const current = markPosition(root);
    // A scroll moves the viewport but preserves the line's content offset.
    // Once layout has moved the line, even a late scrollend must keep the original.
    if (
      current &&
      (!before || Math.abs(current.contentTop - before.contentTop) < 1)
    ) {
      before = current;
      if (event && current.top >= 0 && current.bottom <= root.clientHeight) {
        destination = current.top;
      }
    }
  };
  // Folio schedules the first scroll on a frame. A nearby jump may be smooth.
  const frame = requestAnimationFrame(() => capture());
  root.addEventListener("scrollend", capture);
  const cleanup = () => {
    cancelAnimationFrame(frame);
    root.removeEventListener("scrollend", capture);
  };
  return afterDocxFontLayout(
    container,
    () => {
      if (!root.isConnected || root.clientHeight === 0) {
        return;
      }
      const after = markPosition(root);
      if (!after || !before) {
        if (before || height !== root.scrollHeight) {
          reveal();
        }
        return;
      }
      if (
        Math.abs(before.contentTop - after.contentTop) < 1 &&
        height === root.scrollHeight
      ) {
        return;
      }
      // A smooth jump may still be under way. Until scrollend, keep
      // Folio's center target instead of an intermediate frame.
      const top = destination ?? root.clientHeight / 2;
      if (Math.abs(after.top - top) > 1) {
        root.scrollTop += after.top - top;
      }
    },
    cleanup,
  );
};
