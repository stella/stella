import { useState, useSyncExternalStore } from "react";

import type { Node as ProseMirrorNode } from "@tiptap/pm/model";

import {
  createEvidenceReferencesPlugin,
  EVIDENCE_DERIVED_FIELDS,
  hasEvidenceReferences,
} from "./evidence-reference";

const noopUnsubscribe = () => undefined;
const noopSubscribe = () => noopUnsubscribe;
const getNullDocument = (): ProseMirrorNode | null => null;
const getFalse = (): boolean => false;

const createEvidenceDocumentStore = () => {
  let doc: ProseMirrorNode | null = null;
  let cachedPresenceDoc: ProseMirrorNode | null = null;
  let cachedPresence = false;
  const listeners = new Set<() => void>();

  const plugin = createEvidenceReferencesPlugin((nextDoc) => {
    doc = nextDoc;
    for (const listener of listeners) {
      listener();
    }
  });

  const subscribe = (listener: () => void) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  };

  const getDocument = () => doc;
  const getHasReferences = () => {
    if (doc === null) {
      return false;
    }
    if (cachedPresenceDoc !== doc) {
      cachedPresenceDoc = doc;
      cachedPresence = hasEvidenceReferences(doc);
    }
    return cachedPresence;
  };

  return {
    // Folio retains these plugins across document replacement; identity must stay stable.
    plugins: [plugin],
    subscribe,
    getDocument,
    getHasReferences,
  };
};

type UseEvidenceReferencesOptions = {
  dialogOpen: boolean;
  /** Only needed when the toolbar button hides in the absence of references. */
  trackPresence: boolean;
};

/**
 * Tracks ProseMirror document updates for the evidence references UI via an
 * external store so typing does not re-render the editor shell or walk the
 * document when the dialog is closed and insertion is enabled.
 */
export const useEvidenceReferences = ({
  dialogOpen,
  trackPresence,
}: UseEvidenceReferencesOptions) => {
  const [store] = useState(createEvidenceDocumentStore);
  const dialogDocument = useSyncExternalStore(
    dialogOpen ? store.subscribe : noopSubscribe,
    dialogOpen ? store.getDocument : getNullDocument,
    getNullDocument,
  );
  const hasReferences = useSyncExternalStore(
    trackPresence ? store.subscribe : noopSubscribe,
    trackPresence ? store.getHasReferences : getFalse,
    getFalse,
  );

  return {
    derivedFields: EVIDENCE_DERIVED_FIELDS,
    dialogDocument,
    hasReferences,
    plugins: store.plugins,
  };
};
