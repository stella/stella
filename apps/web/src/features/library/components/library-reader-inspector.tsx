import { useRef, useState } from "react";

import { useQuery } from "@tanstack/react-query";
import { useTranslations } from "use-intl";

import type { ReleasedCitationStyleId } from "@stll/api-contract/citation-styles";
import type { ReaderAnnotationVisibility } from "@stll/api-contract/legal-reader-annotations";
import type { LibraryWorkKind } from "@stll/api-contract/library";
import type { LibraryContributor } from "@stll/api-contract/library-contributors";
import type { CitationGap } from "@stll/citations/format-citation";
import { ExternalCitationLink } from "@stll/decision-reader/citation-link";
import { Badge } from "@stll/ui/badge";
import { UserText } from "@stll/ui/bidi-text";
import { Button } from "@stll/ui/button";
import { DirectionalIcon } from "@stll/ui/directional-icon";
import { Heading } from "@stll/ui/heading";
import {
  BookTextIcon,
  CalendarIcon,
  FileTextIcon,
  GlobeIcon,
  LandmarkIcon,
  LibraryIcon,
  LockIcon,
  MessageSquareTextIcon,
  PanelRightIcon,
  Trash2Icon,
} from "@stll/ui/icons";
import { LeavesAppMark } from "@stll/ui/leaves-app-mark";
import { Quote } from "@stll/ui/prose";
import { ScrollArea } from "@stll/ui/scroll-area";
import { TruncatedText } from "@stll/ui/truncated-text";

import { useSelectionCopyControl } from "@/components/copy-control";
import { PermanentMarkDeleteButton } from "@/components/legal-reader/annotations/permanent-mark-delete-button";
import { QueryViewFeedback } from "@/components/query-view-feedback";
import { citeBook } from "@/features/library/cited-book";
import { BookCopyMenu } from "@/features/library/components/book-copy-menu";
import type { CopiedPassage } from "@/features/library/components/book-copy-menu";
import { useOpenLibraryCitation } from "@/features/library/library-citation-anchors";
import {
  formatByteSize,
  formatStatuteEliChip,
  libraryJurisdictionName,
  WORK_KIND_LABELS,
} from "@/features/library/library-presentation";
import {
  type LibrarySectionCitations,
  librarySectionCitationsOptions,
} from "@/features/library/library-queries";
import { useFormatter } from "@/i18n/formatting-context";
import type { TranslationKey } from "@/i18n/types";
import { optionalArray } from "@/lib/arrays";
import { queryView } from "@/lib/query-view.logic";
import { formatValidityDate } from "@/lib/statutes/statute-format";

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
  /** Null while the organization's settings are not known. */
  citationStyle: ReleasedCitationStyleId | null;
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
    contributors: LibraryContributor[];
    language: string | null;
    workKind: LibraryWorkKind;
    jurisdiction: string | null;
    primaryActEli: string | null;
  };
  edition: {
    editionLabel: string | null;
    publicationYear: number | null;
    publisher: string | null;
    publicationPlace: string | null;
    isbn?: string | null;
    editorialCutoffDate?: string | null;
    sourceFilename: string;
  };
  parts: readonly ReaderEditionPart[];
};

/** The details of a book a person can add when a citation lacks them. */
type BookGap = Extract<
  CitationGap,
  "author-surname" | "place" | "publisher" | "year"
>;

const NAMED_GAPS = {
  "author-surname": "internalLibrary.contributors.surname",
  place: "internalLibrary.placeLabel",
  publisher: "internalLibrary.publisherLabel",
  year: "internalLibrary.yearLabel",
} as const satisfies Record<BookGap, TranslationKey>;

const isNamedGap = (gap: CitationGap): gap is BookGap =>
  Object.hasOwn(NAMED_GAPS, gap);

/** The book's own citation, and what its details lack for the style. */
export const BookCitation = ({
  book,
  citationStyle: style,
}: {
  book: CopiedPassage["book"];
  citationStyle: ReleasedCitationStyleId;
}) => {
  const t = useTranslations();
  const barRef = useRef<HTMLDivElement>(null);
  const copy = useSelectionCopyControl({
    ownsSelection: () => false,
    rootRef: barRef,
  });
  const cited = citeBook({ book, pages: null, style });
  if (cited === null) {
    return null;
  }
  const missing = cited.missing.filter(isNamedGap);
  return (
    <div className="flex flex-col gap-1.5 rounded-md border px-3 py-2">
      <div className="flex items-start justify-between gap-2" ref={barRef}>
        <bdi className="min-w-0 flex-1 py-1 text-pretty" dir="auto">
          {cited.text.runs.map(({ style: face, text }) =>
            face === "italic" ? (
              <em key={`italic:${text}`}>{text}</em>
            ) : (
              <span key={`plain:${text}`}>{text}</span>
            ),
          )}
        </bdi>
        <BookCopyMenu
          barRef={barRef}
          copy={copy}
          passage={{ book, pages: null, quote: "", style }}
        />
      </div>
      {missing.length === 0 ? null : (
        <p className="text-muted-foreground text-2xs">
          {t("internalLibrary.citationMissing", {
            details: missing.map((gap) => t(NAMED_GAPS[gap])).join(", "),
          })}
        </p>
      )}
    </div>
  );
};

const BookDetailsTab = ({
  citationStyle,
  work,
  edition,
  parts,
}: {
  citationStyle: ReleasedCitationStyleId | null;
  work: LibraryReaderInspectorProps["work"];
  edition: LibraryReaderInspectorProps["edition"];
  parts: readonly ReaderEditionPart[];
}) => {
  const t = useTranslations();
  const format = useFormatter();
  const statuteChip = formatStatuteEliChip(work.primaryActEli);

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
    ...(edition.publicationPlace
      ? [
          {
            label: t("internalLibrary.placeLabel"),
            value: edition.publicationPlace,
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
            value:
              formatValidityDate(edition.editorialCutoffDate, format) ??
              edition.editorialCutoffDate,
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
          <Badge>{t(WORK_KIND_LABELS[work.workKind])}</Badge>
          {work.jurisdiction ? (
            <Badge>{libraryJurisdictionName(format, work.jurisdiction)}</Badge>
          ) : null}
        </div>
        <Heading level={3} variant="label">
          {work.title}
        </Heading>
        {work.authors.length > 0 ? (
          <p className="text-muted-foreground">{work.authors.join(", ")}</p>
        ) : null}
      </div>

      {citationStyle === null ? null : (
        <BookCitation book={{ edition, work }} citationStyle={citationStyle} />
      )}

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
        <span className="text-muted-foreground text-2xs font-semibold">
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
          <span className="text-muted-foreground text-2xs flex items-center gap-1.5 font-semibold">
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
                      <DirectionalIcon
                        className="size-3.5"
                        icon={PanelRightIcon}
                      />
                    </Button>
                  ) : null}
                  {!target && statute.sourceUrl ? (
                    <ExternalCitationLink
                      href={statute.sourceUrl}
                      className="inline-flex size-7 shrink-0 items-center justify-center"
                    >
                      <span className="sr-only">
                        {t("common.openOriginalSource")} {statute.rawText}
                      </span>
                      <LeavesAppMark className="size-3.5" />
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
          <span className="text-muted-foreground text-2xs flex items-center gap-1.5 font-semibold">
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
                      <DirectionalIcon
                        className="size-3.5"
                        icon={PanelRightIcon}
                      />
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
  citationStyle,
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
                            <PermanentMarkDeleteButton
                              aria-label={t("common.delete")}
                              mark={annotation}
                              onDelete={onDeleteAnnotation}
                              size="icon-xs"
                              variant="ghost"
                            >
                              <Trash2Icon className="size-3" />
                            </PermanentMarkDeleteButton>
                          </div>
                        ) : null}
                      </div>

                      <Quote>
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
                      </Quote>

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
          <BookDetailsTab
            citationStyle={citationStyle}
            edition={edition}
            parts={parts}
            work={work}
          />
        ) : null}
      </ScrollArea>
    </aside>
  );
};
