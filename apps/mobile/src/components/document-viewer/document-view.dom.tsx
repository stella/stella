"use dom";

import { useState } from "react";

import type { DOMProps } from "expo/dom";

import { compileLegalSourceDraftToDocx } from "@stll/docx-authoring/legal-source";
import { useExternalSyncEffect, useLatestCallback } from "@stll/ui/effects";

import { useDomAppearance } from "@/components/dom-theme";
import type { DomAppearance } from "@/components/dom-theme";

import { chunksOf, decodeChunkInto, encodeChunk } from "./chunks";
import { DocxPages } from "./docx-pages";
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
  /** The app holds the Word document's edit lock (see `DocxPages`). */
  editable: boolean;
  /** Changes to ask for the edits now, to finish editing. */
  saveRequest: number;
  /** A tap into the read-only text of a Word document. */
  onEditRequest: () => void;
  /**
   * One slice of a save, base64, sent before `onEditSaved`. Across the
   * bridge the call answers asynchronously, so each slice is awaited.
   */
  writeEdit: (offset: number, base64: string) => Promise<void> | void;
  /**
   * A save is complete: its size, or null when nothing changed. Whether the
   * app stored it comes back; edits it did not store go with the next save.
   */
  onEditSaved: (size: number | null, final: boolean) => Promise<boolean>;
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
 * laid out in pages as in the web app, and a PDF by pdf.js. Both viewers sit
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
  editable,
  saveRequest,
  onEditRequest,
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
    let cancelled = false;
    if (draftSource !== undefined) {
      buildDraft(draftSource, draftTitle ?? "")
        .then((draft) => {
          if (cancelled) {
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
          if (!cancelled) {
            loadFailed(error);
          }
        });
      return () => {
        cancelled = true;
      };
    }
    const target = new Uint8Array(size);
    const chunks = chunksOf(size);
    // One slice after another, so a single bridge message stays small. The
    // whole file, or null once the effect is cancelled.
    const load = async (index: number): Promise<Uint8Array | null> => {
      const chunk = chunks[index];
      if (cancelled) {
        return null;
      }
      if (chunk === undefined) {
        return target;
      }
      const [offset, length] = chunk;
      decodeChunkInto(await read(offset, length), target, offset);
      return await load(index + 1);
    };
    load(0)
      .then((loaded) => {
        if (loaded !== null && !cancelled) {
          setBytes(loaded);
        }
        return undefined;
      })
      .catch((error: unknown) => {
        if (!cancelled) {
          loadFailed(error);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [size, draftSource, draftTitle, read, loadFailed]);

  const ready = () => {
    onReady();
  };
  const failed = (message: string) => {
    onFailed(message);
  };
  // A save goes back to the app as the file came: in slices, then its end.
  const saved = async (
    edited: Uint8Array | null,
    final: boolean,
  ): Promise<boolean> => {
    if (edited !== null) {
      for (const [offset, length] of chunksOf(edited.length)) {
        await writeEdit(
          offset,
          encodeChunk(edited.subarray(offset, offset + length)),
        );
      }
    }
    return await onEditSaved(edited === null ? null : edited.length, final);
  };

  let pages = null;
  if (bytes !== null) {
    pages =
      kind === "pdf" ? (
        <PdfPages
          bytes={bytes}
          clearance={clearance}
          invert={appearance === "dark"}
          onFailed={failed}
          onReady={ready}
          zoom={zoom}
        />
      ) : (
        // folio scrolls within its own box, so the box ends above the bar.
        <div style={{ height: `calc(100vh - ${String(clearance)}px)` }}>
          <DocxPages
            bytes={bytes}
            editable={editable}
            fileName={fileName}
            locale={locale}
            onEditRequest={() => {
              onEditRequest();
            }}
            onFailed={failed}
            onReady={ready}
            onSaved={saved}
            saveRequest={saveRequest}
            zoom={zoom}
          />
        </div>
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
