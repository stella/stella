import { useState, useSyncExternalStore } from "react";
import type { RefObject } from "react";

import { useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "use-intl";

import type {
  ReaderAnnotationColor,
  ReaderAnnotationStyle,
} from "@stll/api-contract/legal-reader-annotations";
import { inlineCitationText } from "@stll/citations/quoted-copy";
import { Button } from "@stll/ui/button";
import { useLatestCallback, useMountEffect } from "@stll/ui/effects";
import { AddCommentIcon } from "@stll/ui/icons";

import { composerText } from "@/components/chat-editor-source";
import { useSelectionCopyControl } from "@/components/copy-control";
import { usePassagePrompts } from "@/components/document-passage-chat";
import { useInspectorCommandStore } from "@/components/inspector/inspector-command-store";
import { FILE_CHAT_DRAFT_DELIVERY } from "@/components/inspector/inspector-store-types";
import type { FileChatHandoff } from "@/components/inspector/inspector-store-types";
import {
  pdfPageLocator,
  pdfPassageCitation,
  pdfPassageCopyText,
  pdfSelectionPassage,
} from "@/components/pdf/pdf-selection.logic";
import type {
  PdfCitedDocument,
  PdfSelectionPassage,
} from "@/components/pdf/pdf-selection.logic";
import { SelectionToolbar } from "@/components/selection-toolbar";
import {
  SelectionAIActions,
  SelectionCopyMenu,
} from "@/components/selection-toolbar-actions";
import {
  MarkColorSwatches,
  MarkStyleButtons,
} from "@/components/selection-toolbar-marks";
import { selectionToolbarAnchor } from "@/components/selection-toolbar.logic";
import { useSelectionToolbarSurfaces } from "@/components/use-selection-toolbar-surfaces";
import { useMessageLocale } from "@/i18n/message-locale";
import { detached } from "@/lib/detached";
import { withPublishedPdf } from "@/lib/pdf/page-editor/publish-pending-pdf";

/**
 * Whether the viewer floats the document's chat composer, the only place a
 * passage handed to the AI can land. Without it the bar offers no AI action
 * rather than one that leads nowhere.
 */
export const PDF_SELECTION_CHAT = {
  fileChat: "file-chat",
  none: "none",
} as const;
type PdfSelectionChat =
  (typeof PDF_SELECTION_CHAT)[keyof typeof PDF_SELECTION_CHAT];

type PdfSelectionDocument = PdfCitedDocument & {
  /** The file field whose chat the passage is handed to. */
  fileFieldId: string;
};

/** What the bar does with a highlight or comment on the selected words. */
export type PdfSelectionMarking = {
  onComment: ((passage: PdfSelectionPassage) => void) | undefined;
  onHighlight: (
    passage: PdfSelectionPassage,
    look: { color: ReaderAnnotationColor; style: ReaderAnnotationStyle },
  ) => void;
};

type PdfSelectionToolbarProps = {
  chat: PdfSelectionChat;
  citedDocument: PdfSelectionDocument;
  /** Marks the selection; absent where the document has no mark store,
   *  so the bar offers no highlight that would not survive a reload. */
  marking?: PdfSelectionMarking | undefined;
  /** Receives the bar's node, so the host can tell a press on it apart. */
  onAttach?: ((node: HTMLDivElement | null) => void) | undefined;
  /** The viewer's page number for a text layer's page id. */
  pageNumberOf: (pageId: string) => number | null;
  /** The element holding the PDF's pages: only words inside it get the bar. */
  rootRef: RefObject<HTMLElement | null>;
};

type Selected = {
  bounds: DOMRect;
  passage: PdfSelectionPassage;
  rect: DOMRect;
};

// The container's document, read from the container itself once it has
// mounted: `null` on the server and in the first render, then the document
// (the store's mount check re-reads it after the commit that attaches it).
// It never changes for a mounted container, so there is nothing to subscribe to.
const noDocumentChanges = () => () => undefined;
const noDocument = () => null;

/**
 * What a reader can do with words selected in a matter PDF: copy them with
 * the document's citation, hand them to the document's chat, or highlight
 * and comment on them with the case-law reader's colours and styles.
 *
 * Every DOM access goes through the viewer's own container, so the module
 * carries no browser global and renders nothing on the server.
 */
export const PdfSelectionToolbar = ({
  chat,
  citedDocument,
  marking,
  onAttach,
  pageNumberOf,
  rootRef,
}: PdfSelectionToolbarProps) => {
  const t = useTranslations();
  const queryClient = useQueryClient();
  const locale = useMessageLocale();
  const passagePrompts = usePassagePrompts();
  // The viewer's document, learned once mounted.
  const doc = useSyncExternalStore(
    noDocumentChanges,
    () => rootRef.current?.ownerDocument ?? null,
    noDocument,
  );
  const surfaces = useSelectionToolbarSurfaces(doc);
  const { barRef } = surfaces;
  const ownsEvent = useLatestCallback(surfaces.owns);
  const isDismissedBy = useLatestCallback(surfaces.isDismissedBy);
  const attachBar = (node: HTMLDivElement | null) => {
    surfaces.attachBar(node);
    onAttach?.(node);
  };
  const [selected, setSelected] = useState<Selected | null>(null);
  const [copyOpen, setCopyOpen] = useState(false);
  const [style, setStyle] = useState<ReaderAnnotationStyle>("highlight");
  // The bar copies the words selected in the PDF while it is showing.
  const selectionCopy = useSelectionCopyControl({
    ownsSelection: (selection, root) =>
      barRef.current !== null &&
      root.contains(selection.anchorNode) &&
      root.contains(selection.focusNode),
    rootRef,
  });
  // The listeners below are installed once; the page list changes under them
  // as the document loads, so they read the latest one.
  const passageOf = useLatestCallback((range: Range, root: HTMLElement) =>
    pdfSelectionPassage({ pageNumberOf, range, root }),
  );

  useMountEffect(() => {
    const root = rootRef.current;
    if (root === null) {
      return undefined;
    }
    const ownerDoc = root.ownerDocument;
    let frame = 0;
    let dragActive = false;
    // The bar appears once a pointer drag ends: painted mid-drag, it would sit
    // under the pointer and the drag would select across it.
    const readSelection = () => {
      cancelAnimationFrame(frame);
      if (dragActive) {
        setSelected(null);
        return;
      }
      frame = requestAnimationFrame(() => {
        const selection = ownerDoc.getSelection();
        if (
          dragActive ||
          selection === null ||
          selection.isCollapsed ||
          selection.rangeCount === 0 ||
          !root.contains(selection.anchorNode)
        ) {
          setSelected(null);
          return;
        }
        const range = selection.getRangeAt(0);
        const passage = passageOf(range, root);
        const geometry =
          passage === null ? null : selectionToolbarAnchor({ range, root });
        if (passage === null || geometry === null) {
          setSelected(null);
          return;
        }
        // A fresh selection must not inherit the previous one's open menu.
        setCopyOpen(false);
        setSelected({ bounds: geometry.bounds, passage, rect: geometry.rect });
      });
    };
    const selectionInside = (): boolean => {
      const selection = ownerDoc.getSelection();
      return (
        selection !== null &&
        !selection.isCollapsed &&
        root.contains(selection.anchorNode) &&
        root.contains(selection.focusNode)
      );
    };
    const onSelectionChange = () => readSelection();
    const onPointerDown = (event: PointerEvent) => {
      if (ownsEvent(event)) {
        return;
      }
      const pressed = event.target;
      dragActive =
        event.button === 0 && pressed instanceof Node && root.contains(pressed);
    };
    const onPointerCancel = () => {
      dragActive = false;
    };
    const onPointerEnd = (event: PointerEvent) => {
      dragActive = false;
      if (!ownsEvent(event)) {
        readSelection();
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (isDismissedBy(event, root) && selectionInside()) {
        ownerDoc.getSelection()?.removeAllRanges();
      }
    };
    const onViewportChange = () => readSelection();
    const onScroll = (event: Event) => {
      // A menu's own scroll (a copy preview) moves none of the words.
      if (!ownsEvent(event)) {
        readSelection();
      }
    };
    ownerDoc.addEventListener("selectionchange", onSelectionChange);
    ownerDoc.addEventListener("keydown", onKeyDown);
    ownerDoc.addEventListener("pointerdown", onPointerDown);
    ownerDoc.addEventListener("pointercancel", onPointerCancel);
    ownerDoc.addEventListener("pointerup", onPointerEnd);
    ownerDoc.addEventListener("scroll", onScroll, true);
    ownerDoc.defaultView?.addEventListener("resize", onViewportChange);
    const observer = new ResizeObserver(onViewportChange);
    observer.observe(root);
    return () => {
      observer.disconnect();
      cancelAnimationFrame(frame);
      ownerDoc.removeEventListener("selectionchange", onSelectionChange);
      ownerDoc.removeEventListener("keydown", onKeyDown);
      ownerDoc.removeEventListener("pointerdown", onPointerDown);
      ownerDoc.removeEventListener("pointercancel", onPointerCancel);
      ownerDoc.removeEventListener("pointerup", onPointerEnd);
      ownerDoc.removeEventListener("scroll", onScroll, true);
      ownerDoc.defaultView?.removeEventListener("resize", onViewportChange);
    };
  });

  if (selected === null) {
    return null;
  }

  const { passage } = selected;
  const locator = pdfPageLocator(passage.pages, {
    page: (page) => t("workspaces.pdf.selection.pageLocator", { page }),
    pageRange: (start, end) =>
      t("workspaces.pdf.selection.pageRangeLocator", { end, start }),
  });
  const citation = pdfPassageCitation({ document: citedDocument, locator });
  const cited = {
    citation: inlineCitationText(citation),
    quote: passage.quote,
  };
  const clearSelection = () => {
    doc?.getSelection()?.removeAllRanges();
    setSelected(null);
  };
  // The document's chat already carries the document, so the draft only has
  // to say which words are at issue and where they sit.
  const prepareHandoff = async (handoff: FileChatHandoff) =>
    await withPublishedPdf(
      queryClient,
      { fieldId: citedDocument.fileFieldId },
      (saved) => {
        useInspectorCommandStore.getState().requestFileChatDraft({
          fileFieldId: saved?.fieldId ?? citedDocument.fileFieldId,
          handoff,
        });
        clearSelection();
      },
    );
  const handToChat = (handoff: FileChatHandoff) =>
    detached(prepareHandoff(handoff), "pdf.selection-chat");

  return (
    <SelectionToolbar
      anchorRect={selected.rect}
      boundaryRect={selected.bounds}
      doc={doc}
      onAttach={attachBar}
    >
      <div className="flex flex-wrap items-center gap-1">
        <SelectionCopyMenu
          barRef={barRef}
          copy={selectionCopy}
          doc={doc}
          onOpenChange={setCopyOpen}
          open={copyOpen}
          quote={passage.quote}
          surfaceRef={rootRef}
          textFor={(mode, quote) =>
            pdfPassageCopyText({ citation, language: locale, mode, quote })
          }
        />
        {chat === PDF_SELECTION_CHAT.fileChat && (
          <SelectionAIActions
            askCapability="cloudChat"
            explainCapability="cloudChat"
            onAsk={() => {
              // The passage joins the composer as a chip named by its page;
              // the chip's text names where it sits for the model.
              handToChat({
                type: "passage",
                quote: {
                  label: locator,
                  source: "paste",
                  text: passagePrompts.ask(cited).trim(),
                },
              });
            }}
            onExplain={() => {
              handToChat({
                type: "prose",
                delivery: FILE_CHAT_DRAFT_DELIVERY.send,
                markdown: composerText(passagePrompts.explain(cited)),
              });
            }}
          />
        )}
        {marking === undefined ? null : (
          <>
            <span className="bg-border mx-1 h-4 w-px" />
            <MarkStyleButtons current={style} onPick={setStyle} />
            <div className="flex items-center gap-1.5 px-1">
              <MarkColorSwatches
                onPick={(color) => {
                  marking.onHighlight(passage, { color, style });
                  clearSelection();
                }}
              />
            </div>
            {marking.onComment !== undefined && (
              <>
                {" "}
                <span className="bg-border mx-1 h-4 w-px" />
                <Button
                  onClick={() => {
                    marking.onComment?.(passage);
                    clearSelection();
                  }}
                  size="sm"
                  variant="ghost"
                >
                  <AddCommentIcon className="size-3.5" />
                  {t("folio.comment")}
                </Button>
              </>
            )}
          </>
        )}
      </div>
    </SelectionToolbar>
  );
};
