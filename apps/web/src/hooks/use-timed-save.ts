import { useRef } from "react";

import { useDebouncedCallback, useExternalSyncEffect } from "@stll/ui/effects";

import { registerOpenWork } from "@/hooks/settle-open-work";
import { registerTypedText } from "@/hooks/typed-text";
import { duringPageWork } from "@/lib/account/page-work";
import { detached } from "@/lib/detached";

type UseTimedSaveOptions<TArgs extends readonly unknown[]> = {
  /** Resolves `false` when nothing was stored; reports its own failures. */
  save: (...args: TArgs) => Promise<unknown>;
  waitMs: number;
  /** False when it stores only what the person chose, not what they typed. */
  storesTypedText?: boolean;
};

/**
 * A save that runs a moment after the last change. Before the session changes
 * it runs at once and is waited for.
 */
export const useTimedSave = <TArgs extends readonly unknown[]>({
  save,
  waitMs,
  storesTypedText = true,
}: UseTimedSaveOptions<TArgs>) => {
  const isStoredRef = useRef(true);
  const timed = useDebouncedCallback((...args: TArgs) => {
    isStoredRef.current = false;
    detached(
      duringPageWork("write", async () => await save(...args), {
        isDone: (stored) => {
          isStoredRef.current = stored !== false;
          return isStoredRef.current;
        },
      }),
      "timed-save.run",
    );
  }, waitMs);
  useExternalSyncEffect(
    () => registerOpenWork({ asks: "nothing", flush: () => timed.flush() }),
    [timed],
  );
  useExternalSyncEffect(
    () =>
      storesTypedText
        ? registerTypedText(() => timed.isPending() || !isStoredRef.current)
        : undefined,
    [storesTypedText, timed],
  );
  return timed;
};
