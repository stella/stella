import { useCallback, useRef, useState } from "react";

import { Result } from "better-result";

import { useExternalSyncEffect } from "@stll/ui/effects";

import { OutlookError } from "@/lib/outlook-error";
import {
  compareSelectedMessage,
  loadMailSnapshot,
  subscribeComposeFieldChanges,
  subscribeMailboxItemChanges,
} from "@/outlook";
import type { SelectedMessage } from "@/outlook";
import type { MailSnapshot } from "@/types";

type MailSnapshotState =
  | { type: "loading" }
  | { snapshot: MailSnapshot; type: "ready" }
  | { message: string; type: "error" };

type UseMailSnapshot = {
  /** How Outlook's selected message compares with the one shown. A message
   *  that cannot be read is no longer the one shown. */
  compareSelected: (snapshot: MailSnapshot) => Promise<SelectedMessage>;
  loadLatest: () => Promise<MailSnapshot>;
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
        setState({
          message: snapshotErrorMessage({ error, errorFallback }),
          type: "error",
        });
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
    compareSelected: async (snapshot) => {
      const compared = await Result.tryPromise(
        async () => await compareSelectedMessage(snapshot),
      );
      // Read last: Outlook may report a switch while the draft is read.
      const isShown =
        snapshot.itemInstanceKey ===
        `item-${String(itemInstanceSequence.current)}`;
      return isShown && Result.isOk(compared) ? compared.value : "other";
    },
    loadLatest: async () => {
      const itemInstanceKey = `item-${String(itemInstanceSequence.current)}`;
      const sequence = ++loadSequence.current;
      const snapshot = await loadMailSnapshot(itemInstanceKey);
      if (
        sequence !== loadSequence.current ||
        itemInstanceKey !== `item-${String(itemInstanceSequence.current)}`
      ) {
        throw new OutlookError({ message: errorFallback });
      }
      setState({ snapshot, type: "ready" });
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
