import { canEditDocxShapes } from "@stll/docx-authoring/grouped-shapes";
import { useExternalSyncEffect, useKeyedState } from "@stll/ui/effects";

import { detached } from "@/lib/detached";

/** A late answer for a previous file cannot unlock the one now on screen. */
export const useDocxShapeSafety = (buffer: ArrayBuffer | null | undefined) => {
  const [allowed, setAllowed] = useKeyedState<boolean | undefined>(
    buffer ? ["shapes", buffer] : null,
    undefined,
  );
  useExternalSyncEffect(() => {
    if (buffer) {
      detached(canEditDocxShapes(buffer).then(setAllowed), "docx.check-shapes");
    }
  }, [buffer, setAllowed]);
  return allowed;
};
