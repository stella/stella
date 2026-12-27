import { useKeyedState, useLatestCallback } from "@stll/ui/effects";

import { useInspectorCommandStore } from "@/components/inspector/inspector-command-store";

import type {
  DocxDocumentLoad,
  DocxPreviewFile,
} from "./docx-browser-editor.logic";

type UseShownDocumentOptions = {
  /** The room the document is shared in, if it is. */
  collaborationSession: { roomId: string } | null;
  fieldId: string;
  savedScrollTop?: number | undefined;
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
  fieldId,
  savedScrollTop,
}: UseShownDocumentOptions) => {
  const hasScrollTarget = useInspectorCommandStore(
    (s) =>
      s.pendingBlockScroll?.tabId === fieldId ||
      s.pendingDocxComment?.tabId === fieldId,
  );
  const editorKey = `docx-${previewFile?.fileId ?? ""}-${collaborationSession?.roomId ?? "local"}`;
  const loadKey =
    editorBuffer === undefined
      ? editorKey
      : ([editorKey, editorBuffer] as const);
  // A first scroll can be the animation to a citation. Feeding one of its
  // frames back as the opening position interrupts it halfway through.
  const [initialScrollTop, setInitialScrollTop] = useKeyedState(
    loadKey,
    hasScrollTarget ? undefined : savedScrollTop,
  );
  // A passage can be requested while the file is opening. Once requested,
  // clearing the command must not bring the saved position back.
  if (hasScrollTarget && initialScrollTop !== undefined) {
    setInitialScrollTop(undefined);
  }
  const [documentLoad, setDocumentLoad] = useKeyedState<DocxDocumentLoad>(
    loadKey,
    "loading",
  );
  return {
    documentLoad,
    initialScrollTop,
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
