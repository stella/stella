import { useState } from "react";

import { useQuery } from "@tanstack/react-query";
import { useTranslations } from "use-intl";

import type { ReaderAnnotationVisibility } from "@stll/api-contract/legal-reader-annotations";
import { ExternalCitationLink } from "@stll/decision-reader/citation-link";
import { Badge } from "@stll/ui/badge";
import { UserText } from "@stll/ui/bidi-text";
import { Button } from "@stll/ui/button";
import {
  BookTextIcon,
  CalendarIcon,
  CopyFromMenuIcon,
  ExternalLinkIcon,
  FileTextIcon,
  GlobeIcon,
  LandmarkIcon,
  LibraryIcon,
  LockIcon,
  MessageSquareTextIcon,
  Trash2Icon,
} from "@stll/ui/icons";
import { ScrollArea } from "@stll/ui/scroll-area";
import { TruncatedText } from "@stll/ui/truncated-text";

import { useCopyControl } from "@/components/copy-control";
import { DeleteCommentConfirm } from "@/components/delete-comment-confirm";
import { QueryViewFeedback } from "@/components/query-view-feedback";
import { useOpenLibraryCitation } from "@/features/library/library-citation-anchors";
import {
  formatByteSize,
  formatStatuteEliChip,
  formatWorkKindLabel,
} from "@/features/library/library-presentation";
import {
  type LibrarySectionCitations,
  librarySectionCitationsOptions,
} from "@/features/library/library-queries";
import { useFormatter } from "@/i18n/formatting-context";
import { optionalArray } from "@/lib/arrays";
import { detached } from "@/lib/detached";
import { detachedUserAction } from "@/lib/errors/user-toast";
import { queryView } from "@/lib/query-view.logic";

export type ReaderInspectorTab = "notes" | "citations" | "book";

type ReaderAnnotationItem = {
  id: string;
  kind: "highlight" | "comment";
  color: string | null;
  visibility: ReaderAnnotationVisibility;
  quote: string;
  body: string | null;
  authorId: string;
  authorName: string;
  blockAnchorId: string;
};

type ReaderEditionPart = {
  id: string;
  logicalPartId: string;
  ordinal: number;
  partLabel: string;
  volumeLabel: string | null;
  filename: string;
  byteSize: number;
};

type LibraryReaderInspectorProps = {
  activeTab: ReaderInspectorTab;
  onTabChange: (tab: ReaderInspectorTab) => void;
  organizationId: string;
  editionId: string;
  sectionId: string | null;
  currentUserId: string;
  annotations: readonly ReaderAnnotationItem[];
  onToggleVisibility: (
    annotationId: string,
    visibility: ReaderAnnotationVisibility,
  ) => void;
  onDeleteAnnotation: (annotationId: string) => Promise<unknown>;
  onJumpToBlock: (blockAnchorId: string) => void;
  work: {
    title: string;
    authors: string[];
    workKind: string;
    jurisdiction: string | null;
    primaryActEli: string | null;
  };
  edition: {
    editionLabel: string | null;
    publicationYear: number | null;
    publisher?: string | null;
    isbn?: string | null;
    editorialCutoffDate?: string | null;
    sourceFilename: string;
  };
  parts: readonly ReaderEditionPart[];
};

type AnnotationDeleteButtonProps = {
  annotation: Pick<ReaderAnnotationItem, "id" | "kind">;
  onDelete: (annotationId: string) => Promise<unknown>;
};

/** A highlight is made again with one selection; a comment's words are not. */
const AnnotationDeleteButton = ({
  annotation,
  onDelete,
}: AnnotationDeleteButtonProps) => {
  const t = useTranslations();
  const icon = <Trash2Icon className="size-3" />;
  if (annotation.kind === "highlight") {
    return (
      <Button
        aria-label={t("common.delete")}
        onClick={() => {
          detachedUserAction(onDelete(annotation.id), {
            context: "library.annotation-delete",
            failureMessage: t("errors.actionFailed"),
          });
        }}
        size="icon-xs"
        variant="ghost"
      >
        {icon}
      </Button>
    );
  }
  return (
    <DeleteCommentConfirm
      failureFallback={t("errors.actionFailed")}
      onConfirm={async () => {
        await onDelete(annotation.id);
        return "done";
      }}
      trigger={
        <Button aria-label={t("common.delete")} size="icon-xs" variant="ghost">
          {icon}
        </Button>
      }
    />
  );
};

const BookDetailsTab = ({
  work,
  edition,
  parts,
}: {
  work: LibraryReaderInspectorProps["work"];
  edition: LibraryReaderInspectorProps["edition"];
  parts: readonly ReaderEditionPart[];
}) => {
  const t = useTranslations();
  const format = useFormatter();
  const copyControl = useCopyControl({ confirmation: "toast" });
  const statuteChip = formatStatuteEliChip(work.primaryActEli);

  const citationText = [
    work.authors.length > 0 ? work.authors.join(", ") : null,
    work.title,
    edition.editionLabel,
    edition.publisher ?? null,
    edition.publicationYear !== null ? String(edition.publicationYear) : null,
  ]
    .filter((piece): piece is string => piece !== null && piece.length > 0)
    .join(". ");

  const metadataRows = [
    ...(edition.editionLabel
      ? [
          {
            label: t("internalLibrary.editionLabel"),
            value: edition.editionLabel,
          },
        ]
      : []),
    ...(edition.publisher
      ? [
          {
            label: t("internalLibrary.publisherLabel"),
            value: edition.publisher,
          },
        ]
      : []),
    ...(edition.publicationYear !== null
      ? [
          {
            label: t("internalLibrary.yearLabel"),
            value: String(edition.publicationYear),
          },
        ]
      : []),
    ...(edition.isbn
      ? [{ label: t("internalLibrary.isbnLabel"), value: edition.isbn }]
      : []),
    ...(edition.editorialCutoffDate
      ? [
          {
            label: t("internalLibrary.legalStateLabel"),
            value: edition.editorialCutoffDate,
          },
        ]
      : []),
    ...(statuteChip
      ? [{ label: t("internalLibrary.statuteLabel"), value: statuteChip }]
      : []),
  ];

  return (
    <div className="flex flex-col gap-4 p-4 text-xs">
      <div className="flex flex-col gap-1.5">
        <div className="flex items-center gap-1.5">
          <Badge>{formatWorkKindLabel(work.workKind)}</Badge>
          {work.jurisdiction ? <Badge>{work.jurisdiction}</Badge> : null}
        </div>
        <h3 className="text-sm leading-snug font-semibold">{work.title}</h3>
        {work.authors.length > 0 ? (
          <p className="text-muted-foreground">{work.authors.join(", ")}</p>
        ) : null}
      </div>

      <Button
        className="w-full"
        onClick={() => {
          detached(
            copyControl.copy(citationText),
            "library.copy-book-citation",
          );
        }}
        size="sm"
        variant="outline"
      >
        <CopyFromMenuIcon className="size-3.5" />
        {copyControl.copied
          ? t("internalLibrary.citationCopied")
          : t("internalLibrary.copyBookCitation")}
      </Button>

      <ul className="divide-y rounded-md border">
        {metadataRows.map((row) => (
          <li
            key={row.label}
            className="flex items-center justify-between gap-2 px-3 py-2"
          >
            <span className="text-muted-foreground flex items-center gap-1">
              {row.label === t("internalLibrary.legalStateLabel") ? (
                <CalendarIcon className="size-3" />
              ) : null}
              {row.label}
            </span>
            <span className="text-end font-medium">{row.value}</span>
          </li>
        ))}
      </ul>

      <div className="flex flex-col gap-2">
        <span className="text-muted-foreground text-2xs font-semibold tracking-wide uppercase">
          {t("internalLibrary.sourceFilesHeading")} (
          {format.number(parts.length > 0 ? parts.length : 1)})
        </span>
        {parts.length > 0 ? (
          <ul className="divide-y rounded-md border">
            {parts.map((part, idx) => (
              <li key={part.id} className="flex items-center gap-2 px-3 py-2">
                <span className="text-muted-foreground text-2xs font-mono tabular-nums">
                  {String(idx + 1).padStart(2, "0")}
                </span>
                <div className="min-w-0 flex-1">
                  <TruncatedText className="font-medium">
                    {part.partLabel}
                  </TruncatedText>
                  <TruncatedText className="text-muted-foreground text-2xs">
                    {part.filename} · {formatByteSize(part.byteSize)}
                  </TruncatedText>
                </div>
              </li>
            ))}
          </ul>
        ) : (
          <div className="text-muted-foreground flex items-center gap-1.5 rounded-md border px-3 py-2">
            <FileTextIcon className="size-3.5 shrink-0" />
            <TruncatedText>{edition.sourceFilename}</TruncatedText>
          </div>
        )}
      </div>
    </div>
  );
};

const CitationsTab = ({
  statutes,
  decisions,
  onJumpToBlock,
}: Pick<LibrarySectionCitations, "statutes" | "decisions"> & {
  onJumpToBlock: (blockAnchorId: string) => void;
}) => {
  const t = useTranslations();
  const format = useFormatter();
  const { openStatute, openDecision } = useOpenLibraryCitation();
  const totalCitations = statutes.length + decisions.length;

  return (
    <div className="flex flex-col gap-5 p-3.5">
      {totalCitations === 0 ? (
        <div className="rounded-md border border-dashed px-4 py-8 text-center">
          <p className="text-muted-foreground text-xs leading-relaxed">
            {t("internalLibrary.noCitationsYet")}
          </p>
        </div>
      ) : null}

      {statutes.length > 0 ? (
        <section className="flex flex-col gap-2">
          <span className="text-muted-foreground text-2xs flex items-center gap-1.5 font-semibold tracking-wide uppercase">
            <BookTextIcon className="size-3" />
            {t("internalLibrary.statutesHeading")} (
            {format.number(statutes.length)})
          </span>
          <ul className="flex flex-col gap-1.5">
            {statutes.map((statute) => {
              const chip = formatStatuteEliChip(statute.targetEli);
              const firstAnchor = statute.blockAnchorIds.at(0);
              const target = statute.statuteTarget ?? null;
              return (
                <li
                  key={`${statute.targetEli}#${statute.targetProvisionAnchor ?? ""}`}
                  className="flex items-center gap-1"
                >
                  <Button
                    className="h-auto min-w-0 flex-1 justify-between text-start"
                    layout="wrap"
                    onClick={() => {
                      if (firstAnchor) {
                        onJumpToBlock(firstAnchor);
                      }
                    }}
                    variant="outline"
                  >
                    <div className="min-w-0 flex-1 py-0.5">
                      <TruncatedText className="text-foreground text-xs font-medium">
                        {statute.rawText}
                      </TruncatedText>
                      <TruncatedText className="text-muted-foreground text-2xs">
                        {chip ?? statute.targetEli}
                      </TruncatedText>
                    </div>
                    <Badge>{format.number(statute.occurrenceCount)}</Badge>
                  </Button>
                  {target ? (
                    <Button
                      aria-label={t("internalLibrary.openInLegalDatabase")}
                      onClick={() =>
                        openStatute(target, statute.targetProvisionAnchor)
                      }
                      size="icon-sm"
                      variant="ghost"
                    >
                      <ExternalLinkIcon className="size-3.5" />
                    </Button>
                  ) : null}
                  {!target && statute.sourceUrl ? (
                    <ExternalCitationLink
                      href={statute.sourceUrl}
                      className="inline-flex size-7 shrink-0 items-center justify-center"
                    >
                      <span className="sr-only">
                        {t("common.openInNewTab")} {statute.rawText}
                      </span>
                      <ExternalLinkIcon className="size-3.5" />
                    </ExternalCitationLink>
                  ) : null}
                </li>
              );
            })}
          </ul>
        </section>
      ) : null}

      {decisions.length > 0 ? (
        <section className="flex flex-col gap-2">
          <span className="text-muted-foreground text-2xs flex items-center gap-1.5 font-semibold tracking-wide uppercase">
            <LandmarkIcon className="size-3" />
            {t("internalLibrary.caseLawHeading")} (
            {format.number(decisions.length)})
          </span>
          <ul className="flex flex-col gap-1.5">
            {decisions.map((decision) => {
              const firstAnchor = decision.blockAnchorIds.at(0);
              const target = decision.decisionTarget ?? null;
              return (
                <li
                  key={decision.targetDecisionId ?? decision.rawText}
                  className="flex items-center gap-1"
                >
                  <Button
                    className="h-auto min-w-0 flex-1 justify-between text-start"
                    layout="wrap"
                    onClick={() => {
                      if (firstAnchor) {
                        onJumpToBlock(firstAnchor);
                      }
                    }}
                    variant="outline"
                  >
                    <div className="min-w-0 flex-1 py-0.5">
                      <TruncatedText className="text-foreground text-xs font-medium">
                        {decision.rawText}
                      </TruncatedText>
                      <p className="text-muted-foreground text-2xs">
                        {decision.targetDecisionId
                          ? t("internalLibrary.linkedToCaseLaw")
                          : t("internalLibrary.unresolvedReference")}
                      </p>
                    </div>
                    <Badge>{format.number(decision.occurrenceCount)}</Badge>
                  </Button>
                  {target ? (
                    <Button
                      aria-label={t("internalLibrary.openInLegalDatabase")}
                      onClick={() => openDecision(target)}
                      size="icon-sm"
                      variant="ghost"
                    >
                      <ExternalLinkIcon className="size-3.5" />
                    </Button>
                  ) : null}
                </li>
              );
            })}
          </ul>
        </section>
      ) : null}
    </div>
  );
};

export const LibraryReaderInspector = ({
  activeTab,
  onTabChange,
  organizationId,
  editionId,
  sectionId,
  currentUserId,
  annotations,
  onToggleVisibility,
  onDeleteAnnotation,
  onJumpToBlock,
  work,
  edition,
  parts,
}: LibraryReaderInspectorProps) => {
  const t = useTranslations();
  const format = useFormatter();
  const [noteFilter, setNoteFilter] = useState<"all" | "shared" | "private">(
    "all",
  );

  const citationsQuery = useQuery({
    ...librarySectionCitationsOptions({
      organizationId,
      editionId,
      sectionId: sectionId ?? "00000000-0000-0000-0000-000000000000",
    }),
    enabled: sectionId !== null,
  });
  const citationsView = queryView(citationsQuery);

  const statutes =
    citationsView.type === "items"
      ? optionalArray(citationsView.items.statutes)
      : [];
  const decisions =
    citationsView.type === "items"
      ? optionalArray(citationsView.items.decisions)
      : [];
  const totalCitations = statutes.length + decisions.length;

  const visibleAnnotations = annotations.filter((item) => {
    if (noteFilter === "shared") {
      return item.visibility === "shared";
    }
    if (noteFilter === "private") {
      return item.visibility === "private";
    }
    return true;
  });

  return (
    <aside className="bg-background flex w-80 shrink-0 flex-col border-s">
      <div className="flex items-center gap-1 border-b px-2 py-2">
        {(
          [
            {
              id: "notes",
              label: t("internalLibrary.notesTab"),
              count: annotations.length,
              icon: MessageSquareTextIcon,
            },
            {
              id: "citations",
              label: t("internalLibrary.citedLawTab"),
              count: totalCitations,
              icon: BookTextIcon,
            },
            {
              id: "book",
              label: t("internalLibrary.bookTab"),
              count: null,
              icon: LibraryIcon,
            },
          ] as const
        ).map((tab) => {
          const Icon = tab.icon;
          return (
            <Button
              key={tab.id}
              className="flex-1"
              onClick={() => onTabChange(tab.id)}
              size="xs"
              variant={activeTab === tab.id ? "secondary" : "ghost"}
            >
              <Icon className="size-3.5 shrink-0" />
              <span>{tab.label}</span>
              {tab.count !== null && tab.count > 0 ? (
                <span className="text-muted-foreground text-2xs tabular-nums">
                  {format.number(tab.count)}
                </span>
              ) : null}
            </Button>
          );
        })}
      </div>

      <ScrollArea className="min-h-0 flex-1">
        {activeTab === "notes" ? (
          <div className="flex flex-col gap-3 p-3.5">
            {annotations.length > 0 ? (
              <div className="flex items-center gap-1">
                {(
                  [
                    { id: "all", label: t("internalLibrary.filterAll") },
                    { id: "shared", label: t("internalLibrary.filterShared") },
                    {
                      id: "private",
                      label: t("internalLibrary.filterPrivate"),
                    },
                  ] as const
                ).map((filter) => (
                  <Button
                    key={filter.id}
                    onClick={() => setNoteFilter(filter.id)}
                    size="xs"
                    variant={noteFilter === filter.id ? "secondary" : "ghost"}
                  >
                    {filter.label}
                  </Button>
                ))}
              </div>
            ) : null}

            {visibleAnnotations.length === 0 ? (
              <div className="rounded-md border border-dashed px-4 py-8 text-center">
                <p className="text-muted-foreground text-xs leading-relaxed">
                  {t("internalLibrary.annotationsEmpty")}
                </p>
              </div>
            ) : (
              <div className="flex flex-col gap-2.5">
                {visibleAnnotations.map((annotation) => {
                  const isOwner = annotation.authorId === currentUserId;
                  const nextVisibility: ReaderAnnotationVisibility =
                    annotation.visibility === "shared" ? "private" : "shared";
                  return (
                    <div
                      key={annotation.id}
                      className="flex flex-col gap-2 rounded-md border p-3 text-xs"
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div className="flex flex-col gap-0.5">
                          <span className="text-foreground font-medium">
                            <UserText>{annotation.authorName}</UserText>
                          </span>
                          <span className="text-muted-foreground text-2xs inline-flex items-center gap-1">
                            {annotation.visibility === "shared" ? (
                              <>
                                <GlobeIcon className="size-3" />
                                {t("internalLibrary.organizationVisibility")}
                              </>
                            ) : (
                              <>
                                <LockIcon className="size-3" />
                                {t("internalLibrary.visibilityPrivate")}
                              </>
                            )}
                          </span>
                        </div>

                        {isOwner ? (
                          <div className="flex items-center gap-0.5">
                            <Button
                              aria-label={t(
                                "internalLibrary.toggleAnnotationVisibility",
                              )}
                              onClick={() =>
                                onToggleVisibility(
                                  annotation.id,
                                  nextVisibility,
                                )
                              }
                              size="icon-xs"
                              variant="ghost"
                            >
                              {annotation.visibility === "shared" ? (
                                <GlobeIcon className="size-3" />
                              ) : (
                                <LockIcon className="size-3" />
                              )}
                            </Button>
                            <AnnotationDeleteButton
                              annotation={annotation}
                              onDelete={onDeleteAnnotation}
                            />
                          </div>
                        ) : null}
                      </div>

                      <div className="border-primary/40 border-s-2 ps-2.5">
                        <Button
                          className="w-full justify-start text-start"
                          layout="wrap"
                          onClick={() =>
                            onJumpToBlock(annotation.blockAnchorId)
                          }
                          size="xs"
                          variant="ghost"
                        >
                          <TruncatedText
                            className="text-muted-foreground italic"
                            lines={3}
                          >
                            {annotation.quote}
                          </TruncatedText>
                        </Button>
                      </div>

                      {annotation.body ? (
                        <p className="text-foreground leading-relaxed whitespace-pre-wrap">
                          {annotation.body}
                        </p>
                      ) : null}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        ) : null}

        {activeTab === "citations" && citationsView.type === "error" ? (
          <div className="p-3.5">
            <QueryViewFeedback
              message={t("common.unexpectedError")}
              view={citationsView}
            />
          </div>
        ) : null}

        {activeTab === "citations" && citationsView.type !== "error" ? (
          <CitationsTab
            decisions={decisions}
            onJumpToBlock={onJumpToBlock}
            statutes={statutes}
          />
        ) : null}

        {activeTab === "book" ? (
          <BookDetailsTab edition={edition} parts={parts} work={work} />
        ) : null}
      </ScrollArea>
    </aside>
  );
};
