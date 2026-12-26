"use dom";

import { useState } from "react";

import type { DOMProps } from "expo/dom";

import type { NamedPerson } from "@stll/api-contract/document-comment";
import { compileLegalSourceDraftToDocx } from "@stll/docx-authoring/legal-source";
import { useExternalSyncEffect, useLatestCallback } from "@stll/ui/effects";

import { useDomAppearance } from "@/components/dom-theme";
import type { DomAppearance } from "@/components/dom-theme";

import type { ReadAsset } from "./chunks";
import { readViewerFile } from "./chunks";
import type { CommentPeople, CommentPeopleWords } from "./comment-people";
import { DocxPages } from "./docx-pages";
import type { DocumentCommentHost } from "./docx-pages";
import { deliverViewerEdit } from "./edit-transfer";
import type {
  DocumentMode,
  EditReceipt,
  EditSource,
  WriteEdit,
} from "./edit-transfer";
import type { FindRequest, ReportFind } from "./find";
import { PdfPages } from "./pdf-pages";

type DocumentViewProps = {
  kind: "docx" | "pdf";
  /** The document's name, as the screen titles it. */
  fileName: string;
  /** The file's size in bytes, which `readChunk` serves in slices. */
  size: number;
  /** The app's language, for the few words folio shows itself. */
  locale: string;
  /**
   * The app's appearance. folio and the PDF pages read stella's colour
   * tokens and its `dark` class, as on the web.
   */
  appearance: DomAppearance;
  /** The pages' width as a factor of the screen's fit (see ./zoom.ts). */
  zoom: number;
  /** Room under the document's end, in CSS pixels, for the app's bar. */
  clearance: number;
  readChunk: (offset: number, length: number) => Promise<string>;
  /**
   * A draft the model wrote, built here from its source instead of read
   * from a file: the Word document is packed in the page, as the web packs
   * it, since the app's own runtime cannot compress one.
   */
  draftSource?: string | undefined;
  /** The title a draft without one of its own takes. */
  draftTitle?: string | undefined;
  /** Absent where the document is only read, as in a chat. */
  commentWords?: CommentPeopleWords | undefined;
  listCommentPeople?: () => Promise<CommentPeople>;
  onCommentNamed?: (commentId: number, people: NamedPerson[]) => void;
  /** The comment to show first, by its `w14:paraId`. */
  shownComment?: string | undefined;
  /** That comment is on screen, or the document no longer has it. */
  onCommentPlaced?: (found: boolean) => void;
  mode: DocumentMode;
  find: FindRequest;
  onFound: ReportFind;
  readEngine?: ReadAsset;
  /** Changes to ask for the edits now, to finish editing. */
  saveRequest: number;
  onEditDirty: (generation: number) => void;
  /**
   * One slice of a save, base64, sent before `onEditSaved`. Across the
   * bridge the call answers asynchronously, so each slice is awaited.
   */
  writeEdit: WriteEdit;
  onEditSaved: (
    receipt: EditReceipt,
    final: boolean,
    generation: number,
  ) => Promise<boolean>;
  /**
   * The first page is on screen. The app's handlers only set state, so the
   * DOM side does not wait on the bridge's reply.
   */
  onReady: () => void;
  onFailed: (message: string) => void;
  dom?: DOMProps;
};

/**
 * Lets the person pinch to zoom: the page Expo serves a DOM component in
 * turns zooming off, which suits an app screen but not a document.
 */
const allowZoom = () => {
  document
    .querySelector('meta[name="viewport"]')
    ?.setAttribute(
      "content",
      "width=device-width, initial-scale=1, minimum-scale=1, maximum-scale=5",
    );
};

/**
 * A draft's Word document, packed from its source, or why the source does
 * not compile.
 */
const buildDraft = async (
  source: string,
  titleFallback: string,
): Promise<
  | { readonly built: true; readonly bytes: Uint8Array }
  | { readonly built: false; readonly reason: string }
> => {
  const compiled = await compileLegalSourceDraftToDocx(source, {
    titleFallback,
  });
  return compiled.status === "ok"
    ? { built: true, bytes: new Uint8Array(compiled.buffer) }
    : {
        built: false,
        reason: compiled.errors.map(({ message }) => message).join(" "),
      };
};

/**
 * The canvas around the pages, as folio draws its own: the muted tint over
 * the background, so a white page stands apart in light and a dark one in
 * dark.
 */
const CANVAS = "linear-gradient(var(--muted), var(--muted)) var(--background)";

/**
 * One document, drawn by the web's own renderers: a Word document by folio,
 * laid out in pages as in the web app, and a PDF by Darkline. Both viewers sit
 * behind this one DOM entry so the app ships one web bundle for them.
 */
const DocumentView = ({
  kind,
  fileName,
  size,
  locale,
  appearance,
  zoom,
  clearance,
  readChunk,
  draftSource,
  draftTitle,
  commentWords,
  listCommentPeople,
  onCommentNamed,
  shownComment,
  onCommentPlaced,
  mode,
  find,
  onFound,
  readEngine,
  saveRequest,
  onEditDirty,
  writeEdit,
  onEditSaved,
  onReady,
  onFailed,
}: DocumentViewProps) => {
  const [bytes, setBytes] = useState<Uint8Array | null>(null);

  const read = useLatestCallback(
    async (offset: number, length: number) => await readChunk(offset, length),
  );
  const loadFailed = useLatestCallback((error: unknown) => {
    onFailed(String(error));
  });

  useDomAppearance(appearance);

  useExternalSyncEffect(() => {
    allowZoom();
    const controller = new AbortController();
    if (draftSource !== undefined) {
      buildDraft(draftSource, draftTitle ?? "")
        .then((draft) => {
          if (controller.signal.aborted) {
            return undefined;
          }
          if (draft.built) {
            setBytes(draft.bytes);
          } else {
            loadFailed(draft.reason);
          }
          return undefined;
        })
        .catch((error: unknown) => {
          if (!controller.signal.aborted) {
            loadFailed(error);
          }
        });
      return () => {
        controller.abort();
      };
    }
    readViewerFile(size, read, controller.signal)
      .then((loaded) => {
        if (!controller.signal.aborted) {
          setBytes(loaded);
        }
        return undefined;
      })
      .catch((error: unknown) => {
        if (!controller.signal.aborted) {
          loadFailed(error);
        }
      });
    return () => {
      controller.abort();
    };
  }, [size, draftSource, draftTitle, read, loadFailed]);

  const ready = () => {
    onReady();
  };
  const failed = (message: string) => {
    onFailed(message);
  };
  // A save goes back to the app as the file came: in slices, then its end.
  const saved = async (edit: EditSource, final: boolean, generation: number) =>
    await deliverViewerEdit(
      edit,
      writeEdit,
      async (receipt) => await onEditSaved(receipt, final, generation),
    );

  const comments: DocumentCommentHost | null =
    commentWords && listCommentPeople && onCommentNamed && onCommentPlaced
      ? {
          words: commentWords,
          listPeople: async () => await listCommentPeople(),
          onNamed: (commentId, people) => {
            onCommentNamed(commentId, people);
          },
          shown: shownComment ?? null,
          onPlaced: (found) => {
            onCommentPlaced(found);
          },
        }
      : null;
  let pages = null;
  if (bytes !== null) {
    pages =
      kind === "pdf" ? (
        <PdfPages
          locale={locale}
          find={find}
          onFound={onFound}
          readEngine={readEngine}
          bytes={bytes}
          clearance={clearance}
          invert={appearance === "dark"}
          onFailed={failed}
          onReady={ready}
          zoom={zoom}
        />
      ) : (
        <DocxPages
          find={find}
          onFound={onFound}
          bytes={bytes}
          clearance={clearance}
          comments={comments}
          mode={mode}
          fileName={fileName}
          locale={locale}
          onEditDirty={onEditDirty}
          onFailed={failed}
          onReady={ready}
          onSaved={saved}
          saveRequest={saveRequest}
          zoom={zoom}
        />
      );
  }

  return (
    <div
      style={{
        background: CANVAS,
        height: "100vh",
        overflow: "hidden",
        width: "100vw",
      }}
    >
      {pages}
    </div>
  );
};

export default DocumentView;
