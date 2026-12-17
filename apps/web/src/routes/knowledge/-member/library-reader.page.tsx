import { useRef, useState } from "react";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { getRouteApi, useNavigate } from "@tanstack/react-router";
import { useTranslations } from "use-intl";
import * as v from "valibot";

import type {
  ReaderAnnotationColor,
  ReaderAnnotationVisibility,
} from "@stll/api-contract/legal-reader-annotations";
import type {
  AnnotationAnchorSource,
  buildAnnotationAnchors,
} from "@stll/decision-reader/annotation-anchors";
import { BlockRenderer } from "@stll/decision-reader/document-ast-text";
import {
  createReaderSearchIndex,
  searchReaderIndex,
} from "@stll/decision-reader/reader-search";
import type { ReaderMarkRange } from "@stll/decision-reader/reader-search";
import { readerAnchorPiecesOf } from "@stll/legal-ast/case-law-reader";
import type { Block } from "@stll/legal-ast/document-ast";
import { placeReaderMarks } from "@stll/legal-ast/reader-text-quote";
import type { ReaderTextPiece } from "@stll/legal-ast/reader-text-quote";
import { createSearchQueryMatcher } from "@stll/text-normalize/search-query-matcher";
import { Button } from "@stll/ui/button";
import { useExternalSyncEffect, useLatestCallback } from "@stll/ui/effects";
import { Form } from "@stll/ui/form";
import {
  ChevronDownIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  CopyFromMenuIcon,
  GlobeIcon,
  InfoIcon,
  ListTreeIcon,
  LockIcon,
  Maximize2Icon,
  MessageSquareTextIcon,
  Minimize2Icon,
  SearchIcon,
  SparklesIcon,
} from "@stll/ui/icons";
import { Input } from "@stll/ui/input";
import { ScrollArea } from "@stll/ui/scroll-area";
import { Skeleton } from "@stll/ui/skeleton";
import { Textarea } from "@stll/ui/textarea";
import { TruncatedText } from "@stll/ui/truncated-text";
import { typedCharacter } from "@stll/ui/typed-character";
import { cn } from "@stll/ui/utils";

import { useCopyControl } from "@/components/copy-control";
import { FloatingZoomControls } from "@/components/inspector/zoom-controls";
import { selectionAnchorsFrom } from "@/components/legal-reader/annotations/selection-anchor";
import type { SelectionAnchor } from "@/components/legal-reader/annotations/selection-anchor";
import { LegalReaderAIChat } from "@/components/legal-reader/legal-reader-ai-chat";
import {
  LEGAL_READER_CONTENT_CLEARANCE_CLASS_NAME,
  LEGAL_READER_CONTROLS_BAR_CLASS_NAME,
  LEGAL_READER_LAYOUT_CLASS_NAME,
} from "@/components/legal-reader/legal-reader-controls.pending";
import { OutlineJumpField } from "@/components/legal-reader/outline-jump-field";
import { useWebReaderTextScale } from "@/components/legal-reader/use-web-reader-text-scale";
import { openPublicLawChat } from "@/components/public-law-ask";
import { QueryViewFeedback } from "@/components/query-view-feedback";
import { MarkColorSwatches } from "@/components/selection-toolbar-marks";
import {
  LibraryReaderInspector,
  type ReaderInspectorTab,
} from "@/features/library/components/library-reader-inspector";
import {
  buildLibraryReaderTextAnchors,
  useOpenLibraryCitation,
} from "@/features/library/library-citation-anchors";
import {
  libraryEditionOptions,
  libraryEditionSearchOptions,
  librarySectionCitationsOptions,
  librarySectionOptions,
} from "@/features/library/library-queries";
import { useLibrarySectionAnnotations } from "@/features/library/use-library-section-annotations";
import { useFormatter } from "@/i18n/formatting-context";
import { deviceStorage } from "@/lib/account/browser-storage";
import { getAnalytics } from "@/lib/analytics/provider";
import { optionalArray } from "@/lib/arrays";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { detached } from "@/lib/detached";
import { useFindSurface } from "@/lib/find-owner";
import { CapabilityAction } from "@/lib/organization/feature-access/capability-actions";
import { queryView } from "@/lib/query-view.logic";
import { prefetchRouteQuery } from "@/lib/react-query";
import { readStoredJson, writeStoredJson } from "@/lib/stored-json";
import { KnowledgeMemberOnly } from "@/routes/knowledge/-knowledge-member-only";
import { LibraryReaderPending } from "@/routes/knowledge/-member/library-reader.pending";
import { useLibraryNavStore } from "@/stores/knowledge/library-nav-store";

const routeApi = getRouteApi("/knowledge/library_/$workId/$editionId");

type WebReaderTextScale = ReturnType<typeof useWebReaderTextScale>;

const buildReaderTextPieces = (blocks: readonly Block[]): ReaderTextPiece[] =>
  blocks.flatMap((block) =>
    readerAnchorPiecesOf(block).map((piece) => ({
      anchorId: piece.anchorId,
      text: piece.text,
    })),
  );

const buildShardMatchRanges = (
  blocks: readonly Block[],
  query: string,
): {
  rangesByPieceId: Record<string, ReaderMarkRange[]>;
  totalMatches: number;
} => {
  const trimmed = query.trim();
  if (trimmed.length === 0 || blocks.length === 0) {
    return { rangesByPieceId: {}, totalMatches: 0 };
  }
  const pieces = blocks.flatMap((block) =>
    readerAnchorPiecesOf(block).map((piece) => ({
      id: piece.anchorId,
      text: piece.text,
    })),
  );
  if (pieces.length === 0) {
    return { rangesByPieceId: {}, totalMatches: 0 };
  }
  const index = createReaderSearchIndex(pieces);
  const { rangesByPieceId } = searchReaderIndex(index, trimmed);
  let totalMatches = 0;
  for (const ranges of Object.values(rangesByPieceId)) {
    totalMatches += ranges.length;
  }
  return { rangesByPieceId, totalMatches };
};

type FloatingSelectionState = {
  anchors: SelectionAnchor[];
  rect: { top: number; left: number };
};

const FloatingSelectionToolbar = ({
  selection,
  isPending,
  onHighlight,
  onComment,
  onCopyCitation,
  onAskAi,
  onDismiss,
}: {
  selection: FloatingSelectionState;
  isPending: boolean;
  onHighlight: (
    color: ReaderAnnotationColor,
    visibility: ReaderAnnotationVisibility,
  ) => void;
  onComment: (body: string, visibility: ReaderAnnotationVisibility) => void;
  onCopyCitation: () => void;
  onAskAi: () => void;
  onDismiss: () => void;
}) => {
  const t = useTranslations();
  const [visibility, setVisibility] =
    useState<ReaderAnnotationVisibility>("private");
  const [commentOpen, setCommentOpen] = useState(false);
  const [commentBody, setCommentBody] = useState("");

  const top = Math.max(56, selection.rect.top - 48);
  const left = Math.max(
    180,
    Math.min(window.innerWidth - 220, selection.rect.left),
  );

  return (
    <div
      className="bg-popover text-popover-foreground fixed z-50 -translate-x-1/2 rounded-md border shadow-lg"
      onMouseDown={(event) => {
        if (!(
          event.target instanceof HTMLTextAreaElement ||
          event.target instanceof HTMLInputElement
        )) {
          event.preventDefault();
        }
      }}
      role="toolbar"
      style={{ top, left }}
      tabIndex={-1}
    >
      <div className="flex items-center gap-1 px-2 py-1.5">
        <MarkColorSwatches
          onPick={(color) => {
            if (!isPending) {
              onHighlight(color, visibility);
              onDismiss();
            }
          }}
        />

        <div className="bg-border mx-1 h-4 w-px" />

        <Button
          onClick={() => setCommentOpen((prev) => !prev)}
          size="xs"
          variant={commentOpen ? "secondary" : "ghost"}
        >
          <MessageSquareTextIcon className="size-3.5" />
          {t("internalLibrary.noteAction")}
        </Button>

        <Button onClick={onCopyCitation} size="xs" variant="ghost">
          <CopyFromMenuIcon className="size-3.5" />
          {t("internalLibrary.citeAction")}
        </Button>

        <CapabilityAction action={{ capability: "ai" }}>
          {(capabilityProps) => (
            <Button
              onClick={onAskAi}
              size="xs"
              variant="ghost"
              {...capabilityProps}
            >
              <SparklesIcon className="size-3.5" />
              {t("internalLibrary.askAiAction")}
            </Button>
          )}
        </CapabilityAction>

        <Button
          aria-label={t("internalLibrary.toggleAnnotationVisibility")}
          onClick={() =>
            setVisibility((prev) => (prev === "shared" ? "private" : "shared"))
          }
          size="xs"
          variant="ghost"
        >
          {visibility === "shared" ? (
            <GlobeIcon className="size-3.5" />
          ) : (
            <LockIcon className="size-3.5" />
          )}
        </Button>
      </div>

      {commentOpen ? (
        <div className="w-72 border-t p-2.5">
          <Form
            density="compact"
            layout="stack"
            onSubmit={(event) => {
              event.preventDefault();
              const trimmed = commentBody.trim();
              if (trimmed.length === 0 || isPending) {
                return;
              }
              onComment(trimmed, visibility);
              setCommentBody("");
              setCommentOpen(false);
              onDismiss();
            }}
          >
            <Textarea
              autoFocus
              onChange={(event) => setCommentBody(event.target.value)}
              placeholder={t("internalLibrary.commentPlaceholder")}
              rows={2}
              value={commentBody}
            />
            <div className="flex items-center justify-between pt-1">
              <span className="text-muted-foreground text-2xs">
                {visibility === "shared"
                  ? t("internalLibrary.visibleToOrgHint")
                  : t("internalLibrary.privateNoteHint")}
              </span>
              <div className="flex items-center gap-1.5">
                <Button
                  onClick={() => setCommentOpen(false)}
                  size="xs"
                  variant="ghost"
                >
                  {t("common.cancel")}
                </Button>
                <Button
                  disabled={isPending || commentBody.trim().length === 0}
                  disabledReason={t("internalLibrary.commentPlaceholder")}
                  size="xs"
                  type="submit"
                >
                  {t("common.save")}
                </Button>
              </div>
            </div>
          </Form>
        </div>
      ) : null}
    </div>
  );
};

type TocNode = {
  title: string;
  slug: string;
  sectionId?: string | null;
  sectionIndex: number;
  headingLevel?: number;
  children?: TocNode[];
};

const TocTreeBranch = ({
  nodes,
  activeSectionId,
  sectionIdByIndex,
  onSelectSection,
  depth = 0,
}: {
  nodes: readonly TocNode[];
  activeSectionId: string | null;
  sectionIdByIndex: ReadonlyMap<number, string>;
  onSelectSection: (sectionId: string) => void;
  depth?: number;
}) => {
  const t = useTranslations();
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set());

  const toggle = (key: string) => {
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(key)) {
        next.delete(key);
      } else {
        next.add(key);
      }
      return next;
    });
  };

  return (
    <ul className="flex flex-col gap-0.5">
      {nodes.map((node) => {
        const resolvedId =
          node.sectionId ?? sectionIdByIndex.get(node.sectionIndex) ?? null;
        const children = optionalArray(node.children);
        const hasChildren = children.length > 0;
        const key = `${node.slug}:${String(node.sectionIndex)}`;
        const isCollapsed = collapsed.has(key);
        const isActive = resolvedId !== null && resolvedId === activeSectionId;

        return (
          <li key={key}>
            <div
              className={cn("flex items-center gap-0.5", depth > 0 && "ps-3")}
            >
              {hasChildren ? (
                <Button
                  aria-label={t("internalLibrary.contentsTab")}
                  onClick={() => toggle(key)}
                  size="icon-xs"
                  variant="ghost"
                >
                  {isCollapsed ? (
                    <ChevronRightIcon className="size-3" />
                  ) : (
                    <ChevronDownIcon className="size-3" />
                  )}
                </Button>
              ) : (
                <span className="w-2 shrink-0" />
              )}
              <Button
                className="min-w-0 flex-1 justify-start text-start"
                disabled={resolvedId === null}
                disabledReason={t("internalLibrary.contentsTab")}
                onClick={() => {
                  if (resolvedId) {
                    onSelectSection(resolvedId);
                  }
                }}
                size="xs"
                variant={isActive ? "secondary" : "ghost"}
              >
                <TruncatedText>{node.title}</TruncatedText>
              </Button>
            </div>
            {hasChildren && !isCollapsed ? (
              <TocTreeBranch
                activeSectionId={activeSectionId}
                depth={depth + 1}
                nodes={children}
                onSelectSection={onSelectSection}
                sectionIdByIndex={sectionIdByIndex}
              />
            ) : null}
          </li>
        );
      })}
    </ul>
  );
};

const LibraryReaderLeftRail = ({
  leftTab,
  onTabChange,
  jumpQuery,
  onJumpQueryChange,
  jumpIndex,
  onJumpIndexChange,
  jumpMatches,
  selectedJumpTarget,
  tocNodes,
  activeSectionId,
  sectionIdByIndex,
  onSelectSection,
  searchInput,
  onSearchInputChange,
  submittedQuery,
  totalMatches,
  clampedMatchIndex,
  onPrevMatch,
  onNextMatch,
  searchViewType,
  searchHits,
}: {
  leftTab: "contents" | "search";
  onTabChange: (tab: "contents" | "search") => void;
  jumpQuery: string;
  onJumpQueryChange: (val: string) => void;
  jumpIndex: number;
  onJumpIndexChange: (idx: number) => void;
  jumpMatches: readonly { id: string; title: string }[];
  selectedJumpTarget: { id: string; title: string } | undefined;
  tocNodes: readonly TocNode[];
  activeSectionId: string | null;
  sectionIdByIndex: ReadonlyMap<number, string>;
  onSelectSection: (sectionId: string) => void;
  searchInput: string;
  onSearchInputChange: (val: string) => void;
  submittedQuery: string;
  totalMatches: number;
  clampedMatchIndex: number;
  onPrevMatch: () => void;
  onNextMatch: () => void;
  searchViewType: string;
  searchHits: readonly { sectionId: string; title: string; snippet: string }[];
}) => {
  const t = useTranslations();
  const format = useFormatter();

  return (
    <aside className="bg-background flex w-64 shrink-0 flex-col border-e">
      <div className="flex items-center gap-1 border-b px-2 py-2">
        <Button
          className="flex-1"
          onClick={() => onTabChange("contents")}
          size="xs"
          variant={leftTab === "contents" ? "secondary" : "ghost"}
        >
          <ListTreeIcon className="size-3.5" />
          {t("internalLibrary.contentsTab")}
        </Button>
        <Button
          className="flex-1"
          onClick={() => onTabChange("search")}
          size="xs"
          variant={leftTab === "search" ? "secondary" : "ghost"}
        >
          <SearchIcon className="size-3.5" />
          {t("internalLibrary.searchTab")}
        </Button>
      </div>

      {leftTab === "contents" ? (
        <>
          <div className="border-b p-2.5">
            <OutlineJumpField
              matchCount={jumpMatches.length}
              onJump={() => {
                if (selectedJumpTarget) {
                  onSelectSection(selectedJumpTarget.id);
                }
              }}
              onSelectedIndexChange={onJumpIndexChange}
              onValueChange={onJumpQueryChange}
              selectedIndex={jumpIndex}
              selectedText={selectedJumpTarget?.title}
              value={jumpQuery}
            />
          </div>
          <ScrollArea className="min-h-0 flex-1">
            <nav className="p-2">
              {jumpQuery.trim().length === 0 && tocNodes.length > 0 ? (
                <TocTreeBranch
                  activeSectionId={activeSectionId}
                  nodes={tocNodes}
                  onSelectSection={onSelectSection}
                  sectionIdByIndex={sectionIdByIndex}
                />
              ) : (
                <ul className="flex flex-col gap-0.5">
                  {jumpMatches.map((section) => (
                    <li key={section.id}>
                      <Button
                        className="w-full justify-start text-start"
                        onClick={() => onSelectSection(section.id)}
                        size="xs"
                        variant={
                          section.id === activeSectionId ? "secondary" : "ghost"
                        }
                      >
                        <TruncatedText>{section.title}</TruncatedText>
                      </Button>
                    </li>
                  ))}
                </ul>
              )}
            </nav>
          </ScrollArea>
        </>
      ) : (
        <>
          <div className="flex flex-col gap-2 border-b p-2.5">
            <Input
              autoFocus
              onChange={(event) => onSearchInputChange(event.target.value)}
              placeholder={t("internalLibrary.searchInBookPlaceholder")}
              size="sm"
              value={searchInput}
            />
            {submittedQuery.length > 0 && totalMatches > 0 ? (
              <div className="text-muted-foreground text-2xs flex items-center justify-between">
                <span className="tabular-nums">
                  {t("internalLibrary.matchProgress", {
                    current: format.number(clampedMatchIndex + 1),
                    total: format.number(totalMatches),
                  })}
                </span>
                <div className="flex items-center gap-0.5">
                  <Button
                    aria-label={t("common.previous")}
                    onClick={onPrevMatch}
                    size="icon-xs"
                    variant="ghost"
                  >
                    <ChevronLeftIcon className="size-3" />
                  </Button>
                  <Button
                    aria-label={t("common.next")}
                    onClick={onNextMatch}
                    size="icon-xs"
                    variant="ghost"
                  >
                    <ChevronRightIcon className="size-3" />
                  </Button>
                </div>
              </div>
            ) : null}
          </div>
          <ScrollArea className="min-h-0 flex-1">
            <div className="flex flex-col gap-1.5 p-2">
              {submittedQuery.length === 0 ? (
                <p className="text-muted-foreground px-2 py-4 text-center text-xs">
                  {t("internalLibrary.searchEmptyHint")}
                </p>
              ) : null}
              {submittedQuery.length > 0 && searchViewType === "loading" ? (
                <p className="text-muted-foreground px-2 py-4 text-center text-xs">
                  {t("internalLibrary.searching")}
                </p>
              ) : null}
              {submittedQuery.length > 0 &&
              searchViewType !== "loading" &&
              searchHits.length === 0 ? (
                <p className="text-muted-foreground px-2 py-4 text-center text-xs">
                  {t("internalLibrary.noSearchHits", {
                    query: submittedQuery,
                  })}
                </p>
              ) : null}
              {submittedQuery.length > 0 && searchHits.length > 0
                ? searchHits.map((hit) => (
                    <Button
                      key={hit.sectionId}
                      className="h-auto w-full flex-col items-start text-start"
                      layout="wrap"
                      onClick={() => onSelectSection(hit.sectionId)}
                      variant={
                        hit.sectionId === activeSectionId
                          ? "secondary"
                          : "outline"
                      }
                    >
                      <TruncatedText className="text-foreground text-xs font-medium">
                        {hit.title}
                      </TruncatedText>
                      <TruncatedText
                        className="text-muted-foreground text-2xs leading-relaxed font-normal"
                        lines={2}
                      >
                        {hit.snippet.replaceAll(/<\/?b>/gu, "")}
                      </TruncatedText>
                    </Button>
                  ))
                : null}
            </div>
          </ScrollArea>
        </>
      )}
    </aside>
  );
};

const formatSectionPageLabel = (
  provenance: readonly {
    printedPage?: string | undefined;
    pdfPageIndex?: number | undefined;
  }[],
): string | null => {
  const resolvePage = (
    entry:
      | { printedPage?: string | undefined; pdfPageIndex?: number | undefined }
      | undefined,
  ): string | null => {
    if (!entry) {
      return null;
    }
    if (entry.printedPage && entry.printedPage.length > 0) {
      return entry.printedPage;
    }
    if (entry.pdfPageIndex !== undefined) {
      return String(entry.pdfPageIndex + 1);
    }
    return null;
  };
  const firstPage = resolvePage(provenance.at(0));
  if (firstPage === null) {
    return null;
  }
  const lastPage = resolvePage(provenance.at(-1));
  return lastPage !== null && lastPage !== firstPage
    ? `p. ${firstPage}-${lastPage}`
    : `p. ${firstPage}`;
};

const LibraryReaderHeader = ({
  editionLabel,
  pageLabel,
  sectionPosition,
  totalSections,
  showLeftRail,
  leftTab,
  focusMode,
  showInspector,
  onToggleLeftRail,
  onOpenSearch,
  onToggleFocus,
  onToggleInspector,
}: {
  editionLabel: string;
  pageLabel: string | null;
  sectionPosition: number;
  totalSections: number;
  showLeftRail: boolean;
  leftTab: "contents" | "search";
  focusMode: boolean;
  showInspector: boolean;
  onToggleLeftRail: () => void;
  onOpenSearch: () => void;
  onToggleFocus: () => void;
  onToggleInspector: () => void;
}) => {
  const t = useTranslations();
  const format = useFormatter();
  const progressPercent =
    totalSections > 0
      ? Math.min(100, Math.max(0, (sectionPosition / totalSections) * 100))
      : 0;

  return (
    <header className="bg-background/95 relative flex h-10 shrink-0 items-center justify-between gap-3 border-b px-4 backdrop-blur-xs">
      <div className="flex min-w-0 items-center gap-2">
        <TruncatedText className="text-muted-foreground max-w-xs text-xs font-medium sm:max-w-sm">
          {editionLabel}
        </TruncatedText>
        {pageLabel ? (
          <span className="bg-muted text-muted-foreground text-2xs hidden rounded-sm px-1.5 py-0.5 font-medium tabular-nums sm:inline">
            {pageLabel}
          </span>
        ) : null}
        {totalSections > 1 && sectionPosition > 0 ? (
          <span className="text-muted-foreground text-2xs hidden tabular-nums md:inline">
            {t("internalLibrary.sectionProgress", {
              current: format.number(sectionPosition),
              total: format.number(totalSections),
            })}
          </span>
        ) : null}
      </div>

      <div className="flex shrink-0 items-center gap-1">
        <Button
          aria-label={t("internalLibrary.contentsTab")}
          onClick={onToggleLeftRail}
          size="icon-xs"
          variant={showLeftRail ? "secondary" : "ghost"}
        >
          <ListTreeIcon className="size-3.5" />
        </Button>
        <Button
          aria-label={t("internalLibrary.findAction")}
          onClick={onOpenSearch}
          size="xs"
          variant={showLeftRail && leftTab === "search" ? "secondary" : "ghost"}
        >
          <SearchIcon className="size-3.5" />
          <span className="hidden sm:inline">
            {t("internalLibrary.findAction")}
          </span>
        </Button>
        <Button
          aria-label={t("internalLibrary.openReader")}
          onClick={onToggleFocus}
          size="icon-xs"
          variant={focusMode ? "secondary" : "ghost"}
        >
          {focusMode ? (
            <Minimize2Icon className="size-3.5" />
          ) : (
            <Maximize2Icon className="size-3.5" />
          )}
        </Button>
        <Button
          aria-label={t("internalLibrary.bookDetails")}
          onClick={onToggleInspector}
          size="icon-xs"
          variant={showInspector ? "secondary" : "ghost"}
        >
          <InfoIcon className="size-3.5" />
        </Button>
      </div>

      {totalSections > 1 ? (
        <div
          aria-hidden="true"
          className="bg-primary/60 pointer-events-none absolute inset-x-0 bottom-0 h-0.5 origin-left transition-transform duration-200"
          style={{ transform: `scaleX(${String(progressPercent / 100)})` }}
        />
      ) : null}
    </header>
  );
};

type SectionNavItem = {
  id: string;
  title: string;
};

type LibraryReaderArticleProps = {
  articleRef: React.RefObject<HTMLElement | null>;
  textScale: WebReaderTextScale;
  isLoading: boolean;
  sectionView: ReturnType<typeof queryView>;
  blocks: Block[];
  notes: readonly { noteId: string; label: string; blocks: Block[] }[];
  hasData: boolean;
  clampedMatchIndex: number;
  annotationAnchorsByPieceId: ReturnType<typeof buildAnnotationAnchors>;
  rangesByPieceId: Record<string, ReaderMarkRange[]>;
  prevSection: SectionNavItem | null;
  nextSection: SectionNavItem | null;
  onSelectSection: (sectionId: string) => void;
};

const LibraryReaderArticle = ({
  articleRef,
  textScale,
  isLoading,
  sectionView,
  blocks,
  notes,
  hasData,
  clampedMatchIndex,
  annotationAnchorsByPieceId,
  rangesByPieceId,
  prevSection,
  nextSection,
  onSelectSection,
}: LibraryReaderArticleProps) => {
  const t = useTranslations();
  const format = useFormatter();

  if (isLoading) {
    return (
      <div className="flex flex-col gap-4 py-8">
        <Skeleton className="h-7 w-2/3" />
        <Skeleton className="h-4 w-full" />
        <Skeleton className="h-4 w-11/12" />
        <Skeleton className="h-4 w-4/5" />
      </div>
    );
  }

  if (sectionView.type !== "items" || !hasData) {
    return (
      <QueryViewFeedback
        message={t("common.unexpectedError")}
        view={sectionView}
      />
    );
  }

  return (
    <article
      ref={articleRef}
      className="flex flex-col"
      {...textScale.rootProps}
    >
      {blocks.map((block) => (
        <BlockRenderer
          key={block.id}
          activeMatchIndex={clampedMatchIndex}
          anchorsByPieceId={annotationAnchorsByPieceId}
          block={block}
          rangesByPieceId={rangesByPieceId}
          variant="library-book"
        />
      ))}

      {notes.length > 0 ? (
        <section className="mt-6 flex flex-col gap-3 border-t pt-6 font-sans">
          <h2 className="text-muted-foreground text-xs font-semibold tracking-wide uppercase">
            {t("internalLibrary.footnotesHeading")} (
            {format.number(notes.length)})
          </h2>
          <div className="flex flex-col gap-2.5" role="list">
            {notes.map((note) => (
              <div
                key={note.noteId}
                className="bg-muted/25 flex items-baseline gap-2.5 rounded-md border px-3.5 py-2.5 text-xs leading-relaxed"
                role="listitem"
              >
                <span className="text-muted-foreground text-2xs shrink-0 font-mono font-semibold">
                  [{note.label}]
                </span>
                <div className="min-w-0 flex-1 font-serif text-sm">
                  {note.blocks.map((block) => (
                    <BlockRenderer
                      key={block.id}
                      activeMatchIndex={clampedMatchIndex}
                      anchorsByPieceId={annotationAnchorsByPieceId}
                      block={block}
                      rangesByPieceId={rangesByPieceId}
                      variant="library-book"
                    />
                  ))}
                </div>
              </div>
            ))}
          </div>
        </section>
      ) : null}

      <footer className="mt-8 flex items-center justify-between gap-4 border-t pt-6 font-sans">
        {prevSection ? (
          <Button
            className="max-w-xs"
            onClick={() => onSelectSection(prevSection.id)}
            size="sm"
            variant="outline"
          >
            <ChevronLeftIcon className="size-3.5 shrink-0" />
            <TruncatedText>{prevSection.title}</TruncatedText>
          </Button>
        ) : (
          <span />
        )}
        {nextSection ? (
          <Button
            className="max-w-xs"
            onClick={() => onSelectSection(nextSection.id)}
            size="sm"
            variant="outline"
          >
            <TruncatedText>{nextSection.title}</TruncatedText>
            <ChevronRightIcon className="size-3.5 shrink-0" />
          </Button>
        ) : (
          <span />
        )}
      </footer>
    </article>
  );
};

const useReaderSelectionObserver = (
  articleRef: React.RefObject<HTMLElement | null>,
  onSelectionChange: (next: FloatingSelectionState | null) => void,
) => {
  useExternalSyncEffect(() => {
    const handleSelectionChange = () => {
      const root = articleRef.current;
      const selection = window.getSelection();
      if (!root || !selection || selection.isCollapsed) {
        onSelectionChange(null);
        return;
      }
      const anchors = selectionAnchorsFrom(selection, root);
      if (anchors.length === 0) {
        onSelectionChange(null);
        return;
      }
      const rect = selection.getRangeAt(0).getBoundingClientRect();
      onSelectionChange({
        anchors,
        rect: { top: rect.top, left: rect.left + rect.width / 2 },
      });
    };
    document.addEventListener("selectionchange", handleSelectionChange);
    return () => {
      document.removeEventListener("selectionchange", handleSelectionChange);
    };
  }, [articleRef, onSelectionChange]);
};

const prefetchSectionShard = ({
  queryClient,
  organizationId,
  editionId,
  sectionId,
}: {
  queryClient: ReturnType<typeof useQueryClient>;
  organizationId: string;
  editionId: string;
  sectionId: string;
}) => {
  detached(
    prefetchRouteQuery(
      queryClient,
      librarySectionOptions({ organizationId, editionId, sectionId }),
      (error) => {
        getAnalytics().captureError(error, {
          fingerprintKey: "knowledge.library.reader.prefetchNext:failure",
          scope: {
            type: "request",
            method: "GET",
            routeTemplate: "/library/editions/:editionId/sections/:sectionId",
          },
        });
      },
    ),
    "library-reader.prefetch-next",
  );
};

const useLibraryReaderTextAnchors = ({
  organizationId,
  editionId,
  sectionId,
  annotationItems,
  activeBlocks,
}: {
  organizationId: string;
  editionId: string;
  sectionId: string | null;
  annotationItems: ReturnType<typeof useLibrarySectionAnnotations>["items"];
  activeBlocks: Block[];
}) => {
  const { openStatute, openDecision } = useOpenLibraryCitation();
  const citationsQuery = useQuery({
    ...librarySectionCitationsOptions({
      organizationId,
      editionId,
      sectionId: sectionId ?? "00000000-0000-0000-0000-000000000000",
    }),
    enabled: sectionId !== null,
  });
  const citationsView = queryView(citationsQuery);
  const occurrences =
    citationsView.type === "items"
      ? optionalArray(citationsView.items.occurrences)
      : [];

  const placement =
    activeBlocks.length > 0
      ? placeReaderMarks(annotationItems, buildReaderTextPieces(activeBlocks))
      : { placed: [], orphaned: [] };
  const annotationSources: AnnotationAnchorSource[] = placement.placed.map(
    (item) => ({
      blockAnchorId: item.blockAnchorId,
      color: item.color,
      endOffset: item.endOffset,
      id: item.id,
      kind: item.kind,
      quote: item.quote,
      startOffset: item.startOffset,
      style: item.style,
    }),
  );

  return buildLibraryReaderTextAnchors({
    blocks: activeBlocks,
    annotations: annotationSources,
    occurrences,
    onOpenStatute: openStatute,
    onOpenDecision: openDecision,
  });
};

const clearDomSelection = () => {
  window.getSelection()?.removeAllRanges();
};

const scrollToReaderBlock = (
  articleRef: React.RefObject<HTMLElement | null>,
  blockAnchorId: string,
): void => {
  const el = articleRef.current?.querySelector(
    `[data-block-anchor="${blockAnchorId}"]`,
  );
  if (el instanceof HTMLElement) {
    el.scrollIntoView({ behavior: "smooth", block: "center" });
  }
};

const isEditableKeyboardTarget = (target: EventTarget | null): boolean => {
  if (!(target instanceof HTMLElement)) {
    return false;
  }
  const tag = target.tagName;
  return (
    tag === "INPUT" ||
    tag === "TEXTAREA" ||
    tag === "SELECT" ||
    target.isContentEditable
  );
};

const useReaderKeyboardShortcuts = ({
  rootRef,
  onOpenSearch,
  onPrevSection,
  onNextSection,
  onToggleFocus,
  onEscape,
}: {
  rootRef: React.RefObject<HTMLElement | null>;
  onOpenSearch: () => void;
  onPrevSection: () => void;
  onNextSection: () => void;
  onToggleFocus: () => void;
  onEscape: () => void;
}) => {
  const handleKeyDown = useLatestCallback((event: KeyboardEvent) => {
    if (event.key === "Escape") {
      onEscape();
      return;
    }
    if (isEditableKeyboardTarget(event.target)) {
      return;
    }
    const ch = typedCharacter(event);
    if (ch === "/") {
      event.preventDefault();
      onOpenSearch();
    } else if (ch === "[") {
      onPrevSection();
    } else if (ch === "]") {
      onNextSection();
    } else if (ch === "z") {
      onToggleFocus();
    }
  });

  useFindSurface({
    enabled: true,
    onFind: onOpenSearch,
    owner: "document",
    root: rootRef,
    scope: "app",
  });

  useExternalSyncEffect(() => {
    window.addEventListener("keydown", handleKeyDown);
    return () => {
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [handleKeyDown]);
};

const formatSelectionCitation = ({
  anchors,
  authors,
  workTitle,
  editionLabel,
  sectionTitle,
  pageLabel,
}: {
  anchors: readonly SelectionAnchor[];
  authors: readonly string[];
  workTitle: string;
  editionLabel: string;
  sectionTitle: string | null;
  pageLabel: string | null;
}): string => {
  const quote = anchors.map((a) => a.quote).join(" ");
  const sourceParts = [
    authors.length > 0 ? authors.join(", ") : null,
    workTitle,
    editionLabel,
    sectionTitle,
    pageLabel,
  ].filter((item): item is string => item !== null && item.length > 0);
  return `"${quote}" (${sourceParts.join(", ")})`;
};

const useLibraryReaderSectionSelection = ({
  editionId,
  organizationId,
  sections,
  onSectionChanged,
}: {
  editionId: string;
  organizationId: string;
  sections: readonly SectionNavItem[];
  onSectionChanged: () => void;
}) => {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const urlSectionId = routeApi.useSearch({
    select: (search) => search.section ?? null,
  });
  const resolvedSelectedId =
    urlSectionId !== null && sections.some((s) => s.id === urlSectionId)
      ? urlSectionId
      : null;
  const activeSectionId = resolvedSelectedId ?? sections.at(0)?.id ?? null;
  const activeSectionIndex = sections.findIndex(
    (s) => s.id === activeSectionId,
  );
  const prevSection =
    activeSectionIndex > 0
      ? (sections.at(activeSectionIndex - 1) ?? null)
      : null;
  const nextSection =
    activeSectionIndex !== -1 && activeSectionIndex + 1 < sections.length
      ? (sections.at(activeSectionIndex + 1) ?? null)
      : null;

  const selectSection = (sectionId: string) => {
    detached(
      navigate({
        replace: true,
        search: (previous) => ({ ...previous, section: sectionId }),
        to: ".",
      }),
      "library.select-section",
    );
    onSectionChanged();
    const idx = sections.findIndex((s) => s.id === sectionId);
    const adjacent = sections.at(idx + 1);
    if (adjacent) {
      prefetchSectionShard({
        queryClient,
        organizationId,
        editionId,
        sectionId: adjacent.id,
      });
    }
  };

  return {
    activeSectionId,
    activeSectionIndex,
    prevSection,
    nextSection,
    selectSection,
    selectPrevSection: () => {
      if (prevSection) {
        selectSection(prevSection.id);
      }
    },
    selectNextSection: () => {
      if (nextSection) {
        selectSection(nextSection.id);
      }
    },
  };
};

const READER_PANES_STORAGE_KEY = "stella.library.reader.panes";

const readerPanesSchema = v.strictObject({
  leftOpen: v.boolean(),
  inspectorOpen: v.boolean(),
});

const readSavedReaderPanes = (): {
  leftOpen: boolean;
  inspectorOpen: boolean;
} => {
  const wide = typeof window !== "undefined" ? window.innerWidth >= 1280 : true;
  const medium =
    typeof window !== "undefined" ? window.innerWidth >= 1024 : true;
  if (typeof window === "undefined") {
    return { leftOpen: medium, inspectorOpen: false };
  }
  const parsed = readStoredJson(
    deviceStorage("local").getItem(READER_PANES_STORAGE_KEY),
    readerPanesSchema,
  );
  if (!parsed) {
    return { leftOpen: medium, inspectorOpen: false };
  }
  return {
    leftOpen: medium ? parsed.leftOpen : false,
    inspectorOpen: wide ? parsed.inspectorOpen : false,
  };
};

const saveReaderPanes = (panes: {
  leftOpen: boolean;
  inspectorOpen: boolean;
}) => {
  if (typeof window === "undefined") {
    return;
  }
  writeStoredJson(deviceStorage("local"), READER_PANES_STORAGE_KEY, panes);
};

const useReaderPanesState = () => {
  const [panes, setPanes] = useState(readSavedReaderPanes);
  const setLeftOpen = (updater: boolean | ((prev: boolean) => boolean)) => {
    setPanes((prev) => {
      const next = {
        ...prev,
        leftOpen:
          typeof updater === "function" ? updater(prev.leftOpen) : updater,
      };
      saveReaderPanes(next);
      return next;
    });
  };
  const setInspectorOpen = (
    updater: boolean | ((prev: boolean) => boolean),
  ) => {
    setPanes((prev) => {
      const next = {
        ...prev,
        inspectorOpen:
          typeof updater === "function" ? updater(prev.inspectorOpen) : updater,
      };
      saveReaderPanes(next);
      return next;
    });
  };
  return {
    leftOpen: panes.leftOpen,
    inspectorOpen: panes.inspectorOpen,
    setLeftOpen,
    setInspectorOpen,
  };
};

const usePublishLibraryBreadcrumb = (
  editionId: string,
  workTitle: string | null,
) => {
  const navigate = useNavigate();
  const setNavOpen = useLibraryNavStore((s) => s.setOpen);
  const clearNav = useLibraryNavStore((s) => s.clear);
  const handleBackToLibrary = useLatestCallback(() => {
    detached(
      navigate({ to: "/knowledge/library" }),
      "knowledge-library-reader.back-to-library",
    );
  });

  useExternalSyncEffect(() => {
    if (workTitle === null) {
      return undefined;
    }
    setNavOpen({
      id: editionId,
      name: workTitle,
      exit: handleBackToLibrary,
    });
    return () => clearNav();
  }, [editionId, workTitle, handleBackToLibrary, setNavOpen, clearNav]);
};

const buildActiveSectionBlocks = (
  data: { blocks: Block[]; notes: { blocks: Block[] }[] } | undefined,
): Block[] =>
  data ? [...data.blocks, ...data.notes.flatMap((note) => note.blocks)] : [];

const buildSelectionCitationHandlers = ({
  selectionState,
  authors,
  workTitle,
  editionLabel,
  sectionTitle,
  pageLabel,
  copyControl,
  dismissSelection,
}: {
  selectionState: FloatingSelectionState | null;
  authors: readonly string[];
  workTitle: string;
  editionLabel: string;
  sectionTitle: string | null;
  pageLabel: string | null;
  copyControl: ReturnType<typeof useCopyControl>;
  dismissSelection: () => void;
}) => {
  const buildCitation = () =>
    selectionState
      ? formatSelectionCitation({
          anchors: selectionState.anchors,
          authors,
          workTitle,
          editionLabel,
          sectionTitle,
          pageLabel,
        })
      : null;

  return {
    copySelectedCitation: () => {
      const formatted = buildCitation();
      if (formatted) {
        detached(
          copyControl.copy(formatted),
          "library.copy-selection-citation",
        );
        dismissSelection();
      }
    },
    askAiAboutSelection: () => {
      const formatted = buildCitation();
      if (formatted) {
        openPublicLawChat({ label: workTitle, prompt: formatted });
        dismissSelection();
      }
    },
  };
};

const MemberLibraryReaderPage = () => {
  const t = useTranslations();
  const copyControl = useCopyControl({ confirmation: "toast" });
  const user = useAuthenticatedUser();
  const organizationId = user.activeOrganizationId;
  const editionId = routeApi.useParams({
    select: (params) => params.editionId,
  });

  const readerArticleRef = useRef<HTMLElement | null>(null);

  const editionQuery = useQuery(
    libraryEditionOptions(organizationId, editionId),
  );
  const editionView = queryView(editionQuery);
  usePublishLibraryBreadcrumb(editionId, editionQuery.data?.work.title ?? null);

  const sections = optionalArray(editionQuery.data?.sections);
  const [leftTab, setLeftTab] = useState<"contents" | "search">("contents");
  const { leftOpen, inspectorOpen, setLeftOpen, setInspectorOpen } =
    useReaderPanesState();
  const [inspectorTab, setInspectorTab] = useState<ReaderInspectorTab>("notes");
  const [focusMode, setFocusMode] = useState(false);
  const textScale = useWebReaderTextScale();

  const [jumpQuery, setJumpQuery] = useState("");
  const [jumpIndex, setJumpIndex] = useState(0);

  const [searchInput, setSearchInput] = useState("");
  const [activeMatchIndex, setActiveMatchIndex] = useState(0);
  const submittedQuery = searchInput.trim();

  const [selectionState, setSelectionState] =
    useState<FloatingSelectionState | null>(null);

  const {
    activeSectionId,
    activeSectionIndex,
    prevSection,
    nextSection,
    selectSection,
    selectPrevSection,
    selectNextSection,
  } = useLibraryReaderSectionSelection({
    editionId,
    organizationId,
    sections,
    onSectionChanged: () => {
      setSelectionState(null);
      setActiveMatchIndex(0);
    },
  });

  const sectionQuery = useQuery({
    ...librarySectionOptions({
      organizationId,
      editionId,
      sectionId: activeSectionId ?? "00000000-0000-0000-0000-000000000000",
    }),
    enabled: activeSectionId !== null,
  });
  const sectionView = queryView(sectionQuery);

  const sectionAnnotations = useLibrarySectionAnnotations({
    organizationId,
    editionId,
    sectionId: activeSectionId,
  });

  const searchQuery = useQuery(
    libraryEditionSearchOptions({
      organizationId,
      editionId,
      q: submittedQuery,
    }),
  );
  const searchView = queryView(searchQuery);

  const dismissSelection = () => {
    clearDomSelection();
    setSelectionState(null);
  };
  const openLeftSearch = () => {
    setFocusMode(false);
    setLeftOpen(true);
    setLeftTab("search");
  };

  useReaderSelectionObserver(readerArticleRef, setSelectionState);

  useReaderKeyboardShortcuts({
    rootRef: readerArticleRef,
    onOpenSearch: openLeftSearch,
    onPrevSection: selectPrevSection,
    onNextSection: selectNextSection,
    onToggleFocus: () => setFocusMode((prev) => !prev),
    onEscape: () => {
      if (selectionState) {
        dismissSelection();
      } else if (focusMode) {
        setFocusMode(false);
      }
    },
  });

  const activeBlocks = buildActiveSectionBlocks(sectionQuery.data);

  const annotationAnchorsByPieceId = useLibraryReaderTextAnchors({
    organizationId,
    editionId,
    sectionId: activeSectionId,
    annotationItems: sectionAnnotations.items,
    activeBlocks,
  });

  if (editionQuery.isLoading) {
    return <LibraryReaderPending />;
  }

  if (editionView.type !== "items" || !editionQuery.data) {
    return (
      <div className="p-6">
        <QueryViewFeedback
          message={t("common.unexpectedError")}
          view={editionView}
        />
      </div>
    );
  }

  const { work, edition, revision } = editionQuery.data;
  const parts = optionalArray(editionQuery.data.parts);
  const tocNodes: readonly TocNode[] = optionalArray(revision?.toc);
  const sectionIdByIndex = new Map<number, string>(
    sections.map((s) => [s.sectionIndex, s.id]),
  );

  const matchesJump = createSearchQueryMatcher(jumpQuery);
  const jumpMatches = sections.filter((s) => matchesJump(s.title));
  const selectedJumpTarget = jumpMatches.at(jumpIndex) ?? jumpMatches.at(0);

  const { rangesByPieceId, totalMatches } = buildShardMatchRanges(
    activeBlocks,
    submittedQuery,
  );
  const clampedMatchIndex =
    totalMatches > 0 ? activeMatchIndex % totalMatches : 0;

  const pageLabel = formatSectionPageLabel(
    optionalArray(sectionQuery.data?.pageProvenance),
  );

  const { copySelectedCitation, askAiAboutSelection } =
    buildSelectionCitationHandlers({
      selectionState,
      authors: work.authors,
      workTitle: work.title,
      editionLabel: edition.editionLabel,
      sectionTitle: sectionQuery.data?.title ?? null,
      pageLabel,
      copyControl,
      dismissSelection,
    });

  const searchHits = optionalArray(searchQuery.data?.items);
  const showLeftRail = leftOpen && !focusMode;
  const showInspector = inspectorOpen && !focusMode;

  return (
    <div className="flex h-full min-h-0 flex-col">
      <LibraryReaderHeader
        editionLabel={edition.editionLabel}
        focusMode={focusMode}
        leftTab={leftTab}
        onOpenSearch={openLeftSearch}
        onToggleFocus={() => setFocusMode((prev) => !prev)}
        onToggleInspector={() => {
          setFocusMode(false);
          setInspectorOpen((prev) => (focusMode ? true : !prev));
        }}
        onToggleLeftRail={() => {
          setFocusMode(false);
          setLeftOpen((prev) => (focusMode ? true : !prev));
        }}
        pageLabel={pageLabel}
        sectionPosition={activeSectionIndex === -1 ? 0 : activeSectionIndex + 1}
        showInspector={showInspector}
        showLeftRail={showLeftRail}
        totalSections={sections.length}
      />

      <div className="flex min-h-0 flex-1">
        {showLeftRail ? (
          <LibraryReaderLeftRail
            activeSectionId={activeSectionId}
            clampedMatchIndex={clampedMatchIndex}
            jumpIndex={jumpIndex}
            jumpMatches={jumpMatches}
            jumpQuery={jumpQuery}
            leftTab={leftTab}
            onJumpIndexChange={setJumpIndex}
            onJumpQueryChange={(val) => {
              setJumpQuery(val);
              setJumpIndex(0);
            }}
            onNextMatch={() =>
              setActiveMatchIndex((prev) => (prev + 1) % totalMatches)
            }
            onPrevMatch={() =>
              setActiveMatchIndex((prev) =>
                prev <= 0 ? totalMatches - 1 : prev - 1,
              )
            }
            onSearchInputChange={(val) => {
              setSearchInput(val);
              setActiveMatchIndex(0);
            }}
            onSelectSection={selectSection}
            onTabChange={setLeftTab}
            searchHits={searchHits}
            searchInput={searchInput}
            searchViewType={searchView.type}
            sectionIdByIndex={sectionIdByIndex}
            selectedJumpTarget={selectedJumpTarget}
            submittedQuery={submittedQuery}
            tocNodes={tocNodes}
            totalMatches={totalMatches}
          />
        ) : null}

        <LegalReaderAIChat
          activeLegal={{
            type: "library-edition",
            editionId,
            sectionId: activeSectionId ?? undefined,
            title: sectionQuery.data?.title || work.title,
          }}
          aiMode="enabled"
          className={cn("min-w-0 flex-1", LEGAL_READER_LAYOUT_CLASS_NAME)}
        >
          <FloatingZoomControls
            atMax={textScale.atMax}
            atMin={textScale.atMin}
            className={LEGAL_READER_CONTROLS_BAR_CLASS_NAME}
            level={textScale.level}
            onReset={textScale.reset}
            onZoom={textScale.zoom}
          />
          <ScrollArea className="h-full min-w-0 flex-1">
            <div
              className={cn(
                "mx-auto flex w-full max-w-3xl flex-col gap-6 px-8 py-10 pb-28",
                LEGAL_READER_CONTENT_CLEARANCE_CLASS_NAME,
              )}
            >
              {selectionState ? (
                <FloatingSelectionToolbar
                  isPending={sectionAnnotations.isPending}
                  onAskAi={askAiAboutSelection}
                  onComment={(body, visibility) =>
                    sectionAnnotations.createComment({
                      body,
                      spans: selectionState.anchors,
                      visibility,
                    })
                  }
                  onCopyCitation={copySelectedCitation}
                  onDismiss={dismissSelection}
                  onHighlight={(color, visibility) =>
                    sectionAnnotations.createHighlight({
                      color,
                      spans: selectionState.anchors,
                      visibility,
                    })
                  }
                  selection={selectionState}
                />
              ) : null}

              <LibraryReaderArticle
                annotationAnchorsByPieceId={annotationAnchorsByPieceId}
                articleRef={readerArticleRef}
                blocks={optionalArray(sectionQuery.data?.blocks)}
                clampedMatchIndex={clampedMatchIndex}
                hasData={sectionQuery.data !== undefined}
                isLoading={sectionQuery.isLoading}
                nextSection={nextSection}
                notes={optionalArray(sectionQuery.data?.notes)}
                onSelectSection={selectSection}
                prevSection={prevSection}
                rangesByPieceId={rangesByPieceId}
                sectionView={sectionView}
                textScale={textScale}
              />
            </div>
          </ScrollArea>
        </LegalReaderAIChat>

        {showInspector ? (
          <LibraryReaderInspector
            activeTab={inspectorTab}
            annotations={sectionAnnotations.items}
            currentUserId={user.id}
            edition={edition}
            editionId={editionId}
            onDeleteAnnotation={(id) => sectionAnnotations.deleteAnnotation(id)}
            onJumpToBlock={(blockAnchorId) =>
              scrollToReaderBlock(readerArticleRef, blockAnchorId)
            }
            onTabChange={setInspectorTab}
            onToggleVisibility={(annotationId, visibility) =>
              sectionAnnotations.toggleVisibility({ annotationId, visibility })
            }
            organizationId={organizationId}
            parts={parts}
            sectionId={activeSectionId}
            work={work}
          />
        ) : null}
      </div>
    </div>
  );
};

export const LibraryReaderPage = () => (
  <KnowledgeMemberOnly pending={<LibraryReaderPending />}>
    {() => <MemberLibraryReaderPage />}
  </KnowledgeMemberOnly>
);
