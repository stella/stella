import { useRef } from "react";

import {
  useDebouncedCallback,
  useExternalSyncEffect,
  useLatestCallback,
} from "@stll/ui/effects";

import { registerOpenWork } from "@/hooks/open-work";
import { registerTypedText } from "@/hooks/typed-text";
import { duringPageWork } from "@/lib/account/page-work";
import { detached } from "@/lib/detached";

type Save = () => Promise<unknown>;

/** Finish tracking the attempt before the page learns that the write ended. */
export const trackFieldSave = async (
  run: Save,
  finish: (stored: boolean) => void,
) =>
  await duringPageWork(
    "write",
    async () => {
      let stored = false;
      try {
        stored = (await run()) !== false;
        return stored;
      } finally {
        finish(stored);
      }
    },
    { isDone: (stored) => stored },
  );

type UseTimedSaveOptions<TArgs extends unknown[]> = {
  waitMs: number;
  /** False when it stores only what the person chose, not what they typed. */
  storesTypedText?: boolean;
} & (
  | { save: (...args: TArgs) => Promise<unknown>; stillUnsaved?: never }
  /** An editor that can also save or replace the draft itself reads it live. */
  | { save: Save; stillUnsaved: () => boolean }
);

/**
 * A save that runs a moment after the last change. Before the session changes
 * it runs at once and is waited for. A save reports its own failures and
 * resolves false when nothing was stored.
 */
export const useTimedSave = <TArgs extends unknown[]>({
  save,
  waitMs,
  stillUnsaved,
  storesTypedText = true,
}: UseTimedSaveOptions<TArgs>) => {
  const latest = useRef<{ status: "saving" | "failed"; run: Save } | null>(
    null,
  );
  const start = useLatestCallback((run: Save) => {
    const attempt = { status: "saving", run } as const;
    latest.current = attempt;
    detached(
      trackFieldSave(run, (stored) => {
        // An older reply must not clear a newer draft or put it back.
        if (latest.current === attempt) {
          latest.current = stored ? null : { status: "failed", run };
        }
      }),
      "timed-save.run",
    );
  });
  const persist = useLatestCallback(
    async (...args: TArgs) => await save(...args),
  );
  const timed = useDebouncedCallback(
    (...args: TArgs) => start(async () => await persist(...args)),
    waitMs,
  );
  useExternalSyncEffect(() => {
    const isUnsaved =
      stillUnsaved ?? (() => timed.isPending() || latest.current !== null);
    const unregister = registerOpenWork({
      asks: "timed",
      isUnsaved,
      flush: (mode) => {
        if (timed.isPending()) {
          timed.flush();
          return;
        }
        const last = latest.current;
        if (mode === "pending" || last?.status === "saving") {
          return;
        }
        if (stillUnsaved) {
          if (stillUnsaved()) {
            start(save);
          }
        } else if (last) {
          start(last.run);
        }
      },
    });
    const release = storesTypedText ? registerTypedText(isUnsaved) : undefined;
    return () => {
      unregister();
      release?.();
    };
  }, [storesTypedText, timed, start, stillUnsaved, save]);
  return timed;
};
