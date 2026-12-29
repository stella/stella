"use client";

import { createContext, useContext, useId } from "react";

import { useLayoutSyncEffect } from "../effects/effects";

export type DialogFormSource = {
  dirty: boolean;
  submitting?: boolean;
  onDiscard?: (() => void) | undefined;
};

export type DialogFormRegistry = {
  sources: Map<string, DialogFormSource>;
  clearConfirmation: () => void;
};

export const DialogDraftContext = createContext<(() => () => void) | undefined>(
  undefined,
);

export const DialogFormContext = createContext<DialogFormRegistry | null>(null);

/** Forms report semantic changes, including edits made by custom controls. */
export const DialogFormState = ({
  dirty,
  onDiscard,
  submitting = false,
}: DialogFormSource) => {
  const registry = useContext(DialogFormContext);
  const hold = useContext(DialogDraftContext);
  useLayoutSyncEffect(
    () => (registry !== null && dirty ? hold?.() : undefined),
    [dirty, hold, registry],
  );
  const id = useId();
  useLayoutSyncEffect(() => {
    if (registry === null) {
      return undefined;
    }
    const previous = registry.sources.get(id);
    if (previous?.dirty !== dirty || previous.submitting !== submitting) {
      registry.clearConfirmation();
    }
    registry.sources.set(id, { dirty, onDiscard, submitting });
    return undefined;
  }, [dirty, id, onDiscard, registry, submitting]);
  useLayoutSyncEffect(
    () => () => {
      registry?.sources.delete(id);
    },
    [id, registry],
  );
  return null;
};
