import { useRef } from "react";

import {
  type HotkeyChord,
  matchesKeyboardEvent,
} from "@tanstack/react-hotkeys";

import { useLatest, useMountLayoutEffect } from "@stll/ui/effects";

import { keysOf } from "@/lib/arrays";
import { detached } from "@/lib/detached";

type ReviewCommands = {
  availability: "inactive" | "busy" | "ready";
  canDecide: boolean;
  bindings: {
    accept: HotkeyChord;
    reject: HotkeyChord;
    previous: HotkeyChord;
    next: HotkeyChord;
  };
  accept: () => Promise<void>;
  reject: () => void;
  previous: () => void;
  next: () => void;
};

export const useReviewBarCommands = (actions: ReviewCommands) => {
  // Clicks and document shortcuts can arrive after the bar commits but before passive effects.
  const actionsRef = useLatest(actions);
  const accepting = useRef(false);

  const runAcceptance = async (apply: () => Promise<void>) => {
    if (actionsRef.current.availability !== "ready" || accepting.current) {
      return;
    }
    // Opening the draft starts before the disabled bar commits.
    accepting.current = true;
    await apply().finally(() => {
      accepting.current = false;
    });
  };

  const invoke = (
    key: keyof ReviewCommands["bindings"],
    event?: KeyboardEvent,
  ) => {
    const bar = actionsRef.current;
    if (bar.availability === "inactive") {
      return;
    }
    // A busy bar still owns its shortcuts: Folio can insert a break on Alt+Enter.
    if (event) {
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
    }
    const decision = key === "accept" || key === "reject";
    if (
      bar.availability === "busy" ||
      accepting.current ||
      (decision && (!bar.canDecide || event?.repeat))
    ) {
      return;
    }
    if (key === "accept") {
      detached(runAcceptance(bar.accept), "review-bar.accept-and-advance");
    } else {
      bar[key]();
    }
  };

  useMountLayoutEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (!shouldHandleReviewShortcut()) {
        return;
      }
      const { bindings } = actionsRef.current;
      const key = keysOf(bindings).find((name) =>
        matchesKeyboardEvent(event, bindings[name]),
      );
      if (key) {
        invoke(key, event);
      }
    };
    document.addEventListener("keydown", handleKeyDown, { capture: true });
    return () => {
      document.removeEventListener("keydown", handleKeyDown, { capture: true });
    };
  });

  return {
    accept: () => invoke("accept"),
    reject: () => invoke("reject"),
    previous: () => invoke("previous"),
    next: () => invoke("next"),
    runAcceptance,
  };
};

/**
 * Whether a review keyboard shortcut should act on the current focus.
 * Fires while the document editor has focus (the Word model) or focus
 * is on the bar itself; never while typing in the chat composer or any
 * other text input / rich editor.
 */
const shouldHandleReviewShortcut = (): boolean => {
  const el = document.activeElement;
  // No focused element (or focus on the body): the bar is the only relevant
  // surface, so claim the shortcut.
  if (!(el instanceof HTMLElement) || el === document.body) {
    return true;
  }
  // Positive scoping (per review): only fire when focus is inside the DOCX
  // editor — the Word model, where shortcuts must work while typing in the
  // document — or on the review bar's own controls. Focus anywhere else
  // (chat composer, sidebar, dialogs, nav, unrelated buttons/links) is left
  // to that surface.
  return (
    el.closest(".folio-docx-preview") !== null ||
    el.closest("[data-docx-review-bar]") !== null
  );
};
