import { useState } from "react";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { getRouteApi, Link } from "@tanstack/react-router";
import { useTranslations } from "use-intl";

import { BlockRenderer } from "@stll/decision-reader/document-ast-text";
import {
  createReaderSearchIndex,
  searchReaderIndex,
} from "@stll/decision-reader/reader-search";
import type { ReaderMarkRange } from "@stll/decision-reader/reader-search";
import { readerAnchorPiecesOf } from "@stll/legal-ast/case-law-reader";
import type { Block } from "@stll/legal-ast/document-ast";
import { Badge } from "@stll/ui/badge";
import { Button } from "@stll/ui/button";
import { useExternalSyncEffect } from "@stll/ui/effects";
import {
  ArrowLeftIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  SearchIcon,
} from "@stll/ui/icons";
import { Input } from "@stll/ui/input";
import { ScrollArea } from "@stll/ui/scroll-area";
import { TruncatedText } from "@stll/ui/truncated-text";
import { cn } from "@stll/ui/utils";

import { QueryViewFeedback } from "@/components/query-view-feedback";
import {
  libraryEditionOptions,
  libraryEditionSearchOptions,
  librarySectionOptions,
} from "@/features/library/library-queries";
import { getAnalytics } from "@/lib/analytics/provider";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { detached } from "@/lib/detached";
import { queryView } from "@/lib/query-view.logic";
import { prefetchRouteQuery } from "@/lib/react-query";
import { KnowledgeMemberOnly } from "@/routes/knowledge/-knowledge-member-only";
import { LibraryReaderPending } from "@/routes/knowledge/-member/library-reader.pending";

const routeApi = getRouteApi("/knowledge/library_/$workId/$editionId");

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

const MemberLibraryReaderPage = () => {
  const t = useTranslations();
  const queryClient = useQueryClient();
  const organizationId = useAuthenticatedUser().activeOrganizationId;
  const editionId = routeApi.useParams({
    select: (params) => params.editionId,
  });

  const editionQuery = useQuery(
    libraryEditionOptions(organizationId, editionId),
  );
  const editionView = queryView(editionQuery);

  const sections = editionQuery.data?.sections ?? [];
  const [selectedSectionId, setSelectedSectionId] = useState<string | null>(
    null,
  );
  const activeSectionId = selectedSectionId ?? sections.at(0)?.id ?? null;

  const [searchInput, setSearchInput] = useState("");
  const submittedQuery = searchInput.trim();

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

  const prevSectionId = sectionQuery.data?.prevSection?.id ?? null;
  const nextSectionId = sectionQuery.data?.nextSection?.id ?? null;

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
  const searchHits = searchQuery.data?.items ?? [];

  return (
    <div className="flex h-full min-h-0">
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
              <TruncatedText>{work.title}</TruncatedText>
            </h1>
            <p className="text-muted-foreground text-xs">
              <TruncatedText>{edition.editionLabel}</TruncatedText>
            </p>
          </div>
          <div className="flex items-center gap-2">
            <SearchIcon className="text-muted-foreground size-3.5 shrink-0" />
            <Input
              onChange={(event) => {
                setSearchInput(event.target.value);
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
                      setSelectedSectionId(hit.sectionId);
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
                      setSelectedSectionId(section.id);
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
            <article>
              {activeBlocks.map((block) => (
                <BlockRenderer
                  key={block.id}
                  activeMatchIndex={0}
                  block={block}
                  rangesByPieceId={rangesByPieceId}
                  variant="library-book"
                />
              ))}
            </article>
          )}

          {sectionQuery.data ? (
            <div className="flex items-center justify-between gap-4 border-t pt-4">
              {sectionQuery.data.prevSection ? (
                <Button
                  onClick={() => {
                    const prev = sectionQuery.data.prevSection;
                    if (prev) {
                      setSelectedSectionId(prev.id);
                    }
                  }}
                  size="sm"
                  variant="outline"
                >
                  <ChevronLeftIcon className="size-4" />
                  <TruncatedText className="max-w-52">
                    {sectionQuery.data.prevSection.title}
                  </TruncatedText>
                </Button>
              ) : (
                <div />
              )}
              {sectionQuery.data.nextSection ? (
                <Button
                  onClick={() => {
                    const next = sectionQuery.data.nextSection;
                    if (next) {
                      setSelectedSectionId(next.id);
                    }
                  }}
                  size="sm"
                  variant="outline"
                >
                  <TruncatedText className="max-w-52">
                    {sectionQuery.data.nextSection.title}
                  </TruncatedText>
                  <ChevronRightIcon className="size-4" />
                </Button>
              ) : (
                <div />
              )}
            </div>
          ) : null}
        </div>
      </ScrollArea>
    </div>
  );
};

export const LibraryReaderPage = () => (
  <KnowledgeMemberOnly pending={<LibraryReaderPending />}>
    {() => <MemberLibraryReaderPage />}
  </KnowledgeMemberOnly>
);
