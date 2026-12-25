import { useId, useRef, useState } from "react";
import type { ReactNode } from "react";

import { useQuery } from "@tanstack/react-query";
import { useTranslations } from "use-intl";

import { LIBRARY_PUBLICATION_PLACE_MAX_LENGTH } from "@stll/api-contract/library";
import { contributorsOfAuthorNames } from "@stll/api-contract/library-contributors";
import { Badge } from "@stll/ui/badge";
import { Button } from "@stll/ui/button";
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogFormState,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "@stll/ui/dialog";
import { AlertTriangleIcon, LibraryIcon, SparklesIcon } from "@stll/ui/icons";
import { Input } from "@stll/ui/input";
import { Label } from "@stll/ui/label";
import { ScrollArea } from "@stll/ui/scroll-area";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "@stll/ui/select";
import { stellaToast } from "@stll/ui/toast";
import { TruncatedText } from "@stll/ui/truncated-text";

import { DatePickerPopover } from "@/components/date-picker-popover";
import { QueryViewFeedback } from "@/components/query-view-feedback";
import { isMarkdownBook } from "@/features/library/book-files";
import { ContributorsField } from "@/features/library/components/contributors-field";
import { ConvertSourceRow } from "@/features/library/components/convert-source-row";
import {
  type ChosenLibraryWork,
  LibraryWorkChoice,
} from "@/features/library/components/library-work-choice";
import { StagingPartsSection } from "@/features/library/components/staging-parts-section";
import { StatedLinksReport } from "@/features/library/components/stated-links-report";
import { TitlePageProposal } from "@/features/library/components/title-page-proposal";
import {
  contributorsOfRows,
  rowsOf,
} from "@/features/library/contributors.logic";
import type { ContributorRow } from "@/features/library/contributors.logic";
import { readPublicationYear } from "@/features/library/entered-year";
import { importFailureMessage } from "@/features/library/import-failure";
import { libraryEditionNames } from "@/features/library/library-edition-name";
import {
  formatStatuteEliChip,
  type LibraryImportWarning,
  type LibraryMetadataSource,
  METADATA_SOURCE_LABELS,
} from "@/features/library/library-presentation";
import {
  libraryImportLinksOptions,
  type LibraryImportTarget,
  libraryWorkOptions,
} from "@/features/library/library-queries";
import {
  reportAfterFailedCheck,
  type StatedLinkFile,
} from "@/features/library/stated-link-file";
import { useFormatter } from "@/i18n/formatting-context";
import { api } from "@/lib/api";
import { optionalArray } from "@/lib/arrays";
import { invokeCapability } from "@/lib/capabilities/capability-request";
import { unwrapApiResponse } from "@/lib/errors/api";
import { notifyUserError } from "@/lib/errors/user-toast";
import { queryView } from "@/lib/query-view.logic";
import { toSafeId } from "@/lib/safe-id";
import { useResourceMutation } from "@/lib/workspace-realtime";

export type StagedImportPreview = {
  files: File[];
  /** Dropped files the library cannot read, left out of `files`. */
  skippedNames: string[];
  /** What becomes of the links to the law each file states. */
  statedLinks: StatedLinkFile[];
  plan: {
    recommendedMode: "one_book" | "separate_books" | "attach_existing_edition";
    totalFiles: number;
    groups: {
      groupId: string;
      suggestedTitle: string;
      titleSource: LibraryMetadataSource;
      authors: string[];
      editionLabel: string | null;
      publicationYear: number | null;
      editorialCutoffDate: string | null;
      publisher: string | null;
      isbn: string | null;
      language: string | null;
      jurisdiction: string | null;
      primaryActEli: string | null;
      suggestedTarget:
        | { kind: "new_work" }
        | {
            kind: "new_edition";
            workId: string;
            workTitle: string;
            reason: string;
            confidence: string;
          }
        | {
            kind: "append_parts";
            workId: string;
            workTitle: string;
            editionId: string;
            editionLabel: string | null;
            reason: string;
            confidence: string;
          };
      parts: {
        fileIndex: number;
        logicalPartId: string;
        ordinal: number;
        filename: string;
        partLabel: string;
        volumeLabel: string | null;
        sequenceNumber: number | null;
        warnings: LibraryImportWarning[];
      }[];
      warnings: LibraryImportWarning[];
    }[];
  };
};

type LibraryImportStagingDialogProps = {
  organizationId: string;
  preview: StagedImportPreview | null;
  /** No book to add an edition or parts to. */
  isLibraryEmpty: boolean;
  targetCollectionId?: string | null;
  onClose: () => void;
  onCommitted: () => Promise<void>;
};

type ImportMode = "new_work" | "new_edition" | "append_parts";

type StagedPartItem =
  StagedImportPreview["plan"]["groups"][number]["parts"][number];

const StagingSkippedFiles = ({ names }: { names: readonly string[] }) => {
  const t = useTranslations();
  if (names.length === 0) {
    return null;
  }
  return (
    <div
      className="bg-muted/40 flex flex-col gap-1 rounded-md border px-3 py-2 text-xs"
      role="status"
    >
      <span className="flex items-center gap-1.5 font-medium">
        <AlertTriangleIcon className="text-muted-foreground size-3.5 shrink-0" />
        {t("knowledge.agentSkills.skippedFiles", { count: names.length })}
      </span>
      <ScrollArea className="max-h-24">
        <ul className="text-muted-foreground flex flex-col gap-0.5">
          {[...new Set(names)].map((name) => (
            <li key={name}>
              <TruncatedText>{name}</TruncatedText>
            </li>
          ))}
        </ul>
      </ScrollArea>
      <span>{t("internalLibrary.supportedFormatsHint")}</span>
    </div>
  );
};

const StagingMetadataFields = ({
  mode,
  titleSource,
  title,
  people,
  titlePage,
  primaryActEli,
  statuteChip,
  editionLabel,
  publicationYear,
  lawAsOf,
  publisher,
  publicationPlace,
  isbn,
  onTitleChange,
  onPeopleChange,
  onPrimaryActEliChange,
  onEditionLabelChange,
  onPublicationYearChange,
  onLawAsOfChange,
  onPublisherChange,
  onPlaceChange,
  onIsbnChange,
}: {
  mode: ImportMode;
  titleSource: LibraryMetadataSource;
  title: string;
  people: readonly ContributorRow[];
  /** The proposal read from the file's first pages. */
  titlePage: ReactNode;
  primaryActEli: string;
  statuteChip: string | null;
  editionLabel: string;
  publicationYear: string;
  lawAsOf: string | null;
  publisher: string;
  publicationPlace: string;
  isbn: string;
  onTitleChange: (val: string) => void;
  onPeopleChange: (people: readonly ContributorRow[]) => void;
  onPrimaryActEliChange: (val: string) => void;
  onEditionLabelChange: (val: string) => void;
  onPublicationYearChange: (val: string) => void;
  onLawAsOfChange: (val: string | null) => void;
  onPublisherChange: (val: string) => void;
  onPlaceChange: (val: string) => void;
  onIsbnChange: (val: string) => void;
}) => {
  const t = useTranslations();
  const titleInputId = useId();
  const editionInputId = useId();
  const yearInputId = useId();
  const lawAsOfLabelId = useId();
  const publisherInputId = useId();
  const placeInputId = useId();
  const isbnInputId = useId();
  const eliInputId = useId();

  return (
    <div className="bg-muted/20 flex flex-col gap-3 rounded-md border p-3.5">
      <div className="flex items-center justify-between">
        <span className="flex items-center gap-1.5 text-xs font-medium">
          <LibraryIcon className="text-muted-foreground size-3.5" />
          {t("internalLibrary.bibliographicMetadata")}
        </span>
        <Badge>{t(METADATA_SOURCE_LABELS[titleSource])}</Badge>
      </div>

      {mode === "new_work" ? (
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div className="flex flex-col gap-1 sm:col-span-2">
            <Label htmlFor={titleInputId}>
              {t("internalLibrary.titleLabel")}
            </Label>
            <Input
              id={titleInputId}
              onChange={(e) => onTitleChange(e.target.value)}
              value={title}
            />
          </div>
          <div className="flex min-w-0 flex-col gap-2 sm:col-span-2">
            <ContributorsField
              onPeopleChange={onPeopleChange}
              people={people}
            />
            {titlePage}
          </div>
          <div className="flex flex-col gap-1 sm:col-span-2">
            <Label htmlFor={eliInputId}>
              {t("internalLibrary.primaryStatuteLabel")}
              {statuteChip ? ` (${statuteChip})` : ""}
            </Label>
            <Input
              id={eliInputId}
              onChange={(e) => onPrimaryActEliChange(e.target.value)}
              placeholder="eli/cz/sb/2012/89"
              value={primaryActEli}
            />
          </div>
        </div>
      ) : null}

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
        <div className="flex flex-col gap-1">
          <Label htmlFor={editionInputId}>
            {t("internalLibrary.editionLabel")}
          </Label>
          <Input
            id={editionInputId}
            onChange={(e) => onEditionLabelChange(e.target.value)}
            placeholder={t("internalLibrary.optionalPlaceholder")}
            value={editionLabel}
          />
        </div>
        <div className="flex flex-col gap-1">
          <Label htmlFor={yearInputId}>{t("internalLibrary.yearLabel")}</Label>
          <Input
            aria-invalid={
              readPublicationYear(publicationYear).type === "invalid"
            }
            dir="ltr"
            id={yearInputId}
            inputMode="numeric"
            onChange={(e) => onPublicationYearChange(e.target.value)}
            placeholder={t("internalLibrary.optionalPlaceholder")}
            value={publicationYear}
          />
        </div>
        <div className="flex flex-col gap-1">
          <Label id={lawAsOfLabelId}>
            {t("internalLibrary.legalStateLabel")}
          </Label>
          <DatePickerPopover
            day="personal"
            labelledBy={lawAsOfLabelId}
            onChange={onLawAsOfChange}
            value={lawAsOf}
            variant="field"
          />
        </div>
        <div className="flex flex-col gap-1">
          <Label htmlFor={publisherInputId}>
            {t("internalLibrary.publisherLabel")}
          </Label>
          <Input
            id={publisherInputId}
            onChange={(e) => onPublisherChange(e.target.value)}
            placeholder={t("internalLibrary.optionalPlaceholder")}
            value={publisher}
          />
        </div>
        <div className="flex flex-col gap-1">
          <Label htmlFor={placeInputId}>
            {t("internalLibrary.placeLabel")}
          </Label>
          <Input
            id={placeInputId}
            maxLength={LIBRARY_PUBLICATION_PLACE_MAX_LENGTH}
            onChange={(e) => onPlaceChange(e.target.value)}
            placeholder={t("internalLibrary.optionalPlaceholder")}
            value={publicationPlace}
          />
        </div>
        <div className="flex flex-col gap-1">
          <Label htmlFor={isbnInputId}>{t("internalLibrary.isbnLabel")}</Label>
          <Input
            id={isbnInputId}
            onChange={(e) => onIsbnChange(e.target.value)}
            placeholder={t("internalLibrary.isbnPlaceholder")}
            value={isbn}
          />
        </div>
      </div>
    </div>
  );
};

/** The chosen book with its editions, the one added last first. */
const useTargetWorkView = (
  organizationId: string,
  targetWork: ChosenLibraryWork | null,
) =>
  queryView(
    useQuery({
      ...libraryWorkOptions(organizationId, targetWork?.id ?? ""),
      enabled: targetWork !== null,
    }),
  );

type ImportDestinationOptions = {
  organizationId: string;
  opened: Pick<InitialStagingState, "chosenEditionId" | "targetWork">;
};

/** The book and the edition the files go to when they make no new book. */
const useImportDestination = ({
  organizationId,
  opened,
}: ImportDestinationOptions) => {
  const [targetWork, setTargetWork] = useState(opened.targetWork);
  const [chosenEditionId, setChosenEditionId] = useState(
    opened.chosenEditionId,
  );
  const view = useTargetWorkView(organizationId, targetWork);
  const latest = view.type === "items" ? view.items.editions.at(0) : undefined;
  return {
    targetWork,
    chosenEditionId,
    targetEditionId: chosenEditionId ?? latest?.id ?? null,
    chooseEdition: setChosenEditionId,
    chooseWork: (work: ChosenLibraryWork) => {
      setTargetWork(work);
      setChosenEditionId(null);
    },
  };
};

const StagingDestinationSection = ({
  mode,
  partsCount,
  isLibraryEmpty,
  organizationId,
  suggestedTarget,
  targetWork,
  targetEditionId,
  onModeChange,
  onTargetWorkChange,
  onTargetEditionChange,
}: {
  mode: ImportMode;
  partsCount: number;
  isLibraryEmpty: boolean;
  organizationId: string;
  suggestedTarget: StagedImportPreview["plan"]["groups"][number]["suggestedTarget"];
  targetWork: ChosenLibraryWork | null;
  targetEditionId: string | null;
  onModeChange: (mode: ImportMode) => void;
  onTargetWorkChange: (work: ChosenLibraryWork) => void;
  onTargetEditionChange: (editionId: string) => void;
}) => {
  const t = useTranslations();
  const format = useFormatter();
  const groupName = useId();
  const emptyReasonId = useId();
  const targetWorkInputId = useId();
  const targetView = useTargetWorkView(organizationId, targetWork);
  const editions = targetView.type === "items" ? targetView.items.editions : [];

  return (
    <>
      <fieldset className="flex min-w-0 flex-col">
        <legend className="mb-2 text-xs font-medium">
          {t("internalLibrary.destinationLabel")}
        </legend>
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
          {(
            [
              {
                id: "new_work",
                title:
                  partsCount > 1
                    ? t("internalLibrary.destinationOneBook", {
                        count: format.number(partsCount),
                      })
                    : t("internalLibrary.destinationNewBook"),
                hint: t("internalLibrary.destinationNewWorkHint"),
              },
              {
                id: "new_edition",
                title: t("internalLibrary.destinationNewEdition"),
                hint: t("internalLibrary.destinationNewEditionHint"),
              },
              {
                id: "append_parts",
                title: t("internalLibrary.destinationAddToEdition"),
                hint: t("internalLibrary.destinationAddToEditionHint"),
              },
            ] as const
          ).map((option) => {
            const isDisabled = option.id !== "new_work" && isLibraryEmpty;
            return (
              <Label key={option.id} variant="choice-card">
                <input
                  aria-describedby={isDisabled ? emptyReasonId : undefined}
                  checked={mode === option.id}
                  className="accent-primary mt-0.5 size-4 shrink-0"
                  disabled={isDisabled}
                  name={groupName}
                  onChange={() => onModeChange(option.id)}
                  type="radio"
                  value={option.id}
                />
                <span className="flex min-w-0 flex-col gap-0.5">
                  <span className="text-xs font-medium">{option.title}</span>
                  <span className="text-muted-foreground text-2xs">
                    {option.hint}
                  </span>
                </span>
              </Label>
            );
          })}
        </div>
        {isLibraryEmpty ? (
          <p className="text-muted-foreground mt-2 text-xs" id={emptyReasonId}>
            {t("internalLibrary.empty")}
          </p>
        ) : null}
        {suggestedTarget.kind !== "new_work" ? (
          <p className="text-muted-foreground mt-2 text-xs">
            {t("internalLibrary.suggestedMatch", {
              reason: suggestedTarget.reason,
            })}
          </p>
        ) : null}
      </fieldset>

      {mode !== "new_work" && !isLibraryEmpty ? (
        <div className="flex flex-col gap-3 sm:flex-row sm:flex-wrap">
          <div className="flex min-w-0 flex-1 flex-col gap-1.5">
            <Label className="text-xs font-medium" htmlFor={targetWorkInputId}>
              {t("internalLibrary.existingWorkLabel")}
            </Label>
            <LibraryWorkChoice
              id={targetWorkInputId}
              onChange={onTargetWorkChange}
              organizationId={organizationId}
              value={targetWork}
            />
          </div>
          {mode === "append_parts" && targetView.type === "error" ? (
            <QueryViewFeedback
              message={t("common.unexpectedError")}
              view={targetView}
            />
          ) : null}
          {mode === "append_parts" && editions.length > 0 ? (
            <div className="flex min-w-0 flex-1 flex-col gap-1.5">
              <span className="text-xs font-medium">
                {t("internalLibrary.targetEditionLabel")}
              </span>
              <Select
                onValueChange={(nextEditionId) => {
                  if (typeof nextEditionId === "string") {
                    onTargetEditionChange(nextEditionId);
                  }
                }}
                value={targetEditionId}
              >
                <SelectTrigger
                  aria-label={t("internalLibrary.targetEditionLabel")}
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectPopup>
                  {libraryEditionNames({
                    editions,
                    notStated: t("internalLibrary.editionNotStated"),
                    formatDate: (date, options) =>
                      format.dateTime(date, options),
                  }).map(({ id, name }) => (
                    <SelectItem key={id} value={id}>
                      {name}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            </div>
          ) : null}
        </div>
      ) : null}
    </>
  );
};

type BuildManifestArgs = {
  mode: ImportMode;
  targetWorkId: string | null;
  targetEditionId: string | null;
  title: string;
  people: readonly ContributorRow[];
  editionLabel: string;
  publicationYear: string;
  lawAsOf: string | null;
  publisher: string;
  publicationPlace: string;
  isbn: string;
  primaryActEli: string;
  initialGroup: StagedImportPreview["plan"]["groups"][number] | null;
  parts: readonly StagedPartItem[];
};

const buildImportCommitManifest = ({
  mode,
  targetWorkId,
  targetEditionId,
  title,
  people,
  editionLabel,
  publicationYear,
  lawAsOf,
  publisher,
  publicationPlace,
  isbn,
  primaryActEli,
  initialGroup,
  parts,
}: BuildManifestArgs) => {
  const year = readPublicationYear(publicationYear);
  const trimmedTitle = title.trim();
  const trimmedEdition = editionLabel.trim();
  const trimmedPublisher = publisher.trim();
  const trimmedPlace = publicationPlace.trim();
  const trimmedIsbn = isbn.trim();
  const trimmedEli = primaryActEli.trim();

  return {
    mode,
    ...(mode === "new_edition" && targetWorkId
      ? { workId: toSafeId<"libraryWork">(targetWorkId) }
      : {}),
    ...(mode === "append_parts" && targetEditionId
      ? { editionId: toSafeId<"libraryEdition">(targetEditionId) }
      : {}),
    ...(trimmedTitle.length > 0 ? { title: trimmedTitle } : {}),
    contributors: contributorsOfRows(people),
    workKind: "commentary" as const,
    ...(trimmedEdition.length > 0 ? { editionLabel: trimmedEdition } : {}),
    publicationYear: year.type === "year" ? year.year : null,
    editorialCutoffDate: lawAsOf,
    publisher: trimmedPublisher.length > 0 ? trimmedPublisher : null,
    publicationPlace: trimmedPlace.length > 0 ? trimmedPlace : null,
    isbn: trimmedIsbn.length > 0 ? trimmedIsbn : null,
    language: initialGroup?.language ?? null,
    jurisdiction: initialGroup?.jurisdiction ?? null,
    primaryActEli: trimmedEli.length > 0 ? trimmedEli : null,
    parts: parts.map((part) => ({
      fileIndex: part.fileIndex,
      logicalPartId: part.logicalPartId,
      partLabel: part.partLabel.trim() || part.filename,
      volumeLabel: part.volumeLabel,
    })),
  };
};

type InitialStagingState = {
  initialGroup: StagedImportPreview["plan"]["groups"][number] | null;
  title: string;
  people: readonly ContributorRow[];
  editionLabel: string;
  publicationYear: string;
  lawAsOf: string | null;
  publisher: string;
  publicationPlace: string;
  isbn: string;
  primaryActEli: string;
  mode: ImportMode;
  targetWork: ChosenLibraryWork | null;
  /** Null until one is chosen: then it is the book's latest. */
  chosenEditionId: string | null;
  parts: StagedPartItem[];
};

type StagedDraft = Omit<InitialStagingState, "initialGroup">;

/** Equal for two drafts whose every field is equal. */
const draftKey = (draft: StagedDraft) =>
  JSON.stringify(
    Object.entries(draft).toSorted(([left], [right]) =>
      left < right ? -1 : 1,
    ),
  );

const buildInitialStagingState = (
  preview: StagedImportPreview | null,
): InitialStagingState => {
  const initialGroup = preview?.plan.groups.at(0) ?? null;
  if (!initialGroup) {
    return {
      initialGroup: null,
      title: "",
      people: rowsOf([]),
      editionLabel: "",
      publicationYear: "",
      lawAsOf: null,
      publisher: "",
      publicationPlace: "",
      isbn: "",
      primaryActEli: "",
      mode: "new_work",
      targetWork: null,
      chosenEditionId: null,
      parts: [],
    };
  }
  const target = initialGroup.suggestedTarget;

  return {
    initialGroup,
    title: initialGroup.suggestedTitle,
    // The file names people as whole strings; the person confirms any split.
    people: rowsOf(contributorsOfAuthorNames(initialGroup.authors)),
    editionLabel: initialGroup.editionLabel ?? "",
    publicationYear:
      initialGroup.publicationYear === null
        ? ""
        : String(initialGroup.publicationYear),
    lawAsOf: initialGroup.editorialCutoffDate,
    publisher: initialGroup.publisher ?? "",
    publicationPlace: "",
    isbn: initialGroup.isbn ?? "",
    primaryActEli: initialGroup.primaryActEli ?? "",
    mode: target.kind,
    // Nothing matched: the person says which book, so files never go into one
    // that was only first in the list.
    targetWork:
      target.kind === "new_work"
        ? null
        : { id: target.workId, title: target.workTitle },
    chosenEditionId: target.kind === "append_parts" ? target.editionId : null,
    parts: initialGroup.parts,
  };
};

const importTargetOf = ({
  mode,
  targetEditionId,
  lawAsOf,
}: Pick<InitialStagingState, "lawAsOf" | "mode"> & {
  targetEditionId: string | null;
}): LibraryImportTarget | null => {
  if (mode !== "append_parts") {
    return { type: "new_edition", editorialCutoffDate: lawAsOf };
  }
  return targetEditionId === null
    ? null
    : {
        type: "existing_edition",
        editionId: toSafeId<"libraryEdition">(targetEditionId),
      };
};

const isSameTarget = (
  left: LibraryImportTarget,
  right: LibraryImportTarget | null,
): boolean => JSON.stringify(left) === JSON.stringify(right);

type ImportLinksArgs = {
  organizationId: string;
  preview: StagedImportPreview | null;
  initialTarget: LibraryImportTarget | null;
  /** Null until the edition is chosen: the links stay as inspected. */
  target: LibraryImportTarget | null;
  parts: readonly StagedPartItem[];
};

/** The links of the files that stay in the import, checked for its edition. */
const useImportLinks = ({
  organizationId,
  preview,
  initialTarget,
  target,
  parts,
}: ImportLinksArgs) => {
  const inspected = optionalArray(preview?.statedLinks);
  const isInspected = target === null || isSameTarget(target, initialTarget);
  const query = useQuery(
    libraryImportLinksOptions({
      organizationId,
      files: inspected.flatMap(({ fileIndex }) => {
        const file = preview?.files[fileIndex];
        return file === undefined ? [] : [file];
      }),
      target: target ?? { type: "new_edition", editorialCutoffDate: null },
      enabled: !isInspected,
    }),
  );
  const remaining = new Set(parts.map(({ fileIndex }) => fileIndex));
  // Only the links are read again; which file is which stays as inspected.
  const files = inspected
    .map((file, index): StatedLinkFile => {
      if (isInspected) {
        return file;
      }
      return {
        ...file,
        report: query.isError
          ? reportAfterFailedCheck(file.report)
          : (query.data?.at(index)?.report ?? file.report),
      };
    })
    .filter(({ fileIndex }) => remaining.has(fileIndex));
  return {
    files,
    status:
      !isInspected && query.isPending
        ? ("checking" as const)
        : ("checked" as const),
  };
};

/** Whether the book or the edition the files go to is still to be chosen. */
const lacksDestination = (
  mode: ImportMode,
  targetWork: ChosenLibraryWork | null,
  targetEditionId: string | null,
): boolean =>
  (mode === "new_edition" && targetWork === null) ||
  (mode === "append_parts" && targetEditionId === null);

type CommitLibraryImportOptions = {
  /** The collection a new book joins; null for none. */
  collectionId: string | null;
  files: StagedImportPreview["files"];
  manifest: ReturnType<typeof buildImportCommitManifest>;
};

const commitLibraryImport = async ({
  collectionId,
  files,
  manifest,
}: CommitLibraryImportOptions) => {
  const filesPayload = files.length === 1 && files[0] ? files[0] : files;

  const committed = await invokeCapability(
    "library.imports.create",
    async (request) =>
      unwrapApiResponse(
        await api.library.imports.commit.post(
          {
            manifestJson: JSON.stringify(manifest),
            files: filesPayload,
          },
          request,
        ),
      ),
  );
  if (
    collectionId !== null &&
    "workId" in committed &&
    typeof committed.workId === "string"
  ) {
    const importedWorkId = committed.workId;
    await invokeCapability(
      "library.works.collections.update",
      async (request) =>
        unwrapApiResponse(
          await api.library
            .works({ workId: toSafeId<"libraryWork">(importedWorkId) })
            .collections.put(
              {
                collectionIds: [toSafeId<"libraryCollection">(collectionId)],
              },
              request,
            ),
        ),
    );
  }
  return committed;
};

export const LibraryImportStagingDialog = ({
  organizationId,
  preview,
  isLibraryEmpty,
  targetCollectionId = null,
  onClose,
  onCommitted,
}: LibraryImportStagingDialogProps) => {
  const t = useTranslations();
  const [initial] = useState(() => buildInitialStagingState(preview));
  const { initialGroup, ...openedDraft } = initial;

  const [title, setTitle] = useState(initial.title);
  const [people, setPeople] = useState(initial.people);
  const [editionLabel, setEditionLabel] = useState(initial.editionLabel);
  const [publicationYear, setPublicationYear] = useState(
    initial.publicationYear,
  );
  // A file seldom says it, so the person does or it stays unknown.
  const [lawAsOf, setLawAsOf] = useState(initial.lawAsOf);
  const [publisher, setPublisher] = useState(initial.publisher);
  const [publicationPlace, setPublicationPlace] = useState(
    initial.publicationPlace,
  );
  const [isbn, setIsbn] = useState(initial.isbn);
  const [primaryActEli, setPrimaryActEli] = useState(initial.primaryActEli);
  const [mode, setMode] = useState<ImportMode>(initial.mode);
  const { targetWork, chosenEditionId, targetEditionId, ...destination } =
    useImportDestination({ organizationId, opened: initial });
  const [parts, setParts] = useState(initial.parts);
  const afterPartsRef = useRef<HTMLDivElement>(null);

  const importLinks = useImportLinks({
    organizationId,
    preview,
    initialTarget: importTargetOf({
      ...initial,
      targetEditionId: initial.chosenEditionId,
    }),
    target: importTargetOf({ mode, targetEditionId, lawAsOf }),
    parts,
  });

  const commitMutation = useResourceMutation({
    resource: {
      type: "none",
      reason:
        "Commits an internal library import batch; caller invalidates organization-scoped libraryKeys in onImported.",
    },
    mutationFn: async () => {
      if (!preview || parts.length === 0) {
        return null;
      }
      const manifest = buildImportCommitManifest({
        mode,
        targetWorkId: targetWork?.id ?? null,
        targetEditionId,
        title,
        people,
        editionLabel,
        publicationYear,
        lawAsOf,
        publisher,
        publicationPlace,
        isbn,
        primaryActEli,
        initialGroup,
        parts,
      });

      return await commitLibraryImport({
        collectionId: mode === "new_work" ? targetCollectionId : null,
        files: preview.files,
        manifest,
      });
    },
    onSuccess: async (result) => {
      if (!result) {
        return;
      }
      await onCommitted();
      const parseStatus =
        "parseStatus" in result && typeof result.parseStatus === "string"
          ? result.parseStatus
          : null;
      const parseError =
        "parseError" in result && typeof result.parseError === "string"
          ? result.parseError
          : null;
      if (parseStatus === "failed") {
        notifyUserError(
          new Error(parseError ?? t("common.unexpectedError")),
          t("common.unexpectedError"),
        );
      } else if (result.statedLinks.type === "not_stored") {
        stellaToast.warning(t("internalLibrary.statedLinksNotStored"));
      } else if (parseStatus === "incomplete") {
        stellaToast.warning(title.trim() || t("internalLibrary.title"));
      } else {
        stellaToast.success(title.trim() || t("internalLibrary.title"));
      }
      onClose();
    },
    onError: (error) => {
      notifyUserError(error, t(importFailureMessage(error)));
    },
  });

  if (!preview || !initialGroup) {
    return null;
  }

  const dirty =
    draftKey(openedDraft) !==
    draftKey({
      title,
      people,
      editionLabel,
      publicationYear,
      lawAsOf,
      publisher,
      publicationPlace,
      isbn,
      primaryActEli,
      mode,
      targetWork,
      chosenEditionId,
      parts,
    });

  const movePart = (from: number, to: number) => {
    setParts((current) => {
      const moved = current.at(from);
      return moved === undefined
        ? current
        : current.toSpliced(from, 1).toSpliced(to, 0, moved);
    });
  };

  const removePart = (index: number) => {
    setParts((current) => current.filter((_, idx) => idx !== index));
  };

  const statuteChip = formatStatuteEliChip(primaryActEli);
  const firstPart = parts.at(0);
  const firstFile =
    firstPart === undefined ? undefined : preview.files[firstPart.fileIndex];
  const yearInvalid =
    mode !== "append_parts" &&
    readPublicationYear(publicationYear).type === "invalid";
  const hasUnreadableBook = importLinks.files.some(
    ({ report }) => report.type === "unreadable",
  );
  const isTargetMissing = lacksDestination(mode, targetWork, targetEditionId);
  const commitDisabledReason = () => {
    if (commitMutation.isPending) {
      return t("internalLibrary.importing");
    }
    if (hasUnreadableBook) {
      return t("internalLibrary.bookUnreadable");
    }
    if (isTargetMissing) {
      return t("internalLibrary.existingWorkLabel");
    }
    return yearInvalid
      ? t("internalLibrary.yearLabel")
      : t("internalLibrary.workTitleLabel");
  };

  return (
    <Dialog
      onOpenChange={(open) => {
        if (!open) {
          onClose();
        }
      }}
      open
    >
      <DialogPopup className="max-w-3xl">
        <DialogFormState dirty={dirty} submitting={commitMutation.isPending} />
        <DialogHeader>
          {/* The title's text size, so the icon is as high as its first line. */}
          <div className="flex items-start gap-2 text-xl leading-none">
            <SparklesIcon className="text-primary h-lh w-4 shrink-0" />
            <DialogTitle>
              {t("internalLibrary.importDialogTitle", { count: parts.length })}
            </DialogTitle>
          </div>
          <DialogDescription>
            {t("internalLibrary.importDialogDescription")}
          </DialogDescription>
        </DialogHeader>

        <DialogPanel>
          <div className="flex flex-col gap-5">
            <StagingSkippedFiles names={preview.skippedNames} />
            <StagingPartsSection
              followingRef={afterPartsRef}
              onMovePart={movePart}
              onRemovePart={removePart}
              onRenamePart={(idx, nextLabel) => {
                setParts((current) =>
                  current.map((item, i) =>
                    i === idx ? { ...item, partLabel: nextLabel } : item,
                  ),
                );
              }}
              parts={parts}
              warnings={initialGroup.warnings}
            />
            <div className="flex flex-col gap-5" ref={afterPartsRef}>
              {parts.some(({ filename }) => isMarkdownBook(filename)) ? null : (
                <ConvertSourceRow />
              )}
              <StatedLinksReport
                files={importLinks.files}
                status={importLinks.status}
              />
              <StagingDestinationSection
                isLibraryEmpty={isLibraryEmpty}
                mode={mode}
                onModeChange={setMode}
                onTargetEditionChange={destination.chooseEdition}
                onTargetWorkChange={destination.chooseWork}
                organizationId={organizationId}
                partsCount={parts.length}
                suggestedTarget={initialGroup.suggestedTarget}
                targetEditionId={targetEditionId}
                targetWork={targetWork}
              />

              {mode !== "append_parts" ? (
                <StagingMetadataFields
                  people={people}
                  publicationPlace={publicationPlace}
                  titlePage={
                    firstFile === undefined ? null : (
                      <TitlePageProposal
                        file={firstFile}
                        onUse={(proposal) => {
                          if (proposal.contributors.length > 0) {
                            setPeople(rowsOf(proposal.contributors));
                          }
                          if (proposal.publicationPlace !== null) {
                            setPublicationPlace(proposal.publicationPlace);
                          }
                        }}
                      />
                    )
                  }
                  editionLabel={editionLabel}
                  isbn={isbn}
                  lawAsOf={lawAsOf}
                  mode={mode}
                  onPeopleChange={setPeople}
                  onPlaceChange={setPublicationPlace}
                  onEditionLabelChange={setEditionLabel}
                  onIsbnChange={setIsbn}
                  onLawAsOfChange={setLawAsOf}
                  onPrimaryActEliChange={setPrimaryActEli}
                  onPublicationYearChange={setPublicationYear}
                  onPublisherChange={setPublisher}
                  onTitleChange={setTitle}
                  primaryActEli={primaryActEli}
                  publicationYear={publicationYear}
                  publisher={publisher}
                  statuteChip={statuteChip}
                  title={title}
                  titleSource={initialGroup.titleSource}
                />
              ) : null}
            </div>
          </div>
        </DialogPanel>

        <DialogFooter>
          <DialogClose render={<Button variant="outline" />}>
            {t("common.cancel")}
          </DialogClose>
          <Button
            disabled={
              commitMutation.isPending ||
              parts.length === 0 ||
              yearInvalid ||
              hasUnreadableBook ||
              isTargetMissing ||
              (mode === "new_work" && title.trim().length === 0)
            }
            disabledReason={commitDisabledReason()}
            onClick={() => commitMutation.mutate()}
          >
            {commitMutation.isPending
              ? t("internalLibrary.importing")
              : t("internalLibrary.importCommitAction", {
                  count: parts.length,
                })}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
};
