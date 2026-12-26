import { useCallback, useRef, useState } from "react";

import { panic, Result } from "better-result";

import { useExternalSyncEffect } from "@stll/ui/effects";

import { isNothingSelectedError } from "@/lib/outlook-error";
import {
  loadMailSnapshot,
  subscribeComposeFieldChanges,
  subscribeMailboxItemChanges,
} from "@/outlook";
import type { SelectedItem } from "@/outlook";
import type { MailSnapshot } from "@/types";

export type MailSnapshotState =
  /** `former`: the email shown until the next one is read. */
  | { former: MailSnapshot | null; type: "loading" }
  | { snapshot: MailSnapshot; type: "ready" }
  /** Outlook has no email open. */
  | { type: "none" }
  /** `message`: what Outlook said about it, when it said anything. */
  | { message: string | null; type: "error" };

const NOTHING_READ: MailSnapshotState = { former: null, type: "loading" };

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

/** On the way to the next email, with the one shown so far. */
const leaving = (current: MailSnapshotState): MailSnapshotState => {
  switch (current.type) {
    case "loading":
      return current;
    case "ready":
      return { former: current.snapshot, type: "loading" };
    case "error":
    case "none":
      return NOTHING_READ;
    default:
      current satisfies never;
      return panic("Unknown email state");
  }
};

export const useMailSnapshot = (): UseMailSnapshot => {
  const [state, setState] = useState<MailSnapshotState>(NOTHING_READ);
  const itemInstanceSequence = useRef(0);
  const loadSequence = useRef(0);

  const load = useCallback(async (itemInstanceKey: string) => {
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
      setState((current) => {
        // The message in view stays when only its re-read failed.
        if (
          current.type === "ready" &&
          current.snapshot.itemInstanceKey === itemInstanceKey
        ) {
          return current;
        }
        return isNothingSelectedError(error)
          ? { type: "none" }
          : {
              message: error instanceof Error ? error.message : null,
              type: "error",
            };
      });
      return;
    }
    setState({ snapshot: result.value, type: "ready" });
  }, []);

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
      setState(leaving);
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
      setState(leaving);
      void load(itemInstanceKey);
      return itemInstanceKey;
    },
    reread: () => {
      void load(`item-${String(itemInstanceSequence.current)}`);
    },
    state,
  };
};
