// Inlined verbatim into public SSR document heads; see early-click-replay.ts.
(() => {
  if (globalThis.__stellaEarlyClick || globalThis.__stellaBooted) {
    return;
  }

  const initialHref = globalThis.location.href;
  /** @type {{ element: HTMLElement; expanded: string | null; href: string } | null} */
  let pending = null;

  /** @param {Element} el */
  const isReplayableDisclosure = (el) => {
    if (!(el instanceof HTMLElement) || el instanceof HTMLAnchorElement) {
      return false;
    }
    if (el instanceof HTMLButtonElement) {
      if (el.disabled) {
        return false;
      }
      if (el.form !== null && el.type !== "button") {
        return false;
      }
    }
    if (el.getAttribute("aria-disabled") === "true") {
      return false;
    }
    const hasPopup = el.getAttribute("aria-haspopup");
    return (
      (hasPopup !== null && hasPopup !== "false") ||
      el.hasAttribute("aria-expanded")
    );
  };

  /** @param {MouseEvent} event */
  const onClick = (event) => {
    if (
      !event.isTrusted ||
      event.defaultPrevented ||
      event.button !== 0 ||
      event.metaKey ||
      event.ctrlKey ||
      event.shiftKey ||
      event.altKey
    ) {
      return;
    }
    const target =
      event.target instanceof Element
        ? event.target.closest('button, [role="button"]')
        : null;
    if (target !== null && isReplayableDisclosure(target)) {
      pending = {
        element: /** @type {HTMLElement} */ (target),
        expanded: target.getAttribute("aria-expanded"),
        href: initialHref,
      };
    } else {
      pending = null;
    }
  };

  const cleanup = () => {
    document.removeEventListener("click", onClick, true);
    globalThis.removeEventListener("pagehide", onLeave);
    globalThis.removeEventListener("popstate", onLeave);
  };

  const onLeave = () => {
    pending = null;
    cleanup();
  };

  document.addEventListener("click", onClick, true);
  globalThis.addEventListener("pagehide", onLeave);
  globalThis.addEventListener("popstate", onLeave);

  globalThis.__stellaEarlyClick = {
    release: () => {
      cleanup();
      const captured = pending;
      pending = null;
      return captured;
    },
  };
})();
