import { useId, useState } from "react";

import { useQuery } from "@tanstack/react-query";
import { useTranslations } from "use-intl";

import { parseIntegerToken } from "@stll/agent-input/numeric-token";
import {
  LIBRARY_PUBLICATION_YEAR_MAX,
  LIBRARY_PUBLICATION_YEAR_MIN,
} from "@stll/api-contract/library";
import { Badge } from "@stll/ui/badge";
import { Button } from "@stll/ui/button";
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "@stll/ui/dialog";
import {
  AlertTriangleIcon,
  ArrowDownIcon,
  ArrowUpIcon,
  FileTextIcon,
  LibraryIcon,
  SparklesIcon,
  XIcon,
} from "@stll/ui/icons";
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
import { authorsOfLines } from "@/features/library/book-authors";
import {
  filenameAddsToLabel,
  isMarkdownBook,
} from "@/features/library/book-files";
import { BookAuthorsField } from "@/features/library/components/book-authors-field";
import { ConvertSourceRow } from "@/features/library/components/convert-source-row";
import { StatedLinksReport } from "@/features/library/components/stated-links-report";
import {
  libraryEditionNames,
  type NamedEditionSummary,
} from "@/features/library/library-edition-name";
import {
  formatMetadataSourceLabel,
  formatStatuteEliChip,
} from "@/features/library/library-presentation";
import {
  libraryImportLinksOptions,
  type LibraryImportTarget,
} from "@/features/library/library-queries";
import {
  reportAfterFailedCheck,
  type StatedLinkFile,
} from "@/features/library/stated-link-file";
import { useFormatter } from "@/i18n/formatting-context";
import { api } from "@/lib/api";
import { optionalArray } from "@/lib/arrays";
import { invokeCapability } from "@/lib/capabilities/capability-request";
import { APIError, unwrapApiResponse } from "@/lib/errors/api";
import { notifyUserError } from "@/lib/errors/user-toast";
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
      titleSource: string;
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
        warnings: { kind: string; message: string }[];
      }[];
      warnings: { kind: string; message: string }[];
    }[];
  };
};

type ExistingWorkSummary = {
  id: string;
  title: string;
  editions: NamedEditionSummary[];
};

type LibraryImportStagingDialogProps = {
  organizationId: string;
  preview: StagedImportPreview | null;
  existingWorks: readonly ExistingWorkSummary[];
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

const PartWarnings = ({
  warnings,
}: {
  warnings: StagedPartItem["warnings"];
}) =>
  warnings.length > 0 ? (
    <div className="flex flex-wrap gap-1">
      {warnings.map(({ kind, message }) => (
        <Badge key={`${kind}:${message}`}>{message}</Badge>
      ))}
    </div>
  ) : null;

type StagedPartRowProps = {
  part: StagedPartItem;
  index: number;
  isLast: boolean;
  onMovePart: (index: number, delta: -1 | 1) => void;
  onRenamePart: (index: number, nextLabel: string) => void;
  onRemovePart: (index: number) => void;
};

/**
 * The icon, the name and the actions share the line of the field; the file
 * name and the warnings stand under the field. The columns of the actions are
 * fixed, so a row without one of the arrows keeps its place.
 */
const StagedPartRow = ({
  part,
  index,
  isLast,
  onMovePart,
  onRenamePart,
  onRemovePart,
}: StagedPartRowProps) => {
  const t = useTranslations();
  const showsFilename = filenameAddsToLabel(part);
  return (
    <li className="grid grid-cols-[auto_minmax(0,1fr)_repeat(3,auto)] items-center gap-x-0.5 px-3 py-2 text-xs">
      <FileTextIcon className="text-muted-foreground me-1.5 size-3.5" />
      <Input
        aria-label={t("internalLibrary.partTitlePlaceholder")}
        className="me-1.5"
        onChange={(event) => onRenamePart(index, event.target.value)}
        placeholder={t("internalLibrary.partTitlePlaceholder")}
        size="sm"
        value={part.partLabel}
      />
      <span className="size-8 sm:size-7">
        {index > 0 ? (
          <Button
            aria-label={t("common.moveUp")}
            onClick={() => onMovePart(index, -1)}
            size="icon-sm"
            variant="ghost"
          >
            <ArrowUpIcon />
          </Button>
        ) : null}
      </span>
      <span className="size-8 sm:size-7">
        {isLast ? null : (
          <Button
            aria-label={t("common.moveDown")}
            onClick={() => onMovePart(index, 1)}
            size="icon-sm"
            variant="ghost"
          >
            <ArrowDownIcon />
          </Button>
        )}
      </span>
      <Button
        aria-label={t("common.delete")}
        onClick={() => onRemovePart(index)}
        size="icon-sm"
        variant="ghost"
      >
        <XIcon />
      </Button>
      {showsFilename || part.warnings.length > 0 ? (
        <div className="col-[2/-1] mt-1 flex min-w-0 flex-col items-start gap-1 px-2.5">
          {showsFilename ? (
            <TruncatedText className="text-muted-foreground text-2xs">
              {part.filename}
            </TruncatedText>
          ) : null}
          <PartWarnings warnings={part.warnings} />
        </div>
      ) : null}
    </li>
  );
};

const StagingPartsSection = ({
  parts,
  warnings,
  onMovePart,
  onRenamePart,
  onRemovePart,
}: {
  parts: readonly StagedPartItem[];
  warnings: readonly { kind: string; message: string }[];
  onMovePart: (index: number, delta: -1 | 1) => void;
  onRenamePart: (index: number, nextLabel: string) => void;
  onRemovePart: (index: number) => void;
}) => {
  const t = useTranslations();
  const format = useFormatter();
  const onlyPart = parts.length === 1 ? parts.at(0) : undefined;

  return (
    <>
      {warnings.length > 0 ? (
        <div className="bg-muted/40 flex flex-col gap-1 rounded-md border px-3 py-2 text-xs">
          {warnings.slice(0, 4).map((warning) => (
            <div
              key={`${warning.kind}:${warning.message}`}
              className="flex items-center gap-1.5"
            >
              <AlertTriangleIcon className="text-muted-foreground size-3.5 shrink-0" />
              <span>{warning.message}</span>
            </div>
          ))}
        </div>
      ) : null}

      {onlyPart ? (
        <div className="flex min-w-0 flex-col gap-1.5 text-xs">
          <div className="text-muted-foreground flex min-w-0 items-center gap-2">
            <FileTextIcon className="size-3.5 shrink-0" />
            <TruncatedText>{onlyPart.filename}</TruncatedText>
          </div>
          <PartWarnings warnings={onlyPart.warnings} />
        </div>
      ) : (
        <div className="flex flex-col gap-2">
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium">
              {t("internalLibrary.partsHeading")} ({format.number(parts.length)}
              )
            </span>
            <span className="text-muted-foreground text-2xs">
              {t("internalLibrary.partsOrderHint")}
            </span>
          </div>
          <div className="rounded-md border">
            <ScrollArea className="max-h-56">
              <ul className="divide-y">
                {parts.map((part, index) => (
                  <StagedPartRow
                    index={index}
                    isLast={index === parts.length - 1}
                    key={`${part.logicalPartId}:${part.filename}`}
                    onMovePart={onMovePart}
                    onRemovePart={onRemovePart}
                    onRenamePart={onRenamePart}
                    part={part}
                  />
                ))}
              </ul>
            </ScrollArea>
          </div>
        </div>
      )}
    </>
  );
};

const StagingMetadataFields = ({
  mode,
  titleSource,
  title,
  authorLines,
  primaryActEli,
  statuteChip,
  editionLabel,
  publicationYear,
  lawAsOf,
  publisher,
  isbn,
  onTitleChange,
  onAuthorsChange,
  onPrimaryActEliChange,
  onEditionLabelChange,
  onPublicationYearChange,
  onLawAsOfChange,
  onPublisherChange,
  onIsbnChange,
}: {
  mode: ImportMode;
  titleSource: string;
  title: string;
  authorLines: readonly string[];
  primaryActEli: string;
  statuteChip: string | null;
  editionLabel: string;
  publicationYear: string;
  lawAsOf: string | null;
  publisher: string;
  isbn: string;
  onTitleChange: (val: string) => void;
  onAuthorsChange: (lines: readonly string[]) => void;
  onPrimaryActEliChange: (val: string) => void;
  onEditionLabelChange: (val: string) => void;
  onPublicationYearChange: (val: string) => void;
  onLawAsOfChange: (val: string | null) => void;
  onPublisherChange: (val: string) => void;
  onIsbnChange: (val: string) => void;
}) => {
  const t = useTranslations();
  const titleInputId = useId();
  const editionInputId = useId();
  const yearInputId = useId();
  const lawAsOfLabelId = useId();
  const publisherInputId = useId();
  const isbnInputId = useId();
  const eliInputId = useId();

  return (
    <div className="bg-muted/20 flex flex-col gap-3 rounded-md border p-3.5">
      <div className="flex items-center justify-between">
        <span className="flex items-center gap-1.5 text-xs font-medium">
          <LibraryIcon className="text-muted-foreground size-3.5" />
          {t("internalLibrary.bibliographicMetadata")}
        </span>
        <Badge>{formatMetadataSourceLabel(titleSource)}</Badge>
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
          <div className="flex flex-col gap-1">
            <BookAuthorsField
              lines={authorLines}
              onLinesChange={onAuthorsChange}
            />
          </div>
          <div className="flex flex-col gap-1">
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

const StagingDestinationSection = ({
  mode,
  partsCount,
  existingWorks,
  suggestedTarget,
  targetWorkId,
  targetEditionId,
  onModeChange,
  onTargetWorkChange,
  onTargetEditionChange,
}: {
  mode: ImportMode;
  partsCount: number;
  existingWorks: readonly ExistingWorkSummary[];
  suggestedTarget: StagedImportPreview["plan"]["groups"][number]["suggestedTarget"];
  targetWorkId: string;
  targetEditionId: string;
  onModeChange: (mode: ImportMode) => void;
  onTargetWorkChange: (workId: string) => void;
  onTargetEditionChange: (editionId: string) => void;
}) => {
  const t = useTranslations();
  const format = useFormatter();
  const selectedWorkForAppend = existingWorks.find(
    (w) => w.id === targetWorkId,
  );

  return (
    <>
      <div className="flex flex-col gap-2">
        <span className="text-xs font-medium">
          {t("internalLibrary.destinationLabel")}
        </span>
        <div className="grid grid-cols-3 gap-2">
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
            const isDisabled =
              option.id !== "new_work" && existingWorks.length === 0;
            return (
              <Button
                key={option.id}
                className="h-auto w-full flex-col items-start text-start"
                disabled={isDisabled}
                disabledReason={
                  isDisabled ? t("internalLibrary.empty") : undefined
                }
                layout="wrap"
                onClick={() => onModeChange(option.id)}
                variant={mode === option.id ? "secondary" : "outline"}
              >
                <span className="text-foreground text-xs font-medium">
                  {option.title}
                </span>
                <span className="text-muted-foreground text-2xs font-normal">
                  {option.hint}
                </span>
              </Button>
            );
          })}
        </div>
        {suggestedTarget.kind !== "new_work" ? (
          <p className="text-muted-foreground text-xs">
            {t("internalLibrary.suggestedMatch", {
              reason: suggestedTarget.reason,
            })}
          </p>
        ) : null}
      </div>

      {mode !== "new_work" && existingWorks.length > 0 ? (
        <div className="grid grid-cols-2 gap-3">
          <div className="flex flex-col gap-1.5">
            <span className="text-xs font-medium">
              {t("internalLibrary.existingWorkLabel")}
            </span>
            <Select
              onValueChange={(nextWorkId) => {
                if (typeof nextWorkId === "string") {
                  onTargetWorkChange(nextWorkId);
                }
              }}
              value={targetWorkId}
            >
              <SelectTrigger>
                <SelectValue />
              </SelectTrigger>
              <SelectPopup>
                {existingWorks.map((work) => (
                  <SelectItem key={work.id} value={work.id}>
                    {work.title}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          </div>
          {mode === "append_parts" && selectedWorkForAppend ? (
            <div className="flex flex-col gap-1.5">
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
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectPopup>
                  {libraryEditionNames({
                    editions: selectedWorkForAppend.editions,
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

type EnteredYear =
  { type: "unknown" } | { type: "year"; year: number } | { type: "invalid" };

const readPublicationYear = (entered: string): EnteredYear => {
  const text = entered.trim();
  if (text === "") {
    return { type: "unknown" };
  }
  const year = /^\d{4}$/u.test(text)
    ? parseIntegerToken(text, {
        sign: "unsigned",
        min: LIBRARY_PUBLICATION_YEAR_MIN,
        max: LIBRARY_PUBLICATION_YEAR_MAX,
      }).unwrapOr(null)
    : null;
  return year === null ? { type: "invalid" } : { type: "year", year };
};

type BuildManifestArgs = {
  mode: ImportMode;
  targetWorkId: string;
  targetEditionId: string;
  title: string;
  authorLines: readonly string[];
  editionLabel: string;
  publicationYear: string;
  lawAsOf: string | null;
  publisher: string;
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
  authorLines,
  editionLabel,
  publicationYear,
  lawAsOf,
  publisher,
  isbn,
  primaryActEli,
  initialGroup,
  parts,
}: BuildManifestArgs) => {
  const year = readPublicationYear(publicationYear);
  const trimmedTitle = title.trim();
  const trimmedEdition = editionLabel.trim();
  const trimmedPublisher = publisher.trim();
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
    authors: authorsOfLines(authorLines),
    workKind: "commentary" as const,
    ...(trimmedEdition.length > 0 ? { editionLabel: trimmedEdition } : {}),
    publicationYear: year.type === "year" ? year.year : null,
    editorialCutoffDate: lawAsOf,
    publisher: trimmedPublisher.length > 0 ? trimmedPublisher : null,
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
  authorLines: readonly string[];
  editionLabel: string;
  publicationYear: string;
  lawAsOf: string | null;
  publisher: string;
  isbn: string;
  primaryActEli: string;
  mode: ImportMode;
  targetWorkId: string;
  targetEditionId: string;
  parts: StagedPartItem[];
};

const buildInitialStagingState = (
  preview: StagedImportPreview | null,
  existingWorks: readonly ExistingWorkSummary[],
): InitialStagingState => {
  const initialGroup = preview?.plan.groups.at(0) ?? null;
  const fallbackWork = existingWorks.at(0);
  if (!initialGroup) {
    return {
      initialGroup: null,
      title: "",
      authorLines: [],
      editionLabel: "",
      publicationYear: "",
      lawAsOf: null,
      publisher: "",
      isbn: "",
      primaryActEli: "",
      mode: "new_work",
      targetWorkId: fallbackWork?.id ?? "",
      targetEditionId: fallbackWork?.editions.at(0)?.id ?? "",
      parts: [],
    };
  }
  const target = initialGroup.suggestedTarget;
  const defaultWorkId =
    target.kind === "new_edition" || target.kind === "append_parts"
      ? target.workId
      : (fallbackWork?.id ?? "");
  const defaultEditionId =
    target.kind === "append_parts"
      ? target.editionId
      : (fallbackWork?.editions.at(0)?.id ?? "");

  return {
    initialGroup,
    title: initialGroup.suggestedTitle,
    authorLines: initialGroup.authors,
    editionLabel: initialGroup.editionLabel ?? "",
    publicationYear:
      initialGroup.publicationYear === null
        ? ""
        : String(initialGroup.publicationYear),
    lawAsOf: initialGroup.editorialCutoffDate,
    publisher: initialGroup.publisher ?? "",
    isbn: initialGroup.isbn ?? "",
    primaryActEli: initialGroup.primaryActEli ?? "",
    mode: target.kind,
    targetWorkId: defaultWorkId,
    targetEditionId: defaultEditionId,
    parts: initialGroup.parts,
  };
};

const importTargetOf = ({
  mode,
  targetEditionId,
  lawAsOf,
}: Pick<
  InitialStagingState,
  "lawAsOf" | "mode" | "targetEditionId"
>): LibraryImportTarget =>
  mode === "append_parts"
    ? { type: "existing_edition", editionId: targetEditionId }
    : { type: "new_edition", editorialCutoffDate: lawAsOf };

const isSameTarget = (
  left: LibraryImportTarget,
  right: LibraryImportTarget,
): boolean => JSON.stringify(left) === JSON.stringify(right);

type ImportLinksArgs = {
  organizationId: string;
  preview: StagedImportPreview | null;
  initialTarget: LibraryImportTarget;
  target: LibraryImportTarget;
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
  const isInspected = isSameTarget(target, initialTarget);
  const query = useQuery(
    libraryImportLinksOptions({
      organizationId,
      files: inspected.flatMap(({ fileIndex }) => {
        const file = preview?.files[fileIndex];
        return file === undefined ? [] : [file];
      }),
      target,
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

export const LibraryImportStagingDialog = ({
  organizationId,
  preview,
  existingWorks,
  targetCollectionId = null,
  onClose,
  onCommitted,
}: LibraryImportStagingDialogProps) => {
  const t = useTranslations();
  const initial = buildInitialStagingState(preview, existingWorks);
  const { initialGroup } = initial;

  const [title, setTitle] = useState(initial.title);
  const [authorLines, setAuthorLines] = useState(initial.authorLines);
  const [editionLabel, setEditionLabel] = useState(initial.editionLabel);
  const [publicationYear, setPublicationYear] = useState(
    initial.publicationYear,
  );
  // A file seldom says it, so the person does or it stays unknown.
  const [lawAsOf, setLawAsOf] = useState(initial.lawAsOf);
  const [publisher, setPublisher] = useState(initial.publisher);
  const [isbn, setIsbn] = useState(initial.isbn);
  const [primaryActEli, setPrimaryActEli] = useState(initial.primaryActEli);
  const [mode, setMode] = useState<ImportMode>(initial.mode);
  const [targetWorkId, setTargetWorkId] = useState(initial.targetWorkId);
  const [targetEditionId, setTargetEditionId] = useState(
    initial.targetEditionId,
  );
  const [parts, setParts] = useState(initial.parts);

  const importLinks = useImportLinks({
    organizationId,
    preview,
    initialTarget: importTargetOf(initial),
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
        targetWorkId,
        targetEditionId,
        title,
        authorLines,
        editionLabel,
        publicationYear,
        lawAsOf,
        publisher,
        isbn,
        primaryActEli,
        initialGroup,
        parts,
      });

      const filesPayload =
        preview.files.length === 1 && preview.files[0]
          ? preview.files[0]
          : preview.files;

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
        targetCollectionId !== null &&
        mode === "new_work" &&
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
                    collectionIds: [
                      toSafeId<"libraryCollection">(targetCollectionId),
                    ],
                  },
                  request,
                ),
            ),
        );
      }
      return committed;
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
      notifyUserError(
        error,
        APIError.is(error) && error.code === "upstream_unavailable"
          ? t("internalLibrary.importNothingSaved")
          : t("common.unexpectedError"),
      );
    },
  });

  if (!preview || !initialGroup) {
    return null;
  }

  const movePart = (index: number, delta: -1 | 1) => {
    const target = index + delta;
    if (target < 0 || target >= parts.length) {
      return;
    }
    setParts((current) => {
      const next = [...current];
      const item = next[index];
      const other = next[target];
      if (!item || !other) {
        return current;
      }
      next[index] = other;
      next[target] = item;
      return next;
    });
  };

  const removePart = (index: number) => {
    setParts((current) => current.filter((_, idx) => idx !== index));
  };

  const statuteChip = formatStatuteEliChip(primaryActEli);
  const yearInvalid =
    mode !== "append_parts" &&
    readPublicationYear(publicationYear).type === "invalid";
  const hasUnreadableBook = importLinks.files.some(
    ({ report }) => report.type === "unreadable",
  );
  const commitDisabledReason = () => {
    if (commitMutation.isPending) {
      return t("internalLibrary.importing");
    }
    if (hasUnreadableBook) {
      return t("internalLibrary.bookUnreadable");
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
        <DialogHeader>
          <div className="flex items-center gap-2">
            <SparklesIcon className="text-primary size-4" />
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
            {parts.some(({ filename }) => isMarkdownBook(filename)) ? null : (
              <ConvertSourceRow />
            )}
            <StatedLinksReport
              files={importLinks.files}
              status={importLinks.status}
            />
            <StagingDestinationSection
              existingWorks={existingWorks}
              mode={mode}
              onModeChange={setMode}
              onTargetEditionChange={setTargetEditionId}
              onTargetWorkChange={(nextWorkId) => {
                setTargetWorkId(nextWorkId);
                const matched = existingWorks.find((w) => w.id === nextWorkId);
                setTargetEditionId(matched?.editions.at(0)?.id ?? "");
              }}
              partsCount={parts.length}
              suggestedTarget={initialGroup.suggestedTarget}
              targetEditionId={targetEditionId}
              targetWorkId={targetWorkId}
            />

            {mode !== "append_parts" ? (
              <StagingMetadataFields
                authorLines={authorLines}
                editionLabel={editionLabel}
                isbn={isbn}
                lawAsOf={lawAsOf}
                mode={mode}
                onAuthorsChange={setAuthorLines}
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
