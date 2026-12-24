import { Link } from "@tanstack/react-router";
import { useTranslations } from "use-intl";

import type {
  LibraryCitationStatus,
  LibraryParseStatus,
  LibraryWorkKind,
} from "@stll/api-contract/library";
import type { LibraryContributor } from "@stll/api-contract/library-contributors";
import { Badge } from "@stll/ui/badge";
import { Button } from "@stll/ui/button";
import {
  BookTextIcon,
  CalendarIcon,
  CheckIcon,
  FileTextIcon,
  LibraryIcon,
  PencilIcon,
  UploadIcon,
  XIcon,
} from "@stll/ui/icons";
import { ScrollArea } from "@stll/ui/scroll-area";
import { StatusMark } from "@stll/ui/status-mark";
import { TruncatedText } from "@stll/ui/truncated-text";

import type { EditedBook } from "@/features/library/components/edit-book-dialog";
import type { LibraryCollectionItem } from "@/features/library/components/library-collections-rail";
import {
  collectionColorTokens,
  LibraryCollectionFolderIcon,
} from "@/features/library/library-collection-style";
import {
  formatStatuteEliChip,
  libraryJurisdictionName,
  presentLibraryEditionStatus,
  WORK_KIND_LABELS,
} from "@/features/library/library-presentation";
import { useFormatter } from "@/i18n/formatting-context";
import { formatValidityDate } from "@/lib/statutes/statute-format";

export type LibraryInspectorWork = {
  id: string;
  title: string;
  authors: string[];
  contributors: LibraryContributor[];
  workKind: LibraryWorkKind;
  jurisdiction: string | null;
  primaryActEli: string | null;
  collectionIds: string[];
  editions: {
    id: string;
    editionLabel: string | null;
    publicationYear: number | null;
    publisher: string | null;
    publicationPlace: string | null;
    isbn: string | null;
    editorialCutoffDate?: string | null;
    sourceFilename: string;
    activeRevisionId: string | null;
    latestRevision: {
      id: string;
      parseStatus: LibraryParseStatus;
      citationStatus: LibraryCitationStatus;
    } | null;
  }[];
};

export const LibraryWorkInspector = ({
  work,
  collections,
  canCreate,
  canUpdate,
  isUpdatingCollections = false,
  showJurisdiction = false,
  onClose,
  onEditBook,
  onUploadEdition,
  onToggleCollection,
}: {
  work: LibraryInspectorWork;
  collections: readonly LibraryCollectionItem[];
  canCreate: boolean;
  canUpdate: boolean;
  isUpdatingCollections?: boolean;
  showJurisdiction?: boolean;
  onClose: () => void;
  onEditBook: (book: EditedBook) => void;
  onUploadEdition: (work: LibraryInspectorWork) => void;
  onToggleCollection: (
    work: LibraryInspectorWork,
    collectionId: string,
  ) => void;
}) => {
  const t = useTranslations();
  const format = useFormatter();
  const statuteChip = formatStatuteEliChip(work.primaryActEli);
  const readableEdition = work.editions.find(
    (edition) => edition.activeRevisionId !== null,
  );

  return (
    <aside className="bg-background flex w-80 shrink-0 flex-col border-s">
      <div className="flex h-11 shrink-0 items-center justify-between border-b px-4">
        <span className="text-muted-foreground text-xs font-medium">
          {t("internalLibrary.bookDetails")}
        </span>
        <Button
          aria-label={t("common.close")}
          onClick={onClose}
          size="icon-xs"
          variant="ghost"
        >
          <XIcon className="size-3.5" />
        </Button>
      </div>

      <ScrollArea className="min-h-0 flex-1">
        <div className="divide-y">
          <div className="flex flex-col gap-3 px-4 py-4">
            <div className="flex flex-col gap-1">
              <div className="flex items-center gap-1.5">
                <Badge>{t(WORK_KIND_LABELS[work.workKind])}</Badge>
                {showJurisdiction && work.jurisdiction ? (
                  <Badge>
                    {libraryJurisdictionName(format, work.jurisdiction)}
                  </Badge>
                ) : null}
              </div>
              <h2 className="pt-0.5 text-sm leading-snug font-semibold">
                {work.title}
              </h2>
              {work.authors.length > 0 ? (
                <p className="text-muted-foreground text-xs">
                  {work.authors.join(", ")}
                </p>
              ) : null}
            </div>

            {readableEdition ? (
              <div className="flex items-center gap-2">
                <Button
                  render={
                    <Link
                      params={{
                        editionId: readableEdition.id,
                        workId: work.id,
                      }}
                      to="/knowledge/library/$workId/$editionId"
                    />
                  }
                  size="xs"
                  variant="outline"
                >
                  <LibraryIcon className="size-3.5" />
                  {t("internalLibrary.openReader")}
                </Button>
              </div>
            ) : null}
          </div>

          {statuteChip ? (
            <div className="flex flex-col gap-0.5 px-4 py-3 text-xs">
              <span className="text-muted-foreground text-2xs flex items-center gap-1.5">
                <BookTextIcon className="size-3" />
                {t("internalLibrary.primaryStatuteLabel")}
              </span>
              <span className="font-medium">{statuteChip}</span>
              <span className="text-muted-foreground text-2xs font-mono">
                {work.primaryActEli}
              </span>
            </div>
          ) : null}

          {collections.length > 0 ? (
            <div className="flex flex-col gap-2 px-4 py-3">
              <span className="text-muted-foreground text-xs font-medium">
                {t("internalLibrary.collectionsHeading")}
              </span>
              <div className="flex flex-wrap gap-1.5">
                {collections.map((col) => {
                  const assigned = work.collectionIds.includes(col.id);
                  const tokens = collectionColorTokens(col.color);
                  return (
                    <Button
                      key={col.id}
                      aria-pressed={assigned}
                      disabled={!canCreate || isUpdatingCollections}
                      disabledReason={t("internalLibrary.collectionsHeading")}
                      onClick={() => onToggleCollection(work, col.id)}
                      size="xs"
                      style={assigned ? tokens.chipStyle : undefined}
                      variant={assigned ? "secondary" : "outline"}
                    >
                      {assigned ? (
                        <CheckIcon
                          className="size-3"
                          style={tokens.strokeStyle}
                        />
                      ) : (
                        <LibraryCollectionFolderIcon
                          className="size-3"
                          color={col.color}
                        />
                      )}
                      {col.name}
                    </Button>
                  );
                })}
              </div>
              {work.collectionIds.length === 0 ? (
                <span className="text-muted-foreground text-2xs">
                  {t("internalLibrary.noCollectionsAssigned")}
                </span>
              ) : null}
            </div>
          ) : null}

          <div className="flex flex-col px-4 py-3">
            <span className="text-muted-foreground pb-2 text-xs font-medium">
              {t("internalLibrary.editionsHeading")} (
              {format.number(work.editions.length)})
            </span>
            {work.editions.length === 0 ? (
              <p className="text-muted-foreground text-xs">
                {t("internalLibrary.noEditions")}
              </p>
            ) : (
              <ul className="divide-y">
                {work.editions.map((edition) => {
                  const status = edition.latestRevision
                    ? presentLibraryEditionStatus({
                        activeRevisionId: edition.activeRevisionId,
                        latestRevision: edition.latestRevision,
                      })
                    : null;
                  return (
                    <li
                      key={edition.id}
                      className="flex flex-col gap-1 py-2.5 text-xs first:pt-0 last:pb-0"
                    >
                      <div className="flex items-start justify-between gap-2">
                        {edition.activeRevisionId ? (
                          <Link
                            className="font-medium hover:underline"
                            params={{ editionId: edition.id, workId: work.id }}
                            to="/knowledge/library/$workId/$editionId"
                          >
                            {edition.editionLabel ??
                              t("internalLibrary.editionNotStated")}
                          </Link>
                        ) : (
                          <span className="font-medium">
                            {edition.editionLabel ??
                              t("internalLibrary.editionNotStated")}
                          </span>
                        )}
                        {status?.label ? (
                          <span className="text-muted-foreground text-2xs flex items-center gap-1">
                            <StatusMark status={status.markStatus} />
                            {t(status.label)}
                          </span>
                        ) : null}
                      </div>
                      <div className="text-muted-foreground text-2xs flex flex-wrap items-center gap-x-2 gap-y-0.5">
                        {edition.publisher ? (
                          <span>{edition.publisher}</span>
                        ) : null}
                        {edition.publicationPlace ? (
                          <span>{edition.publicationPlace}</span>
                        ) : null}
                        {edition.publicationYear !== null ? (
                          <span>{String(edition.publicationYear)}</span>
                        ) : null}
                        {edition.isbn ? (
                          <span className="font-mono">
                            {t("internalLibrary.isbnLabel")} {edition.isbn}
                          </span>
                        ) : null}
                      </div>
                      {edition.editorialCutoffDate ? (
                        <div className="text-muted-foreground text-2xs flex items-center gap-1">
                          <CalendarIcon className="size-3" />
                          {t("internalLibrary.legalStateAsOf", {
                            date:
                              formatValidityDate(
                                edition.editorialCutoffDate,
                                format,
                              ) ?? edition.editorialCutoffDate,
                          })}
                        </div>
                      ) : null}
                      <div className="text-muted-foreground text-2xs flex items-center gap-1">
                        <FileTextIcon className="size-3 shrink-0" />
                        <TruncatedText>{edition.sourceFilename}</TruncatedText>
                      </div>
                      {canUpdate ? (
                        <div>
                          <Button
                            onClick={() => onEditBook({ edition, work })}
                            size="xs"
                            variant="ghost"
                          >
                            <PencilIcon className="size-3.5" />
                            {t("internalLibrary.editDetails")}
                          </Button>
                        </div>
                      ) : null}
                    </li>
                  );
                })}
              </ul>
            )}
            {canCreate ? (
              <div className="pt-2.5">
                <Button
                  onClick={() => onUploadEdition(work)}
                  size="xs"
                  variant="ghost"
                >
                  <UploadIcon className="size-3.5" />
                  {t("internalLibrary.addEdition")}
                </Button>
              </div>
            ) : null}
          </div>
        </div>
      </ScrollArea>
    </aside>
  );
};
