import { useId, useState } from "react";

import {
  useInfiniteQuery,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import type {
  InfiniteData,
  UseInfiniteQueryResult,
} from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import { panic } from "better-result";
import { useTranslations } from "use-intl";

import { isolatedText } from "@stll/api-contract/display-name";
import {
  LIBRARY_EDITION_LABEL_MAX_LENGTH,
  LIBRARY_JURISDICTION_MAX_LENGTH,
  LIBRARY_UNFILED,
  LIBRARY_WORK_SEARCH_MAX_LENGTH,
  LIBRARY_WORK_TITLE_MAX_LENGTH,
} from "@stll/api-contract/library";
import type {
  LibraryWorkShelf,
  LibraryWorkSort,
} from "@stll/api-contract/library";
import type { LibraryContributor } from "@stll/api-contract/library-contributors";
import { compareByLocale } from "@stll/collation";
import { Button } from "@stll/ui/button";
import { TabsFace } from "@stll/ui/control-face";
import { DecisionBar } from "@stll/ui/decision-bar";
import { DestructiveConfirmDialog } from "@stll/ui/destructive-confirm-dialog";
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
import { useDebouncedCallback } from "@stll/ui/effects";
import { FileInput } from "@stll/ui/file-input";
import { openFilePicker } from "@stll/ui/file-picker";
import { Form } from "@stll/ui/form";
import {
  BookTextIcon,
  CheckIcon,
  LibraryIcon,
  MoreHorizontalIcon,
  PlusIcon,
  RefreshCwIcon,
  Trash2Icon,
  UploadIcon,
  XIcon,
} from "@stll/ui/icons";
import { Input } from "@stll/ui/input";
import { Label } from "@stll/ui/label";
import {
  Menu,
  MenuGroup,
  MenuGroupLabel,
  MenuItem,
  MenuLinkItem,
  MenuPopup,
  MenuTrigger,
} from "@stll/ui/menu";
import { ScrollArea } from "@stll/ui/scroll-area";
import { SearchField } from "@stll/ui/search-field";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "@stll/ui/select";
import { StatusMark } from "@stll/ui/status-mark";
import { Tabs, TabsList, TabsTab } from "@stll/ui/tabs";
import { stellaToast } from "@stll/ui/toast";
import { TruncatedText } from "@stll/ui/truncated-text";
import { useIsMobile } from "@stll/ui/use-mobile";
import { cn } from "@stll/ui/utils";

import { BlockingForm } from "@/components/blocking-form";
import {
  COLLECTION_SEARCH_FIELD_CLASS,
  CollectionCreateContent,
  CollectionMenuTriggerContent,
  CollectionSortChipContent,
  CollectionSortDirectionIcon,
  CollectionToolbarRow,
} from "@/components/collection-toolbar.pending";
import { isPageEscape } from "@/components/page-escape";
import {
  LoadingAnnouncement,
  QueryViewFeedback,
} from "@/components/query-view-feedback";
import {
  LIBRARY_KIND_PRESENTATION,
  LIBRARY_TOOLBAR_SLOT,
  LibraryTabLabel,
} from "@/features/knowledge/views/intelligence-library.pending";
import {
  ACCEPTED_BOOK_TYPES,
  splitBookFiles,
} from "@/features/library/book-files";
import { ContributorsField } from "@/features/library/components/contributors-field";
import { ConvertSourceRow } from "@/features/library/components/convert-source-row";
import { EditBookDialog } from "@/features/library/components/edit-book-dialog";
import type { EditedBook } from "@/features/library/components/edit-book-dialog";
import {
  LIBRARY_WORK_DRAG_MIME_TYPE,
  type LibraryCollectionItem,
  type LibraryCollectionScope,
  LibraryCollectionsRail,
} from "@/features/library/components/library-collections-rail";
import { LibraryFilterBarFrame } from "@/features/library/components/library-frame.pending";
import {
  LibraryImportStagingDialog,
  type StagedImportPreview,
} from "@/features/library/components/library-import-staging-dialog";
import {
  type LibraryInspectorWork,
  LibraryWorkInspector,
} from "@/features/library/components/library-work-inspector";
import {
  contributorsOfRows,
  rowsOf,
} from "@/features/library/contributors.logic";
import {
  importFailureMessage,
  libraryParseFailureKey,
} from "@/features/library/import-failure";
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
import {
  libraryCollectionsOptions,
  libraryCountsOptions,
  libraryKeys,
  libraryWorksOptions,
  type LibraryWorksRequest,
  statedLinkFiles,
} from "@/features/library/library-queries";
import {
  type EditionUploadInput,
  useEditionUpload,
} from "@/features/library/use-edition-upload";
import type { WebRoutes } from "@/generated/api-routes.gen";
import { useExternalFileDrop } from "@/hooks/use-external-file-drop";
import { usePermissions } from "@/hooks/use-permissions";
import { useFormatter, useFormattingLocale } from "@/i18n/formatting-context";
import type { TranslationKey } from "@/i18n/types";
import { api } from "@/lib/api";
import { optionalArray } from "@/lib/arrays";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { invokeCapability } from "@/lib/capabilities/capability-request";
import { detached } from "@/lib/detached";
import { unwrapApiResponse } from "@/lib/errors/api";
import { describeUserError, notifyUserError } from "@/lib/errors/user-toast";
import {
  LIBRARY_KINDS,
  type LibraryKind,
} from "@/lib/knowledge/intelligence-library.logic";
import {
  type LibraryBatch,
  libraryClausesOptions,
  libraryPlaybooksOptions,
  librarySkillsOptions,
  libraryStyleSetsOptions,
  libraryTemplatesOptions,
} from "@/lib/knowledge/library-queries";
import { queryView } from "@/lib/query-view.logic";
import { toSafeId } from "@/lib/safe-id";
import { useQueryViewError } from "@/lib/use-query-view";
import { useResourceMutation } from "@/lib/workspace-realtime";
import { KnowledgeMemberOnly } from "@/routes/knowledge/-knowledge-member-only";
import {
  LibraryBooksPending,
  LibraryPending,
} from "@/routes/knowledge/-member/library.pending";

type LibraryTab = "all" | LibraryWorkShelf;
type LibraryCounts =
  WebRoutes["v1"]["library"]["counts"]["get"]["response"][200];

const SEARCH_DELAY_MS = 200;

const CreateWorkDialog = ({
  open,
  activeCollectionId,
  onOpenChange,
  onCreated,
}: {
  open: boolean;
  activeCollectionId: string | null;
  onOpenChange: (open: boolean) => void;
  onCreated: () => Promise<void>;
}) => {
  const t = useTranslations();
  const [title, setTitle] = useState("");
  const [people, setPeople] = useState(() => rowsOf([]));
  const [jurisdiction, setJurisdiction] = useState("CZE");
  const [primaryActEli, setPrimaryActEli] = useState("");

  const createWorkMutation = useResourceMutation({
    resource: {
      type: "none",
      reason:
        "Creates an internal library work and invalidates organization-scoped libraryKeys in onSuccess.",
    },
    mutationFn: async ({
      trimmedTitle,
      contributors,
      trimmedJurisdiction,
      trimmedEli,
    }: {
      trimmedTitle: string;
      contributors: LibraryContributor[];
      trimmedJurisdiction: string;
      trimmedEli: string;
    }) => {
      const created = await invokeCapability(
        "library.create",
        async (request) =>
          unwrapApiResponse(
            await api.library.works.put(
              {
                title: trimmedTitle,
                contributors,
                workKind: "commentary",
                ...(trimmedJurisdiction.length > 0
                  ? { jurisdiction: trimmedJurisdiction }
                  : {}),
                ...(trimmedEli.length > 0 ? { primaryActEli: trimmedEli } : {}),
              },
              request,
            ),
          ),
      );
      if (activeCollectionId !== null) {
        await invokeCapability(
          "library.works.collections.update",
          async (request) =>
            unwrapApiResponse(
              await api.library
                .works({ workId: toSafeId<"libraryWork">(created.id) })
                .collections.put(
                  {
                    collectionIds: [
                      toSafeId<"libraryCollection">(activeCollectionId),
                    ],
                  },
                  request,
                ),
            ),
        );
      }
      return trimmedTitle;
    },
    onSuccess: async (createdTitle) => {
      onOpenChange(false);
      setTitle("");
      setPeople(rowsOf([]));
      setPrimaryActEli("");
      await onCreated();
      stellaToast.success(createdTitle);
    },
    onError: (error) => {
      notifyUserError(error, t("common.unexpectedError"));
    },
  });

  const titleInputId = useId();
  const jurisdictionInputId = useId();
  const eliInputId = useId();

  const contributors = contributorsOfRows(people);
  const dirty =
    title.trim().length > 0 ||
    contributors.length > 0 ||
    primaryActEli.trim().length > 0;

  const submit = async () => {
    const trimmedTitle = title.trim();
    if (trimmedTitle.length === 0 || createWorkMutation.isPending) {
      return;
    }
    await createWorkMutation.mutateAsync({
      trimmedTitle,
      contributors,
      trimmedJurisdiction: jurisdiction.trim(),
      trimmedEli: primaryActEli.trim(),
    });
  };

  return (
    <Dialog onOpenChange={onOpenChange} open={open}>
      <DialogPopup>
        <DialogHeader>
          <DialogTitle>{t("internalLibrary.newWork")}</DialogTitle>
          <DialogDescription>
            {t("internalLibrary.createWorkManuallyHint")}
          </DialogDescription>
        </DialogHeader>
        <BlockingForm
          density="compact"
          layout="stack"
          dirty={dirty}
          onSubmit={submit}
        >
          <DialogPanel>
            <div className="flex flex-col gap-4">
              <div className="flex flex-col gap-1.5">
                <Label htmlFor={titleInputId}>
                  {t("internalLibrary.workTitleLabel")}
                </Label>
                <Input
                  id={titleInputId}
                  maxLength={LIBRARY_WORK_TITLE_MAX_LENGTH}
                  onChange={(event) => setTitle(event.target.value)}
                  placeholder={t("internalLibrary.workTitlePlaceholder")}
                  required
                  value={title}
                />
              </div>
              <ContributorsField
                onPeopleChange={(next) => setPeople([...next])}
                people={people}
              />
              <div className="grid grid-cols-2 gap-3">
                <div className="flex flex-col gap-1.5">
                  <Label htmlFor={jurisdictionInputId}>
                    {t("internalLibrary.jurisdictionLabel")}
                  </Label>
                  <Input
                    id={jurisdictionInputId}
                    maxLength={LIBRARY_JURISDICTION_MAX_LENGTH}
                    onChange={(event) => setJurisdiction(event.target.value)}
                    placeholder="CZE"
                    value={jurisdiction}
                  />
                </div>
                <div className="flex flex-col gap-1.5">
                  <Label htmlFor={eliInputId}>
                    {t("internalLibrary.primaryActEliLabel")}
                  </Label>
                  <Input
                    id={eliInputId}
                    onChange={(event) => setPrimaryActEli(event.target.value)}
                    placeholder="eli/cz/sb/2012/89"
                    value={primaryActEli}
                  />
                </div>
              </div>
            </div>
          </DialogPanel>
          <DialogFooter>
            <DecisionBar
              footer
              cancel={
                <DialogClose render={<Button variant="outline" />}>
                  {t("common.cancel")}
                </DialogClose>
              }
              main={
                <Button
                  disabled={
                    createWorkMutation.isPending || title.trim().length === 0
                  }
                  disabledReason={t("internalLibrary.workTitleLabel")}
                  type="submit"
                >
                  {t("common.save")}
                </Button>
              }
            />
          </DialogFooter>
        </BlockingForm>
      </DialogPopup>
    </Dialog>
  );
};

const UploadEditionDialog = ({
  upload,
  onUploaded,
}: {
  upload: ReturnType<typeof useEditionUpload>;
  onUploaded: () => Promise<void>;
}) => {
  const t = useTranslations();
  const { work, editionLabel = "", sourceFile = null } = upload.draft ?? {};
  const editionLabelInputId = useId();
  const fileLabelId = useId();

  const dirty = editionLabel.trim().length > 0 || sourceFile !== null;

  const uploadEditionMutation = useResourceMutation({
    resource: {
      type: "none",
      reason:
        "Uploads a library edition source file and invalidates organization-scoped libraryKeys in onSuccess.",
    },
    mutationFn: async ({ workId, trimmedLabel, file }: EditionUploadInput) => {
      await invokeCapability("library.editions.create", async (request) =>
        unwrapApiResponse(
          await api.library
            .works({ workId: toSafeId<"libraryWork">(workId) })
            .editions.post(
              {
                editionLabel: trimmedLabel,
                source: file,
              },
              request,
            ),
        ),
      );
      return trimmedLabel;
    },
    onSuccess: async (uploadedLabel) => {
      await onUploaded();
      stellaToast.success(uploadedLabel);
    },
    onError: (error) => {
      notifyUserError(error, t(importFailureMessage(error)));
    },
  });

  return (
    <Dialog
      onOpenChange={(open) => {
        if (!open) {
          upload.close();
        }
      }}
      open={upload.draft !== null}
    >
      <DialogPopup>
        <DialogHeader>
          <DialogTitle>{t("internalLibrary.uploadEdition")}</DialogTitle>
          <DialogDescription>{work?.title ?? ""}</DialogDescription>
        </DialogHeader>
        <Form
          density="compact"
          layout="stack"
          onSubmit={(event) => {
            event.preventDefault();
            detached(
              upload.submit(uploadEditionMutation.mutate),
              "library.upload-edition",
            );
          }}
        >
          <DialogFormState dirty={dirty} />
          <DialogPanel>
            <div className="flex flex-col gap-4">
              <div className="flex flex-col gap-1.5">
                <Label htmlFor={editionLabelInputId}>
                  {t("internalLibrary.editionLabel")}
                </Label>
                <Input
                  id={editionLabelInputId}
                  maxLength={LIBRARY_EDITION_LABEL_MAX_LENGTH}
                  onChange={(event) =>
                    upload.edit({ editionLabel: event.target.value })
                  }
                  placeholder={t("internalLibrary.editionLabelPlaceholder")}
                  required
                  value={editionLabel}
                />
              </div>
              <div className="flex flex-col gap-1.5">
                <Label id={fileLabelId}>
                  {t("internalLibrary.sourceFileLabel")}
                </Label>
                <FileInput
                  accept={ACCEPTED_BOOK_TYPES}
                  aria-labelledby={fileLabelId}
                  chooseLabel={t("common.chooseFile")}
                  emptyLabel={t("common.noFileChosen")}
                  file={sourceFile}
                  onFileChange={(file) => upload.edit({ sourceFile: file })}
                />
              </div>
              <ConvertSourceRow />
            </div>
          </DialogPanel>
          <DialogFooter>
            <DecisionBar
              footer
              cancel={
                <DialogClose render={<Button variant="outline" />}>
                  {t("common.cancel")}
                </DialogClose>
              }
              main={
                <Button
                  disabled={
                    upload.pending ||
                    editionLabel.trim().length === 0 ||
                    sourceFile === null
                  }
                  disabledReason={t("internalLibrary.supportedFormatsHint")}
                  type="submit"
                >
                  {t("internalLibrary.uploadEdition")}
                </Button>
              }
            />
          </DialogFooter>
        </Form>
      </DialogPopup>
    </Dialog>
  );
};

const EditionLabel = ({ label }: { label: string | null }) =>
  label === null ? null : (
    <>
      <span aria-hidden="true">·</span>
      <TruncatedText className="max-w-52">{label}</TruncatedText>
    </>
  );

type LibraryWorkMenuProps = {
  work: LibraryInspectorWork;
  primaryEdition: LibraryInspectorWork["editions"][number] | null;
  /** Only a reading started here: the server refuses one beside another. */
  isBeingRead: boolean;
  collections: readonly LibraryCollectionItem[];
  activeCollection: LibraryCollectionItem | null;
  canCreate: boolean;
  canDelete: boolean;
  onSelectInspect: () => void;
  onReadAgain: (editionId: string) => void;
  onUploadEdition: () => void;
  onToggleCollection: (collectionId: string) => void;
  onDeleteWork: () => void;
};

const LibraryWorkMenu = ({
  work,
  primaryEdition,
  isBeingRead,
  collections,
  activeCollection,
  canCreate,
  canDelete,
  onSelectInspect,
  onReadAgain,
  onUploadEdition,
  onToggleCollection,
  onDeleteWork,
}: LibraryWorkMenuProps) => {
  const t = useTranslations();
  return (
    <Menu>
      <MenuTrigger
        render={
          <Button
            aria-label={t("common.actions")}
            size="icon-xs"
            variant="ghost"
          />
        }
      >
        <MoreHorizontalIcon className="size-3.5" />
      </MenuTrigger>
      <MenuPopup align="end">
        {primaryEdition !== null && primaryEdition.activeRevisionId !== null ? (
          <MenuItem
            render={
              <Link
                params={{ editionId: primaryEdition.id, workId: work.id }}
                to="/knowledge/library/$workId/$editionId"
              />
            }
          >
            <LibraryIcon className="size-3.5" />
            {t("internalLibrary.openReader")}
          </MenuItem>
        ) : null}
        <MenuItem onClick={onSelectInspect}>
          <BookTextIcon className="size-3.5" />
          {t("internalLibrary.bookDetails")}
        </MenuItem>
        {canCreate ? (
          <MenuItem onClick={onUploadEdition}>
            <UploadIcon className="size-3.5" />
            {t("internalLibrary.uploadNewEdition")}
          </MenuItem>
        ) : null}
        {canCreate && primaryEdition !== null ? (
          <MenuItem
            disabled={isBeingRead}
            onClick={() => onReadAgain(primaryEdition.id)}
          >
            <RefreshCwIcon className="size-3.5" />
            {t("internalLibrary.readAgain")}
          </MenuItem>
        ) : null}
        {canCreate && collections.length > 0 ? (
          <MenuGroup>
            <MenuGroupLabel>
              {t("internalLibrary.collectionsHeading")}
            </MenuGroupLabel>
            {collections.slice(0, 12).map((col) => {
              const assigned = work.collectionIds.includes(col.id);
              return (
                <MenuItem
                  key={col.id}
                  onClick={() => onToggleCollection(col.id)}
                >
                  {assigned ? (
                    <CheckIcon className="size-3.5" />
                  ) : (
                    <LibraryCollectionFolderIcon color={col.color} />
                  )}
                  {col.name}
                </MenuItem>
              );
            })}
          </MenuGroup>
        ) : null}
        {canCreate &&
        activeCollection !== null &&
        work.collectionIds.includes(activeCollection.id) ? (
          <MenuItem onClick={() => onToggleCollection(activeCollection.id)}>
            <XIcon className="size-3.5" />
            {t("internalLibrary.removeFromCollection", {
              collection: activeCollection.name,
            })}
          </MenuItem>
        ) : null}
        {canDelete ? (
          <MenuItem onClick={onDeleteWork} variant="destructive">
            <Trash2Icon className="size-3.5" />
            {t("common.delete")}
          </MenuItem>
        ) : null}
      </MenuPopup>
    </Menu>
  );
};

const LibraryWorkRow = ({
  work,
  collections,
  collectionById,
  activeCollection,
  isSelected,
  showJurisdiction,
  canCreate,
  canDelete,
  onSelectInspect,
  onOpenReader,
  onKeyDown,
  readingEditionIds,
  onReadAgain,
  onUploadEdition,
  onToggleCollection,
  onDeleteWork,
}: {
  work: LibraryInspectorWork;
  collections: readonly LibraryCollectionItem[];
  collectionById: ReadonlyMap<string, LibraryCollectionItem>;
  activeCollection: LibraryCollectionItem | null;
  isSelected: boolean;
  showJurisdiction: boolean;
  canCreate: boolean;
  canDelete: boolean;
  onSelectInspect: () => void;
  onOpenReader: () => void;
  onKeyDown: (event: React.KeyboardEvent<HTMLButtonElement>) => void;
  /** Editions whose files are being read again from here. */
  readingEditionIds: ReadonlySet<string>;
  onReadAgain: (editionId: string) => void;
  onUploadEdition: () => void;
  onToggleCollection: (collectionId: string) => void;
  onDeleteWork: () => void;
}) => {
  const t = useTranslations();
  const format = useFormatter();
  const primaryEdition =
    work.editions.find((e) => e.activeRevisionId !== null) ??
    work.editions.at(0) ??
    null;
  const status =
    primaryEdition === null
      ? null
      : presentLibraryEditionStatus({
          activeRevisionId: primaryEdition.activeRevisionId,
          reading: readingEditionIds.has(primaryEdition.id)
            ? { status: "processing" }
            : primaryEdition.reading,
        });
  const statuteChip = formatStatuteEliChip(work.primaryActEli);
  const canOpenReader =
    primaryEdition !== null && primaryEdition.activeRevisionId !== null;
  const fileFormat = primaryEdition?.sourceFilename.includes(".")
    ? primaryEdition.sourceFilename.split(".").at(-1)
    : null;

  const publicationYear = primaryEdition?.publicationYear ?? null;
  const assignedCollections = work.collectionIds
    .map((id) => collectionById.get(id))
    .filter((entry): entry is LibraryCollectionItem => entry !== undefined);
  const visibleCollections = assignedCollections.slice(0, 2);
  const extraCollectionCount =
    assignedCollections.length - visibleCollections.length;

  return (
    <li
      className={cn(
        "group flex items-center gap-2 px-4 py-3",
        isSelected ? "bg-muted" : "hover:bg-muted-subtle",
      )}
    >
      <Button
        className="h-auto min-w-0 flex-1 justify-start"
        draggable={canCreate}
        onClick={() => {
          if (canOpenReader) {
            onOpenReader();
          } else {
            onSelectInspect();
          }
        }}
        onDragStart={(event) => {
          if (!canCreate) {
            return;
          }
          event.dataTransfer.setData(LIBRARY_WORK_DRAG_MIME_TYPE, work.id);
          event.dataTransfer.effectAllowed = "copyMove";
        }}
        onKeyDown={onKeyDown}
        variant="ghost"
      >
        <span className="flex w-full min-w-0 items-center gap-3 text-start">
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2">
              <TruncatedText className="text-foreground min-w-0 text-sm leading-tight font-medium">
                {work.title}
              </TruncatedText>
              {statuteChip ? (
                <span className="bg-muted text-muted-foreground text-2xs inline-flex shrink-0 items-center gap-1 rounded-sm px-1.5 py-0.5 font-medium">
                  <BookTextIcon className="size-3" />
                  {statuteChip}
                </span>
              ) : null}
              {visibleCollections.map((col) => {
                const { chipStyle } = collectionColorTokens(col.color);
                return (
                  <span
                    key={col.id}
                    className="text-2xs hidden shrink-0 items-center gap-1 rounded-sm px-1.5 py-0.5 font-normal sm:inline-flex"
                    style={chipStyle}
                  >
                    <LibraryCollectionFolderIcon
                      className="size-2.5"
                      color={col.color}
                    />
                    {col.name}
                  </span>
                );
              })}
              {extraCollectionCount > 0 ? (
                <span className="text-muted-foreground text-2xs hidden shrink-0 tabular-nums sm:inline">
                  +{format.number(extraCollectionCount)}
                </span>
              ) : null}
            </div>

            <div className="text-muted-foreground mt-0.5 flex items-center gap-x-1.5 overflow-hidden text-xs leading-tight font-normal">
              {work.authors.length > 0 ? (
                <TruncatedText className="max-w-xs sm:max-w-sm">
                  {work.authors.join(", ")}
                </TruncatedText>
              ) : (
                <span>{t(WORK_KIND_LABELS[work.workKind])}</span>
              )}
              {primaryEdition ? (
                <>
                  <EditionLabel label={primaryEdition.editionLabel} />
                  {fileFormat ? (
                    <>
                      <span aria-hidden="true">·</span>
                      <span className="text-2xs font-mono">
                        {fileFormat.toUpperCase()}
                      </span>
                    </>
                  ) : null}
                </>
              ) : null}
              {work.editions.length > 1 ? (
                <>
                  <span aria-hidden="true">·</span>
                  <span>
                    {t("internalLibrary.editionsCount", {
                      count: work.editions.length,
                    })}
                  </span>
                </>
              ) : null}
            </div>
          </div>

          <div className="flex shrink-0 items-center gap-3 font-normal">
            {status?.label ? (
              <span className="text-muted-foreground flex items-center gap-1.5 text-xs">
                <StatusMark status={status.markStatus} />
                <span className="hidden sm:inline">{t(status.label)}</span>
              </span>
            ) : null}

            <span className="text-muted-foreground hidden w-10 text-end text-xs tabular-nums md:inline">
              {publicationYear !== null ? String(publicationYear) : ""}
            </span>

            {showJurisdiction ? (
              <TruncatedText className="text-muted-foreground hidden w-24 text-end text-xs sm:inline-block">
                {work.jurisdiction === null
                  ? ""
                  : libraryJurisdictionName(format, work.jurisdiction)}
              </TruncatedText>
            ) : null}
          </div>
        </span>
      </Button>

      <LibraryWorkMenu
        activeCollection={activeCollection}
        canCreate={canCreate}
        canDelete={canDelete}
        collections={collections}
        isBeingRead={
          primaryEdition !== null && readingEditionIds.has(primaryEdition.id)
        }
        onDeleteWork={onDeleteWork}
        onReadAgain={onReadAgain}
        onSelectInspect={onSelectInspect}
        onToggleCollection={onToggleCollection}
        onUploadEdition={onUploadEdition}
        primaryEdition={primaryEdition}
        work={work}
      />
    </li>
  );
};

const LibraryCatalogueList = ({
  isLibraryEmpty,
  filteredWorks,
  collections,
  collectionById,
  activeCollection,
  worksView,
  canCreate,
  canDelete,
  showJurisdiction,
  selectedWorkId,
  onOpenImportPicker,
  onOpenCreate,
  onSelectInspect,
  onOpenReader,
  onClearSelection,
  readingEditionIds,
  onReadAgain,
  onUploadEdition,
  onToggleCollection,
  onDeleteWork,
}: {
  isLibraryEmpty: boolean;
  filteredWorks: readonly LibraryInspectorWork[];
  collections: readonly LibraryCollectionItem[];
  collectionById: ReadonlyMap<string, LibraryCollectionItem>;
  activeCollection: LibraryCollectionItem | null;
  worksView: ReturnType<typeof queryView>;
  canCreate: boolean;
  canDelete: boolean;
  showJurisdiction: boolean;
  selectedWorkId: string | null;
  onOpenImportPicker: () => void;
  onOpenCreate: () => void;
  onSelectInspect: (workId: string) => void;
  onOpenReader: (work: LibraryInspectorWork) => void;
  onClearSelection: () => void;
  /** Editions whose files are being read again from here. */
  readingEditionIds: ReadonlySet<string>;
  onReadAgain: (editionId: string) => void;
  onUploadEdition: (work: LibraryInspectorWork) => void;
  onToggleCollection: (
    work: LibraryInspectorWork,
    collectionId: string,
  ) => void;
  onDeleteWork: (work: LibraryInspectorWork) => void;
}) => {
  const t = useTranslations();

  if (worksView.type === "pending") {
    return (
      <>
        <LoadingAnnouncement />
        <LibraryBooksPending />
      </>
    );
  }

  if (worksView.type !== "items" && worksView.type !== "empty") {
    return (
      <div className="p-6">
        <QueryViewFeedback
          message={t("common.unexpectedError")}
          view={worksView}
        />
      </div>
    );
  }

  if (isLibraryEmpty) {
    return (
      <div className="bg-muted-subtle mx-4 my-12 flex max-w-xl flex-col items-center justify-center gap-4 rounded-lg border border-dashed px-8 py-14 text-center sm:mx-auto">
        <div className="bg-muted flex size-11 items-center justify-center rounded-full">
          <LibraryIcon className="text-muted-foreground size-5" />
        </div>
        <div className="space-y-1">
          <p className="text-sm font-semibold">
            {t("internalLibrary.dropEmptyTitle")}
          </p>
          <p className="text-muted-foreground text-xs leading-relaxed">
            {t("internalLibrary.dropEmptyDescription")}
          </p>
        </div>
        {canCreate ? (
          <div className="flex flex-wrap items-center justify-center gap-2">
            <Button onClick={onOpenImportPicker} size="sm">
              <UploadIcon className="size-3.5" />
              {t("internalLibrary.chooseFiles")}
            </Button>
            <Button onClick={onOpenCreate} size="sm" variant="outline">
              {t("internalLibrary.addManually")}
            </Button>
          </div>
        ) : null}
        {canCreate ? <ConvertSourceRow /> : null}
      </div>
    );
  }

  if (filteredWorks.length === 0) {
    return (
      <div className="flex flex-col items-center justify-center gap-2 py-16 text-center">
        <p className="text-sm font-medium">
          {t("internalLibrary.noMatchingBooks")}
        </p>
        <p className="text-muted-foreground text-xs">
          {t("internalLibrary.noMatchingBooksHint")}
        </p>
      </div>
    );
  }

  const handleRowKeyDown = (
    event: React.KeyboardEvent<HTMLButtonElement>,
    index: number,
  ) => {
    if (event.key === "ArrowDown") {
      event.preventDefault();
      const next = filteredWorks.at(
        Math.min(filteredWorks.length - 1, index + 1),
      );
      if (next) {
        onSelectInspect(next.id);
      }
      return;
    }
    if (event.key === "ArrowUp") {
      event.preventDefault();
      const prev = filteredWorks.at(Math.max(0, index - 1));
      if (prev) {
        onSelectInspect(prev.id);
      }
      return;
    }
    if (event.key === "Enter") {
      const active = filteredWorks.at(index);
      if (active) {
        event.preventDefault();
        onOpenReader(active);
      }
      return;
    }
    if (isPageEscape(event) && selectedWorkId !== null) {
      event.preventDefault();
      onClearSelection();
    }
  };

  return (
    <ul aria-label={t("internalLibrary.title")} className="divide-y">
      {filteredWorks.map((work, index) => (
        <LibraryWorkRow
          key={work.id}
          activeCollection={activeCollection}
          canCreate={canCreate}
          canDelete={canDelete}
          collectionById={collectionById}
          collections={collections}
          isSelected={selectedWorkId === work.id}
          onDeleteWork={() => onDeleteWork(work)}
          onKeyDown={(event) => handleRowKeyDown(event, index)}
          onOpenReader={() => onOpenReader(work)}
          onSelectInspect={() => onSelectInspect(work.id)}
          onToggleCollection={(collectionId) =>
            onToggleCollection(work, collectionId)
          }
          readingEditionIds={readingEditionIds}
          onReadAgain={onReadAgain}
          onUploadEdition={() => onUploadEdition(work)}
          showJurisdiction={showJurisdiction}
          work={work}
        />
      ))}
    </ul>
  );
};

const LIBRARY_SORT_OPTIONS = [
  { key: "updated", labelKey: "common.lastUpdated" },
  { key: "title", labelKey: "common.name" },
  { key: "year", labelKey: "internalLibrary.sortYear" },
] as const;

type KnowledgeTabCounts = Readonly<Record<"all" | LibraryKind, number | null>>;

const countCompleteBatch = <TItem,>(
  query: UseInfiniteQueryResult<InfiniteData<LibraryBatch<TItem>>>,
): number | null => {
  if (!query.data || query.isError || query.hasNextPage) {
    return null;
  }
  return query.data.pages.reduce((sum, page) => sum + page.items.length, 0);
};

const useKnowledgeTabCounts = ({
  organizationId,
  userId,
  styleSetsGranted,
}: {
  organizationId: string;
  userId: string;
  styleSetsGranted: boolean;
}): KnowledgeTabCounts => {
  const skillsQuery = useInfiniteQuery(
    librarySkillsOptions(organizationId, userId),
  );
  const templatesQuery = useInfiniteQuery(
    libraryTemplatesOptions(organizationId),
  );
  const styleSetsQuery = useInfiniteQuery({
    ...libraryStyleSetsOptions(organizationId),
    enabled: styleSetsGranted,
  });
  const clausesQuery = useInfiniteQuery(libraryClausesOptions(organizationId));
  const playbooksQuery = useInfiniteQuery(
    libraryPlaybooksOptions(organizationId),
  );

  const byKind: Record<LibraryKind, number | null> = {
    skills: countCompleteBatch(skillsQuery),
    templates: countCompleteBatch(templatesQuery),
    styles: styleSetsGranted ? countCompleteBatch(styleSetsQuery) : 0,
    clauses: countCompleteBatch(clausesQuery),
    playbooks: countCompleteBatch(playbooksQuery),
  };
  const values = Object.values(byKind);
  const allCount = values.every((v) => v !== null)
    ? values.reduce((sum, v) => sum + v, 0)
    : null;

  return {
    all: allCount,
    ...byKind,
  };
};

const LibraryCatalogueHeader = ({
  allWorksCount,
  knowledgeCounts,
  canCreate,
  isInspecting,
  searchQuery,
  sortBy,
  onPickFiles,
  onOpenCreate,
  onSearchChange,
  onSortChange,
}: {
  allWorksCount: number | null;
  knowledgeCounts: KnowledgeTabCounts;
  canCreate: boolean;
  isInspecting: boolean;
  searchQuery: string;
  sortBy: LibraryWorkSort;
  onPickFiles: () => void;
  onOpenCreate: () => void;
  onSearchChange: (value: string) => void;
  onSortChange: (value: LibraryWorkSort) => void;
}) => {
  const t = useTranslations();
  // The field is called what it shows.
  const searchHint = useIsMobile()
    ? t("navigation.search")
    : t("internalLibrary.searchBooksPlaceholder");
  const createLabel = isInspecting
    ? t("internalLibrary.inspecting")
    : t("common.import");
  const format = useFormatter();

  const activeSortOption =
    LIBRARY_SORT_OPTIONS.find((option) => option.key === sortBy) ??
    LIBRARY_SORT_OPTIONS[0];
  const booksCountLabel =
    allWorksCount === null ? null : format.number(allWorksCount);
  const countLabel = (key: "all" | LibraryKind): string | null => {
    const count = knowledgeCounts[key];
    return count === null ? null : format.number(count);
  };
  const measureTabs = [
    {
      key: "all",
      label: (
        <LibraryTabLabel
          label={t("common.all")}
          quietLabel={countLabel("all")}
        />
      ),
    },
    ...LIBRARY_KINDS.map((kind) => ({
      key: kind,
      label: (
        <LibraryTabLabel
          label={t(LIBRARY_KIND_PRESENTATION[kind].title)}
          quietLabel={countLabel(kind)}
        />
      ),
    })),
    {
      key: "books",
      label: (
        <LibraryTabLabel
          label={t("internalLibrary.title")}
          quietLabel={booksCountLabel}
        />
      ),
    },
  ];

  return (
    <CollectionToolbarRow
      create={
        canCreate ? (
          <Menu>
            <MenuTrigger
              render={
                <Button
                  aria-label={createLabel}
                  disabled={isInspecting}
                  disabledReason={t("internalLibrary.inspecting")}
                  size="xs"
                  title={createLabel}
                />
              }
            >
              <CollectionCreateContent label={createLabel} />
            </MenuTrigger>
            <MenuPopup align="end">
              <MenuItem onClick={onPickFiles}>
                <UploadIcon className="size-3.5" />
                {t("internalLibrary.importBooks")}
              </MenuItem>
              <MenuItem onClick={onOpenCreate}>
                <PlusIcon className="size-3.5" />
                {t("internalLibrary.createEmptyWork")}
              </MenuItem>
            </MenuPopup>
          </Menu>
        ) : null
      }
      menu={
        <Menu>
          <MenuTrigger
            render={
              <Button aria-label={t("common.type")} size="xs" variant="ghost" />
            }
          >
            <CollectionMenuTriggerContent
              label={
                <LibraryTabLabel
                  label={t("internalLibrary.title")}
                  quietLabel={booksCountLabel}
                />
              }
            />
          </MenuTrigger>
          <MenuPopup className="w-44">
            <MenuLinkItem render={<Link to="/knowledge" />}>
              <LibraryTabLabel
                label={t("common.all")}
                quietLabel={countLabel("all")}
              />
            </MenuLinkItem>
            {LIBRARY_KINDS.map((kind) => (
              <MenuLinkItem
                key={kind}
                render={<Link search={{ type: kind }} to="/knowledge" />}
              >
                <LibraryTabLabel
                  label={t(LIBRARY_KIND_PRESENTATION[kind].title)}
                  quietLabel={countLabel(kind)}
                />
              </MenuLinkItem>
            ))}
            <MenuItem>
              <LibraryTabLabel
                label={t("internalLibrary.title")}
                quietLabel={booksCountLabel}
              />
              <CheckIcon className="ms-auto" />
            </MenuItem>
          </MenuPopup>
        </Menu>
      }
      search={
        <SearchField
          aria-label={searchHint}
          clearLabel={t("common.clearSearch")}
          groupClassName={COLLECTION_SEARCH_FIELD_CLASS}
          maxLength={LIBRARY_WORK_SEARCH_MAX_LENGTH}
          onValueChange={onSearchChange}
          placeholder={searchHint}
          size="sm"
          value={searchQuery}
        />
      }
      slot={LIBRARY_TOOLBAR_SLOT}
      tabs={
        <Tabs className="min-w-0" value="books">
          <TabsList size="sm">
            <TabsTab
              nativeButton={false}
              render={<Link to="/knowledge" />}
              value="all"
            >
              <LibraryTabLabel
                label={t("common.all")}
                quietLabel={countLabel("all")}
              />
            </TabsTab>
            {LIBRARY_KINDS.map((kind) => (
              <TabsTab
                key={kind}
                nativeButton={false}
                render={<Link search={{ type: kind }} to="/knowledge" />}
                value={kind}
              >
                <LibraryTabLabel
                  label={t(LIBRARY_KIND_PRESENTATION[kind].title)}
                  quietLabel={countLabel(kind)}
                />
              </TabsTab>
            ))}
            <TabsTab value="books">
              <LibraryTabLabel
                label={t("internalLibrary.title")}
                quietLabel={booksCountLabel}
              />
            </TabsTab>
          </TabsList>
        </Tabs>
      }
      tabsMeasure={
        <TabsFace
          activeIndex={LIBRARY_KINDS.length + 1}
          size="sm"
          tabs={measureTabs}
        />
      }
      view={
        <Menu>
          <MenuTrigger
            render={
              <Button
                aria-label={t("common.sort")}
                size="xs"
                title={t("common.sort")}
                variant="ghost"
              />
            }
          >
            <CollectionSortChipContent
              direction={
                <CollectionSortDirectionIcon desc={sortBy !== "title"} />
              }
              label={t(activeSortOption.labelKey)}
            />
          </MenuTrigger>
          <MenuPopup align="end">
            <MenuGroup>
              <MenuGroupLabel>{t("common.sort")}</MenuGroupLabel>
              {LIBRARY_SORT_OPTIONS.map((option) => (
                <MenuItem
                  key={option.key}
                  onClick={() => onSortChange(option.key)}
                >
                  <span className="flex-1">{t(option.labelKey)}</span>
                  {sortBy === option.key ? (
                    <CheckIcon className="size-3.5" />
                  ) : null}
                </MenuItem>
              ))}
            </MenuGroup>
          </MenuPopup>
        </Menu>
      }
    />
  );
};

const SHELF_LABELS = {
  commentaries: "internalLibrary.commentariesTab",
  references: "internalLibrary.referencesTab",
  processing: "internalLibrary.processingTab",
} as const satisfies Record<LibraryWorkShelf, TranslationKey>;

const LibraryBooksFilterBar = ({
  scopeTitle,
  filteredCount,
  counts,
  activeTab,
  jurisdictions,
  jurisdictionFilter,
  onTabChange,
  onJurisdictionChange,
}: {
  scopeTitle: string;
  filteredCount: number | null;
  counts: LibraryCounts | null;
  activeTab: LibraryTab;
  jurisdictions: readonly string[];
  jurisdictionFilter: string;
  onTabChange: (tab: LibraryTab) => void;
  onJurisdictionChange: (value: string) => void;
}) => {
  const t = useTranslations();
  const format = useFormatter();
  const compareName = compareByLocale(useFormattingLocale());
  const namedJurisdictions = jurisdictions
    .map((code) => ({ code, name: libraryJurisdictionName(format, code) }))
    .toSorted((a, b) => compareName(a.name, b.name));
  const shelfLabel = (shelf: LibraryWorkShelf) => {
    const name = t(SHELF_LABELS[shelf]);
    return counts === null ? name : `${name} (${format.number(counts[shelf])})`;
  };

  return (
    <LibraryFilterBarFrame
      title={
        <>
          <TruncatedText className="text-xs font-medium">
            {scopeTitle}
          </TruncatedText>
          <span className="text-muted-foreground text-2xs tabular-nums">
            {filteredCount === null ? "" : format.number(filteredCount)}
          </span>
        </>
      }
      filters={
        <>
          <div className="w-fit max-w-76 min-w-0">
            <Select
              onValueChange={(val) => {
                if (
                  val === "all" ||
                  val === "commentaries" ||
                  val === "references" ||
                  val === "processing"
                ) {
                  onTabChange(val);
                }
              }}
              value={activeTab}
            >
              <SelectTrigger aria-label={t("common.filter")} size="sm">
                <SelectValue />
              </SelectTrigger>
              <SelectPopup>
                <SelectItem value="all">
                  {t("internalLibrary.allTypes")}
                </SelectItem>
                <SelectItem value="commentaries">
                  {shelfLabel("commentaries")}
                </SelectItem>
                <SelectItem value="references">
                  {shelfLabel("references")}
                </SelectItem>
                {(counts?.processing ?? 0) > 0 || activeTab === "processing" ? (
                  <SelectItem value="processing">
                    {shelfLabel("processing")}
                  </SelectItem>
                ) : null}
              </SelectPopup>
            </Select>
          </div>

          {jurisdictions.length > 1 ? (
            <div className="w-fit max-w-56 min-w-0">
              <Select
                onValueChange={(val) => {
                  if (typeof val === "string") {
                    onJurisdictionChange(val);
                  }
                }}
                value={jurisdictionFilter}
              >
                <SelectTrigger
                  aria-label={t("internalLibrary.jurisdictionLabel")}
                  size="sm"
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectPopup>
                  <SelectItem value="all">
                    {t("internalLibrary.allJurisdictions")}
                  </SelectItem>
                  {namedJurisdictions.map(({ code, name }) => (
                    <SelectItem key={code} value={code}>
                      {name}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            </div>
          ) : null}
        </>
      }
    />
  );
};

const readableEditionOf = (work: LibraryInspectorWork) =>
  work.editions.find((edition) => edition.activeRevisionId !== null) ?? null;

type ListedCountOptions = {
  listed: number;
  isListedWhole: boolean;
  counts: LibraryCounts | null;
  collectionScope: LibraryCollectionScope;
  activeTab: LibraryTab;
  isNarrowed: boolean;
};

/** How many books the list holds, or null while nobody has counted them. */
const listedCountOf = ({
  listed,
  isListedWhole,
  counts,
  collectionScope,
  activeTab,
  isNarrowed,
}: ListedCountOptions): number | null => {
  if (isListedWhole) {
    return listed;
  }
  if (counts === null || isNarrowed) {
    return null;
  }
  if (collectionScope.kind === "all") {
    return counts[activeTab];
  }
  if (activeTab !== "all") {
    return null;
  }
  return collectionScope.kind === "unfiled"
    ? counts.unfiled
    : (counts.collections.find(
        ({ collectionId }) => collectionId === collectionScope.collectionId,
      )?.works ?? 0);
};

const collectionFilterOf = (
  scope: LibraryCollectionScope,
): Pick<LibraryWorksRequest, "collection"> => {
  switch (scope.kind) {
    case "all":
      return {};
    case "unfiled":
      return { collection: LIBRARY_UNFILED };
    case "collection":
      return { collection: toSafeId<"libraryCollection">(scope.collectionId) };
    default: {
      scope satisfies never;
      return panic("Unhandled library collection scope");
    }
  }
};

const scopeTitleFor = ({
  scope,
  collectionById,
  allBooksLabel,
  unfiledLabel,
}: {
  scope: LibraryCollectionScope;
  collectionById: ReadonlyMap<string, LibraryCollectionItem>;
  allBooksLabel: string;
  unfiledLabel: string;
}): string => {
  switch (scope.kind) {
    case "all":
      return allBooksLabel;
    case "unfiled":
      return unfiledLabel;
    case "collection":
      return collectionById.get(scope.collectionId)?.name ?? allBooksLabel;
    default: {
      scope satisfies never;
      return panic("Unhandled library collection scope");
    }
  }
};

const useLibraryCatalogMutations = ({
  invalidate,
  onStagedImport,
  onDeletedWork,
}: {
  invalidate: () => Promise<void>;
  onStagedImport: (preview: StagedImportPreview) => void;
  onDeletedWork: () => void;
}) => {
  const t = useTranslations();

  const inspectDropMutation = useResourceMutation({
    resource: {
      type: "none",
      reason:
        "Read-only staging preview of dropped files; no durable state is mutated.",
    },
    mutationFn: async (files: File[]) => {
      const { books, skippedNames } = splitBookFiles(files);
      if (books.length === 0) {
        return null;
      }
      const filesPayload = books.length === 1 && books[0] ? books[0] : books;
      const result = await invokeCapability(
        "library.imports.previews.create",
        async (request) =>
          unwrapApiResponse(
            await api.library.imports.inspect.post(
              { files: filesPayload },
              request,
            ),
          ),
      );
      return {
        files: books,
        skippedNames,
        statedLinks: statedLinkFiles(result.files),
        plan: result.plan,
      };
    },
    onSuccess: (preview) => {
      if (!preview) {
        notifyUserError(
          new Error(t("internalLibrary.supportedFormatsHint")),
          t("internalLibrary.supportedFormatsHint"),
        );
        return;
      }
      onStagedImport(preview);
    },
    onError: (error) => {
      notifyUserError(error, t("common.unexpectedError"));
    },
  });

  const deleteWorkMutation = useResourceMutation({
    resource: {
      type: "none",
      reason:
        "Deletes an internal library work and invalidates organization-scoped libraryKeys in onSuccess.",
    },
    mutationFn: async (workId: string) => {
      await invokeCapability("library.delete", async (request) =>
        unwrapApiResponse(
          await api.library
            .works({ workId: toSafeId<"libraryWork">(workId) })
            .delete(undefined, request),
        ),
      );
    },
    onSuccess: async () => {
      onDeletedWork();
      await invalidate();
    },
  });

  const [readingEditionIds, setReadingEditionIds] = useState<
    ReadonlySet<string>
  >(new Set());
  const readAgainMutation = useResourceMutation({
    resource: {
      type: "none",
      reason:
        "Reads the stored files of an internal library edition again and invalidates organization-scoped libraryKeys in onSettled.",
    },
    mutationFn: async (editionId: string) =>
      await invokeCapability(
        "library.editions.readings.create",
        async (request) =>
          unwrapApiResponse(
            await api.library
              .editions({ editionId: toSafeId<"libraryEdition">(editionId) })
              .readings.post(undefined, request),
          ),
      ),
    onSuccess: (result) => {
      if (result.parseStatus === "ready") {
        stellaToast.success(t("internalLibrary.readAgainDone"));
        return;
      }
      const message = t(
        libraryParseFailureKey(result, "internalLibrary.statusReadAgainFailed"),
      );
      notifyUserError(new Error(message), message);
    },
    onError: (error) => {
      notifyUserError(error, t(importFailureMessage(error)));
    },
    meta: { showsAhead: [] },
    onMutate: (editionId) => {
      setReadingEditionIds((ids) => new Set(ids).add(editionId));
    },
    onSettled: async (_data, _error, editionId) => {
      await invalidate();
      setReadingEditionIds(
        (ids) => new Set([...ids].filter((id) => id !== editionId)),
      );
    },
  });

  const setWorkCollectionsMutation = useResourceMutation({
    resource: {
      type: "none",
      reason:
        "Updates collection memberships for an internal library work and invalidates organization-scoped libraryKeys in onSuccess.",
    },
    mutationFn: async ({
      workId,
      collectionIds,
    }: {
      workId: string;
      collectionIds: string[];
    }) => {
      await invokeCapability(
        "library.works.collections.update",
        async (request) =>
          unwrapApiResponse(
            await api.library
              .works({ workId: toSafeId<"libraryWork">(workId) })
              .collections.put(
                {
                  collectionIds: collectionIds.map((id) =>
                    toSafeId<"libraryCollection">(id),
                  ),
                },
                request,
              ),
          ),
      );
    },
    onSuccess: async () => {
      await invalidate();
    },
    onError: (error) => {
      notifyUserError(error, t("common.unexpectedError"));
    },
  });

  const handleToggleWorkCollection = (
    work: LibraryInspectorWork,
    collectionId: string,
  ) => {
    if (setWorkCollectionsMutation.isPending) {
      return;
    }
    const nextIds = work.collectionIds.includes(collectionId)
      ? work.collectionIds.filter((id) => id !== collectionId)
      : [...work.collectionIds, collectionId];
    setWorkCollectionsMutation.mutate({
      workId: work.id,
      collectionIds: nextIds,
    });
  };

  const handleAssignWorkToCollection = ({
    work,
    targetCollectionId,
    removeFromCollectionId,
  }: {
    work: LibraryInspectorWork;
    targetCollectionId: string;
    removeFromCollectionId: string | null;
  }) => {
    if (setWorkCollectionsMutation.isPending) {
      return;
    }
    const nextSet = new Set(work.collectionIds);
    nextSet.add(targetCollectionId);
    if (
      removeFromCollectionId !== null &&
      removeFromCollectionId !== targetCollectionId
    ) {
      nextSet.delete(removeFromCollectionId);
    }
    setWorkCollectionsMutation.mutate({
      workId: work.id,
      collectionIds: [...nextSet],
    });
  };

  return {
    inspectDropMutation,
    deleteWorkMutation,
    readAgainMutation,
    readingEditionIds,
    isUpdatingCollections: setWorkCollectionsMutation.isPending,
    handleToggleWorkCollection,
    handleAssignWorkToCollection,
  };
};

type LibraryListOptions = {
  organizationId: string;
  activeTab: LibraryTab;
  askedSearch: string;
  collectionScope: LibraryCollectionScope;
  jurisdictionFilter: string;
  sortBy: LibraryWorkSort;
};

/** The books asked for, as far as they are read, and the library's counts. */
const useLibraryList = ({
  organizationId,
  activeTab,
  askedSearch,
  collectionScope,
  jurisdictionFilter,
  sortBy,
}: LibraryListOptions) => {
  const countsView = queryView(useQuery(libraryCountsOptions(organizationId)));
  useQueryViewError(countsView, "MemberLibraryPage:counts");
  const counts = countsView.type === "items" ? countsView.items : null;
  const worksQuery = useInfiniteQuery(
    libraryWorksOptions(organizationId, {
      sort: sortBy,
      ...(askedSearch === "" ? {} : { search: askedSearch }),
      ...(activeTab === "all" ? {} : { shelf: activeTab }),
      ...(jurisdictionFilter === "all"
        ? {}
        : { jurisdiction: jurisdictionFilter }),
      ...collectionFilterOf(collectionScope),
    }),
  );
  const worksView = queryView(worksQuery);
  const works =
    worksView.type === "items"
      ? worksView.items.pages.flatMap(({ items }) => items)
      : [];
  return {
    counts,
    isCounting: countsView.type === "pending",
    listedCount: listedCountOf({
      listed: works.length,
      isListedWhole:
        worksView.type === "items" &&
        !worksQuery.hasNextPage &&
        !worksQuery.isPlaceholderData,
      counts,
      collectionScope,
      activeTab,
      isNarrowed: askedSearch !== "" || jurisdictionFilter !== "all",
    }),
    works,
    worksQuery,
    worksView,
  };
};

const LoadMoreWorks = ({
  query: {
    fetchNextPage,
    hasNextPage,
    isFetchingNextPage,
    isFetchNextPageError,
  },
  view,
}: {
  query: Pick<
    ReturnType<typeof useLibraryList>["worksQuery"],
    | "fetchNextPage"
    | "hasNextPage"
    | "isFetchingNextPage"
    | "isFetchNextPageError"
  >;
  view: ReturnType<typeof useLibraryList>["worksView"];
}) => {
  const t = useTranslations();
  if (view.type === "items" && view.refetchError && !isFetchingNextPage) {
    return (
      <div className="flex justify-center border-t p-3">
        <QueryViewFeedback
          message={t("common.loadFailed")}
          onRetry={isFetchNextPageError ? fetchNextPage : undefined}
          view={view}
        />
      </div>
    );
  }
  if (!hasNextPage) {
    return null;
  }
  return (
    <div className="flex justify-center border-t p-3">
      <Button
        disabled={isFetchingNextPage}
        disabledReason={t("common.loading")}
        onClick={() => detached(fetchNextPage(), "knowledge-library.load-more")}
        size="sm"
        variant="ghost"
      >
        {t("common.loadMore")}
      </Button>
    </div>
  );
};

const MemberLibraryPage = () => {
  const t = useTranslations();
  const navigate = useNavigate();
  const user = useAuthenticatedUser();
  const organizationId = user.activeOrganizationId;
  const queryClient = useQueryClient();

  const collectionsQuery = useQuery(libraryCollectionsOptions(organizationId));
  const collectionsView = queryView(collectionsQuery, {
    isEmpty: ({ items }) => items.length === 0,
  });
  useQueryViewError(collectionsView, "MemberLibraryPage:collections");
  const canCreate = usePermissions({ libraryWork: ["create"] });
  const canUpdate = usePermissions({ libraryWork: ["update"] });
  const canDelete = usePermissions({ libraryWork: ["delete"] });
  const styleSetsGranted = usePermissions({ styleSet: ["use"] });
  const knowledgeCounts = useKnowledgeTabCounts({
    organizationId,
    userId: user.id,
    styleSetsGranted,
  });

  const [collectionScope, setCollectionScope] =
    useState<LibraryCollectionScope>({ kind: "all" });
  const [activeTab, setActiveTab] = useState<LibraryTab>("all");
  const [searchQuery, setSearchQuery] = useState("");
  const [askedSearch, setAskedSearch] = useState("");
  const askLater = useDebouncedCallback(setAskedSearch, SEARCH_DELAY_MS);
  const [jurisdictionFilter, setJurisdictionFilter] = useState<string>("all");
  const [sortBy, setSortBy] = useState<LibraryWorkSort>("updated");
  const { counts, isCounting, listedCount, works, worksQuery, worksView } =
    useLibraryList({
      organizationId,
      activeTab,
      askedSearch,
      collectionScope,
      jurisdictionFilter,
      sortBy,
    });
  const [selectedWorkId, setSelectedWorkId] = useState<string | null>(null);

  const [createOpen, setCreateOpen] = useState(false);
  const [editedBook, setEditedBook] = useState<EditedBook | null>(null);
  const editionUpload = useEditionUpload();
  const [deleteTarget, setDeleteTarget] = useState<LibraryInspectorWork | null>(
    null,
  );
  const [stagedImport, setStagedImport] = useState<StagedImportPreview | null>(
    null,
  );
  const [dropTargetCollectionId, setDropTargetCollectionId] = useState<
    string | null
  >(null);

  const invalidate = async () => {
    await queryClient.invalidateQueries({
      queryKey: libraryKeys.all(organizationId),
    });
  };

  const {
    inspectDropMutation,
    deleteWorkMutation,
    readAgainMutation,
    readingEditionIds,
    isUpdatingCollections,
    handleToggleWorkCollection,
    handleAssignWorkToCollection,
  } = useLibraryCatalogMutations({
    invalidate,
    onStagedImport: setStagedImport,
    onDeletedWork: () => {
      if (deleteTarget?.id === selectedWorkId) {
        setSelectedWorkId(null);
      }
      setDeleteTarget(null);
    },
  });

  const { ref: dropRef, isDropTarget } = useExternalFileDrop({
    exceptionScope: {
      type: "handler",
      handlerId: "MemberLibraryPage.useExternalFileDrop",
    },
    enabled: canCreate,
    onDrop: (files) => {
      inspectDropMutation.mutate(files);
    },
  });

  const handlePickFiles = () => {
    openFilePicker({
      accept: ACCEPTED_BOOK_TYPES,
      multiple: true,
      onPick: (files) => {
        inspectDropMutation.mutate(files);
      },
    });
  };

  // Whether the library is empty decides what the page looks like, so it opens
  // once that is known. The books and the rail have loading rows of their own.
  if (isCounting) {
    return <LibraryPending />;
  }

  const allCollections =
    collectionsView.type === "items" ? collectionsView.items.items : [];
  const collectionById = new Map(allCollections.map((col) => [col.id, col]));
  const jurisdictions = optionalArray(counts?.jurisdictions);

  // The count may be older than the list.
  const isLibraryEmpty = counts?.all === 0 && works.length === 0;

  const selectedWork =
    selectedWorkId !== null
      ? (works.find((w) => w.id === selectedWorkId) ?? null)
      : null;
  const activeCollection =
    collectionScope.kind === "collection"
      ? (allCollections.find((c) => c.id === collectionScope.collectionId) ??
        null)
      : null;
  const highlightedCollectionIds = new Set(
    selectedWork ? selectedWork.collectionIds : [],
  );

  return (
    <div
      ref={dropRef}
      className="relative flex h-full min-h-0 w-full flex-col overflow-hidden"
    >
      {isDropTarget ? (
        <div className="soft-surface border-primary pointer-events-none absolute inset-3 z-40 flex flex-col items-center justify-center gap-2 rounded-lg border-2 border-dashed [--soft-surface-line:0px]">
          <UploadIcon className="text-primary size-8" />
          <p className="text-base font-semibold">
            {t("internalLibrary.dropOverlayTitle")}
          </p>
          <p className="text-muted-foreground text-xs">
            {t("internalLibrary.dropOverlayHint")}
          </p>
        </div>
      ) : null}

      <LibraryCatalogueHeader
        allWorksCount={counts?.all ?? null}
        canCreate={canCreate}
        isInspecting={inspectDropMutation.isPending}
        knowledgeCounts={knowledgeCounts}
        onOpenCreate={() => setCreateOpen(true)}
        onPickFiles={handlePickFiles}
        onSearchChange={(value) => {
          setSearchQuery(value);
          askLater(value.trim());
        }}
        onSortChange={setSortBy}
        searchQuery={searchQuery}
        sortBy={sortBy}
      />

      <div className="flex min-h-0 flex-1">
        <LibraryCollectionsRail
          canCreate={canCreate}
          canDelete={canDelete}
          collectionsView={collectionsView}
          highlightedCollectionIds={highlightedCollectionIds}
          onDropFiles={(files, collectionId) => {
            setDropTargetCollectionId(collectionId);
            inspectDropMutation.mutate(files);
          }}
          onDropWork={(workId, targetCollectionId, { move }) => {
            const dragged = works.find((w) => w.id === workId);
            if (!dragged) {
              return;
            }
            handleAssignWorkToCollection({
              work: dragged,
              targetCollectionId,
              removeFromCollectionId:
                move && activeCollection !== null ? activeCollection.id : null,
            });
          }}
          onMutated={invalidate}
          onScopeChange={setCollectionScope}
          scope={collectionScope}
          counts={counts}
        />

        <div className="flex min-w-0 flex-1 flex-col">
          <LibraryBooksFilterBar
            activeTab={activeTab}
            counts={counts}
            filteredCount={listedCount}
            jurisdictionFilter={jurisdictionFilter}
            jurisdictions={jurisdictions}
            onJurisdictionChange={setJurisdictionFilter}
            onTabChange={setActiveTab}
            scopeTitle={scopeTitleFor({
              scope: collectionScope,
              collectionById,
              allBooksLabel: t("internalLibrary.allBooks"),
              unfiledLabel: t("internalLibrary.unfiled"),
            })}
          />

          <ScrollArea className="min-h-0 flex-1">
            <LibraryCatalogueList
              activeCollection={activeCollection}
              isLibraryEmpty={isLibraryEmpty}
              canCreate={canCreate}
              canDelete={canDelete}
              collectionById={collectionById}
              collections={allCollections}
              filteredWorks={works}
              onClearSelection={() => setSelectedWorkId(null)}
              onDeleteWork={(work) => setDeleteTarget(work)}
              onOpenCreate={() => setCreateOpen(true)}
              onOpenImportPicker={handlePickFiles}
              onOpenReader={(work) => {
                const readable = readableEditionOf(work);
                if (readable) {
                  detached(
                    navigate({
                      to: "/knowledge/library/$workId/$editionId",
                      params: { editionId: readable.id, workId: work.id },
                    }),
                    "knowledge-library.open-reader",
                  );
                }
              }}
              onSelectInspect={(workId) => setSelectedWorkId(workId)}
              onToggleCollection={handleToggleWorkCollection}
              readingEditionIds={readingEditionIds}
              onReadAgain={(editionId) => readAgainMutation.mutate(editionId)}
              onUploadEdition={editionUpload.open}
              selectedWorkId={selectedWorkId}
              showJurisdiction={jurisdictions.length > 1}
              worksView={worksView}
            />
            <LoadMoreWorks query={worksQuery} view={worksView} />
          </ScrollArea>
        </div>

        {selectedWork ? (
          <LibraryWorkInspector
            canCreate={canCreate}
            canUpdate={canUpdate}
            collections={allCollections}
            isUpdatingCollections={isUpdatingCollections}
            onClose={() => setSelectedWorkId(null)}
            onToggleCollection={handleToggleWorkCollection}
            onEditBook={setEditedBook}
            onUploadEdition={editionUpload.open}
            showJurisdiction={jurisdictions.length > 1}
            work={selectedWork}
          />
        ) : null}
      </div>

      <LibraryImportStagingDialog
        key={
          stagedImport
            ? stagedImport.files.map((f) => f.name).join(",")
            : "empty"
        }
        isLibraryEmpty={isLibraryEmpty}
        organizationId={organizationId}
        onClose={() => {
          setStagedImport(null);
          setDropTargetCollectionId(null);
        }}
        onCommitted={invalidate}
        preview={stagedImport}
        targetCollectionId={
          dropTargetCollectionId ?? activeCollection?.id ?? null
        }
      />

      <CreateWorkDialog
        activeCollectionId={activeCollection?.id ?? null}
        onCreated={invalidate}
        onOpenChange={setCreateOpen}
        open={createOpen}
      />

      <UploadEditionDialog onUploaded={invalidate} upload={editionUpload} />

      {editedBook === null ? null : (
        <EditBookDialog
          book={editedBook}
          key={editedBook.edition.id}
          onClose={() => setEditedBook(null)}
          onSaved={invalidate}
        />
      )}

      <DestructiveConfirmDialog
        cancelLabel={t("common.cancel")}
        confirmLabel={t("common.delete")}
        confirmation={deleteTarget?.title ?? ""}
        description={t("internalLibrary.deleteConfirmDescription")}
        describeFailure={(error) =>
          describeUserError(error, t("common.unexpectedError"))
        }
        inputLabel={t("common.typeNameToConfirm")}
        onConfirm={async () => {
          if (deleteTarget) {
            await deleteWorkMutation.mutateAsync(deleteTarget.id);
          }
          return "done";
        }}
        onOpenChange={(open) => {
          if (!open) {
            setDeleteTarget(null);
          }
        }}
        open={deleteTarget !== null}
        phrase="in-title"
        title={t("internalLibrary.deleteConfirmTitle", {
          name: isolatedText(deleteTarget?.title ?? ""),
        })}
      />
    </div>
  );
};

export const LibraryPage = () => (
  <KnowledgeMemberOnly pending={<LibraryPending />}>
    {() => <MemberLibraryPage />}
  </KnowledgeMemberOnly>
);
