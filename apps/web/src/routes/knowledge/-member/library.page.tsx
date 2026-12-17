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

import {
  LIBRARY_EDITION_LABEL_MAX_LENGTH,
  LIBRARY_JURISDICTION_MAX_LENGTH,
  LIBRARY_WORK_TITLE_MAX_LENGTH,
} from "@stll/api-contract/library";
import { compareCodeUnit } from "@stll/collation";
import { createSearchQueryMatcher } from "@stll/text-normalize/search-query-matcher";
import { Button } from "@stll/ui/button";
import { TabsFace } from "@stll/ui/control-face";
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
import { FileInput } from "@stll/ui/file-input";
import { openFilePicker } from "@stll/ui/file-picker";
import { Form } from "@stll/ui/form";
import {
  BookTextIcon,
  CheckIcon,
  LibraryIcon,
  MoreHorizontalIcon,
  PlusIcon,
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
import { cn } from "@stll/ui/utils";

import {
  COLLECTION_SEARCH_FIELD_CLASS,
  CollectionMenuTriggerContent,
  CollectionSortChipContent,
  CollectionSortDirectionIcon,
  CollectionToolbarRow,
} from "@/components/collection-toolbar.pending";
import { QueryViewFeedback } from "@/components/query-view-feedback";
import {
  LIBRARY_KIND_PRESENTATION,
  LIBRARY_TOOLBAR_SLOT,
  LibraryTabLabel,
} from "@/features/knowledge/views/intelligence-library.pending";
import {
  collectSubtreeIds,
  LIBRARY_WORK_DRAG_MIME_TYPE,
  type LibraryCollectionItem,
  type LibraryCollectionScope,
  LibraryCollectionsRail,
} from "@/features/library/components/library-collections-rail";
import {
  LibraryImportStagingDialog,
  type StagedImportPreview,
} from "@/features/library/components/library-import-staging-dialog";
import {
  type LibraryInspectorWork,
  LibraryWorkInspector,
} from "@/features/library/components/library-work-inspector";
import {
  collectionColorTokens,
  LibraryCollectionFolderIcon,
} from "@/features/library/library-collection-style";
import {
  formatStatuteEliChip,
  formatWorkKindLabel,
  presentLibraryRevisionStatus,
} from "@/features/library/library-presentation";
import {
  libraryCollectionsOptions,
  libraryKeys,
  libraryWorksOptions,
} from "@/features/library/library-queries";
import { useExternalFileDrop } from "@/hooks/use-external-file-drop";
import { usePermissions } from "@/hooks/use-permissions";
import { useFormatter } from "@/i18n/formatting-context";
import { api } from "@/lib/api";
import { optionalArray } from "@/lib/arrays";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { invokeCapability } from "@/lib/capabilities/capability-request";
import { detached } from "@/lib/detached";
import { unwrapApiResponse } from "@/lib/errors/api";
import { notifyUserError } from "@/lib/errors/user-toast";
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
import { useResourceMutation } from "@/lib/workspace-realtime";
import { KnowledgeMemberOnly } from "@/routes/knowledge/-knowledge-member-only";
import { LibraryPending } from "@/routes/knowledge/-member/library.pending";

type LibraryTab = "all" | "commentaries" | "references" | "processing";
type LibrarySort = "updated" | "title" | "year";

const ACCEPTED_BOOK_TYPES =
  ".docx,.pdf,.epub,application/vnd.openxmlformats-officedocument.wordprocessingml.document,application/pdf,application/epub+zip";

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
  const [authorsInput, setAuthorsInput] = useState("");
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
      authors,
      trimmedJurisdiction,
      trimmedEli,
    }: {
      trimmedTitle: string;
      authors: string[];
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
                authors,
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
      setAuthorsInput("");
      setPrimaryActEli("");
      await onCreated();
      stellaToast.success(createdTitle);
    },
    onError: (error) => {
      notifyUserError(error, t("common.unexpectedError"));
    },
  });

  const titleInputId = useId();
  const authorsInputId = useId();
  const jurisdictionInputId = useId();
  const eliInputId = useId();

  const dirty =
    title.trim().length > 0 ||
    authorsInput.trim().length > 0 ||
    primaryActEli.trim().length > 0;

  const submit = () => {
    const trimmedTitle = title.trim();
    if (trimmedTitle.length === 0 || createWorkMutation.isPending) {
      return;
    }
    const authors = authorsInput
      .split(",")
      .map((author) => author.trim())
      .filter((author) => author.length > 0);
    createWorkMutation.mutate({
      trimmedTitle,
      authors,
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
        <Form
          density="compact"
          layout="stack"
          onSubmit={(event) => {
            event.preventDefault();
            submit();
          }}
        >
          <DialogFormState dirty={dirty} />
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
              <div className="flex flex-col gap-1.5">
                <Label htmlFor={authorsInputId}>
                  {t("internalLibrary.authorsLabel")}
                </Label>
                <Input
                  id={authorsInputId}
                  onChange={(event) => setAuthorsInput(event.target.value)}
                  placeholder={t("internalLibrary.authorsPlaceholder")}
                  value={authorsInput}
                />
              </div>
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
            <DialogClose render={<Button variant="outline" />}>
              {t("common.cancel")}
            </DialogClose>
            <Button
              disabled={
                createWorkMutation.isPending || title.trim().length === 0
              }
              disabledReason={t("internalLibrary.workTitleLabel")}
              type="submit"
            >
              {t("common.save")}
            </Button>
          </DialogFooter>
        </Form>
      </DialogPopup>
    </Dialog>
  );
};

const UploadEditionDialog = ({
  work,
  onClose,
  onUploaded,
}: {
  work: LibraryInspectorWork | null;
  onClose: () => void;
  onUploaded: () => Promise<void>;
}) => {
  const t = useTranslations();
  const [editionLabel, setEditionLabel] = useState("");
  const [sourceFile, setSourceFile] = useState<File | null>(null);
  const editionLabelInputId = useId();
  const fileLabelId = useId();

  const dirty = editionLabel.trim().length > 0 || sourceFile !== null;

  const handleClose = () => {
    setEditionLabel("");
    setSourceFile(null);
    onClose();
  };

  const uploadEditionMutation = useResourceMutation({
    resource: {
      type: "none",
      reason:
        "Uploads a library edition source file and invalidates organization-scoped libraryKeys in onSuccess.",
    },
    mutationFn: async ({
      workId,
      trimmedLabel,
      file,
    }: {
      workId: string;
      trimmedLabel: string;
      file: File;
    }) => {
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
      handleClose();
      await onUploaded();
      stellaToast.success(uploadedLabel);
    },
    onError: (error) => {
      notifyUserError(error, t("common.unexpectedError"));
    },
  });

  const submit = () => {
    if (!work || !sourceFile || uploadEditionMutation.isPending) {
      return;
    }
    const trimmedLabel = editionLabel.trim();
    if (trimmedLabel.length === 0) {
      return;
    }
    uploadEditionMutation.mutate({
      workId: work.id,
      trimmedLabel,
      file: sourceFile,
    });
  };

  return (
    <Dialog
      onOpenChange={(open) => {
        if (!open) {
          handleClose();
        }
      }}
      open={work !== null}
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
            submit();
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
                  onChange={(event) => setEditionLabel(event.target.value)}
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
                  onFileChange={setSourceFile}
                />
              </div>
            </div>
          </DialogPanel>
          <DialogFooter>
            <DialogClose render={<Button variant="outline" />}>
              {t("common.cancel")}
            </DialogClose>
            <Button
              disabled={
                uploadEditionMutation.isPending ||
                editionLabel.trim().length === 0 ||
                sourceFile === null
              }
              disabledReason={t("internalLibrary.supportedFormatsHint")}
              type="submit"
            >
              {t("internalLibrary.uploadEdition")}
            </Button>
          </DialogFooter>
        </Form>
      </DialogPopup>
    </Dialog>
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
  const status = primaryEdition?.latestRevision
    ? presentLibraryRevisionStatus(primaryEdition.latestRevision)
    : null;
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
        isSelected ? "bg-muted/70" : "hover:bg-muted/35",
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
                <span className="bg-muted/70 text-muted-foreground text-2xs inline-flex shrink-0 items-center gap-1 rounded-sm px-1.5 py-0.5 font-medium">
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
                <span>{formatWorkKindLabel(work.workKind)}</span>
              )}
              {primaryEdition ? (
                <>
                  <span aria-hidden="true">·</span>
                  <TruncatedText className="max-w-52">
                    {primaryEdition.editionLabel}
                  </TruncatedText>
                  {fileFormat ? (
                    <>
                      <span aria-hidden="true">·</span>
                      <span className="text-2xs font-mono uppercase">
                        {fileFormat}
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
            {status?.showInList ? (
              <span className="text-muted-foreground flex items-center gap-1.5 text-xs">
                <StatusMark status={status.markStatus} />
                <span className="hidden sm:inline">{status.label}</span>
              </span>
            ) : null}

            <span className="text-muted-foreground hidden w-10 text-end text-xs tabular-nums md:inline">
              {publicationYear !== null ? String(publicationYear) : ""}
            </span>

            {showJurisdiction ? (
              <span className="text-muted-foreground text-2xs hidden w-9 text-center font-medium sm:inline">
                {work.jurisdiction ?? ""}
              </span>
            ) : null}
          </div>
        </span>
      </Button>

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
          {canOpenReader ? (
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
    </li>
  );
};

const LibraryCatalogueList = ({
  allWorksCount,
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
  onUploadEdition,
  onToggleCollection,
  onDeleteWork,
}: {
  allWorksCount: number;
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
  onUploadEdition: (work: LibraryInspectorWork) => void;
  onToggleCollection: (
    work: LibraryInspectorWork,
    collectionId: string,
  ) => void;
  onDeleteWork: (work: LibraryInspectorWork) => void;
}) => {
  const t = useTranslations();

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

  if (allWorksCount === 0) {
    return (
      <div className="bg-muted/15 mx-auto my-12 flex max-w-xl flex-col items-center justify-center gap-4 rounded-lg border border-dashed px-8 py-14 text-center">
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
    if (event.key === "Escape" && selectedWorkId !== null) {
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
  allWorksCount: number;
  knowledgeCounts: KnowledgeTabCounts;
  canCreate: boolean;
  isInspecting: boolean;
  searchQuery: string;
  sortBy: LibrarySort;
  onPickFiles: () => void;
  onOpenCreate: () => void;
  onSearchChange: (value: string) => void;
  onSortChange: (value: LibrarySort) => void;
}) => {
  const t = useTranslations();
  const format = useFormatter();

  const activeSortOption =
    LIBRARY_SORT_OPTIONS.find((option) => option.key === sortBy) ??
    LIBRARY_SORT_OPTIONS[0];
  const booksCountLabel = format.number(allWorksCount);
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
                  disabled={isInspecting}
                  disabledReason={t("internalLibrary.inspecting")}
                  size="xs"
                />
              }
            >
              <PlusIcon className="size-3.5" />
              {isInspecting
                ? t("internalLibrary.inspecting")
                : t("common.import")}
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
          aria-label={t("internalLibrary.searchBooksPlaceholder")}
          clearLabel={t("common.clearSearch")}
          groupClassName={COLLECTION_SEARCH_FIELD_CLASS}
          onValueChange={onSearchChange}
          placeholder={t("internalLibrary.searchBooksPlaceholder")}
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

const LibraryBooksFilterBar = ({
  scopeTitle,
  filteredCount,
  commentariesCount,
  referencesCount,
  processingCount,
  activeTab,
  jurisdictions,
  jurisdictionFilter,
  onTabChange,
  onJurisdictionChange,
}: {
  scopeTitle: string;
  filteredCount: number;
  commentariesCount: number;
  referencesCount: number;
  processingCount: number;
  activeTab: LibraryTab;
  jurisdictions: readonly string[];
  jurisdictionFilter: string;
  onTabChange: (tab: LibraryTab) => void;
  onJurisdictionChange: (value: string) => void;
}) => {
  const t = useTranslations();
  const format = useFormatter();

  return (
    <div className="flex flex-wrap items-center justify-between gap-2 border-b px-4 py-2">
      <div className="flex min-w-0 items-center gap-2">
        <TruncatedText className="text-xs font-medium">
          {scopeTitle}
        </TruncatedText>
        <span className="text-muted-foreground text-2xs tabular-nums">
          {format.number(filteredCount)}
        </span>
      </div>

      <div className="flex items-center gap-2">
        <div className="w-40 shrink-0">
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
            <SelectTrigger size="sm">
              <SelectValue />
            </SelectTrigger>
            <SelectPopup>
              <SelectItem value="all">{t("common.all")}</SelectItem>
              <SelectItem value="commentaries">
                {t("internalLibrary.commentariesTab")} (
                {format.number(commentariesCount)})
              </SelectItem>
              <SelectItem value="references">
                {t("internalLibrary.referencesTab")} (
                {format.number(referencesCount)})
              </SelectItem>
              {processingCount > 0 ? (
                <SelectItem value="processing">
                  {t("internalLibrary.processingTab")} (
                  {format.number(processingCount)})
                </SelectItem>
              ) : null}
            </SelectPopup>
          </Select>
        </div>

        {jurisdictions.length > 1 ? (
          <div className="w-28 shrink-0">
            <Select
              onValueChange={(val) => {
                if (typeof val === "string") {
                  onJurisdictionChange(val);
                }
              }}
              value={jurisdictionFilter}
            >
              <SelectTrigger size="sm">
                <SelectValue />
              </SelectTrigger>
              <SelectPopup>
                <SelectItem value="all">
                  {t("internalLibrary.allJurisdictions")}
                </SelectItem>
                {jurisdictions.map((jur) => (
                  <SelectItem key={jur} value={jur}>
                    {jur}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          </div>
        ) : null}
      </div>
    </div>
  );
};

const readableEditionOf = (work: LibraryInspectorWork) =>
  work.editions.find((edition) => edition.activeRevisionId !== null) ?? null;

const isWorkProcessing = (work: LibraryInspectorWork) =>
  work.editions.some((ed) => {
    const rev = ed.latestRevision;
    if (!rev) {
      return false;
    }
    return rev.parseStatus !== "ready" || rev.citationStatus !== "ready";
  });

type FilterAndSortWorksOptions<
  TWork extends LibraryInspectorWork & { updatedAt: string | Date },
> = {
  works: readonly TWork[];
  collections: readonly LibraryCollectionItem[];
  collectionScope: LibraryCollectionScope;
  activeTab: LibraryTab;
  jurisdictionFilter: string;
  searchQuery: string;
  sortBy: LibrarySort;
};

const filterAndSortWorks = <
  TWork extends LibraryInspectorWork & { updatedAt: string | Date },
>({
  works,
  collections,
  collectionScope,
  activeTab,
  jurisdictionFilter,
  searchQuery,
  sortBy,
}: FilterAndSortWorksOptions<TWork>) => {
  const queryMatcher = createSearchQueryMatcher(searchQuery);
  const scopeCollectionIds =
    collectionScope.kind === "collection"
      ? collectSubtreeIds(collectionScope.collectionId, collections)
      : null;
  return works
    .filter((work) => {
      if (collectionScope.kind === "unfiled" && work.collectionIds.length > 0) {
        return false;
      }
      if (
        scopeCollectionIds !== null &&
        !work.collectionIds.some((id) => scopeCollectionIds.has(id))
      ) {
        return false;
      }
      if (activeTab === "commentaries" && work.workKind !== "commentary") {
        return false;
      }
      if (activeTab === "references" && work.workKind === "commentary") {
        return false;
      }
      if (activeTab === "processing" && !isWorkProcessing(work)) {
        return false;
      }
      if (
        jurisdictionFilter !== "all" &&
        work.jurisdiction !== jurisdictionFilter
      ) {
        return false;
      }
      const statuteChip = formatStatuteEliChip(work.primaryActEli) ?? "";
      const haystack = [
        work.title,
        work.authors.join(" "),
        work.primaryActEli ?? "",
        statuteChip,
        ...work.editions.map((ed) => ed.editionLabel),
      ].join(" ");
      return queryMatcher(haystack);
    })
    .toSorted((a, b) => {
      if (sortBy === "title") {
        return compareCodeUnit(a.title, b.title);
      }
      if (sortBy === "year") {
        const yearA = a.editions.at(0)?.publicationYear ?? 0;
        const yearB = b.editions.at(0)?.publicationYear ?? 0;
        return yearB - yearA;
      }
      return new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime();
    });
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
      const supported = files.filter((file) =>
        /\.(?:docx|pdf|epub)$/iu.test(file.name),
      );
      if (supported.length === 0) {
        return null;
      }
      const filesPayload =
        supported.length === 1 && supported[0] ? supported[0] : supported;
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
      return { files: supported, plan: result.plan };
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
    onError: (error) => {
      notifyUserError(error, t("common.unexpectedError"));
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
    isUpdatingCollections: setWorkCollectionsMutation.isPending,
    handleToggleWorkCollection,
    handleAssignWorkToCollection,
  };
};

const MemberLibraryPage = () => {
  const t = useTranslations();
  const navigate = useNavigate();
  const user = useAuthenticatedUser();
  const organizationId = user.activeOrganizationId;
  const queryClient = useQueryClient();

  const worksQuery = useQuery(libraryWorksOptions(organizationId));
  const collectionsQuery = useQuery(libraryCollectionsOptions(organizationId));
  const worksView = queryView(worksQuery);
  const collectionsView = queryView(collectionsQuery);
  const canCreate = usePermissions({ libraryWork: ["create"] });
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
  const [jurisdictionFilter, setJurisdictionFilter] = useState<string>("all");
  const [sortBy, setSortBy] = useState<LibrarySort>("updated");
  const [selectedWorkId, setSelectedWorkId] = useState<string | null>(null);

  const [createOpen, setCreateOpen] = useState(false);
  const [uploadTarget, setUploadTarget] = useState<LibraryInspectorWork | null>(
    null,
  );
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

  if (worksQuery.isLoading) {
    return <LibraryPending />;
  }

  const allWorks = optionalArray(worksQuery.data?.items);
  const allCollections =
    collectionsView.type === "items"
      ? optionalArray(collectionsQuery.data?.items)
      : [];
  const collectionById = new Map(allCollections.map((col) => [col.id, col]));
  const jurisdictions = [
    ...new Set(
      allWorks
        .map((w) => w.jurisdiction)
        .filter((j): j is string => j !== null && j.length > 0),
    ),
  ].toSorted(compareCodeUnit);

  const processingCount = allWorks.filter(isWorkProcessing).length;
  const commentariesCount = allWorks.filter(
    (w) => w.workKind === "commentary",
  ).length;
  const referencesCount = allWorks.filter(
    (w) => w.workKind !== "commentary",
  ).length;

  const filteredWorks = filterAndSortWorks({
    works: allWorks,
    collections: allCollections,
    collectionScope,
    activeTab,
    jurisdictionFilter,
    searchQuery,
    sortBy,
  });

  const selectedWork =
    selectedWorkId !== null
      ? (allWorks.find((w) => w.id === selectedWorkId) ?? null)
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
        <div className="bg-background/90 border-primary pointer-events-none absolute inset-3 z-40 flex flex-col items-center justify-center gap-2 rounded-lg border-2 border-dashed backdrop-blur-xs">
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
        allWorksCount={allWorks.length}
        canCreate={canCreate}
        isInspecting={inspectDropMutation.isPending}
        knowledgeCounts={knowledgeCounts}
        onOpenCreate={() => setCreateOpen(true)}
        onPickFiles={handlePickFiles}
        onSearchChange={setSearchQuery}
        onSortChange={setSortBy}
        searchQuery={searchQuery}
        sortBy={sortBy}
      />

      <div className="flex min-h-0 flex-1">
        <LibraryCollectionsRail
          canCreate={canCreate}
          canDelete={canDelete}
          collections={allCollections}
          highlightedCollectionIds={highlightedCollectionIds}
          onDropFiles={(files, collectionId) => {
            setDropTargetCollectionId(collectionId);
            inspectDropMutation.mutate(files);
          }}
          onDropWork={(workId, targetCollectionId, { move }) => {
            const dragged = allWorks.find((w) => w.id === workId);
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
          works={allWorks}
        />

        <div className="flex min-w-0 flex-1 flex-col">
          <LibraryBooksFilterBar
            activeTab={activeTab}
            commentariesCount={commentariesCount}
            filteredCount={filteredWorks.length}
            jurisdictionFilter={jurisdictionFilter}
            jurisdictions={jurisdictions}
            onJurisdictionChange={setJurisdictionFilter}
            onTabChange={setActiveTab}
            processingCount={processingCount}
            referencesCount={referencesCount}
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
              allWorksCount={allWorks.length}
              canCreate={canCreate}
              canDelete={canDelete}
              collectionById={collectionById}
              collections={allCollections}
              filteredWorks={filteredWorks}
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
              onUploadEdition={(work) => setUploadTarget(work)}
              selectedWorkId={selectedWorkId}
              showJurisdiction={jurisdictions.length > 1}
              worksView={worksView}
            />
          </ScrollArea>
        </div>

        {selectedWork ? (
          <LibraryWorkInspector
            canCreate={canCreate}
            collections={allCollections}
            isUpdatingCollections={isUpdatingCollections}
            onClose={() => setSelectedWorkId(null)}
            onToggleCollection={handleToggleWorkCollection}
            onUploadEdition={(work) => setUploadTarget(work)}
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
        existingWorks={allWorks}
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

      <UploadEditionDialog
        onClose={() => setUploadTarget(null)}
        onUploaded={invalidate}
        work={uploadTarget}
      />

      <DestructiveConfirmDialog
        cancelLabel={t("common.cancel")}
        confirmLabel={t("common.delete")}
        confirmation={deleteTarget?.title ?? ""}
        description={t("internalLibrary.deleteConfirmDescription")}
        inputLabel={t("clauses.titleLabel")}
        onConfirm={() => {
          if (!deleteTarget || deleteWorkMutation.isPending) {
            return;
          }
          deleteWorkMutation.mutate(deleteTarget.id);
        }}
        onOpenChange={(open) => {
          if (!open) {
            setDeleteTarget(null);
          }
        }}
        open={deleteTarget !== null}
        title={t("internalLibrary.deleteConfirmTitle")}
      />
    </div>
  );
};

export const LibraryPage = () => (
  <KnowledgeMemberOnly pending={<LibraryPending />}>
    {() => <MemberLibraryPage />}
  </KnowledgeMemberOnly>
);
