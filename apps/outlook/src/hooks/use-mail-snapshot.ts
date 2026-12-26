import { useCallback, useRef, useState } from "react";

import { Result } from "better-result";

import { useExternalSyncEffect } from "@stll/ui/effects";

import {
  loadMailSnapshot,
  subscribeComposeFieldChanges,
  subscribeMailboxItemChanges,
} from "@/outlook";
import type { SelectedItem } from "@/outlook";
import type { MailSnapshot } from "@/types";

type MailSnapshotState =
  | { type: "loading" }
  | { snapshot: MailSnapshot; type: "ready" }
  | { message: string; type: "error" };

type UseMailSnapshot = {
  /** Whether the pane still shows this message, by Outlook's last report. */
  isShown: (snapshot: MailSnapshot) => boolean;
  /** Reads the message in view again, from the item given. */
  loadLatest: (selected: SelectedItem) => Promise<MailSnapshot>;
  /** Loads the selected message anew and returns its instance key. */
  refresh: () => string;
  /** Reads the message in view again; the pane keeps its state. */
  reread: () => void;
  state: MailSnapshotState;
};

type UseMailSnapshotOptions = {
  errorFallback: string;
};

const snapshotErrorMessage = ({
  error,
  errorFallback,
}: {
  error: unknown;
  errorFallback: string;
}): string => (error instanceof Error ? error.message : errorFallback);

export const useMailSnapshot = ({
  errorFallback,
}: UseMailSnapshotOptions): UseMailSnapshot => {
  const [state, setState] = useState<MailSnapshotState>({ type: "loading" });
  const itemInstanceSequence = useRef(0);
  const loadSequence = useRef(0);

  const load = useCallback(
    async (itemInstanceKey: string) => {
      const sequence = ++loadSequence.current;
      const result = await Result.tryPromise({
        catch: (cause) => cause,
        try: async () => await loadMailSnapshot(itemInstanceKey),
      });
      if (sequence !== loadSequence.current) {
        return;
      }
      if (Result.isError(result)) {
        const { error } = result;
        // The message in view stays when only its re-read failed.
        setState((current) =>
          current.type === "ready" &&
          current.snapshot.itemInstanceKey === itemInstanceKey
            ? current
            : {
                message: snapshotErrorMessage({ error, errorFallback }),
                type: "error",
              },
        );
        return;
      }
      setState({ snapshot: result.value, type: "ready" });
    },
    [errorFallback],
  );

  useExternalSyncEffect(() => {
    let active = true;
    queueMicrotask(() => {
      if (active) {
        void load(`item-${String(itemInstanceSequence.current)}`);
      }
    });
    // Same item, new recipients or files: re-read it under the same key, so
    // the pane keeps its state and the draft checks see the current fields.
    // The listeners belong to one Office item, so they move with the pane.
    const watchComposeFields = () =>
      subscribeComposeFieldChanges(() => {
        void load(`item-${String(itemInstanceSequence.current)}`);
      });
    let unsubscribeComposeFields = watchComposeFields();
    const unsubscribe = subscribeMailboxItemChanges(() => {
      unsubscribeComposeFields();
      unsubscribeComposeFields = watchComposeFields();
      itemInstanceSequence.current += 1;
      setState({ type: "loading" });
      void load(`item-${String(itemInstanceSequence.current)}`);
    });
    return () => {
      active = false;
      loadSequence.current += 1;
      unsubscribe();
      unsubscribeComposeFields();
    };
  }, [load]);

  return {
    isShown: ({ itemInstanceKey }) =>
      itemInstanceKey === `item-${String(itemInstanceSequence.current)}`,
    loadLatest: async ({ item }) => {
      const itemInstanceKey = `item-${String(itemInstanceSequence.current)}`;
      const sequence = ++loadSequence.current;
      const snapshot = await loadMailSnapshot(itemInstanceKey, item);
      if (sequence === loadSequence.current) {
        setState({ snapshot, type: "ready" });
      }
      return snapshot;
    },
    refresh: () => {
      itemInstanceSequence.current += 1;
      const itemInstanceKey = `item-${String(itemInstanceSequence.current)}`;
      setState({ type: "loading" });
      void load(itemInstanceKey);
      return itemInstanceKey;
    },
    reread: () => {
      void load(`item-${String(itemInstanceSequence.current)}`);
    },
    state,
  };
};
