import type { DocxEditorRef } from "@stll/folio-react";
import { useExternalSyncEffect, useKeyedState } from "@stll/ui/effects";

import { useInspectorCommandStore } from "@/components/inspector/inspector-command-store";
import { FOLIO_SCROLL_EVENT } from "@/lib/folio-scroll-event";

type ScrollEditor = Pick<
  DocxEditorRef,
  "onLayoutChange" | "ensureEditorView" | "scrollToBlock" | "highlightPassage"
> & {
  getEditorRef: () => {
    getView: () => object | null;
    getLayout: () => { pages: readonly unknown[] } | null;
  } | null;
};

type Target = { blockId: string; text?: string | undefined; seq?: number };

const createBlockScroll = () => {
  let editor: ScrollEditor | null = null;
  let pending: Target | null = null;
  let stopListening: (() => void) | undefined;

  const unsubscribe = () => {
    stopListening?.();
    stopListening = undefined;
  };

  const ready = () => {
    const target = pending;
    if (!target || !editor) {
      return;
    }
    if (
      target.seq !== undefined &&
      useInspectorCommandStore.getState().pendingBlockScroll?.seq !== target.seq
    ) {
      pending = null;
      unsubscribe();
      return;
    }
    const paged = editor.getEditorRef();
    if (!paged) {
      return;
    }
    if ((paged.getLayout()?.pages.length ?? 0) === 0) {
      stopListening ??= editor.onLayoutChange(ready);
      return;
    }
    if (paged.getView() === null) {
      editor.ensureEditorView({ focus: false });
      return;
    }
    // `getView` can mount the view and report it ready before it returns, so
    // this function may already have run again and served the request.
    if (pending !== target) {
      return;
    }

    // Dispatching a selection can itself trigger layout. Consume the request
    // first so later paints cannot drag the reader back to the citation.
    const { blockId, text, seq } = target;
    pending = null;
    unsubscribe();
    const found = text
      ? editor.highlightPassage({ blockId, text }) !== "none"
      : editor.scrollToBlock(blockId);
    if (found && seq !== undefined) {
      useInspectorCommandStore.getState().clearPendingBlockScroll(seq);
    }
  };

  return {
    ready,
    attach: (node: ScrollEditor | null) => {
      unsubscribe();
      editor = node;
      ready();
    },
    request: (target: Target) => {
      pending = target;
      ready();
    },
  };
};

export const useDocxBlockScroll = (fieldId: string) => {
  const [scroll] = useKeyedState(fieldId, createBlockScroll);
  const pending = useInspectorCommandStore((s) => s.pendingBlockScroll);

  useExternalSyncEffect(() => {
    if (
      pending?.tabId === fieldId &&
      useInspectorCommandStore.getState().pendingBlockScroll?.seq ===
        pending.seq
    ) {
      scroll.request(pending);
    }
  }, [fieldId, pending, scroll]);

  useExternalSyncEffect(() => {
    // `FOLIO_SCROLL_EVENT` isn't in the WindowEventMap because it's
    // a custom in-app channel; receive Event and narrow inside.
    const handler: EventListener = (event) => {
      if (!(event instanceof CustomEvent)) {
        return;
      }
      const detail: unknown = event.detail;
      if (typeof detail !== "object" || detail === null) {
        return;
      }
      const blockId: unknown = "blockId" in detail ? detail.blockId : undefined;
      if (typeof blockId !== "string" || blockId.length === 0) {
        return;
      }
      // Targeted events name the editor they address; ignore events
      // for other fields so a positional `seq-NNNN` id cannot resolve
      // (and highlight) in an unrelated mounted editor. Events without
      // a fieldId are legacy broadcasts from dispatchers that cannot
      // know the owner.
      const rawFieldId: unknown =
        "fieldId" in detail ? detail.fieldId : undefined;
      const targeted = typeof rawFieldId === "string" && rawFieldId.length > 0;
      if (targeted && rawFieldId !== fieldId) {
        return;
      }
      // Optional passage text: a non-string / empty value is absent,
      // not an error — the target simply falls back to scroll-only.
      // Broadcasts stay scroll-only regardless: a passage highlight
      // must never paint in an editor the dispatcher didn't name.
      const rawText: unknown = "text" in detail ? detail.text : undefined;
      const text =
        targeted && typeof rawText === "string" && rawText.length > 0
          ? rawText
          : undefined;

      scroll.request({ blockId, text });
    };

    window.addEventListener(FOLIO_SCROLL_EVENT, handler);
    return () => {
      window.removeEventListener(FOLIO_SCROLL_EVENT, handler);
    };
  }, [scroll, fieldId]);

  return scroll;
};
