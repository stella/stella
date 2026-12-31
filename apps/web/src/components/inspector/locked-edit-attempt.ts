import { create } from "zustand";

type LockedEditAttemptStore = {
  /** How often someone tried to edit each file that takes no edit in this
   * version. */
  attempts: Record<string, number>;
  report: (fieldId: string) => void;
};

export const useLockedEditAttemptStore = create<LockedEditAttemptStore>()(
  (set) => ({
    attempts: {},
    report: (fieldId) =>
      set(({ attempts }) => ({
        attempts: { ...attempts, [fieldId]: (attempts[fieldId] ?? 0) + 1 },
      })),
  }),
);

/** A click into the text itself: not on a control or a link in it, and not
 * the end of selecting text to copy. */
export const isClickIntoText = (target: EventTarget | null): boolean =>
  target instanceof Element &&
  target.closest('a, button, [role="button"], [role="toolbar"]') === null &&
  (window.getSelection()?.isCollapsed ?? true);
