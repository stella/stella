import { type ReactElement, useRef, useState } from "react";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { getRouteApi, useLinkProps, useNavigate } from "@tanstack/react-router";
import { useTranslations } from "use-intl";
import * as v from "valibot";

import type { ReaderAnnotationVisibility } from "@stll/api-contract/legal-reader-annotations";
import { isUuid } from "@stll/api-contract/safe-id";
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
import { hasReplacementCharacter } from "@stll/legal-ast/page-furniture";
import { placeReaderMarks } from "@stll/legal-ast/reader-text-quote";
import { createSearchQueryMatcher } from "@stll/text-normalize/search-query-matcher";
import { Button } from "@stll/ui/button";
import {
  useDebouncedValue,
  useExternalSyncEffect,
  useLatestCallback,
} from "@stll/ui/effects";
import { useLayoutMeasurement } from "@stll/ui/effects-dom";
import { Form } from "@stll/ui/form";
import {
  ChevronDownIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  CopyFromMenuIcon,
  GlobeIcon,
  InfoIcon,
  LinkIcon,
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
import { Sheet, SheetHeader, SheetPopup, SheetTitle } from "@stll/ui/sheet";
import { Textarea } from "@stll/ui/textarea";
import { TruncatedText } from "@stll/ui/truncated-text";
import { typedCharacter } from "@stll/ui/typed-character";
import { cn } from "@stll/ui/utils";

import { BlockingFields } from "@/components/blocking-form";
import { useCopyControl } from "@/components/copy-control";
import type { SelectionAnchor } from "@/components/legal-reader/annotations/selection-anchor";
import { LegalReaderAIChat } from "@/components/legal-reader/legal-reader-ai-chat";
import { LEGAL_READER_LAYOUT_CLASS_NAME } from "@/components/legal-reader/legal-reader-controls.pending";
import { OutlineJumpField } from "@/components/legal-reader/outline-jump-field";
import { ReaderParagraphsPending } from "@/components/legal-reader/reader-text.pending";
import { useWebReaderTextScale } from "@/components/legal-reader/use-web-reader-text-scale";
import { openPublicLawChat } from "@/components/public-law-ask";
import { QueryViewFeedback } from "@/components/query-view-feedback";
import { useCommentSubmission } from "@/components/selection-comment";
import { MarkColorSwatches } from "@/components/selection-toolbar-marks";
import {
  LibraryReaderInspector,
  type ReaderInspectorTab,
} from "@/features/library/components/library-reader-inspector";
import { LibraryReadingCanvas } from "@/features/library/components/library-reading-canvas";
import {
  buildLibraryReaderTextAnchors,
  useOpenLibraryCitation,
} from "@/features/library/library-citation-anchors";
import {
  libraryPageRange,
  resolveLibraryPassage,
  selectedLibraryPages,
} from "@/features/library/library-passage";
import {
  libraryEditionOptions,
  libraryEditionSearchOptions,
  type LibrarySection,
  librarySectionCitationsOptions,
  librarySectionOptions,
} from "@/features/library/library-queries";
import { useLibrarySectionAnnotations } from "@/features/library/use-library-section-annotations";
import {
  type FloatingSelectionState,
  useLibrarySelection,
} from "@/features/library/use-library-selection";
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

const SEARCH_DELAY_MS = 220;
const EMPTY_SECTION_ID = "00000000-0000-0000-0000-000000000000";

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
  const { rangesByPieceId, matchCount } = searchReaderIndex(index, trimmed);
  return { rangesByPieceId, totalMatches: matchCount };
};

const FloatingSelectionToolbar = ({
  selection,
  annotations: { isCreating, createComment, createHighlight },
  onCompose,
  onCopyCitation,
  copyControl,
  sectionId,
  onAskAi,
  onDismiss,
}: {
  selection: FloatingSelectionState;
  annotations: Pick<
    ReturnType<typeof useLibrarySectionAnnotations>,
    "isCreating" | "createComment" | "createHighlight"
  >;
  onCompose: () => void;
  onCopyCitation: () => void;
  copyControl: ReturnType<typeof useCopyControl>;
  sectionId: string;
  onAskAi: () => void;
  onDismiss: () => void;
}) => {
  const t = useTranslations();
  const [visibility, setVisibility] =
    useState<ReaderAnnotationVisibility>("private");
  const params = routeApi.useParams({
    select: ({ workId, editionId }) => ({ workId, editionId }),
  });
  const { href } = useLinkProps({
    to: "/knowledge/library/$workId/$editionId",
    params,
    search: {
      section: sectionId,
      passage: selection.anchors.at(0)?.blockAnchorId,
    },
  });
  const commentOpen = selection.mode === "comment";
  const [commentBody, setCommentBody] = useState("");

  const submission = useCommentSubmission({
    body: commentBody,
    busy: isCreating,
    save: async (body) =>
      createComment({ body, visibility, spans: selection.anchors }),
    onClose: onDismiss,
  });
  const top = Math.max(56, selection.rect.top - 48);
  const left =
    window.innerWidth < 480
      ? window.innerWidth / 2
      : Math.max(230, Math.min(window.innerWidth - 230, selection.rect.left));

  return (
    <div
      className="bg-popover text-popover-foreground fixed z-50 max-w-[calc(100vw-1rem)] -translate-x-1/2 rounded-md border shadow-lg"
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
      <BlockingFields pending={submission.pending}>
        <div className="flex flex-wrap items-center gap-1 px-2 py-1.5">
          {!commentOpen && (
            <>
              <MarkColorSwatches
                onPick={(color) => {
                  if (!isCreating) {
                    createHighlight({
                      color,
                      visibility,
                      spans: selection.anchors,
                    });
                    onDismiss();
                  }
                }}
              />

              <div className="bg-border mx-1 h-4 w-px" />

              <Button onClick={onCompose} size="xs" variant="ghost">
                <MessageSquareTextIcon className="size-3.5" />
                {t("internalLibrary.noteAction")}
              </Button>

              <Button onClick={onCopyCitation} size="xs" variant="ghost">
                <CopyFromMenuIcon className="size-3.5" />
                {t("internalLibrary.citeAction")}
              </Button>

              {href ? (
                <Button
                  aria-label={t("common.copyLink")}
                  onClick={() => {
                    detached(
                      copyControl.copy(
                        new URL(href, window.location.origin).href,
                      ),
                      "library.copy-passage-link",
                    );
                    onDismiss();
                  }}
                  size="icon-xs"
                  variant="ghost"
                >
                  <LinkIcon className="size-3.5" />
                </Button>
              ) : null}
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
            </>
          )}

          <Button
            aria-label={t("internalLibrary.toggleAnnotationVisibility")}
            onClick={() =>
              setVisibility((prev) =>
                prev === "shared" ? "private" : "shared",
              )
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
            <Form density="compact" layout="stack" onSubmit={submission.submit}>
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
                    onClick={onDismiss}
                    type="button"
                    size="xs"
                    variant="ghost"
                  >
                    {t("common.cancel")}
                  </Button>
                  <Button
                    disabled={
                      submission.pending || commentBody.trim().length === 0
                    }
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
      </BlockingFields>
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
    <ul
      className={cn("flex flex-col gap-0.5", depth > 0 && depth <= 4 && "ps-3")}
    >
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
            <div className="flex items-center gap-0.5">
              {hasChildren ? (
                <Button
                  aria-expanded={!isCollapsed}
                  aria-label={node.title}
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
                aria-current={isActive ? "location" : undefined}
                className="h-auto min-w-0 flex-1 justify-start text-start"
                layout="wrap"
                disabled={resolvedId === null}
                disabledReason={node.title}
                onClick={() => {
                  if (resolvedId) {
                    onSelectSection(resolvedId);
                  }
                }}
                size="xs"
                variant={isActive ? "secondary" : "ghost"}
              >
                <TruncatedText lines={2}>{node.title}</TruncatedText>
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
  searchView,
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
  searchView: ReturnType<typeof queryView>;
  searchHits: readonly { sectionId: string; title: string; snippet: string }[];
}) => {
  const t = useTranslations();
  const format = useFormatter();
  const outline = useRef<HTMLElement | null>(null);
  useExternalSyncEffect(() => {
    if (leftTab === "contents" && activeSectionId && !jumpQuery.trim()) {
      outline.current
        ?.querySelector('[aria-current="location"]')
        ?.scrollIntoView({
          block: "nearest",
          inline: "nearest",
        });
    }
  }, [activeSectionId, leftTab, jumpQuery]);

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
            <nav ref={outline} className="p-2">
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
                        aria-current={
                          section.id === activeSectionId
                            ? "location"
                            : undefined
                        }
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
              onKeyDown={(event) => {
                if (
                  event.key === "Enter" &&
                  !event.nativeEvent.isComposing &&
                  totalMatches > 0
                ) {
                  event.preventDefault();
                  if (event.shiftKey) {
                    onPrevMatch();
                  } else {
                    onNextMatch();
                  }
                }
              }}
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
                  {searchInput.trim()
                    ? t("internalLibrary.searching")
                    : t("internalLibrary.searchEmptyHint")}
                </p>
              ) : null}
              {submittedQuery.length > 0 ? (
                <QueryViewFeedback view={searchView} />
              ) : null}
              {submittedQuery.length > 0 &&
              searchView.type === "items" &&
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
          variant={
            showLeftRail && leftTab === "contents" ? "secondary" : "ghost"
          }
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
  slug: string;
  id: string;
  title: string;
};

type LibraryReaderArticleProps = {
  articleRef: React.RefObject<HTMLElement | null>;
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
    return <ReaderParagraphsPending />;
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
    <article ref={articleRef} className="flex flex-col">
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
        <section className="mt-6 flex flex-col gap-3 border-t pt-6">
          <h2 className="text-muted-foreground font-sans text-xs font-semibold tracking-wide uppercase">
            {t("internalLibrary.footnotesHeading")} (
            {format.number(notes.length)})
          </h2>
          <div className="flex flex-col gap-2.5" role="list">
            {notes.map((note) => (
              <div
                key={note.noteId}
                className="flex items-baseline gap-2.5"
                role="listitem"
              >
                <span className="text-muted-foreground text-2xs shrink-0 font-mono font-semibold">
                  [{note.label}]
                </span>
                <div className="min-w-0 flex-1">
                  {note.blocks.map((block) => (
                    <BlockRenderer
                      key={block.id}
                      activeMatchIndex={clampedMatchIndex}
                      anchorsByPieceId={annotationAnchorsByPieceId}
                      block={block}
                      noteHead={false}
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
            className="max-w-xs min-w-0"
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
            className="max-w-xs min-w-0"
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
      sectionId: sectionId ?? EMPTY_SECTION_ID,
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
      ? placeReaderMarks(
          annotationItems,
          activeBlocks.flatMap(readerAnchorPiecesOf),
        )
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
    select: (search) => search.section,
  });
  const passage = routeApi.useSearch({ select: (search) => search.passage });
  const current = sections.find((item) => item.id === urlSectionId);
  // A published revision allocates new section IDs. Recover the old slug and
  // paragraph from the authorized edition instead of putting book text in URLs.
  const priorId =
    passage &&
    !current &&
    sections.length > 0 &&
    urlSectionId &&
    isUuid(urlSectionId)
      ? urlSectionId
      : null;
  const prior = useQuery({
    ...librarySectionOptions({
      organizationId,
      editionId,
      sectionId: priorId ?? EMPTY_SECTION_ID,
    }),
    enabled: priorId !== null,
  });
  const previous = priorId ? prior.data : undefined;
  const selected =
    current ??
    (previous && sections.find((item) => item.slug === previous.slug));
  const activeSectionId =
    priorId && prior.isPending
      ? null
      : (selected?.id ?? sections.at(0)?.id ?? null);
  const sectionQuery = useQuery({
    ...librarySectionOptions({
      organizationId,
      editionId,
      sectionId: activeSectionId ?? EMPTY_SECTION_ID,
    }),
    enabled: activeSectionId !== null,
  });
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
        search: (search) => ({
          ...search,
          section: sectionId,
          passage: undefined,
        }),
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
    passage,
    sectionQuery,
    priorView: priorId ? queryView(prior) : null,
    selected,
    previous,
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
} =>
  readStoredJson(
    deviceStorage("local").getItem(READER_PANES_STORAGE_KEY),
    readerPanesSchema,
  ) ?? {
    leftOpen: true,
    inspectorOpen: false,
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

type ReaderPane = "leftOpen" | "inspectorOpen";

const useReaderPanesState = () => {
  const [frame, setFrame] = useState<HTMLDivElement | null>(null);
  const compact = useLayoutMeasurement(
    frame,
    (element) => element.clientWidth < 1024,
    [],
    true,
  );
  const [panes, setPanes] = useState(readSavedReaderPanes);
  const [drawer, setDrawer] = useState<ReaderPane | null>(null);
  const setOpen = (pane: ReaderPane, open: boolean) => {
    if (compact) {
      setDrawer(open ? pane : null);
      return;
    }
    const next = { ...panes, [pane]: open };
    setPanes(next);
    saveReaderPanes(next);
  };
  return {
    setFrame,
    compact,
    leftOpen: compact ? drawer === "leftOpen" : panes.leftOpen,
    inspectorOpen: compact ? drawer === "inspectorOpen" : panes.inspectorOpen,
    setOpen,
    closeDrawer: () => setDrawer(null),
  };
};

const ReaderSidePane = ({
  children,
  compact,
  title,
  side,
  onClose,
  open,
}: {
  children: ReactElement;
  compact: boolean;
  title: string;
  side: "inline-start" | "inline-end";
  onClose: () => void;
  open: boolean;
}) => {
  const t = useTranslations();
  if (!compact) {
    return open ? children : null;
  }
  return (
    <Sheet
      open={open}
      onOpenChange={(next) => {
        if (!next) {
          onClose();
        }
      }}
    >
      <SheetPopup side={side} closeLabel={t("common.close")}>
        <SheetHeader>
          <SheetTitle>{title}</SheetTitle>
        </SheetHeader>
        <div className="flex min-h-0 flex-1 [&>aside]:w-full">{children}</div>
      </SheetPopup>
    </Sheet>
  );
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

const buildActiveSectionBlocks = (data: LibrarySection | undefined): Block[] =>
  data ? [...data.blocks, ...data.notes.flatMap((note) => note.blocks)] : [];

const useReaderPassage = ({
  navigation: {
    passage,
    selected,
    previous,
    priorView,
    sectionQuery: { data: section },
  },
  blocks,
  selection,
}: {
  navigation: ReturnType<typeof useLibraryReaderSectionSelection>;
  blocks: readonly Block[];
  selection: FloatingSelectionState | null;
}) => {
  const t = useTranslations();
  const pages = optionalArray(section?.pageProvenance);
  const formatPages = (page: string | null) =>
    page === null ? null : t("common.page", { page });
  const target =
    passage && selected && section
      ? resolveLibraryPassage({
          passage,
          blocks,
          priorBlocks: previous
            ? buildActiveSectionBlocks(previous)
            : undefined,
        })
      : null;
  const unavailable =
    Boolean(passage) &&
    !target &&
    section !== undefined &&
    priorView?.type !== "error";
  return {
    target,
    pageLabel: formatPages(libraryPageRange(pages)),
    selectionPageLabel:
      selection && section
        ? formatPages(
            selectedLibraryPages({
              pages,
              blocks: section.blocks,
              anchors: selection.anchors,
            }),
          )
        : null,
    notices: (
      <>
        {blocks.some((block) => hasReplacementCharacter(block.plainText)) ? (
          <p role="status" className="text-muted-foreground text-sm">
            {t("internalLibrary.checkOriginalText")}
          </p>
        ) : null}
        {priorView?.type === "error" ? (
          <QueryViewFeedback
            view={priorView}
            message={t("inspector.review.passageUnavailable")}
          />
        ) : null}
        {unavailable ? (
          <p role="status" className="text-muted-foreground text-sm">
            {t("inspector.review.passageUnavailable")}
          </p>
        ) : null}
      </>
    ),
  };
};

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
  const { leftOpen, inspectorOpen, setOpen, compact, setFrame, closeDrawer } =
    useReaderPanesState();
  const [inspectorTab, setInspectorTab] = useState<ReaderInspectorTab>("notes");
  const [focusMode, setFocusMode] = useState(false);
  const textScale = useWebReaderTextScale();

  const [jumpQuery, setJumpQuery] = useState("");
  const [jumpIndex, setJumpIndex] = useState(0);

  const [searchInput, setSearchInput] = useState("");
  const [activeMatchIndex, setActiveMatchIndex] = useState(0);
  const delayedQuery = useDebouncedValue(searchInput.trim(), SEARCH_DELAY_MS);
  const submittedQuery =
    searchInput.trim() === delayedQuery ? delayedQuery : "";

  const {
    selectionState,
    compose,
    dismissSelection,
    resetSelection,
    jumpToBlock,
  } = useLibrarySelection(readerArticleRef);

  const navigation = useLibraryReaderSectionSelection({
    editionId,
    organizationId,
    sections,
    onSectionChanged: () => {
      closeDrawer();
      resetSelection();
      setActiveMatchIndex(0);
    },
  });

  const {
    activeSectionId,
    activeSectionIndex,
    prevSection,
    nextSection,
    selectSection,
    selectPrevSection,
    selectNextSection,
    sectionQuery,
  } = navigation;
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

  const openLeftSearch = () => {
    setFocusMode(false);
    setOpen("leftOpen", true);
    setLeftTab("search");
  };

  useReaderKeyboardShortcuts({
    rootRef: readerArticleRef,
    onOpenSearch: openLeftSearch,
    onPrevSection: selectPrevSection,
    onNextSection: selectNextSection,
    onToggleFocus: () => setFocusMode((prev) => !prev),
    onEscape: () => {
      if (selectionState) {
        if (!sectionAnnotations.isCreating) {
          dismissSelection();
        }
      } else if (focusMode) {
        setFocusMode(false);
      }
    },
  });

  const activeBlocks = buildActiveSectionBlocks(sectionQuery.data);
  const passage = useReaderPassage({
    navigation,
    blocks: activeBlocks,
    selection: selectionState,
  });

  const annotationAnchorsByPieceId = useLibraryReaderTextAnchors({
    organizationId,
    editionId,
    sectionId: activeSectionId,
    annotationItems: sectionAnnotations.items,
    activeBlocks,
  });

  if (editionQuery.isLoading || (sections.length > 0 && !activeSectionId)) {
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

  const { copySelectedCitation, askAiAboutSelection } =
    buildSelectionCitationHandlers({
      selectionState,
      authors: work.authors,
      workTitle: work.title,
      editionLabel: edition.editionLabel,
      sectionTitle: sectionQuery.data?.title ?? null,
      pageLabel: passage.selectionPageLabel,
      copyControl,
      dismissSelection,
    });

  const searchHits = optionalArray(searchQuery.data?.items);
  const showLeftRail = leftOpen && !focusMode;
  const showInspector = inspectorOpen && !focusMode;

  return (
    <div ref={setFrame} className="flex h-full min-h-0 flex-col">
      <LibraryReaderHeader
        editionLabel={edition.editionLabel}
        focusMode={focusMode}
        leftTab={leftTab}
        onOpenSearch={openLeftSearch}
        onToggleFocus={() => setFocusMode((prev) => !prev)}
        onToggleInspector={() => {
          setFocusMode(false);
          setOpen("inspectorOpen", !showInspector);
        }}
        onToggleLeftRail={() => {
          setFocusMode(false);
          setOpen("leftOpen", !showLeftRail || leftTab !== "contents");
          setLeftTab("contents");
        }}
        pageLabel={passage.pageLabel}
        sectionPosition={activeSectionIndex === -1 ? 0 : activeSectionIndex + 1}
        showInspector={showInspector}
        showLeftRail={showLeftRail}
        totalSections={sections.length}
      />

      <div className="flex min-h-0 flex-1">
        <ReaderSidePane
          open={showLeftRail}
          compact={compact}
          title={work.title}
          side="inline-start"
          onClose={closeDrawer}
        >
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
            onNextMatch={() => {
              closeDrawer();
              setActiveMatchIndex((prev) => (prev + 1) % totalMatches);
            }}
            onPrevMatch={() => {
              closeDrawer();
              setActiveMatchIndex((prev) =>
                prev <= 0 ? totalMatches - 1 : prev - 1,
              );
            }}
            onSearchInputChange={(val) => {
              setSearchInput(val);
              setActiveMatchIndex(0);
            }}
            onSelectSection={selectSection}
            onTabChange={setLeftTab}
            searchHits={searchHits}
            searchInput={searchInput}
            searchView={searchView}
            sectionIdByIndex={sectionIdByIndex}
            selectedJumpTarget={selectedJumpTarget}
            submittedQuery={submittedQuery}
            tocNodes={tocNodes}
            totalMatches={totalMatches}
          />
        </ReaderSidePane>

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
          {selectionState && activeSectionId ? (
            <FloatingSelectionToolbar
              copyControl={copyControl}
              sectionId={activeSectionId}
              annotations={sectionAnnotations}
              onAskAi={askAiAboutSelection}
              onCompose={compose}
              onCopyCitation={copySelectedCitation}
              onDismiss={dismissSelection}
              selection={selectionState}
            />
          ) : null}

          <LibraryReadingCanvas
            passage={passage.target}
            sectionId={activeSectionId}
            blocks={optionalArray(sectionQuery.data?.blocks)}
            textScale={textScale}
            matchIndex={totalMatches > 0 ? clampedMatchIndex : null}
            query={submittedQuery}
          >
            {passage.notices}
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
            />
          </LibraryReadingCanvas>
        </LegalReaderAIChat>

        <ReaderSidePane
          open={showInspector}
          compact={compact}
          title={work.title}
          side="inline-end"
          onClose={closeDrawer}
        >
          <LibraryReaderInspector
            activeTab={inspectorTab}
            annotations={sectionAnnotations.items}
            currentUserId={user.id}
            edition={edition}
            editionId={editionId}
            onDeleteAnnotation={(id) => sectionAnnotations.deleteAnnotation(id)}
            onJumpToBlock={(id) => {
              closeDrawer();
              jumpToBlock(id);
            }}
            onTabChange={setInspectorTab}
            onToggleVisibility={(annotationId, visibility) =>
              sectionAnnotations.toggleVisibility({ annotationId, visibility })
            }
            organizationId={organizationId}
            parts={parts}
            sectionId={activeSectionId}
            work={work}
          />
        </ReaderSidePane>
      </div>
    </div>
  );
};

export const LibraryReaderPage = () => (
  <KnowledgeMemberOnly pending={<LibraryReaderPending />}>
    {() => <MemberLibraryReaderPage />}
  </KnowledgeMemberOnly>
);
