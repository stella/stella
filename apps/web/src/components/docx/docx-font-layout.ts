export const docxFontsLoading = (doc: Document) =>
  "fonts" in doc && doc.fonts.status === "loading";

// Folio repaginates on loadingdone. Read the resulting layout before the
// next paint, without holding the first opening or relying on a timeout.
export const afterDocxFontLayout = (
  container: HTMLElement,
  settle: () => Element | undefined,
  dispose?: () => void,
) => {
  const doc = container.ownerDocument;
  const fonts = doc.fonts;
  // Painting the destination itself can start a new unicode-range request.
  if (!("fonts" in doc)) {
    return undefined;
  }
  let frame: number | undefined;
  let overlay: MutationObserver | undefined;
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
    overlay?.disconnect();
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
      const pending = container.isConnected ? settle() : undefined;
      if (!pending) {
        cancel();
        return;
      }
      // Projection is asynchronous. A new line is keyed by its page and
      // coordinates, so observe just the overlay until that line is painted.
      overlay?.disconnect();
      overlay = new MutationObserver(() => {
        if (
          fonts.status !== "loading" &&
          (!container.isConnected || !settle())
        ) {
          cancel();
        }
      });
      overlay.observe(pending, { childList: true });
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
  return {
    overlay: mark.parentElement,
    top,
    height: rect.height,
    contentTop: top + root.scrollTop,
  };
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
  let completedTop: number | undefined;
  const capture = () => {
    const current = markPosition(root);
    // A scroll moves the viewport but preserves the line's content offset.
    // Once layout has moved the line, even a late scrollend must keep the original.
    if (
      current &&
      (!before || Math.abs(current.contentTop - before.contentTop) < 1)
    ) {
      before = current;
      // A completion from an earlier jump can be stale. Allow a different
      // offset only when pagination shortened the scroll range beneath it.
      const end = root.scrollHeight - root.clientHeight;
      if (
        completedTop !== undefined &&
        (root.scrollTop === completedTop ||
          (root.scrollHeight < height &&
            completedTop > end &&
            Math.abs(root.scrollTop - end) < 1))
      ) {
        const top = current.contentTop - completedTop;
        if (top >= 0 && top + current.height <= root.clientHeight) {
          destination = top;
        }
      }
    }
  };
  // Folio schedules the first scroll on a frame. A nearby jump may be smooth.
  let repaginating = false;
  const frame = requestAnimationFrame(() => {
    if (!repaginating) {
      capture();
    }
  });
  const arrived = () => {
    if (repaginating && !docxFontsLoading(root.ownerDocument)) {
      return;
    }
    completedTop = root.scrollTop;
    capture();
  };
  root.addEventListener("scrollend", arrived);
  // A lazy highlight can first appear after the jump's scrollend. Read it
  // before Folio's loadingdone listener repaginates and clamps the viewport.
  const fonts = root.ownerDocument.fonts;
  const snapshot = () => {
    repaginating = true;
    if (!before) {
      capture();
    }
    // Repagination itself can fire scrollend while the old mark is still painted.
    if (before) {
      cleanup();
    }
  };
  fonts.addEventListener("loadingdone", snapshot, true);
  const cleanup = () => {
    cancelAnimationFrame(frame);
    root.removeEventListener("scrollend", arrived);
    fonts.removeEventListener("loadingdone", snapshot, true);
  };
  return afterDocxFontLayout(
    container,
    () => {
      if (!root.isConnected || root.clientHeight === 0) {
        return undefined;
      }
      const after = markPosition(root);
      if (!after || !before) {
        if (before || height !== root.scrollHeight) {
          reveal();
        }
        return undefined;
      }
      if (Math.abs(before.contentTop - after.contentTop) < 1) {
        return after.overlay ?? undefined;
      }
      // A smooth jump may still be under way. Until scrollend, keep
      // Folio's center target instead of an intermediate frame.
      const top = destination ?? root.clientHeight / 2;
      if (Math.abs(after.top - top) > 1) {
        root.scrollTop += after.top - top;
      }
      return undefined;
    },
    cleanup,
  );
};
