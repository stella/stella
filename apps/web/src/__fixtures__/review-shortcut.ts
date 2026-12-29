import { keysOf } from "@/lib/arrays";

const shortcuts = {
  accept: { key: "Enter" },
  reject: { key: "Enter", shiftKey: true },
  previous: { key: "ArrowUp" },
  next: { key: "ArrowDown" },
} as const;
export const reviewKeys = keysOf(shortcuts);
export type ReviewAction = keyof typeof shortcuts;

export const reviewShortcut = (action: ReviewAction, repeat = false) => {
  // Happy DOM aliases AltGraph to Alt. These bindings use plain Alt.
  class ReviewKey extends KeyboardEvent {
    override getModifierState(key: string) {
      return key === "AltGraph" ? false : super.getModifierState(key);
    }
  }
  return new ReviewKey("keydown", {
    ...shortcuts[action],
    repeat,
    altKey: true,
    cancelable: true,
    bubbles: true,
  });
};
