import { useKeyedState, useLatestCallback } from "@stll/ui/effects";

import type { DocxEditorProps } from "./app-docx-editor";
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
 * Capture the saved position for this mount and buffer. The first scroll
 * can be a citation animation. Feeding one frame back to the editor as its
 * opening position interrupts the animation before it reaches the passage.
 */
export const useOpeningScrollTop = (
  buffer: DocxEditorProps["documentBuffer"],
  savedScrollTop: number | undefined,
) => {
  const [initialScrollTop] = useKeyedState(
    buffer ? ["document", buffer] : null,
    savedScrollTop,
  );
  return initialScrollTop;
};
