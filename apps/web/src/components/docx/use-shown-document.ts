import { useRef, useState } from "react";

import {
  useIsMounted,
  useKeyedState,
  useLatestCallback,
  useLayoutSyncEffect,
} from "@stll/ui/effects";

import type {
  DocxDocumentLoad,
  DocxPreviewFile,
} from "./docx-browser-editor.logic";

type UseShownDocumentOptions = {
  retryingRead?: boolean;
  onReadSuccess?: () => void;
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
  retryingRead = false,
  onReadSuccess,
  collaborationSession,
  editorBuffer,
  previewFile,
}: UseShownDocumentOptions) => {
  const sourceKey = `docx-${previewFile?.fileId ?? ""}-${collaborationSession?.roomId ?? "local"}`;
  // A retry can fetch a replacement buffer. Its number belongs to this
  // viewer, while the result below belongs to the exact bytes being parsed.
  const [attempt, retryLoad] = useState(0);
  const [retryingParse, setRetryingParse] = useState(false);
  const isMounted = useIsMounted();
  const editorKey = attempt === 0 ? sourceKey : `${sourceKey}-retry-${attempt}`;
  const [load, setDocumentLoad] = useKeyedState<{
    state: DocxDocumentLoad;
    shapesAllowed?: boolean;
    error?: Error | undefined;
  }>(editorBuffer === undefined ? editorKey : [editorKey, editorBuffer], {
    state: "loading",
  });
  // The committed setter changes with the load. A callback held by a
  // previous editor cannot finish the replacement, even on A → B → A.
  const loaded = useLatestCallback(
    (owner: typeof setDocumentLoad, shapesAllowed: boolean) => {
      if (!isMounted() || owner !== setDocumentLoad) {
        return false;
      }
      owner((current) =>
        current.state === "shown" ? current : { state: "shown", shapesAllowed },
      );
      if (retryingParse) {
        setRetryingParse(false);
      }
      if (retryingRead) {
        onReadSuccess?.();
      }
      return true;
    },
  );
  return {
    reviewUnavailable:
      load.state === "unreadable" ||
      ((retryingParse || retryingRead) && load.state === "loading"),
    retryDocument: () => {
      setRetryingParse(true);
      retryLoad((n) => n + 1);
    },
    documentLoad: load.state,
    editLoad:
      load.shapesAllowed === false ? ("unreadable" as const) : load.state,
    copySource: { buffer: editorBuffer, shapesAllowed: load.shapesAllowed },
    loadError: load.error,
    editorKey,
    shapesAllowed: load.shapesAllowed,
    noteDocumentLoaded: (allowed = true) => loaded(setDocumentLoad, allowed),
    noteEditorError: (error: Error) => {
      setDocumentLoad((current) =>
        current.state === "loading" ? { state: "unreadable", error } : current,
      );
    },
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
