import { useState, useSyncExternalStore } from "react";
import type { ReactNode, RefObject } from "react";

import { panic } from "better-result";
import { useTranslations } from "use-intl";

import { inlineCitationText } from "@stll/citations/quoted-copy";
import { READER_ANSWER_SELECTOR } from "@stll/decision-reader/annotation-anchors";
import { Button } from "@stll/ui/button";
import {
  useExternalSyncEffect,
  useKeyedState,
  useLatestCallback,
  useMountEffect,
} from "@stll/ui/effects";
import { Trash2Icon } from "@stll/ui/icons";

import { useSelectionCopyControl } from "@/components/copy-control";
import { usePassagePrompts } from "@/components/document-passage-chat";
import type {
  AnnotationColor,
  AnnotationStyle,
  AnnotationVisibility,
} from "@/components/legal-reader/annotations/annotation-types";
import {
  readerSelectionLocator,
  readerSpansLocator,
  useReaderPassageChat,
  writeReaderPassage,
} from "@/components/legal-reader/annotations/reader-annotation-target";
import type { ReaderAnnotationTarget } from "@/components/legal-reader/annotations/reader-annotation-target";
import type { ReaderAnnotation } from "@/components/legal-reader/annotations/reader-annotations-query";
import { ReaderCopyMenu } from "@/components/legal-reader/annotations/reader-copy-menu";
import {
  cleanSelectionText,
  readerTargetCitation,
  spansText,
} from "@/components/legal-reader/annotations/reader-copy-text.logic";
import {
  readerAnnotationActivationAction,
  readerSelectionContainmentAction,
  selectionAnchorsFrom,
} from "@/components/legal-reader/annotations/selection-anchor";
import type { SelectionAnchor } from "@/components/legal-reader/annotations/selection-anchor";
import type { ReaderAnnotationController } from "@/components/legal-reader/annotations/use-reader-annotation-history";
import { useReaderAnnotationShortcuts } from "@/components/legal-reader/annotations/use-reader-annotation-shortcuts";
import { SelectionCommentAction } from "@/components/selection-comment";
import { SelectionToolbar } from "@/components/selection-toolbar";
import { SelectionAIActions } from "@/components/selection-toolbar-actions";
import {
  MarkColorSwatches,
  MarkStyleButtons,
  MarkVisibilityToggle,
} from "@/components/selection-toolbar-marks";
import { selectionToolbarAnchor } from "@/components/selection-toolbar.logic";
import Tooltip from "@/components/tooltip";
import { useSelectionToolbarSurfaces } from "@/components/use-selection-toolbar-surfaces";
import { detached } from "@/lib/detached";

type AnnotationToolbarProps = {
  /** A mark the reader clicked; the bar edits it instead of the selection. */
  activeAnnotation: ReaderAnnotation | null;
  /** Every paragraph the clicked mark covers, for a comment on the passage. */
  activeSpans: readonly SelectionAnchor[];
  controller: ReaderAnnotationController;
  mode: "authenticated" | "guest";
  onClearActive: () => void;
  /** The reader clicked a mark in the text. */
  onActivateAnnotation: (id: string) => void;
  /** Opens the margin composer on these paragraphs. Absent on a reader with
   * no notes margin, where the bar offers no comment at all rather than an
   * affordance that leads nowhere. */
  onCompose?: ((spans: SelectionAnchor[]) => void) | undefined;
  /** What Explain takes before asking (the answer's language). */
  explainOptions?: ReactNode;
  /** Explains the passage beside the text. Absent on a reader that has no
   * place for it, where the document's chat answers instead. */
  onExplain?: ((spans: readonly SelectionAnchor[]) => void) | undefined;
  /** Why Explain cannot take these spans, or `undefined` when it can. */
  explainRefusal?:
    ((spans: readonly SelectionAnchor[]) => string | undefined) | undefined;
  /** The paragraphs the settled selection covers, on the same frame the bar
   * reads them; empty once nothing is selected. Called again on scroll and
   * resize with the same spans, so a consumer compares before it stores. */
  onSelectedSpansChange?:
    ((spans: readonly SelectionAnchor[]) => void) | undefined;
  scrollContainerRef: RefObject<HTMLElement | null>;
  /** The document being marked: the only thing that differs by corpus. */
  target: ReaderAnnotationTarget;
};

type Selected = {
  rect: DOMRect;
  bounds: DOMRect;
  /** One per paragraph the selection touches; empty outside the words. */
  spans: SelectionAnchor[];
  text: string;
  /** The words alone: reader chrome, note marks and page markers removed —
   * what a quotation of the passage should contain. */
  cleanText: string;
  /** Where in the document the quotation sits: a reporter page in a
   * decision, a provision in a statute. Null where the document offers
   * neither. */
  locator: string | null;
};

type ReaderSelectionSnapshot = {
  anchorNode: Node;
  anchorOffset: number;
  focusNode: Node;
  focusOffset: number;
};

/** Select the snapshot again; `onSettled` runs whether or not that worked. */
const restoreSelection = (
  selection: Selection,
  snapshot: ReaderSelectionSnapshot,
  onSettled: () => void,
): void => {
  try {
    selection.setBaseAndExtent(
      snapshot.anchorNode,
      snapshot.anchorOffset,
      snapshot.focusNode,
      snapshot.focusOffset,
    );
  } finally {
    onSettled();
  }
};

const NO_SELECTED_SPANS: readonly SelectionAnchor[] = [];

// The container's document, read from the container itself once it has
// mounted: `null` on the server and in the first render, then the document
// (the store's mount check re-reads it after the commit that attaches it).
// It never changes for a mounted container, so there is nothing to subscribe to.
const noDocumentChanges = () => () => undefined;
const noDocument = () => null;

/**
 * What a reader can do with selected words in a decision or a statute: send
 * them to the AI with the document attached, mark them in a colour and style,
 * or comment on them.
 * Floats over the selection the way a PDF reader's mark-up bar does, and
 * over a clicked mark to change or remove it.
 *
 * Every DOM access goes through the reader's own container, so the module
 * carries no browser global and renders nothing on the server.
 */
export const AnnotationToolbar = ({
  activeAnnotation,
  activeSpans,
  controller,
  mode,
  onActivateAnnotation,
  onClearActive,
  onCompose,
  onExplain,
  explainOptions,
  explainRefusal,
  onSelectedSpansChange,
  scrollContainerRef,
  target,
}: AnnotationToolbarProps) => {
  const t = useTranslations();
  const passageChat = useReaderPassageChat();
  const passagePrompts = usePassagePrompts();
  const [selected, setSelected] = useState<Selected | null>(null);
  // A mark's geometry belongs to that mark: it starts over (none) when the
  // active mark changes, until the effect below measures the new one.
  const activeAnnotationId = activeAnnotation?.id ?? null;
  const [activeGeometry, setActiveGeometry] = useKeyedState<ReturnType<
    typeof selectionToolbarAnchor
  > | null>(activeAnnotationId, null);
  // The reader's document, learned once mounted: the only browser handle the
  // bar holds.
  const doc = useSyncExternalStore(
    noDocumentChanges,
    () => scrollContainerRef.current?.ownerDocument ?? null,
    noDocument,
  );
  const surfaces = useSelectionToolbarSurfaces(doc);
  const { attachBar, barRef } = surfaces;
  const ownsEvent = useLatestCallback(surfaces.owns);
  const isDismissedBy = useLatestCallback(surfaces.isDismissedBy);
  const [style, setStyle] = useState<AnnotationStyle>("highlight");
  const [copyOpen, setCopyOpen] = useState(false);
  // The bar copies the words selected in the reader while it is showing.
  const selectionCopy = useSelectionCopyControl({
    nativeText: (range) =>
      range.cloneContents().querySelector("sup, sub") === null
        ? undefined
        : cleanSelectionText(range, target.type),
    ownsSelection: (selection, root) =>
      barRef.current !== null &&
      root.contains(selection.anchorNode) &&
      root.contains(selection.focusNode),
    rootRef: scrollContainerRef,
  });
  // A new highlight is private; sharing is a deliberate second step on the mark.
  const visibility: AnnotationVisibility = "private";

  // The listeners below are installed once, on mount, and the reader moves
  // between documents without remounting them: a listener that closed over
  // `target` would go on quoting and citing the document that was open when
  // it was installed. These read the latest one instead, so the bar cannot
  // hold a stale document at all.
  const locatorOf = useLatestCallback(
    (range: Range, root: HTMLElement, spans: readonly SelectionAnchor[]) =>
      readerSelectionLocator({ range, root, spans, target }),
  );
  const copyText = useLatestCallback((range: Range) =>
    cleanSelectionText(range, target.type),
  );
  const writePassage = useLatestCallback(
    (dataTransfer: DataTransfer, quote: string) =>
      writeReaderPassage({ dataTransfer, quote, target }),
  );
  const activateAnnotation = useLatestCallback(onActivateAnnotation);
  const clearActive = useLatestCallback(onClearActive);
  const reportSelectedSpans = useLatestCallback(
    (spans: readonly SelectionAnchor[]) => onSelectedSpansChange?.(spans),
  );

  useReaderAnnotationShortcuts({
    onRedo: controller.redo,
    onUndo: controller.undo,
    scrollContainerRef,
    ownsEvent: surfaces.owns,
  });

  useMountEffect(() => {
    const root = scrollContainerRef.current;
    if (root === null) {
      return undefined;
    }
    const ownerDoc = root.ownerDocument;
    let frame = 0;
    let readerDragActive = false;
    let restoringReaderSelection = false;
    let readerSelectionSnapshot: ReaderSelectionSnapshot | null = null;
    const isInsideReader = (node: Node | null): boolean =>
      node !== null && root.contains(node);
    const isValidSelectionPoint = (node: Node, offset: number): boolean =>
      root.contains(node) &&
      offset <=
        (node instanceof CharacterData
          ? node.data.length
          : node.childNodes.length);
    const containReaderSelection = (selection: Selection): void => {
      if (restoringReaderSelection || selection.rangeCount === 0) {
        return;
      }
      const action = readerSelectionContainmentAction({
        anchor: isInsideReader(selection.anchorNode) ? "inside" : "outside",
        drag: readerDragActive ? "active" : "inactive",
        focus: isInsideReader(selection.focusNode) ? "inside" : "outside",
        snapshot: readerSelectionSnapshot === null ? "empty" : "available",
      });
      switch (action) {
        case "ignore":
          return;
        case "remember":
          if (selection.anchorNode === null || selection.focusNode === null) {
            return;
          }
          readerSelectionSnapshot = {
            anchorNode: selection.anchorNode,
            anchorOffset: selection.anchorOffset,
            focusNode: selection.focusNode,
            focusOffset: selection.focusOffset,
          };
          return;
        case "restore": {
          if (
            readerSelectionSnapshot === null ||
            !isValidSelectionPoint(
              readerSelectionSnapshot.anchorNode,
              readerSelectionSnapshot.anchorOffset,
            ) ||
            !isValidSelectionPoint(
              readerSelectionSnapshot.focusNode,
              readerSelectionSnapshot.focusOffset,
            )
          ) {
            readerSelectionSnapshot = null;
            return;
          }
          restoringReaderSelection = true;
          restoreSelection(selection, readerSelectionSnapshot, () => {
            restoringReaderSelection = false;
          });
          return;
        }
        default: {
          action satisfies never;
          return panic(`Unhandled selection action: ${String(action)}`);
        }
      }
    };
    // The bar appears once a pointer drag ends. Painting it mid-drag puts a
    // fixed element, portalled after the reader, under the pointer: crossing
    // it extends the selection to the end of the page for a frame. It also
    // anchors to the selection's end in every phase, so it does not move
    // between the drag, the release and a later scroll.
    const readSelection = () => {
      const currentSelection = ownerDoc.getSelection();
      if (currentSelection !== null) {
        containReaderSelection(currentSelection);
      }
      cancelAnimationFrame(frame);
      if (readerDragActive) {
        setSelected(null);
        return;
      }
      frame = requestAnimationFrame(() => {
        const selection = ownerDoc.getSelection();
        if (
          readerDragActive ||
          selection === null ||
          selection.isCollapsed ||
          selection.rangeCount === 0 ||
          !root.contains(selection.anchorNode) ||
          barRef.current?.contains(selection.anchorNode) === true
        ) {
          setSelected(null);
          reportSelectedSpans(NO_SELECTED_SPANS);
          return;
        }
        const text = selection.toString().replace(/\s+/gu, " ").trim();
        if (text === "") {
          setSelected(null);
          reportSelectedSpans(NO_SELECTED_SPANS);
          return;
        }
        const range = selection.getRangeAt(0);
        const spans = selectionAnchorsFrom(selection, root);
        // The bar acts on a passage of the document: words selected in the
        // reader's own chrome (a notice, a note, a label) touch none of its
        // anchored blocks, and quoting them with the document's citation
        // would be wrong. A text with no anchored blocks at all keeps the bar.
        if (
          spans.length === 0 &&
          root.querySelector("[data-anchor]") !== null
        ) {
          setSelected(null);
          reportSelectedSpans(NO_SELECTED_SPANS);
          return;
        }
        // A fresh selection must not inherit the previous one's open menu.
        setCopyOpen(false);
        // Reported before the bar's geometry: words scrolled out of view are
        // still selected, though the bar has nowhere to float.
        reportSelectedSpans(spans);
        const geometry = selectionToolbarAnchor({ range, root });
        if (geometry === null) {
          setSelected(null);
          return;
        }
        const cleanText = copyText(range);
        setSelected({
          cleanText: cleanText === "" ? text : cleanText,
          locator: locatorOf(range, root, spans),
          rect: geometry.rect,
          bounds: geometry.bounds,
          spans,
          text,
        });
      });
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        if (isDismissedBy(event, root)) {
          clearActive();
          ownerDoc.getSelection()?.removeAllRanges();
        }
        return;
      }
      if (event.key !== "Enter" && event.key !== " ") {
        return;
      }
      // An answer opens from its own button.
      if (
        event.target instanceof Element &&
        event.target.closest(READER_ANSWER_SELECTOR) !== null
      ) {
        return;
      }
      const element = event.target instanceof Element ? event.target : null;
      const mark = element?.closest("[data-annotation-id]") ?? null;
      const id =
        mark instanceof HTMLElement
          ? (mark.dataset["annotationId"] ?? null)
          : null;
      if (mark !== null && id !== null && root.contains(mark)) {
        event.preventDefault();
        activateAnnotation(id);
      }
    };
    const onPointerDown = (event: PointerEvent) => {
      const pressed = event.target;
      readerDragActive =
        event.button === 0 && pressed instanceof Node && root.contains(pressed);
      readerSelectionSnapshot = null;
      if (!ownsEvent(event)) {
        clearActive();
      }
    };
    const onClick = (event: MouseEvent) => {
      const clicked = event.target;
      let element: Element | null = null;
      if (clicked instanceof Element) {
        element = clicked;
      } else if (
        clicked instanceof Node &&
        clicked.parentElement instanceof Element
      ) {
        element = clicked.parentElement;
      }
      // An answer's words are its button's: the button opens it.
      if (
        element !== null &&
        element.closest(READER_ANSWER_SELECTOR) !== null
      ) {
        return;
      }
      const mark =
        element?.closest<HTMLElement>("[data-annotation-id]") ?? null;
      const id = mark?.dataset["annotationId"];
      if (mark === null || id === undefined || !root.contains(mark)) {
        return;
      }
      const selection = ownerDoc.getSelection();
      const action = readerAnnotationActivationAction({
        selection:
          selection === null || selection.isCollapsed ? "collapsed" : "range",
        target: "annotation",
      });
      if (action === "activate") {
        activateAnnotation(id);
      }
    };
    const onPointerCancel = () => {
      readerDragActive = false;
      readerSelectionSnapshot = null;
    };
    const onPointerEnd = (event: PointerEvent) => {
      onPointerCancel();
      if (!ownsEvent(event)) {
        readSelection();
      }
    };
    const onSelectionChange = () => readSelection();
    const onViewportChange = () => readSelection();
    const onScroll = (event: Event) => {
      // A menu's own scroll (a copy preview) moves none of the words.
      if (!ownsEvent(event)) {
        readSelection();
      }
    };
    // Dragging selected words carries the passage with the document it came
    // from, so a drop on the chat composer lands as chips where the corpus
    // offers a reference for it.
    const onDragStart = (event: DragEvent) => {
      const selection = ownerDoc.getSelection();
      const quote = selection?.toString().replace(/\s+/gu, " ").trim() ?? "";
      if (
        event.dataTransfer === null ||
        selection === null ||
        quote === "" ||
        !root.contains(selection.anchorNode)
      ) {
        return;
      }
      writePassage(
        event.dataTransfer,
        copyText(selection.getRangeAt(0)) || quote,
      );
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
    root.addEventListener("click", onClick);
    root.addEventListener("dragstart", onDragStart);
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
      root.removeEventListener("click", onClick);
      root.removeEventListener("dragstart", onDragStart);
    };
  });

  // A mark follows its visible words when this reader or an ancestor scrolls.
  useExternalSyncEffect(() => {
    const root = scrollContainerRef.current;
    if (activeAnnotationId === null || root === null) {
      return undefined;
    }
    const updateGeometry = () => {
      const element = root.querySelector(
        `[data-annotation-id="${CSS.escape(activeAnnotationId)}"]:not(button)`,
      );
      if (element === null) {
        setActiveGeometry(null);
        return;
      }
      const range = root.ownerDocument.createRange();
      range.selectNodeContents(element);
      setActiveGeometry(selectionToolbarAnchor({ range, root }));
    };
    const ownerDoc = root.ownerDocument;
    // The first measurement waits for the frame, like every later one.
    const firstFrame = requestAnimationFrame(updateGeometry);
    ownerDoc.addEventListener("scroll", updateGeometry, true);
    ownerDoc.defaultView?.addEventListener("resize", updateGeometry);
    const observer = new ResizeObserver(updateGeometry);
    observer.observe(root);
    return () => {
      cancelAnimationFrame(firstFrame);
      observer.disconnect();
      ownerDoc.removeEventListener("scroll", updateGeometry, true);
      ownerDoc.defaultView?.removeEventListener("resize", updateGeometry);
    };
  }, [activeAnnotationId, scrollContainerRef, setActiveGeometry]);

  const clearSelection = () => {
    doc?.getSelection()?.removeAllRanges();
    setSelected(null);
  };

  // A statute consolidation is not a reference the chat's corpus tools take,
  // so the passage reaches them as a question naming the document. It carries
  // the passage's own locator, which for a statute is the provision: a
  // question about "the act" and a question about "§ 2079 of the act" are not
  // the same question, and the tools look the provision up by it.
  const citedPassage = (
    spans: readonly SelectionAnchor[],
    locator: string | null,
  ) => {
    const cited = readerTargetCitation({ locator, spans, target });
    const uncitedName =
      target.type === "decision" ? (target.name ?? target.court) : target.title;
    return {
      citation: cited === null ? uncitedName : inlineCitationText(cited),
      quote: spansText({
        root: scrollContainerRef.current,
        spans,
        target: target.type,
      }),
    };
  };
  const passageAIActions = ({
    locator,
    onDone,
    spans,
  }: {
    locator: string | null;
    onDone: () => void;
    spans: readonly SelectionAnchor[];
  }) => (
    <SelectionAIActions
      askCapability="chat"
      // The page's own explanation runs on stella; without one it is a turn
      // in the document's chat.
      explainCapability={onExplain === undefined ? "chat" : "cloudChat"}
      explainOptions={explainOptions}
      explainRefusal={explainRefusal?.(spans)}
      onAsk={() => {
        const passage = citedPassage(spans, locator);
        passageChat.ask({
          locator,
          prompt: passagePrompts.ask(passage),
          quote: passage.quote,
          target,
        });
        onDone();
      }}
      onExplain={() => {
        if (onExplain === undefined) {
          passageChat.explain({
            prompt: passagePrompts.explain(citedPassage(spans, locator)),
            target,
          });
        } else {
          onExplain(spans);
        }
        onDone();
      }}
    />
  );

  const createHighlight = (
    spans: SelectionAnchor[],
    color: AnnotationColor,
  ) => {
    detached(
      controller.create({
        color,
        spans,
        kind: "highlight",
        style,
        visibility,
      }),
      "legal-reader.annotation-highlight",
    );
    clearSelection();
  };

  const geometry = activeAnnotation !== null ? activeGeometry : selected;
  if (geometry === null) {
    return null;
  }

  let content: ReactNode;
  if (activeAnnotation !== null) {
    if (!activeAnnotation.mine) {
      content = (
        <div className="flex flex-wrap items-center gap-1">
          {passageAIActions({
            locator: readerSpansLocator({ spans: activeSpans, target }),
            onDone: onClearActive,
            spans: activeSpans,
          })}
        </div>
      );
    } else {
      const removeLabel =
        activeAnnotation.kind === "highlight"
          ? t("legalReader.annotations.removeHighlight")
          : t("common.delete");
      content = (
        <div className="flex flex-wrap items-center gap-1">
          {activeAnnotation.kind === "highlight" && (
            <>
              <MarkStyleButtons
                current={activeAnnotation.style ?? "highlight"}
                onPick={(next) => {
                  detached(
                    controller.update({
                      change: "style",
                      id: activeAnnotation.id,
                      style: next,
                    }),
                    "legal-reader.annotation-restyle",
                  );
                }}
              />
              <span className="bg-border mx-1 h-4 w-px" />
              <div className="flex items-center gap-1.5 px-1">
                <MarkColorSwatches
                  onPick={(color) => {
                    detached(
                      controller.update({
                        change: "color",
                        color,
                        id: activeAnnotation.id,
                      }),
                      "legal-reader.annotation-recolor",
                    );
                  }}
                />
              </div>
              <span className="bg-border mx-1 h-4 w-px" />
            </>
          )}
          {activeAnnotation.kind === "highlight" && onCompose !== undefined && (
            <>
              <SelectionCommentAction
                onClick={() => {
                  onCompose(
                    activeSpans.map((span) => ({
                      blockAnchorId: span.blockAnchorId,
                      endOffset: span.endOffset,
                      quote: span.quote,
                      quotePrefix: span.quotePrefix,
                      quoteSuffix: span.quoteSuffix,
                      startOffset: span.startOffset,
                    })),
                  );
                  onClearActive();
                }}
              />
              <span className="bg-border mx-1 h-4 w-px" />
            </>
          )}
          {mode === "authenticated" && (
            <MarkVisibilityToggle
              onChange={(next) => {
                detached(
                  controller.update({
                    change: "visibility",
                    id: activeAnnotation.id,
                    visibility: next,
                  }),
                  "legal-reader.annotation-visibility",
                );
              }}
              sharedLabel={t("legalReader.annotations.visibilityShared")}
              value={activeAnnotation.visibility}
            />
          )}
          <Tooltip
            content={removeLabel}
            render={
              <Button
                aria-label={removeLabel}
                className="hover:text-destructive"
                onClick={() => {
                  detached(
                    controller.remove(activeAnnotation.id),
                    "legal-reader.annotation-remove",
                  );
                  onClearActive();
                }}
                size="icon-xs"
                variant="ghost"
              />
            }
          >
            <Trash2Icon className="size-3.5" />
          </Tooltip>
        </div>
      );
    }
  } else if (selected !== null) {
    const spans = selected.spans;
    content = (
      <div className="flex flex-wrap items-center gap-1">
        <ReaderCopyMenu
          barRef={barRef}
          copy={selectionCopy}
          doc={doc}
          onOpenChange={setCopyOpen}
          open={copyOpen}
          selected={{
            cleanText: selected.cleanText,
            locator: selected.locator,
            spans,
          }}
          surfaceRef={scrollContainerRef}
          target={target}
        />
        {/* AI actions take the document's own words only: a selection with no
            anchored text (AI notes, reader chrome) is not offered to them,
            and the passage sent is the anchored words, never the chrome or
            generated text a drag also crossed. */}
        {mode === "authenticated" &&
          spans.length > 0 &&
          passageAIActions({
            locator: selected.locator,
            onDone: clearSelection,
            spans,
          })}
        {spans.length > 0 && (
          <>
            <span className="bg-border mx-1 h-4 w-px" />
            <MarkStyleButtons current={style} onPick={setStyle} />
            <div className="flex items-center gap-1.5 px-1">
              <MarkColorSwatches
                onPick={(color) => createHighlight(spans, color)}
              />
            </div>
            {onCompose !== undefined && (
              <>
                <span className="bg-border mx-1 h-4 w-px" />
                <SelectionCommentAction
                  onClick={() => {
                    onCompose(spans);
                    clearSelection();
                  }}
                />
              </>
            )}
          </>
        )}
      </div>
    );
  } else {
    return null;
  }

  return (
    <SelectionToolbar
      anchorRect={geometry.rect}
      boundaryRect={geometry.bounds}
      className="reader-chrome"
      doc={doc}
      onAttach={attachBar}
    >
      <div onMouseDown={(event) => event.preventDefault()} role="presentation">
        {content}
      </div>
    </SelectionToolbar>
  );
};
