import { useRef } from "react";

import { useExternalSyncEffect, useLatestCallback } from "@stll/ui/effects";

import { trackFieldSave } from "@/hooks/use-timed-save";
import { useUnsavedWork } from "@/hooks/use-unsaved-work";

/**
 * For a field that saves as the person leaves it. `text` is what it holds
 * beyond the stored value, null for nothing. It counts as unsaved from the
 * first change until a tracked save has stored it, so also while a save runs
 * and after one was refused.
 */
export const useUnsavedField = (text: string | null) => {
  // The field may still show what it sent for a moment after it was stored.
  const stored = useRef<string | null>(null);
  useExternalSyncEffect(() => {
    stored.current = null;
  }, [text]);

  useUnsavedWork({
    surface: "saved-field",
    guard: "unload",
    isDirty: text !== null,
    isOwnWork: useLatestCallback(
      () => text !== null && text !== stored.current,
    ),
  });

  /** Runs the save of the text shown now; it resolves whether it was stored. */
  return async (save: () => Promise<boolean>) =>
    await trackFieldSave(save, (isStored) => {
      if (isStored) {
        stored.current = text;
      }
    });
};
