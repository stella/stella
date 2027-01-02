import { useContext } from "react";

import { panic } from "better-result";
import { useTranslations } from "use-intl";

import { placeOfComment } from "@stll/api-contract/document-comment";
import { blockAtPlace } from "@stll/api-contract/document-place";
import type { CountedDocumentPlace } from "@stll/api-contract/document-place";
import type { DocxEditorRef } from "@stll/folio-react";
import {
  useExternalSyncEffect,
  useKeyedState,
  useLatestCallback,
} from "@stll/ui/effects";

import { useInspectorCommandStore } from "@/components/inspector/inspector-command-store";
import { notifyUserProblem } from "@/lib/errors/user-toast";
import { FOLIO_SCROLL_EVENT } from "@/lib/folio-scroll-event";

import { DocxReadingPlaceContext } from "./docx-reading-position";

type ScrollEditor = Pick<
  DocxEditorRef,
  | "onLayoutChange"
  | "ensureEditorView"
  | "scrollToBlock"
  | "highlightPassage"
  | "getDocument"
  | "getCommentAnchors"
  | "setCommentsPanelOpen"
> & {
  getEditorRef: () => {
    getView: () => object | null;
    getLayout: () => { pages: readonly unknown[] } | null;
  } | null;
  createAIEditSnapshot: () => {
    blocks: readonly { id: string; text: string }[];
  } | null;
};

type BlockTarget = {
  type: "block";
  blockId: string;
  text?: string | undefined;
  seq?: number;
};
type Target =
  | BlockTarget
  | { type: "comment"; commentKey: string; seq: number }
  | { type: "place"; place: CountedDocumentPlace; seq: number };

/** Whether a request made through the store is still the one it asks for. */
const isCurrent = ({ seq, type }: Target): boolean => {
  if (seq === undefined) {
    return true;
  }
  const state = useInspectorCommandStore.getState();
  const asked = {
    block: state.pendingBlockScroll,
    comment: state.pendingDocxComment,
    place: state.pendingDocxPlace,
  }[type];
  return asked?.seq === seq;
};

const showBlock = (editor: ScrollEditor, { blockId, text }: BlockTarget) =>
  text
    ? editor.highlightPassage({ blockId, text }) !== "none"
    : editor.scrollToBlock(blockId);

/**
 * Opens the comments and shows the text the comment stands at. False when the
 * document no longer has the comment.
 */
const showComment = (editor: ScrollEditor, commentKey: string): boolean => {
  const place = placeOfComment(
    {
      anchors: editor.getCommentAnchors(),
      comments: editor.getDocument()?.package.document.comments,
    },
    commentKey,
  );
  if (place.type === "gone") {
    return false;
  }
  editor.setCommentsPanelOpen(true);
  if (place.type === "text") {
    editor.highlightPassage({ blockId: place.blockId, text: place.quote });
  }
  return true;
};

/** Shows the whole paragraph: "gone" when the document no longer has it. */
const showPlace = (
  editor: ScrollEditor,
  place: CountedDocumentPlace,
): "exact" | "unsure" | "gone" => {
  const snapshot = editor.createAIEditSnapshot();
  const found = snapshot ? blockAtPlace(snapshot.blocks, place) : null;
  if (found === null) {
    return "gone";
  }
  const { block, match } = found;
  return editor.highlightPassage({ blockId: block.id, text: block.text }) ===
    "none"
    ? "gone"
    : match;
};

type Tell = {
  commentGone: () => void;
  placeGone: () => void;
  placeUnsure: () => void;
};

const createBlockScroll = (
  tell: Tell,
  navigated: ((reveal?: () => void) => void) | undefined,
) => {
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
    if (!isCurrent(target)) {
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
    pending = null;
    unsubscribe();
    switch (target.type) {
      case "block":
        if (showBlock(editor, target)) {
          navigated?.(() => {
            if (editor) {
              showBlock(editor, target);
            }
          });
        }
        if (target.seq !== undefined) {
          useInspectorCommandStore
            .getState()
            .clearPendingBlockScroll(target.seq);
        }
        return;
      case "comment":
        if (showComment(editor, target.commentKey)) {
          navigated?.();
        } else {
          tell.commentGone();
        }
        useInspectorCommandStore.getState().clearPendingDocxComment(target.seq);
        return;
      case "place": {
        const shown = showPlace(editor, target.place);
        if (shown === "unsure") {
          tell.placeUnsure();
        }
        if (shown !== "gone") {
          navigated?.(() => {
            if (editor) {
              showPlace(editor, target.place);
            }
          });
        } else {
          tell.placeGone();
        }
        useInspectorCommandStore.getState().clearPendingDocxPlace(target.seq);
        return;
      }
      default:
        target satisfies never;
        panic("Unhandled scroll target");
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
  const place = useContext(DocxReadingPlaceContext);
  const t = useTranslations();
  const onCommentGone = useLatestCallback(() =>
    notifyUserProblem("expected", t("folio.comments.gone")),
  );
  const onPlaceGone = useLatestCallback(() =>
    notifyUserProblem("expected", t("fileDetail.changeNotInDocument")),
  );
  const onPlaceUnsure = useLatestCallback(() =>
    notifyUserProblem("expected", t("fileDetail.changePlaceUnsure")),
  );
  const [scroll] = useKeyedState(fieldId, () =>
    createBlockScroll(
      {
        commentGone: onCommentGone,
        placeGone: onPlaceGone,
        placeUnsure: onPlaceUnsure,
      },
      place?.navigated,
    ),
  );
  const pending = useInspectorCommandStore((s) => s.pendingBlockScroll);
  const comment = useInspectorCommandStore((s) => s.pendingDocxComment);
  const change = useInspectorCommandStore((s) => s.pendingDocxPlace);

  useExternalSyncEffect(() => {
    if (
      pending?.tabId === fieldId &&
      useInspectorCommandStore.getState().pendingBlockScroll?.seq ===
        pending.seq
    ) {
      scroll.request({ type: "block", ...pending });
    }
  }, [fieldId, pending, scroll]);

  useExternalSyncEffect(() => {
    if (
      comment?.tabId === fieldId &&
      useInspectorCommandStore.getState().pendingDocxComment?.seq ===
        comment.seq
    ) {
      scroll.request({
        type: "comment",
        commentKey: comment.commentKey,
        seq: comment.seq,
      });
    }
  }, [comment, fieldId, scroll]);

  useExternalSyncEffect(() => {
    if (
      change?.tabId === fieldId &&
      useInspectorCommandStore.getState().pendingDocxPlace?.seq === change.seq
    ) {
      scroll.request({ type: "place", place: change.place, seq: change.seq });
    }
  }, [change, fieldId, scroll]);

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

      scroll.request({ type: "block", blockId, text });
    };

    window.addEventListener(FOLIO_SCROLL_EVENT, handler);
    return () => {
      window.removeEventListener(FOLIO_SCROLL_EVENT, handler);
    };
  }, [scroll, fieldId]);

  return scroll;
};
