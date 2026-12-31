import { useMemo, useRef, useState, useSyncExternalStore } from "react";

import { useQuery } from "@tanstack/react-query";
import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { DirectionalIcon } from "@stll/ui/directional-icon";
import { useExternalSyncEffect, useLayoutSyncEffect } from "@stll/ui/effects";
import { ChevronLeftIcon, ChevronRightIcon } from "@stll/ui/icons";
import { Loader } from "@stll/ui/loader";
import { TruncatedText } from "@stll/ui/truncated-text";
import { cn } from "@stll/ui/utils";

import {
  activeDocxKey,
  useActiveDocxStore,
} from "@/components/ai-suggestions/active-docx-store";
import { docxFontsLoading } from "@/components/docx/docx-font-layout";
import { useInspectorCommandStore } from "@/components/inspector/inspector-command-store";
import { useInspectorTabsStore } from "@/components/inspector/inspector-tabs-store";
import type { FileTab } from "@/components/inspector/inspector-tabs-store";
import { UnverifiedCitationMark } from "@/components/unverified-citation-mark";
import { useSyncJustifications } from "@/components/workspaces/hooks/use-sync-justifications";
import { useFormatter } from "@/i18n/formatting-context";
import type { Citation } from "@/lib/citations";
import { answerSourceIn, iterateJustificationCitations } from "@/lib/citations";
import { TOOLBAR_ROW_HEIGHT } from "@/lib/consts";
import { useOptionalPDFStore } from "@/lib/pdf/pdf-context";
import { getPDFPageIdByNumber } from "@/lib/pdf/utils";
import { queryView } from "@/lib/query-view.logic";
import { renderJustificationContent } from "@/lib/render-justification-content";
import { useQueryViewError } from "@/lib/use-query-view";
import { useResourceQuery } from "@/lib/workspace-realtime";
import {
  answerMarksKeys,
  answerMarksOptions,
} from "@/lib/workspaces/queries/answer-marks";
import { entityOptions } from "@/lib/workspaces/queries/entities";
import { propertiesOptions } from "@/lib/workspaces/queries/properties";
import { workspaceKeys } from "@/lib/workspaces/queries/workspace";
import {
  selectJustificationByFieldId,
  useWorkspaceStore,
} from "@/lib/workspaces/store";

const MARKS_REFRESH_INTERVAL_MS = 1000;
const MARKS_REFRESH_LIMIT = 10;

export const DocumentAiSourceBar = ({
  activeTab,
  fieldId,
  isActiveTab,
  workspaceId,
}: {
  activeTab: FileTab;
  fieldId: string;
  isActiveTab: boolean;
  workspaceId: string;
}) => {
  const t = useTranslations();
  const format = useFormatter();
  const openFile = useInspectorTabsStore((s) => s.openFile);

  const propertiesQuery = useQuery(propertiesOptions(workspaceId));
  const propertiesQueryView = queryView(propertiesQuery);
  useQueryViewError(propertiesQueryView, "DocumentAiSourceBar:query");
  const properties = propertiesQuery.data;
  const entityQuery = useQuery(entityOptions(workspaceId, activeTab.entityId));
  const entityQueryView = queryView(entityQuery);
  useQueryViewError(entityQueryView, "DocumentAiSourceBar:query-2");
  const entity = entityQuery.data;
  useSyncJustifications({
    workspaceId,
    entityIds: [activeTab.entityId],
  });

  const justification = useWorkspaceStore((s) =>
    selectJustificationByFieldId(s.justifications, fieldId),
  );

  const slots = (() => {
    if (!justification || !entity || !properties) {
      return [];
    }
    return Object.values(entity.fields)
      .map((f) => {
        const prop = properties.find((p) => p.id === f.propertyId);
        if (!prop || prop.tool.type !== "ai-model") {
          return null;
        }
        return { fieldId: f.id, property: prop };
      })
      .filter((s) => s !== null);
  })();

  const currentIdx = slots.findIndex((s) => s.fieldId === fieldId);
  const prevSlot = currentIdx > 0 ? slots[currentIdx - 1] : null;
  const nextSlot =
    currentIdx !== -1 && currentIdx < slots.length - 1
      ? slots[currentIdx + 1]
      : null;

  const setActiveJustification = useWorkspaceStore(
    (s) => s.setActiveJustification,
  );
  const requestBlockScroll = useInspectorCommandStore(
    (s) => s.requestBlockScroll,
  );
  const [isAnswerExpanded, setIsAnswerExpanded] = useState(false);

  // Eagerly generate bboxes when the justification bar mounts.
  const setScrollTo = useOptionalPDFStore((s) => s.setScrollTo);
  const pageCount = useOptionalPDFStore((s) => s.pageCount);
  const justificationId = justification?.id;
  const boundingBoxes = justification?.boundingBoxes;
  // oxlint-disable-next-line no-manual-memo/no-manual-memo -- react/exhaustive-deps cannot see compiler memoization, and this value is an effect dependency
  const activeDocumentJustificationContent = useMemo(
    () =>
      justification
        ? {
            ...justification.content,
            // Named positively: only the two block kinds that cite a workspace
            // file belong on a file's source bar, so a block kind citing
            // something else (a decision passage) never lands here by default.
            blocks: justification.content.blocks.filter(
              (block) =>
                (block.kind === "pdf-bates" || block.kind === "docx-folio") &&
                block.fileFieldId === activeTab.id,
            ),
          }
        : null,
    [activeTab.id, justification],
  );
  // oxlint-disable-next-line no-manual-memo/no-manual-memo -- react/exhaustive-deps cannot see compiler memoization, and this value is an effect dependency
  const citations = useMemo(
    () =>
      activeDocumentJustificationContent
        ? [...iterateJustificationCitations(activeDocumentJustificationContent)]
        : [],
    [activeDocumentJustificationContent],
  );
  const hasBoundingBoxCitations = citations.some(
    (citation) => citation.kind === "pdf-bates",
  );

  const shouldGenerateBoxes = Boolean(
    justificationId && isActiveTab && hasBoundingBoxCitations && !boundingBoxes,
  );
  const marksRequest = useQuery({
    ...answerMarksOptions(workspaceId, justificationId),
    enabled: shouldGenerateBoxes,
  });
  const isGeneratingBoxes = marksRequest.isLoading;

  // Reset expansion when the field changes. setIsAnswerExpanded also backs the
  // toggle button, so this is not pure derived state; a key-reset belongs in
  // the parent (file-tab-panel.tsx, outside this batch) and would also reset
  // this component's bbox refs. Adjusting state during render (instead of in an
  // effect) avoids the extra commit and the cascading-render warning.
  const [lastFieldId, setLastFieldId] = useState(fieldId);
  if (fieldId !== lastFieldId) {
    setLastFieldId(fieldId);
    setIsAnswerExpanded(false);
  }

  // The request refreshes the answers when it ends. If that refresh, or the
  // response itself, was lost, the stored marks are looked for a few times.
  useResourceQuery({
    resourceReads: { type: "independent" },
    queryKey: answerMarksKeys.refresh(workspaceId, justificationId),
    queryFn: async ({ client }) => {
      await client.invalidateQueries({
        queryKey: workspaceKeys.justifications(workspaceId),
      });
      return true;
    },
    enabled:
      shouldGenerateBoxes &&
      marksRequest.isSuccess &&
      marksRequest.data.type !== "none",
    initialData: true,
    refetchInterval: ({ state }) =>
      state.dataUpdateCount < MARKS_REFRESH_LIMIT
        ? MARKS_REFRESH_INTERVAL_MS
        : false,
    staleTime: Infinity,
  });

  // The page is known with the answer; the mark on it may still have to be
  // worked out, or never come. The page opens at once, and the mark is moved
  // to when it is there, unless the reader has gone to another page.
  const source =
    justification &&
    answerSourceIn({
      content: justification.content,
      fileFieldId: activeTab.id,
    });
  const firstPageNumber =
    source?.kind === "page" ? source.pageNumber : undefined;
  // A later citation may be the only one with a resolved mark.
  const hasMark =
    boundingBoxes?.boxes.some((box) => box.pageNumber === firstPageNumber) ??
    false;
  const firstPageId =
    firstPageNumber === undefined || pageCount === undefined
      ? undefined
      : getPDFPageIdByNumber({
          fieldId: activeTab.id,
          pageCount,
          pageNumber: firstPageNumber,
        });
  const jumpPageId = useOptionalPDFStore((s) => s.scrollTo?.pageId);
  const readingPageId = useOptionalPDFStore((s) => s.readingPageId);
  const requestKey = JSON.stringify([
    justificationId,
    activeTab.justificationRequestSeq,
  ]);
  const openedRef = useRef<{
    requestKey: string;
    pageId: string;
    /** Where the jump ended: a page near the end may stop below another. */
    settledPageId: string | null;
    hasReaderLeft: boolean;
    atMark: boolean;
  } | null>(null);
  useExternalSyncEffect(() => {
    if (!isActiveTab || !setScrollTo || !justificationId || !firstPageId) {
      return;
    }
    const opened =
      openedRef.current?.requestKey === requestKey ? openedRef.current : null;
    if (opened?.atMark) {
      return;
    }
    if (opened) {
      if (jumpPageId) {
        opened.hasReaderLeft ||= jumpPageId !== opened.pageId;
      } else if (readingPageId) {
        opened.settledPageId ??= readingPageId;
        opened.hasReaderLeft ||= readingPageId !== opened.settledPageId;
      }
      if (!hasMark) {
        return;
      }
      opened.atMark = true;
      if (opened.hasReaderLeft) {
        return;
      }
    } else {
      openedRef.current = {
        requestKey,
        pageId: firstPageId,
        settledPageId: null,
        hasReaderLeft: false,
        atMark: hasMark,
      };
    }
    setScrollTo({
      pageId: firstPageId,
      ...(hasMark && {
        target: { kind: "justification" as const, id: justificationId },
      }),
    });
  }, [
    firstPageId,
    hasMark,
    isActiveTab,
    jumpPageId,
    justificationId,
    readingPageId,
    requestKey,
    setScrollTo,
  ]);

  // Jump once per explicit request. Returning to the tab while editing
  // must not replay a jump.
  const scrolledForDocxJustificationRef = useRef<string | null>(null);
  useExternalSyncEffect(() => {
    if (!isActiveTab || !justificationId) {
      return;
    }
    if (scrolledForDocxJustificationRef.current === requestKey) {
      return;
    }
    // The inferred type predicate narrows the result to a verified docx
    // citation, the only kind that carries a navigable block id.
    const firstDocxCitation = citations.find(
      (citation) =>
        citation.kind === "docx-folio" &&
        citation.citationStatus === "verified",
    );
    if (!firstDocxCitation) {
      return;
    }
    scrolledForDocxJustificationRef.current = requestKey;
    requestBlockScroll({
      tabId: activeTab.id,
      blockId: firstDocxCitation.blockId,
      text: firstDocxCitation.text,
    });
  }, [
    activeTab.id,
    citations,
    isActiveTab,
    justificationId,
    requestBlockScroll,
    requestKey,
  ]);

  // Sync activeJustification before paint so PageCitation can
  // render bboxes without waiting for PeekJustification's effect.
  // Only set for the ACTIVE tab — inactive tabs stay mounted but
  // hidden, and their effects must not overwrite the active tab's
  // justification.
  useLayoutSyncEffect(() => {
    if (justificationId && isActiveTab && hasBoundingBoxCitations) {
      setActiveJustification({ id: justificationId, pageNumber: 1 });
    }
    return () => {
      if (isActiveTab) {
        setActiveJustification(null);
      }
    };
  }, [
    justificationId,
    hasBoundingBoxCitations,
    isActiveTab,
    requestKey,
    setActiveJustification,
  ]);

  if (!justification || !entity || !properties) {
    return null;
  }

  const currentSlot = currentIdx !== -1 ? slots[currentIdx] : undefined;
  const propertyName = currentSlot?.property.name;

  const shortAnswer = (() => {
    if (!currentSlot) {
      return null;
    }
    // entity.fields is Record<propertyId, WorkspaceField>
    const field = Object.values(entity.fields).find(
      (f) => f.id === currentSlot.fieldId,
    );
    if (!field) {
      return null;
    }
    const c = field.content;
    if ("value" in c) {
      const v = c.value;
      if (Array.isArray(v)) {
        return v.join(", ");
      }
      return v !== null ? String(v) : null;
    }
    return null;
  })();
  const handleCitationClick = (citation: Citation) => {
    if (citation.kind === "docx-folio") {
      // Unverified citations render non-clickable, but the handler stays
      // total: a missing block has nowhere to scroll.
      if (citation.citationStatus === "unverified") {
        return;
      }
      requestBlockScroll({
        tabId: activeTab.id,
        blockId: citation.blockId,
        text: citation.text,
      });
      return;
    }

    // A decision passage points into the public corpus, not into this file;
    // the block filter above keeps it off this bar, and the chip draws nothing.
    if (citation.kind === "decision-passage") {
      return;
    }

    setActiveJustification({
      id: justification.id,
      pageNumber: citation.pageNumber,
    });
    if (pageCount === undefined || !setScrollTo) {
      return;
    }
    const pageId = getPDFPageIdByNumber({
      fieldId: activeTab.id,
      pageCount,
      pageNumber: citation.pageNumber,
    });
    if (!pageId) {
      return;
    }
    setScrollTo({
      pageId,
      target: { kind: "justification", id: justification.id },
    });
  };
  const justificationNodes = activeDocumentJustificationContent
    ? renderJustificationContent({
        content: activeDocumentJustificationContent,
        renderCitation: ({ citation, key }) => (
          <SourceCitationChip
            citation={citation}
            entityId={activeTab.entityId}
            fieldId={activeTab.id}
            key={key}
            onClick={() => handleCitationClick(citation)}
          />
        ),
      }).nodes
    : [];

  return (
    <div className="bg-muted-subtle relative flex shrink-0 flex-col border-b px-3">
      {/* One-shot tint pulse so a freshly activated justification
          reads as a connected event, not a quiet re-render. Keyed
          on the justification id so each new activation re-mounts
          the overlay and re-runs the keyframe. */}
      <div
        aria-hidden
        className="bg-primary/12 animate-attention-flash pointer-events-none absolute inset-0 opacity-0"
        key={justificationId}
      />
      <div
        className={cn(
          "relative flex w-full min-w-0 items-center gap-2 text-xs",
          TOOLBAR_ROW_HEIGHT,
        )}
      >
        {isGeneratingBoxes && (
          <Loader
            className="size-3 shrink-0"
            label={t("common.loading")}
            size="sm"
          />
        )}
        <Button
          aria-expanded={isAnswerExpanded}
          className="min-w-0 flex-1"
          onClick={() => setIsAnswerExpanded((expanded) => !expanded)}
          variant="plain"
        >
          <TruncatedText>
            {propertyName && (
              <span className="text-muted-foreground">{propertyName}: </span>
            )}
            <span className="font-medium">
              {shortAnswer ?? t("workspaces.pdf.evidence")}
            </span>
          </TruncatedText>
        </Button>
        <Button
          aria-label={t("common.previous")}
          disabled={!prevSlot}
          disabledReason={t("inspector.firstSourceReached")}
          onClick={() => {
            if (!prevSlot) {
              return;
            }
            openFile({
              id: activeTab.id,
              entityId: activeTab.entityId,
              label: activeTab.label,
              fileName: activeTab.fileName,
              workspaceId: activeTab.workspaceId,
              mimeType: activeTab.mimeType,
              pdfFileId: activeTab.pdfFileId,
              justificationFieldId: prevSlot.fieldId,
              propertyId: prevSlot.property.id,
            });
          }}
          size="icon-xs"
          variant="ghost"
        >
          <DirectionalIcon className="size-3.5" icon={ChevronLeftIcon} />
        </Button>
        <span className="text-muted-foreground text-3xs min-w-8 text-center tabular-nums">
          {format.number(currentIdx + 1)} / {format.number(slots.length)}
        </span>
        <Button
          aria-label={t("common.next")}
          disabled={!nextSlot}
          disabledReason={t("inspector.lastSourceReached")}
          onClick={() => {
            if (!nextSlot) {
              return;
            }
            openFile({
              id: activeTab.id,
              entityId: activeTab.entityId,
              label: activeTab.label,
              fileName: activeTab.fileName,
              workspaceId: activeTab.workspaceId,
              mimeType: activeTab.mimeType,
              pdfFileId: activeTab.pdfFileId,
              justificationFieldId: nextSlot.fieldId,
              propertyId: nextSlot.property.id,
            });
          }}
          size="icon-xs"
          variant="ghost"
        >
          <DirectionalIcon className="size-3.5" icon={ChevronRightIcon} />
        </Button>
      </div>
      {isAnswerExpanded && shortAnswer !== null && (
        <div className="text-foreground-strong-muted relative max-h-32 min-w-0 overflow-y-auto pb-2 text-xs leading-relaxed wrap-break-word">
          {justificationNodes}
        </div>
      )}
    </div>
  );
};

const noLayoutSubscription = () => undefined;

/**
 * Resolve the page for a folio block via the editor registered for
 * `(entityId, fieldId)` — the same registry the Suggestions facet uses
 * to reach a mounted-but-out-of-tree editor. Scoped per editor rather
 * than a document-wide DOM query: a workspace can have several DOCX
 * editors mounted, and a chip in one tab must not read another tab's
 * geometry.
 *
 * `getBlockRect` returns `null` while the editor is still mounting or
 * while the block's page hasn't been painted yet (folio lays out
 * lazily). `onLayoutChange` fires after painted pages change, so the
 * chip catches up whenever the block actually lands, including after
 * a `scrollToBlock` triggers a lazy layout pass.
 */
const useFolioBlockPage = (
  entityId: string,
  fieldId: string,
  blockId: string,
): number | null => {
  const editorRef = useActiveDocxStore(
    (s) => s.byKey[activeDocxKey(entityId, fieldId)]?.registration.editorRef,
  );
  // The editor's layout is the store: a layout pass notifies, and the page
  // number (a primitive, so unrelated passes during typing re-render
  // nothing) is read from the editor itself.
  const subscribe = (onLayoutChange: () => void) => {
    const editor = editorRef?.current ?? null;
    if (!editor) {
      return noLayoutSubscription;
    }
    const stop = editor.onLayoutChange(onLayoutChange);
    const fonts = document.fonts;
    if (!("fonts" in document)) {
      return stop;
    }
    fonts.addEventListener("loading", onLayoutChange);
    fonts.addEventListener("loadingdone", onLayoutChange);
    return () => {
      stop();
      fonts.removeEventListener("loading", onLayoutChange);
      fonts.removeEventListener("loadingdone", onLayoutChange);
    };
  };
  const readPage = () =>
    !editorRef?.current || docxFontsLoading(document)
      ? null
      : (editorRef.current.getBlockRect(blockId)?.page ?? null);
  return useSyncExternalStore(subscribe, readPage, readPage);
};

// The chip's surface is the outline button's; its tiny type and inset sit on
// the label inside, so the chip stays the height of the line it cites from.
const SOURCE_CITATION_CHIP_CLASS =
  "border-border bg-muted-subtle text-foreground-strong-muted hover:bg-muted hover:text-foreground hover:border-foreground/24 inline-flex items-center rounded-md border px-1.5 py-0.5 text-2xs font-medium tracking-tight";

const SourceCitationChip = ({
  citation,
  entityId,
  fieldId,
  onClick,
}: {
  citation: Citation;
  entityId: string;
  fieldId: string;
  onClick: () => void;
}) => {
  if (citation.kind === "pdf-bates") {
    return (
      <Button
        className="shrink-0 align-middle"
        onClick={onClick}
        variant="plain"
      >
        <span className={SOURCE_CITATION_CHIP_CLASS}>
          p.&nbsp;{citation.pageNumber}
        </span>
      </Button>
    );
  }

  // Filtered off this bar before it renders; nothing here points at a corpus.
  if (citation.kind === "decision-passage") {
    return null;
  }

  if (citation.citationStatus === "unverified") {
    return (
      <span className="text-2xs shrink-0 font-medium">
        <UnverifiedCitationMark />
      </span>
    );
  }

  return (
    <DocxSourceCitationChip
      blockId={citation.blockId}
      entityId={entityId}
      fieldId={fieldId}
      onClick={onClick}
      tooltip={citation.text.trim() || undefined}
    />
  );
};

const DocxSourceCitationChip = ({
  blockId,
  entityId,
  fieldId,
  onClick,
  tooltip,
}: {
  blockId: string;
  entityId: string;
  fieldId: string;
  onClick: () => void;
  tooltip: string | undefined;
}) => {
  const page = useFolioBlockPage(entityId, fieldId, blockId);
  // Page resolution races the editor's paginator on first mount, so
  // fall back to an ellipsis while the number is pending; the chip keeps
  // nearly the same width and the layout doesn't reshuffle when it lands.
  const label = page !== null ? `p. ${page}` : "p. …";

  return (
    <Button
      aria-label={tooltip}
      className="shrink-0 align-middle"
      onClick={onClick}
      variant="plain"
    >
      <span className={SOURCE_CITATION_CHIP_CLASS}>{label}</span>
    </Button>
  );
};
