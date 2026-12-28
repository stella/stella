import { useRef, useState } from "react";

import {
  useKeyedState,
  useLatestCallback,
  useLayoutSyncEffect,
} from "@stll/ui/effects";

import type {
  DocxDocumentLoad,
  DocxPreviewFile,
} from "./docx-browser-editor.logic";

type UseShownDocumentOptions = {
  /** The room the document is shared in, if it is. */
  collaborationSession: { roomId: string } | null;
  /** The document the editor is given. */
  editorBuffer: ArrayBuffer | undefined;
  previewFile: Pick<DocxPreviewFile, "fileId"> | null;
};

/**
 * Whether the editor shows the document it was given last. While it loads
 * one, the document from before stays on screen. A document given a second
 * time loads again, so each time it is given starts over.
 */
export const useShownDocument = ({
  collaborationSession,
  editorBuffer,
  previewFile,
}: UseShownDocumentOptions) => {
  const editorKey = `docx-${previewFile?.fileId ?? ""}-${collaborationSession?.roomId ?? "local"}`;
  const [documentLoad, setDocumentLoad] = useKeyedState<DocxDocumentLoad>(
    editorBuffer === undefined ? editorKey : [editorKey, editorBuffer],
    "loading",
  );
  return {
    documentLoad,
    /** Names the editor on screen: another one loads its document anew. */
    editorKey,
    /**
     * The editor loaded a document. The callback changes over with the effect
     * that starts the editor's next load, and a setter of an earlier document
     * does nothing, so a late report never stands for a later load.
     */
    noteDocumentLoaded: useLatestCallback(() => {
      setDocumentLoad("shown");
    }),
    /**
     * The editor reported an error, which has one channel for all of them:
     * before the document is on screen, it is that the document did not load.
     */
    noteEditorError: useLatestCallback(() => {
      setDocumentLoad((load) => (load === "loading" ? "unreadable" : load));
    }),
  };
};

/**
 * A replacement keeps the outgoing document scrollable while it parses.
 * Capture its last position when the editor accepts the new document.
 * Feeding later scroll events back as an opening position can interrupt
 * the first animation to a citation.
 */
export const useOpeningScrollTop = (
  savedScrollTop: number | undefined,
  onScrollTopChange?: (top: number) => void,
) => {
  // The host can move this same mounted editor into full view, where the
  // inspector no longer owns either the opening position or scroll reports.
  const bound = onScrollTopChange !== undefined;
  // Moving the live editor between panes is not a new document load.
  const [initialScrollTop, setInitialScrollTop] = useState(savedScrollTop);
  const lastScroll = useRef<number | null>(null);
  useLayoutSyncEffect(() => {
    if (!bound) {
      lastScroll.current = null;
    }
  }, [bound]);
  const noteScroll = (top: number) => {
    lastScroll.current = top;
    onScrollTopChange?.(top);
  };
  const noteDocumentLoaded = () => {
    setInitialScrollTop(lastScroll.current ?? savedScrollTop);
    lastScroll.current = null;
  };
  return {
    initialScrollTop,
    noteDocumentLoaded,
    onScrollTopChange: onScrollTopChange === undefined ? undefined : noteScroll,
  };
};
