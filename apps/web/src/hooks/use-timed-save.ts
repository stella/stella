import { useDebouncedCallback, useExternalSyncEffect } from "@stll/ui/effects";

import { registerOpenWork } from "@/hooks/settle-open-work";
import { duringPageWork } from "@/lib/account/page-work";
import { detached } from "@/lib/detached";

type UseTimedSaveOptions<TArgs extends readonly unknown[]> = {
  /** Resolves `false` when nothing was stored; reports its own failures. */
  save: (...args: TArgs) => Promise<unknown>;
  waitMs: number;
};

/**
 * A save that runs a moment after the last change. Before the session changes
 * it runs at once and is waited for.
 */
export const useTimedSave = <TArgs extends readonly unknown[]>({
  save,
  waitMs,
}: UseTimedSaveOptions<TArgs>) => {
  const timed = useDebouncedCallback((...args: TArgs) => {
    detached(
      duringPageWork("write", async () => await save(...args), {
        isDone: (stored) => stored !== false,
      }),
      "timed-save.run",
    );
  }, waitMs);
  useExternalSyncEffect(
    () => registerOpenWork({ asks: "nothing", flush: () => timed.flush() }),
    [timed],
  );
  return timed;
};
