import { useRef, useState } from "react";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { getRouteApi, Link } from "@tanstack/react-router";
import { useTranslations } from "use-intl";

import { READER_ANNOTATION_COLORS } from "@stll/api-contract/legal-reader-annotations";
import type {
  ReaderAnnotationColor,
  ReaderAnnotationVisibility,
} from "@stll/api-contract/legal-reader-annotations";
import { buildAnnotationAnchors } from "@stll/decision-reader/annotation-anchors";
import type { AnnotationAnchorSource } from "@stll/decision-reader/annotation-anchors";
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
import { Badge } from "@stll/ui/badge";
import { UserText } from "@stll/ui/bidi-text";
import { Button } from "@stll/ui/button";
import { useExternalSyncEffect } from "@stll/ui/effects";
import { Form } from "@stll/ui/form";
import {
  ArrowLeftIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  GlobeIcon,
  HighlighterIcon,
  LockIcon,
  MessageSquareTextIcon,
  SearchIcon,
  Trash2Icon,
} from "@stll/ui/icons";
import { Input } from "@stll/ui/input";
import { ScrollArea } from "@stll/ui/scroll-area";
import { Textarea } from "@stll/ui/textarea";
import { TruncatedText } from "@stll/ui/truncated-text";
import { cn } from "@stll/ui/utils";

import { selectionAnchorsFrom } from "@/components/legal-reader/annotations/selection-anchor";
import type { SelectionAnchor } from "@/components/legal-reader/annotations/selection-anchor";
import { QueryViewFeedback } from "@/components/query-view-feedback";
import {
  libraryEditionOptions,
  libraryEditionSearchOptions,
  librarySectionOptions,
} from "@/features/library/library-queries";
import { useLibrarySectionAnnotations } from "@/features/library/use-library-section-annotations";
import { useFormatter } from "@/i18n/formatting-context";
import { getAnalytics } from "@/lib/analytics/provider";
import { optionalArray } from "@/lib/arrays";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { detached } from "@/lib/detached";
import { queryView } from "@/lib/query-view.logic";
import { prefetchRouteQuery } from "@/lib/react-query";
import { KnowledgeMemberOnly } from "@/routes/knowledge/-knowledge-member-only";
import { LibraryReaderPending } from "@/routes/knowledge/-member/library-reader.pending";

const routeApi = getRouteApi("/knowledge/library_/$workId/$editionId");

const COLOR_DOT_CLASS = {
  yellow: "bg-option-yellow",
  green: "bg-option-green",
  sky: "bg-option-sky",
  violet: "bg-option-violet",
  red: "bg-option-red",
} as const satisfies Record<ReaderAnnotationColor, string>;

const buildShardMatchRanges = (
  blocks: readonly Block[],
  query: string,
): Record<string, ReaderMarkRange[]> => {
  const trimmed = query.trim();
  if (trimmed.length === 0 || blocks.length === 0) {
    return {};
  }
  const pieces = blocks.flatMap((block) =>
    readerAnchorPiecesOf(block).map((piece) => ({
      id: piece.anchorId,
      text: piece.text,
    })),
  );
  const index = createReaderSearchIndex(pieces);
  return searchReaderIndex(index, trimmed).rangesByPieceId;
};

const buildReaderTextPieces = (blocks: readonly Block[]): ReaderTextPiece[] =>
  blocks.flatMap((block) =>
    readerAnchorPiecesOf(block).map((piece) => ({
      anchorId: piece.anchorId,
      text: piece.text,
    })),
  );

type LibrarySectionAnnotationItem = ReturnType<
  typeof useLibrarySectionAnnotations
>["items"][number];

type LibraryReaderSelectionBarProps = {
  commentBody: string;
  composingComment: boolean;
  draftVisibility: ReaderAnnotationVisibility;
  isPending: boolean;
  onCancel: () => void;
  onCommentBodyChange: (value: string) => void;
  onHighlight: (color: ReaderAnnotationColor) => void;
  onSubmitComment: () => void;
  onToggleComposing: () => void;
  onToggleVisibility: () => void;
};

const LibraryReaderSelectionBar = ({
  commentBody,
  composingComment,
  draftVisibility,
  isPending,
  onCancel,
  onCommentBodyChange,
  onHighlight,
  onSubmitComment,
  onToggleComposing,
  onToggleVisibility,
}: LibraryReaderSelectionBarProps) => {
  const t = useTranslations();

  return (
    <div className="bg-card flex flex-col gap-3 rounded-lg border p-3 shadow-sm">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1.5">
          <HighlighterIcon className="text-muted-foreground size-3.5" />
          <span className="text-xs font-medium">
            {t("legalReader.annotations.highlight")}
          </span>
          <div className="flex items-center gap-1 ps-1">
            {READER_ANNOTATION_COLORS.map((color) => (
              <Button
                key={color}
                aria-label={color}
                disabled={isPending}
                disabledReason={t("common.loading")}
                onClick={() => {
                  onHighlight(color);
                }}
                size="icon-xs"
                variant="outline"
              >
                <span
                  className={cn(
                    "size-2.5 rounded-full",
                    COLOR_DOT_CLASS[color],
                  )}
                />
              </Button>
            ))}
          </div>
        </div>
        <div className="flex items-center gap-1.5">
          <Button onClick={onToggleVisibility} size="xs" variant="outline">
            {draftVisibility === "shared" ? (
              <GlobeIcon className="size-3.5" />
            ) : (
              <LockIcon className="size-3.5" />
            )}
            {draftVisibility === "shared"
              ? t("legalReader.annotations.visibilityShared")
              : t("internalLibrary.visibilityPrivate")}
          </Button>
          <Button onClick={onToggleComposing} size="xs" variant="outline">
            <MessageSquareTextIcon className="size-3.5" />
            {t("internalLibrary.addComment")}
          </Button>
          <Button onClick={onCancel} size="xs" variant="ghost">
            {t("common.cancel")}
          </Button>
        </div>
      </div>
      {composingComment ? (
        <Form
          density="compact"
          layout="stack"
          onSubmit={(event) => {
            event.preventDefault();
            onSubmitComment();
          }}
        >
          <Textarea
            onChange={(event) => {
              onCommentBodyChange(event.target.value);
            }}
            placeholder={t("internalLibrary.commentPlaceholder")}
            rows={3}
            value={commentBody}
          />
          <div className="flex justify-end gap-2">
            <Button
              disabled={isPending || commentBody.trim().length === 0}
              disabledReason={t("internalLibrary.commentPlaceholder")}
              size="sm"
              type="submit"
            >
              {t("common.save")}
            </Button>
          </div>
        </Form>
      ) : null}
    </div>
  );
};

type LibraryReaderAnnotationsPanelProps = {
  isPending: boolean;
  onDelete: (annotationId: string) => void;
  onToggleVisibility: (args: {
    annotationId: string;
    visibility: ReaderAnnotationVisibility;
  }) => void;
  orphaned: readonly { mark: LibrarySectionAnnotationItem }[];
  placed: readonly LibrarySectionAnnotationItem[];
  view: ReturnType<typeof useLibrarySectionAnnotations>["view"];
};

const LibraryReaderAnnotationsPanel = ({
  isPending,
  onDelete,
  onToggleVisibility,
  orphaned,
  placed,
  view,
}: LibraryReaderAnnotationsPanelProps) => {
  const t = useTranslations();
  const format = useFormatter();

  const seenGroupIds = new Set<string>();
  const sidebarAnnotations = placed.filter((item) => {
    const key = item.groupId ?? item.id;
    if (seenGroupIds.has(key)) {
      return false;
    }
    seenGroupIds.add(key);
    return true;
  });

  return (
    <aside className="bg-muted/10 hidden w-72 shrink-0 flex-col border-s xl:flex">
      <div className="flex items-center justify-between border-b p-4">
        <h2 className="text-xs font-semibold">
          {t("internalLibrary.annotationsHeading")}
        </h2>
        <Badge>{format.number(sidebarAnnotations.length)}</Badge>
      </div>
      <ScrollArea className="min-h-0 flex-1">
        <div className="flex flex-col gap-3 p-3">
          {view.type === "error" ? (
            <QueryViewFeedback
              message={t("internalLibrary.annotationsHeading")}
              view={view}
            />
          ) : null}

          {sidebarAnnotations.length === 0 && orphaned.length === 0 ? (
            <p className="text-muted-foreground text-xs">
              {t("internalLibrary.annotationsEmpty")}
            </p>
          ) : null}

          {sidebarAnnotations.map((item) => (
            <div
              key={item.id}
              className="bg-card flex flex-col gap-2 rounded-md border p-3 text-xs"
            >
              <div className="flex items-center justify-between gap-2">
                <div className="flex min-w-0 items-center gap-1.5">
                  {item.color ? (
                    <span
                      className={cn(
                        "size-2 shrink-0 rounded-full",
                        COLOR_DOT_CLASS[item.color],
                      )}
                    />
                  ) : (
                    <MessageSquareTextIcon className="text-muted-foreground size-3.5 shrink-0" />
                  )}
                  <TruncatedText className="font-medium">
                    <UserText>{item.authorName}</UserText>
                  </TruncatedText>
                </div>
                <Badge>
                  {item.visibility === "shared"
                    ? t("legalReader.annotations.visibilityShared")
                    : t("internalLibrary.visibilityPrivate")}
                </Badge>
              </div>
              <blockquote className="text-muted-foreground border-s-2 ps-2 italic">
                <TruncatedText lines={3}>{item.quote}</TruncatedText>
              </blockquote>
              {item.body ? (
                <p className="whitespace-pre-wrap">{item.body}</p>
              ) : null}
              {item.mine ? (
                <div className="flex items-center justify-end gap-1 pt-1">
                  <Button
                    disabled={isPending}
                    disabledReason={t("common.loading")}
                    onClick={() => {
                      onToggleVisibility({
                        annotationId: item.id,
                        visibility:
                          item.visibility === "shared" ? "private" : "shared",
                      });
                    }}
                    size="xs"
                    variant="ghost"
                  >
                    {item.visibility === "shared" ? (
                      <LockIcon className="size-3" />
                    ) : (
                      <GlobeIcon className="size-3" />
                    )}
                    {item.visibility === "shared"
                      ? t("internalLibrary.visibilityPrivate")
                      : t("legalReader.annotations.visibilityShared")}
                  </Button>
                  <Button
                    aria-label={t("common.delete")}
                    disabled={isPending}
                    disabledReason={t("common.loading")}
                    onClick={() => {
                      onDelete(item.id);
                    }}
                    size="icon-xs"
                    variant="ghost"
                  >
                    <Trash2Icon className="size-3" />
                  </Button>
                </div>
              ) : null}
            </div>
          ))}

          {orphaned.length > 0 ? (
            <div className="border-warning/40 bg-warning/5 flex flex-col gap-2 rounded-md border p-3 text-xs">
              <p className="font-medium">
                {t("internalLibrary.orphanedAnnotations")}
              </p>
              {orphaned.map(({ mark }) => (
                <div
                  key={mark.id}
                  className="flex items-start justify-between gap-2 border-t pt-2"
                >
                  <TruncatedText
                    className="text-muted-foreground italic"
                    lines={2}
                  >
                    {mark.quote}
                  </TruncatedText>
                  {mark.mine ? (
                    <Button
                      aria-label={t("common.delete")}
                      disabled={isPending}
                      disabledReason={t("common.loading")}
                      onClick={() => {
                        onDelete(mark.id);
                      }}
                      size="icon-xs"
                      variant="ghost"
                    >
                      <Trash2Icon className="size-3" />
                    </Button>
                  ) : null}
                </div>
              ))}
            </div>
          ) : null}
        </div>
      </ScrollArea>
    </aside>
  );
};

type LibraryReaderTocSidebarProps = {
  activeSectionId: string | null;
  editionLabel: string;
  onSearchChange: (value: string) => void;
  onSelectSection: (sectionId: string) => void;
  searchHits: readonly { sectionId: string; snippet: string; title: string }[];
  searchInput: string;
  searchView: ReturnType<typeof queryView>;
  sections: readonly { headingLevel: number; id: string; title: string }[];
  submittedQuery: string;
  workTitle: string;
};

const LibraryReaderTocSidebar = ({
  activeSectionId,
  editionLabel,
  onSearchChange,
  onSelectSection,
  searchHits,
  searchInput,
  searchView,
  sections,
  submittedQuery,
  workTitle,
}: LibraryReaderTocSidebarProps) => {
  const t = useTranslations();

  return (
    <aside className="bg-muted/20 hidden w-72 shrink-0 flex-col border-e lg:flex">
      <div className="flex flex-col gap-2 border-b p-4">
        <Link
          className="text-muted-foreground hover:text-foreground inline-flex items-center gap-1.5 text-xs"
          to="/knowledge/library"
        >
          <ArrowLeftIcon className="size-3.5" />
          {t("internalLibrary.title")}
        </Link>
        <div className="min-w-0">
          <h1 className="text-sm font-semibold">
            <TruncatedText>{workTitle}</TruncatedText>
          </h1>
          <p className="text-muted-foreground text-xs">
            <TruncatedText>{editionLabel}</TruncatedText>
          </p>
        </div>
        <div className="flex items-center gap-2">
          <SearchIcon className="text-muted-foreground size-3.5 shrink-0" />
          <Input
            onChange={(event) => {
              onSearchChange(event.target.value);
            }}
            placeholder={t("common.search")}
            value={searchInput}
          />
        </div>
      </div>

      <ScrollArea className="min-h-0 flex-1">
        {submittedQuery.length > 0 ? (
          <div className="flex flex-col gap-1 p-2">
            {searchView.type === "error" ? (
              <QueryViewFeedback
                message={t("common.search")}
                view={searchView}
              />
            ) : null}
            {searchHits.map((hit) => (
              <div key={hit.sectionId} className="flex flex-col gap-0.5">
                <Button
                  className="w-full justify-start"
                  onClick={() => {
                    onSelectSection(hit.sectionId);
                  }}
                  size="sm"
                  variant={
                    hit.sectionId === activeSectionId ? "secondary" : "ghost"
                  }
                >
                  <TruncatedText className="w-full text-start">
                    {hit.title}
                  </TruncatedText>
                </Button>
                <TruncatedText
                  className="text-muted-foreground px-2 text-xs"
                  lines={2}
                >
                  {hit.snippet}
                </TruncatedText>
              </div>
            ))}
          </div>
        ) : (
          <nav className="flex flex-col gap-0.5 p-2">
            {sections.map((section) => (
              <div
                key={section.id}
                className={cn(
                  section.headingLevel >= 2 && "ps-3",
                  section.headingLevel >= 3 && "ps-6",
                )}
              >
                <Button
                  className="w-full justify-start"
                  onClick={() => {
                    onSelectSection(section.id);
                  }}
                  size="sm"
                  variant={
                    section.id === activeSectionId ? "secondary" : "ghost"
                  }
                >
                  <TruncatedText className="w-full text-start">
                    {section.title}
                  </TruncatedText>
                </Button>
              </div>
            ))}
          </nav>
        )}
      </ScrollArea>
    </aside>
  );
};

type LibraryReaderSectionPagerProps = {
  nextSection: { id: string; title: string } | null;
  onSelectSection: (sectionId: string) => void;
  prevSection: { id: string; title: string } | null;
};

const LibraryReaderSectionPager = ({
  nextSection,
  onSelectSection,
  prevSection,
}: LibraryReaderSectionPagerProps) => (
  <div className="flex items-center justify-between gap-4 border-t pt-4">
    {prevSection ? (
      <Button
        onClick={() => {
          onSelectSection(prevSection.id);
        }}
        size="sm"
        variant="outline"
      >
        <ChevronLeftIcon className="size-4" />
        <TruncatedText className="max-w-52">{prevSection.title}</TruncatedText>
      </Button>
    ) : (
      <div />
    )}
    {nextSection ? (
      <Button
        onClick={() => {
          onSelectSection(nextSection.id);
        }}
        size="sm"
        variant="outline"
      >
        <TruncatedText className="max-w-52">{nextSection.title}</TruncatedText>
        <ChevronRightIcon className="size-4" />
      </Button>
    ) : (
      <div />
    )}
  </div>
);

const MemberLibraryReaderPage = () => {
  const t = useTranslations();
  const queryClient = useQueryClient();
  const organizationId = useAuthenticatedUser().activeOrganizationId;
  const editionId = routeApi.useParams({
    select: (params) => params.editionId,
  });

  const readerArticleRef = useRef<HTMLElement | null>(null);

  const editionQuery = useQuery(
    libraryEditionOptions(organizationId, editionId),
  );
  const editionView = queryView(editionQuery);

  const sections = optionalArray(editionQuery.data?.sections);
  const [selectedSectionId, setSelectedSectionId] = useState<string | null>(
    null,
  );
  const activeSectionId = selectedSectionId ?? sections.at(0)?.id ?? null;

  const [searchInput, setSearchInput] = useState("");
  const submittedQuery = searchInput.trim();

  const [selectionSpans, setSelectionSpans] = useState<SelectionAnchor[]>([]);
  const [draftVisibility, setDraftVisibility] =
    useState<ReaderAnnotationVisibility>("private");
  const [composingComment, setComposingComment] = useState(false);
  const [commentBody, setCommentBody] = useState("");

  const searchQuery = useQuery(
    libraryEditionSearchOptions({
      organizationId,
      editionId,
      q: submittedQuery,
    }),
  );
  const searchView = queryView(searchQuery);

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

  const prevSectionId = sectionQuery.data?.prevSection?.id ?? null;
  const nextSectionId = sectionQuery.data?.nextSection?.id ?? null;

  // Track text selections inside the active section article.
  useExternalSyncEffect(() => {
    const handleSelectionChange = () => {
      const root = readerArticleRef.current;
      const selection = window.getSelection();
      if (root === null || selection === null) {
        return;
      }
      const spans = selectionAnchorsFrom(selection, root);
      if (spans.length > 0) {
        setSelectionSpans(spans);
      }
    };
    document.addEventListener("selectionchange", handleSelectionChange);
    return () => {
      document.removeEventListener("selectionchange", handleSelectionChange);
    };
  }, []);

  // Prefetch adjacent section shards so chapter navigation is instantaneous.
  useExternalSyncEffect(() => {
    const onPrefetchError = (error: unknown) => {
      getAnalytics().captureError(error, {
        fingerprintKey: "library-reader.prefetch.section:failure",
        scope: {
          type: "request",
          method: "GET",
          routeTemplate: "/library/editions/:editionId/sections/:sectionId",
        },
      });
    };
    if (prevSectionId) {
      detached(
        prefetchRouteQuery(
          queryClient,
          librarySectionOptions({
            organizationId,
            editionId,
            sectionId: prevSectionId,
          }),
          onPrefetchError,
        ),
        "library-reader.prefetch-prev",
      );
    }
    if (nextSectionId) {
      detached(
        prefetchRouteQuery(
          queryClient,
          librarySectionOptions({
            organizationId,
            editionId,
            sectionId: nextSectionId,
          }),
          onPrefetchError,
        ),
        "library-reader.prefetch-next",
      );
    }
  }, [editionId, nextSectionId, organizationId, prevSectionId, queryClient]);

  const activeBlocks: Block[] = sectionQuery.data
    ? [
        ...sectionQuery.data.blocks,
        ...sectionQuery.data.notes.flatMap((note) => note.blocks),
      ]
    : [];

  const rangesByPieceId = buildShardMatchRanges(activeBlocks, submittedQuery);
  const placement =
    activeBlocks.length > 0
      ? placeReaderMarks(
          sectionAnnotations.items,
          buildReaderTextPieces(activeBlocks),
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
  const anchorsByPieceId = buildAnnotationAnchors(
    annotationSources,
    activeBlocks,
  );

  const clearSelectionDraft = () => {
    setSelectionSpans([]);
    setComposingComment(false);
    setCommentBody("");
    window.getSelection()?.removeAllRanges();
  };

  const selectSection = (sectionId: string) => {
    setSelectedSectionId(sectionId);
    clearSelectionDraft();
  };

  if (editionQuery.isLoading) {
    return <LibraryReaderPending />;
  }

  if (editionView.type === "error" || !editionQuery.data) {
    return (
      <div className="mx-auto max-w-2xl p-6">
        <QueryViewFeedback
          message={t("internalLibrary.title")}
          view={editionView}
        />
      </div>
    );
  }

  const { work, edition, revision } = editionQuery.data;
  const searchHits = optionalArray(searchQuery.data?.items);

  return (
    <div className="flex h-full min-h-0">
      <LibraryReaderTocSidebar
        activeSectionId={activeSectionId}
        editionLabel={edition.editionLabel}
        onSearchChange={setSearchInput}
        onSelectSection={selectSection}
        searchHits={searchHits}
        searchInput={searchInput}
        searchView={searchView}
        sections={sections}
        submittedQuery={submittedQuery}
        workTitle={work.title}
      />

      <ScrollArea className="min-h-0 flex-1">
        <div className="mx-auto flex w-full max-w-3xl flex-col gap-6 px-6 py-8">
          {revision ? (
            <div className="text-muted-foreground flex flex-wrap items-center gap-2 border-b pb-3 text-xs">
              <Badge>{revision.parseStatus}</Badge>
              <Badge>{revision.citationStatus}</Badge>
              {work.primaryActEli ? (
                <span className="font-mono">{work.primaryActEli}</span>
              ) : null}
            </div>
          ) : null}

          {selectionSpans.length > 0 ? (
            <LibraryReaderSelectionBar
              commentBody={commentBody}
              composingComment={composingComment}
              draftVisibility={draftVisibility}
              isPending={sectionAnnotations.isPending}
              onCancel={clearSelectionDraft}
              onCommentBodyChange={setCommentBody}
              onHighlight={(color) => {
                sectionAnnotations.createHighlight(
                  { color, spans: selectionSpans, visibility: draftVisibility },
                  { onSuccess: clearSelectionDraft },
                );
              }}
              onSubmitComment={() => {
                const trimmed = commentBody.trim();
                if (trimmed.length === 0) {
                  return;
                }
                sectionAnnotations.createComment(
                  {
                    body: trimmed,
                    spans: selectionSpans,
                    visibility: draftVisibility,
                  },
                  { onSuccess: clearSelectionDraft },
                );
              }}
              onToggleComposing={() => {
                setComposingComment((prev) => !prev);
              }}
              onToggleVisibility={() => {
                setDraftVisibility((prev) =>
                  prev === "private" ? "shared" : "private",
                );
              }}
            />
          ) : null}

          {sectionView.type === "error" ? (
            <QueryViewFeedback
              message={t("internalLibrary.title")}
              view={sectionView}
            />
          ) : null}

          {sectionQuery.isLoading ? (
            <div className="text-muted-foreground text-sm">
              {t("common.loading")}
            </div>
          ) : (
            <article ref={readerArticleRef}>
              {activeBlocks.map((block) => (
                <BlockRenderer
                  key={block.id}
                  activeMatchIndex={0}
                  anchorsByPieceId={anchorsByPieceId}
                  block={block}
                  rangesByPieceId={rangesByPieceId}
                  variant="library-book"
                />
              ))}
            </article>
          )}

          {sectionQuery.data ? (
            <LibraryReaderSectionPager
              nextSection={sectionQuery.data.nextSection}
              onSelectSection={selectSection}
              prevSection={sectionQuery.data.prevSection}
            />
          ) : null}
        </div>
      </ScrollArea>

      <LibraryReaderAnnotationsPanel
        isPending={sectionAnnotations.isPending}
        onDelete={(annotationId) => {
          sectionAnnotations.deleteAnnotation(annotationId);
        }}
        onToggleVisibility={sectionAnnotations.toggleVisibility}
        orphaned={placement.orphaned}
        placed={placement.placed}
        view={sectionAnnotations.view}
      />
    </div>
  );
};

export const LibraryReaderPage = () => (
  <KnowledgeMemberOnly pending={<LibraryReaderPending />}>
    {() => <MemberLibraryReaderPage />}
  </KnowledgeMemberOnly>
);
