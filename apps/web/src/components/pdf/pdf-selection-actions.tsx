import { useRef, useState } from "react";
import type { ReactNode } from "react";

import { useQuery } from "@tanstack/react-query";
import { panic } from "better-result";
import { useTranslations } from "use-intl";

import { parseDecimalToken } from "@stll/agent-input/numeric-token";
import { Button } from "@stll/ui/button";
import { useLatestCallback, useMountEffect } from "@stll/ui/effects";
import { AddCommentIcon } from "@stll/ui/icons";
import { stellaToast } from "@stll/ui/toast";

import { FileViewerWithAI } from "@/components/ai-suggestions/file-viewer-with-ai";
import { FILE_CHAT_OVERLAY_ACTIVATION } from "@/components/ai-suggestions/file-viewer-with-ai-config";
import { PdfSignPlacementBar } from "@/components/inspector/pdf-sign-placement-viewer";
import { isPageEscape } from "@/components/page-escape";
import { SELECTION_REFUSAL } from "@/components/pdf/annotations/document-mark-anchor.logic";
import type { SelectionRefusal } from "@/components/pdf/annotations/document-mark-anchor.logic";
import {
  DocumentCommentPreview,
  DocumentMarkBar,
} from "@/components/pdf/annotations/document-mark-bar";
import { DOCUMENT_MARK_BOX_ATTRIBUTE } from "@/components/pdf/annotations/document-mark-boxes";
import { DocumentMarksContext } from "@/components/pdf/annotations/document-marks-layer";
import { DocumentMarksPanel } from "@/components/pdf/annotations/document-marks-panel";
import type { PendingComment } from "@/components/pdf/annotations/document-marks-panel";
import { useDocumentMarks } from "@/components/pdf/annotations/use-document-marks";
import type {
  DocumentMark,
  DocumentMarks,
} from "@/components/pdf/annotations/use-document-marks";
import { HiddenTextSurface } from "@/components/pdf/hidden-text/hidden-text-surface";
import {
  PDF_SELECTION_CHAT,
  PdfSelectionToolbar,
} from "@/components/pdf/pdf-selection-toolbar";
import type { PdfSelectionMarking } from "@/components/pdf/pdf-selection-toolbar";
import { useFormatter } from "@/i18n/formatting-context";
import { detached } from "@/lib/detached";
import { useMatterNumberingEnabled } from "@/lib/organization/use-matter-numbering";
import { usePDFStore } from "@/lib/pdf/pdf-context";
import { queryView } from "@/lib/query-view.logic";
import { workspaceOptions } from "@/lib/workspaces/queries";

type PdfSelectionActionsProps = {
  children: ReactNode;
  /** The document the file belongs to; empty where none is known, and the
   *  viewer then offers no marks. */
  entityId: string;
  /** The displayed PDF, whose page texts the marks are placed on. */
  file: { buffer: ArrayBuffer; fileId: string };
  fileFieldId: string;
  fileName: string;
  /** The viewer's controls float over its top inline-end corner. */
  underOverlayBar: boolean;
  workspaceId: string;
};

const refusalKey = (reason: SelectionRefusal) => {
  switch (reason) {
    case SELECTION_REFUSAL.noText: {
      return "workspaces.pdf.annotations.refusedNoText" as const;
    }
    case SELECTION_REFUSAL.notFound: {
      return "workspaces.pdf.annotations.refusedNotFound" as const;
    }
    case SELECTION_REFUSAL.tooLong: {
      return "workspaces.pdf.annotations.refusedTooLong" as const;
    }
    default: {
      reason satisfies never;
      return panic(`Unhandled selection refusal: ${String(reason)}`);
    }
  }
};

const PAGE_WRAPPER_SELECTOR = "[data-page-id]";
const MARK_LAYER_SELECTOR = "[data-document-mark-layer]";

const parsePx = (value: string): number | null => {
  if (!value.endsWith("px")) {
    return null;
  }
  return parseDecimalToken(value.slice(0, -2)).unwrapOr(null);
};

const hitTestLayerBoxes = (
  layer: HTMLElement,
  x: number,
  y: number,
): string | null => {
  const layerRect = layer.getBoundingClientRect();
  const localX = x - layerRect.left;
  const localY = y - layerRect.top;
  let best: { area: number; id: string } | null = null;
  for (const child of layer.children) {
    if (!(child instanceof HTMLElement)) {
      continue;
    }
    const id = child.getAttribute(DOCUMENT_MARK_BOX_ATTRIBUTE);
    if (id === null) {
      continue;
    }
    const left = parsePx(child.style.left);
    const top = parsePx(child.style.top);
    const width = parsePx(child.style.width);
    const height = parsePx(child.style.height);
    if (left !== null && top !== null && width !== null && height !== null) {
      if (
        localX < left ||
        localX > left + width ||
        localY < top ||
        localY > top + height
      ) {
        continue;
      }
      const area = width * height;
      if (best === null || area < best.area) {
        best = { area, id };
      }
      continue;
    }
    const rect = child.getBoundingClientRect();
    if (x < rect.left || x > rect.right || y < rect.top || y > rect.bottom) {
      continue;
    }
    const area = rect.width * rect.height;
    if (best === null || area < best.area) {
      best = { area, id };
    }
  }
  return best?.id ?? null;
};

type FindDocumentMarkAtPointOptions = {
  root: HTMLElement;
  target: EventTarget | null;
  x: number;
  y: number;
};

/**
 * The smallest drawn mark under a point, which the reader most likely meant.
 * Scopes hit testing to the hovered page's mark layer and reads inline pixel
 * box styles relative to that single layer rect, avoiding O(pages × marks)
 * `getBoundingClientRect()` forced layout scans per pointer frame.
 */
export const findDocumentMarkAtPoint = ({
  root,
  target,
  x,
  y,
}: FindDocumentMarkAtPointOptions): string | null => {
  const page =
    target instanceof Element ? target.closest(PAGE_WRAPPER_SELECTOR) : null;
  if (page !== null && root.contains(page)) {
    const layer = page.querySelector<HTMLElement>(MARK_LAYER_SELECTOR);
    return layer === null ? null : hitTestLayerBoxes(layer, x, y);
  }
  if (root.querySelector(PAGE_WRAPPER_SELECTOR) !== null) {
    return null;
  }
  let best: { area: number; id: string } | null = null;
  for (const box of root.querySelectorAll<HTMLElement>(
    `[${DOCUMENT_MARK_BOX_ATTRIBUTE}]`,
  )) {
    const id = box.getAttribute(DOCUMENT_MARK_BOX_ATTRIBUTE);
    const rect = box.getBoundingClientRect();
    if (
      id === null ||
      x < rect.left ||
      x > rect.right ||
      y < rect.top ||
      y > rect.bottom
    ) {
      continue;
    }
    const area = rect.width * rect.height;
    if (best === null || area < best.area) {
      best = { area, id };
    }
  }
  return best?.id ?? null;
};

/**
 * Wraps a matter PDF viewer so selected words get the selection bar, and the
 * document's highlights and comments are drawn on its pages and listed
 * beside them. The citation names the matter's reference only where the
 * organization shows matter numbers, and numbers pages as the viewer's page
 * indicator does.
 */
export const PdfSelectionActions = ({
  children,
  entityId,
  file,
  fileFieldId,
  fileName,
  underOverlayBar,
  workspaceId,
}: PdfSelectionActionsProps) => {
  const t = useTranslations();
  const format = useFormatter();
  const rootRef = useRef<HTMLDivElement | null>(null);
  const barRef = useRef<HTMLDivElement | null>(null);
  const markBarRef = useRef<HTMLDivElement | null>(null);
  const showMatterNumber = useMatterNumberingEnabled();
  const workspaceView = queryView(useQuery(workspaceOptions(workspaceId)));
  const reference =
    showMatterNumber && workspaceView.type === "items"
      ? workspaceView.items.reference
      : null;
  const noticeChat = usePDFStore(
    (state) => state.noticeChatFieldId === fileFieldId,
  );
  const pdfDocument = usePDFStore((state) => state.document);
  const setScrollTo = usePDFStore((state) => state.setScrollTo);
  const pageSource = pdfDocument?.pageSource;
  const pageNumberOf = (pageId: string): number | null =>
    pdfDocument?.getPageNumberForId(pageId) ?? null;

  const marks = useDocumentMarks({
    entityId,
    fieldId: fileFieldId,
    file,
    pageSource,
    workspaceId,
  });
  const [activeId, setActiveId] = useState<string | null>(null);
  const [hoveredId, setHoveredId] = useState<string | null>(null);
  const [panelOpen, setPanelOpen] = useState(false);
  const [composing, setComposing] = useState<PendingComment | null>(null);
  const marksByPage = Map.groupBy(
    marks.marks.filter((mark) => mark.placement.type === "placed"),
    (mark) => mark.pageNumber,
  );
  const marksById = new Map<string, DocumentMark>(
    marks.marks.map((mark) => [mark.id, mark]),
  );
  const activeMark =
    activeId === null ? null : (marksById.get(activeId) ?? null);
  const hoveredMark =
    hoveredId === null ? null : (marksById.get(hoveredId) ?? null);

  const markTo = useLatestCallback(
    async (
      layers: Parameters<DocumentMarks["locate"]>[0],
    ): Promise<Awaited<ReturnType<DocumentMarks["locate"]>> | null> => {
      const located = await marks.locate(layers);
      if (located.type === "refused") {
        stellaToast.warning(t(refusalKey(located.reason)));
        return null;
      }
      return located;
    },
  );

  const marking: PdfSelectionMarking | undefined = marks.available
    ? {
        onHighlight: (passage, { color, style }) => {
          detached(
            (async () => {
              const located = await markTo(passage.layers);
              if (located?.type === "located") {
                await marks.create({
                  color,
                  kind: "highlight",
                  spans: located.spans,
                  style,
                  visibility: "private",
                });
              }
            })(),
            "document-annotations.highlight",
          );
        },
        onComment:
          composing === null
            ? (passage) => {
                detached(
                  (async () => {
                    const located = await markTo(passage.layers);
                    if (located?.type === "located") {
                      setComposing(
                        (current) =>
                          current ?? {
                            quote: passage.quote,
                            spans: located.spans,
                          },
                      );
                      setPanelOpen(true);
                    }
                  })(),
                  "document-annotations.compose",
                );
              }
            : undefined,
      }
    : undefined;

  const showOnPage = (mark: DocumentMark) => {
    setActiveId(mark.id);
    if (
      pdfDocument &&
      mark.pageNumber >= 1 &&
      mark.pageNumber <= pdfDocument.pageCount
    ) {
      setScrollTo({
        pageId: pdfDocument.getPageIdForNumber(mark.pageNumber),
        target:
          mark.placement.type === "placed"
            ? { kind: "documentMark", boxes: mark.placement.boxes }
            : undefined,
      });
    }
  };

  // Marks are drawn under the text layer and take no press, so a press is
  // hit tested against their boxes: the text keeps every selection, and a
  // plain press on a mark picks it.
  const isOnChrome = useLatestCallback(
    (node: Node) =>
      barRef.current?.contains(node) === true ||
      markBarRef.current?.contains(node) === true,
  );
  useMountEffect(() => {
    const root = rootRef.current;
    if (root === null) {
      return undefined;
    }
    const ownerDoc = root.ownerDocument;
    let frame = 0;
    const onPointerUp = (event: PointerEvent) => {
      if (event.target instanceof Node && isOnChrome(event.target)) {
        return;
      }
      const selection = ownerDoc.getSelection();
      if (
        event.button !== 0 ||
        (selection !== null && !selection.isCollapsed) ||
        !(event.target instanceof Node) ||
        !root.contains(event.target)
      ) {
        return;
      }
      setActiveId(
        findDocumentMarkAtPoint({
          root,
          target: event.target,
          x: event.clientX,
          y: event.clientY,
        }),
      );
    };
    const onPointerMove = (event: PointerEvent) => {
      cancelAnimationFrame(frame);
      const { target, clientX: x, clientY: y } = event;
      frame = requestAnimationFrame(() => {
        const hovered = findDocumentMarkAtPoint({ root, target, x, y });
        setHoveredId((current) => (current === hovered ? current : hovered));
      });
    };
    const onPointerLeave = () => {
      cancelAnimationFrame(frame);
      setHoveredId(null);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (isPageEscape(event, root)) {
        setActiveId(null);
      }
    };
    root.addEventListener("pointerup", onPointerUp);
    root.addEventListener("pointermove", onPointerMove);
    root.addEventListener("pointerleave", onPointerLeave);
    ownerDoc.addEventListener("keydown", onKeyDown);
    return () => {
      cancelAnimationFrame(frame);
      root.removeEventListener("pointerup", onPointerUp);
      root.removeEventListener("pointermove", onPointerMove);
      root.removeEventListener("pointerleave", onPointerLeave);
      ownerDoc.removeEventListener("keydown", onKeyDown);
    };
  });

  const commentCount = new Set(
    marks.marks
      .filter((mark) => mark.kind === "comment")
      .map((mark) => mark.groupId ?? mark.id),
  ).size;

  return (
    <DocumentMarksContext
      value={{
        active: activeMark,
        hovered: hoveredMark,
        marksByPage,
        pageNumberOf,
      }}
    >
      <div className="flex h-full w-full min-w-0">
        <FileViewerWithAI
          overlayActivation={
            pdfDocument || noticeChat
              ? FILE_CHAT_OVERLAY_ACTIVATION.active
              : FILE_CHAT_OVERLAY_ACTIVATION.deferred
          }
          activeFile={
            entityId ? { entityId, fileFieldId, fileName } : undefined
          }
          className="min-w-0 flex-1"
          workspaceId={workspaceId}
        >
          <PdfSignPlacementBar fieldId={fileFieldId} key={fileFieldId} />
          <HiddenTextSurface
            entityId={entityId}
            fileFieldId={fileFieldId}
            underOverlayBar={underOverlayBar}
            workspaceId={workspaceId}
          >
            <div className="relative min-h-0 min-w-0 flex-1" ref={rootRef}>
              {children}
              {marks.available && !panelOpen ? (
                <div className="absolute end-3 top-2 z-10">
                  <Button
                    aria-expanded={false}
                    onClick={() => setPanelOpen(true)}
                    size="sm"
                    variant="outline"
                  >
                    <AddCommentIcon className="size-3.5" />
                    {t("folio.comments.visibility")}
                    {commentCount === 0 ? null : (
                      <span className="text-muted-foreground tabular-nums">
                        {format.number(commentCount)}
                      </span>
                    )}
                  </Button>
                </div>
              ) : null}
            </div>
          </HiddenTextSurface>
        </FileViewerWithAI>
        {marks.available && panelOpen ? (
          <DocumentMarksPanel
            activeId={activeId}
            composing={composing}
            marks={marks}
            onActivate={showOnPage}
            onClose={() => {
              setPanelOpen(false);
              setComposing(null);
            }}
            onComposed={() =>
              setComposing((current) =>
                current === composing ? null : current,
              )
            }
          />
        ) : null}
      </div>
      <PdfSelectionToolbar
        chat={entityId ? PDF_SELECTION_CHAT.fileChat : PDF_SELECTION_CHAT.none}
        citedDocument={{ fileFieldId, name: fileName, reference }}
        marking={marking}
        onAttach={(node) => {
          barRef.current = node;
        }}
        pageNumberOf={pageNumberOf}
        rootRef={rootRef}
      />
      {activeMark === null && hoveredMark?.body ? (
        <DocumentCommentPreview mark={hoveredMark} rootRef={rootRef} />
      ) : null}
      {activeMark === null ? null : (
        <DocumentMarkBar
          key={activeMark.id}
          mark={activeMark}
          marks={marks}
          onAttach={(node) => {
            markBarRef.current = node;
          }}
          onClose={() => setActiveId(null)}
          onOpenComments={() => setPanelOpen(true)}
          rootRef={rootRef}
        />
      )}
    </DocumentMarksContext>
  );
};
