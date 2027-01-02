import { useRef, useState } from "react";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { UseQueryResult } from "@tanstack/react-query";
import { Result } from "better-result";
import { useTranslations } from "use-intl";

import {
  VERSION_NOTES_UNREAD_ERROR_CODE,
  VERSION_PREDECESSOR_NOT_DOCX_ERROR_CODE,
} from "@stll/api-contract/error";
import { DOCUMENT_VERSION_ANNOTATION_LIMITS } from "@stll/api-contract/limits";
import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPanel,
  AlertDialogPopup,
  AlertDialogTitle,
} from "@stll/ui/alert-dialog";
import { BidiText } from "@stll/ui/bidi-text";
import { Button } from "@stll/ui/button";
import { DecisionBar } from "@stll/ui/decision-bar";
import { DisclosureChevron } from "@stll/ui/disclosure-chevron";
import { useExternalSyncEffect, useLatestCallback } from "@stll/ui/effects";
import { useIntersecting } from "@stll/ui/effects-dom";
import { ContextMenuSurface } from "@stll/ui/entity-actions";
import { openFilePicker } from "@stll/ui/file-picker";
import { Form } from "@stll/ui/form";
import {
  AiActionIcon,
  CheckIcon,
  DownloadIcon,
  EllipsisIcon,
  FileDiffIcon,
  GitCommitHorizontalIcon,
  HistoryIcon,
  Trash2Icon,
} from "@stll/ui/icons";
import { Input } from "@stll/ui/input";
import { Loader } from "@stll/ui/loader";
import { Menu, MenuItem, MenuPopup, MenuSeparator } from "@stll/ui/menu";
import { ScrollArea } from "@stll/ui/scroll-area";
import { TruncatedText } from "@stll/ui/truncated-text";
import { cn } from "@stll/ui/utils";

import type { CompareVersionSelection } from "@/components/inspector/compare-facet.logic";
import { downloadTabFile } from "@/components/inspector/file-download-service";
import { RecoveryDrafts } from "@/components/inspector/recovery-drafts";
import { useShowInDocument } from "@/components/inspector/use-show-in-document";
import { isMenuNavigationKey } from "@/components/menu-input-keys";
import { UnresolvedTrackedChanges } from "@/components/versions/unresolved-tracked-changes";
import { countUnresolvedTrackedChanges } from "@/components/versions/unresolved-tracked-changes.logic";
import type { VersionChangesState } from "@/components/versions/version-changes-view";
import type { VersionChanges } from "@/components/versions/version-changes.logic";
import { VersionEntry } from "@/components/versions/version-entry";
import { groupVersions } from "@/components/versions/version-groups.logic";
import { versionDisplayLabel } from "@/components/versions/version-label";
import { VersionSummaryBlock } from "@/components/versions/version-list";
import type { AsyncContent } from "@/components/versions/version-list";
import {
  EndingTextQuestion,
  useEndingText,
} from "@/components/workspaces/ending-text-question";
import { ConfirmDeletion } from "@/components/workspaces/row-delete-dialog";
import { useTextSubmission } from "@/hooks/use-text-submission";
import { getFormatter } from "@/i18n/i18n-store";
import { getAnalytics } from "@/lib/analytics/provider";
import { api } from "@/lib/api";
import { TOOLBAR_ROW_HEIGHT } from "@/lib/consts";
import { detached } from "@/lib/detached";
import { APIError, unwrapApiResponse } from "@/lib/errors/api";
import { notifyUserError } from "@/lib/errors/user-toast";
import { filesKeys } from "@/lib/files/queries";
import { useEntityVersionUpload } from "@/lib/files/use-entity-version-upload";
import {
  DAY_AND_MONTH_FORMAT,
  MEDIUM_DATE_FORMAT,
  MEDIUM_DATE_SHORT_TIME_FORMAT,
} from "@/lib/relative-time";
import { toSafeId } from "@/lib/safe-id";
import { isUnsavedTextRefusal } from "@/lib/workspaces/mutations/entities.logic";
import {
  type EntityVersion as Version,
  entityVersionsKeys,
  versionChangesOptions,
} from "@/lib/workspaces/queries/entity-versions";

const ERROR_CAPTURE = {
  handleDeleteVersion: {
    fingerprintKey: "VersionsSidebar.handleDeleteVersion:failure",
    scope: {
      type: "handler",
      handlerId: "VersionsSidebar.handleDeleteVersion:failure",
    },
  },
  handleSetLabel: {
    fingerprintKey: "VersionsSidebar.handleSetLabel:failure",
    scope: {
      type: "handler",
      handlerId: "VersionsSidebar.handleSetLabel:failure",
    },
  },
  handleRestore: {
    fingerprintKey: "VersionsSidebar.handleRestore:failure",
    scope: {
      type: "handler",
      handlerId: "VersionsSidebar.handleRestore:failure",
    },
  },
} as const;

export type { EntityVersion as Version } from "@/lib/workspaces/queries/entity-versions";

type VersionsSidebarProps = {
  workspaceId: string;
  entityId: string;
  currentFieldId: string;
  versions: Version[];
  currentVersionId: string | null;
  onSwitchVersion: (fieldId: string, versionId: string) => Promise<void> | void;
  /** Whether an older page exists to load above the current top. */
  hasOlderVersions?: boolean | undefined;
  /** True while an older page is being fetched + prepended. */
  isLoadingOlder?: boolean | undefined;
  /** True after an older-page fetch failed; pauses the auto-trigger so the
   *  sentinel cannot loop the request (the manual button still retries). */
  loadOlderError?: boolean | undefined;
  /** Fetch + prepend the page immediately older than the current top. */
  onLoadOlder?: (() => void | PromiseLike<void>) | undefined;
  /** Open document comparison within the version-history facet. */
  /** Opens the comparison, of the given two versions where the reader chose them. */
  onCompareVersions?:
    ((selection: CompareVersionSelection | null) => void) | undefined;
  /** Two or more versions exist, but not two DOCX files to compare. */
  compareNeedsDocx?: boolean | undefined;
};

/** `asks-again`: nothing was deleted, somebody saved text since the question. */
type VersionDeletionOutcome = "settled" | "asks-again";

type LabelPreset = {
  key: "draft" | "counterpartyReview" | "final" | "signed";
  color: string;
};

const LABEL_PRESETS: LabelPreset[] = [
  { key: "draft", color: "bg-foreground-disabled" },
  {
    key: "counterpartyReview",
    color: "bg-foreground-strong-muted dark:bg-foreground-strong-muted",
  },
  { key: "final", color: "bg-success dark:bg-success" },
  { key: "signed", color: "bg-warning" },
];

export const VersionsSidebar = ({
  workspaceId,
  entityId,
  currentFieldId,
  versions,
  currentVersionId,
  onSwitchVersion,
  hasOlderVersions = false,
  isLoadingOlder = false,
  loadOlderError = false,
  onLoadOlder,
  onCompareVersions,
  compareNeedsDocx = false,
}: VersionsSidebarProps) => {
  const t = useTranslations();

  const queryClient = useQueryClient();
  const { isUploading, upload } = useEntityVersionUpload({
    workspaceId,
    entityId,
  });

  // The viewport is the scrollable element of the Base UI ScrollArea
  // (forwarded via `viewportRef`), which is the IntersectionObserver root.
  const viewportRef = useRef<HTMLDivElement>(null);
  const sentinelRef = useRef<HTMLDivElement>(null);
  const canLoadOlder = hasOlderVersions && onLoadOlder !== undefined;
  const triggerLoadOlder = useLatestCallback(() => {
    detached(onLoadOlder?.(), "versions-sidebar.load-older");
  });

  // Drive the trigger from an end-of-list sentinel: when it scrolls into view
  // (with a buffer) and an older page exists, fetch it. The observer
  // re-arms each render so it tracks the latest `canLoadOlder` /
  // `isLoadingOlder` without firing while a fetch is in flight.
  // `loadOlderError` keeps the observer detached after a failure so it
  // cannot loop the request; the manual button is the only retry path.
  useExternalSyncEffect(() => {
    const root = viewportRef.current;
    const target = sentinelRef.current;
    if (!root || !target || !canLoadOlder || isLoadingOlder || loadOlderError) {
      return undefined;
    }

    const observer = new IntersectionObserver(
      (entries) => {
        const entry = entries.at(-1);
        if (!entry?.isIntersecting) {
          return;
        }
        triggerLoadOlder();
      },
      { root, rootMargin: "0px 0px 240px 0px" },
    );

    observer.observe(target);
    return () => observer.disconnect();
    // Re-arm on paging state AND when the bound load callback changes:
    // its identity changes on entity switch, so this stops the observer
    // from fetching the previous entity's older page into the current
    // list.
  }, [canLoadOlder, isLoadingOlder, loadOlderError, triggerLoadOlder]);

  const invalidateVersions = async () => {
    await Promise.all([
      queryClient.invalidateQueries({
        queryKey: entityVersionsKeys.all({ workspaceId, entityId }),
      }),
      // Restore and delete rewrite the entity's current file bytes;
      // without this, open viewers keep the previous version's cached
      // buffer for the rest of the client-wide staleTime window.
      queryClient.invalidateQueries({ queryKey: filesKeys.all() }),
    ]);
  };

  const handleDeleteVersion = async (
    versionId: string,
    confirmedUnsavedText: string | undefined,
  ): Promise<VersionDeletionOutcome> => {
    const deletedVersion = versions.find((v) => v.id === versionId);
    const remaining = versions.filter((v) => v.id !== versionId);
    const switchTarget =
      remaining.find((v) => v.id === currentVersionId) ?? remaining.at(0);

    const requested = await Result.tryPromise(async () =>
      unwrapApiResponse(
        await api
          .entities({ workspaceId: toSafeId<"workspace">(workspaceId) })
          .entity({ entityId: toSafeId<"entity">(entityId) })
          .versions({ versionId: toSafeId<"entityVersion">(versionId) })
          .delete(
            confirmedUnsavedText === undefined ? {} : { confirmedUnsavedText },
          ),
      ),
    );
    if (Result.isError(requested)) {
      if (isUnsavedTextRefusal(requested.error.cause)) {
        return "asks-again";
      }
      getAnalytics().captureError(
        requested.error,
        ERROR_CAPTURE.handleDeleteVersion,
      );
      notifyUserError(requested.error, t("errors.actionFailed"));
      await invalidateVersions();
      return "settled";
    }

    await invalidateVersions();

    if (
      deletedVersion?.file?.fieldId === currentFieldId &&
      switchTarget?.file
    ) {
      await onSwitchVersion(switchTarget.file.fieldId, switchTarget.id);
    }
    return "settled";
  };

  /** Whether the label was saved; a refusal has already been reported. */
  const handleSetLabel = async (
    versionId: string,
    label: string | null,
  ): Promise<boolean> => {
    const requested = await Result.tryPromise(async () =>
      unwrapApiResponse(
        await api
          .entities({ workspaceId: toSafeId<"workspace">(workspaceId) })
          .entity({ entityId: toSafeId<"entity">(entityId) })
          .versions({ versionId: toSafeId<"entityVersion">(versionId) })
          .label.patch({
            label,
          }),
      ),
    );
    if (Result.isError(requested)) {
      getAnalytics().captureError(
        requested.error,
        ERROR_CAPTURE.handleSetLabel,
      );
      notifyUserError(requested.error, t("errors.actionFailed"));
    }

    await invalidateVersions();
    return Result.isOk(requested);
  };

  const handleRestore = async (versionId: string) => {
    const requested = await Result.tryPromise(async () =>
      unwrapApiResponse(
        await api
          .entities({ workspaceId: toSafeId<"workspace">(workspaceId) })
          .entity({ entityId: toSafeId<"entity">(entityId) })
          .versions({ versionId: toSafeId<"entityVersion">(versionId) })
          .restore.post({}),
      ),
    );
    if (Result.isError(requested)) {
      getAnalytics().captureError(requested.error, ERROR_CAPTURE.handleRestore);
      notifyUserError(requested.error, t("errors.actionFailed"));
    }

    await invalidateVersions();
  };

  const handleDownload = async (fieldId: string, fileName: string) => {
    await downloadTabFile({
      content: "version",
      workspaceId,
      fieldId,
      fileName,
      variant: "original",
      onError: (message, error) => {
        notifyUserError(error, message);
      },
    });
  };

  const buildSummarize =
    (versionId: string, fieldId: string) =>
    async (): Promise<string | null> => {
      const response = await api
        .entities({ workspaceId: toSafeId<"workspace">(workspaceId) })
        .entity({ entityId: toSafeId<"entity">(entityId) })
        .versions({ versionId: toSafeId<"entityVersion">(versionId) })
        .summarize.post(
          {},
          {
            query: { fieldId: toSafeId<"field">(fieldId) },
          },
        );
      return unwrapApiResponse(response).summary;
    };

  // Newest first, so the current version opens at the top and older pages
  // extend the list downward. The upload sits in the same bottom-row slot as
  // "Extract entity type" on the metadata facet so the two facets share the
  // same footer pattern.
  const orderedVersions = [...versions].toSorted(
    (a, b) => b.versionNumber - a.versionNumber,
  );
  const previousIds = new Map(
    orderedVersions.map((version, index) => [
      version.id,
      orderedVersions.at(index + 1)?.id ?? null,
    ]),
  );
  const groups = groupVersions({
    versions: orderedVersions,
    staysInSight: (version) =>
      version.id === currentVersionId ||
      version.file?.fieldId === currentFieldId ||
      version.versionNumber === 1 ||
      countUnresolvedTrackedChanges(version.unresolvedTrackedChanges) > 0,
  });
  const current = versions.find(({ id }) => id === currentVersionId);
  const compareWithCurrent = (version: Version) =>
    onCompareVersions !== undefined &&
    version.id !== currentVersionId &&
    version.file?.mimeType === DOCX_MIME_TYPE &&
    current?.file?.mimeType === DOCX_MIME_TYPE
      ? () =>
          onCompareVersions({
            baseVersionId: version.id,
            targetVersionId: current.id,
          })
      : undefined;
  const renderVersion = (version: Version) => (
    <VersionItem
      canDelete={versions.length > 1}
      currentFieldId={currentFieldId}
      currentVersionId={currentVersionId}
      entityId={entityId}
      key={version.id}
      onCompare={compareWithCurrent(version)}
      onDelete={handleDeleteVersion}
      onDownload={(fid) => {
        const file = version.file;
        if (!file) {
          return;
        }
        detached(
          handleDownload(fid, file.uploadedFileName ?? file.fileName),
          "versions-sidebar.download",
        );
      }}
      onRestore={(vid) => {
        detached(handleRestore(vid), "versions-sidebar.restore");
      }}
      onSetLabel={handleSetLabel}
      onSwitchVersion={onSwitchVersion}
      previousVersionId={previousIds.get(version.id) ?? null}
      summarize={
        version.file?.mimeType === DOCX_MIME_TYPE
          ? buildSummarize(version.id, version.file.fieldId)
          : null
      }
      version={version}
      workspaceId={workspaceId}
    />
  );

  return (
    <div className="flex h-full flex-col">
      {/* Version list */}
      <ScrollArea className="flex-1" viewportRef={viewportRef}>
        <RecoveryDrafts entityId={entityId} workspaceId={workspaceId} />
        <ol className="flex flex-col gap-3 p-3">
          {groups.map((group) =>
            group.type === "version" ? (
              renderVersion(group.version)
            ) : (
              <VersionsBetween key={group.id} versions={group.versions}>
                {group.versions.map(renderVersion)}
              </VersionsBetween>
            ),
          )}
        </ol>
        {canLoadOlder && (
          <LoadOlderVersions
            isLoadingOlder={isLoadingOlder}
            loadOlderError={loadOlderError}
            onLoadOlder={triggerLoadOlder}
            ref={sentinelRef}
          />
        )}
      </ScrollArea>

      {/* Footer row — version operations stay in the history facet.
       *  Each action uses the same quiet toolbar pattern: ghost button,
       *  leading icon, label.
       *  `flex-1` is mandatory; without it the Button base's
       *  `inline-flex shrink-0` keeps the click target at content
       *  width, so hovering the empty right portion of the row
       *  doesn't register. */}
      <div className={cn("flex shrink-0 border-t", TOOLBAR_ROW_HEIGHT)}>
        {(onCompareVersions !== undefined || compareNeedsDocx) && (
          <Button
            className="text-muted-foreground hover:text-foreground hover:bg-accent flex h-full min-w-0 flex-1 justify-start gap-2 rounded-none border-0 border-e px-3 font-normal before:rounded-none"
            disabled={onCompareVersions === undefined}
            disabledReason={t("fileDetail.compareDocxOnly")}
            onClick={() => onCompareVersions?.(null)}
            type="button"
            variant="ghost"
          >
            <FileDiffIcon className="size-4 shrink-0" />
            <TruncatedText>
              {t(
                onCompareVersions === undefined
                  ? "fileDetail.compareDocxOnly"
                  : "fileDetail.compare",
              )}
            </TruncatedText>
          </Button>
        )}
        <Button
          className="text-muted-foreground hover:text-foreground hover:bg-accent flex h-full min-w-0 flex-1 justify-start gap-2 rounded-none border-0 px-3 font-normal before:rounded-none"
          disabled={isUploading}
          disabledReason={t("workspaces.files.uploading")}
          onClick={() => {
            openFilePicker({
              accept: ".docx,.pdf,.doc",
              onPick: ([file]) => {
                detached(upload(file), "versions-sidebar.upload-version");
              },
            });
          }}
          type="button"
          variant="ghost"
        >
          <GitCommitHorizontalIcon className="size-4" />
          <TruncatedText>{t("fileDetail.uploadNewVersion")}</TruncatedText>
        </Button>
      </div>
    </div>
  );
};

// -- Load-older paging affordance --

type LoadOlderVersionsProps = {
  isLoadingOlder: boolean;
  loadOlderError: boolean;
  onLoadOlder: () => void;
  ref: React.Ref<HTMLDivElement>;
};

/**
 * End-of-list paging affordance. The `div` is the IntersectionObserver
 * target that auto-loads when scrolled near; the button is the manual,
 * keyboard-accessible fallback. While a page is in flight it shows a
 * spinner instead so the observer (re-armed only when idle) cannot
 * stack requests; after a failure it surfaces the error and the button
 * stays the only retry path.
 */
const LoadOlderVersions = ({
  isLoadingOlder,
  loadOlderError,
  onLoadOlder,
  ref,
}: LoadOlderVersionsProps) => {
  const t = useTranslations();

  if (isLoadingOlder) {
    return (
      <div className="flex justify-center py-1" ref={ref}>
        <span
          aria-busy="true"
          className="text-muted-foreground flex items-center gap-2 text-xs"
          role="status"
        >
          <Loader className="size-3.5" size="sm" variant="decorative" />
          {t("common.loading")}
        </span>
      </div>
    );
  }

  return (
    <div className="flex flex-col items-center gap-1 py-1" ref={ref}>
      {loadOlderError && (
        <span className="text-destructive text-xs">
          {t("common.somethingWentWrong")}
        </span>
      )}
      <Button onClick={onLoadOlder} size="sm" variant="ghost">
        {t("common.loadMore")}
      </Button>
    </div>
  );
};

// -- Version item with context menu --

/** When the version was written: an imported one keeps its own date. */
const savedAtOf = ({ createdAt, importOrigin }: Version) =>
  importOrigin?.modifiedAt ?? importOrigin?.createdAt ?? createdAt;

type VersionItemProps = {
  version: Version;
  currentFieldId: string;
  currentVersionId: string | null;
  entityId: string;
  canDelete: boolean;
  previousVersionId: string | null;
  summarize: (() => Promise<string | null>) | null;
  onSwitchVersion: (fieldId: string, versionId: string) => Promise<void> | void;
  onDelete: (
    versionId: string,
    confirmedUnsavedText: string | undefined,
  ) => Promise<VersionDeletionOutcome>;
  workspaceId: string;
  onSetLabel: (versionId: string, label: string | null) => Promise<boolean>;
  onRestore: (versionId: string) => void;
  onDownload: (fieldId: string) => void;
  onCompare: (() => void) | undefined;
};

const VersionItem = ({
  version,
  entityId,
  currentFieldId,
  currentVersionId,
  canDelete,
  previousVersionId,
  summarize,
  onSwitchVersion,
  onDelete,
  onSetLabel,
  onRestore,
  onDownload,
  onCompare,
  workspaceId,
}: VersionItemProps) => {
  const t = useTranslations();
  const isSelected = version.file?.fieldId === currentFieldId;
  const isCurrent = version.id === currentVersionId;
  const [deletion, setDeletion] = useState<VersionDeletion>({
    status: "closed",
  });
  const deleteVersion = async (confirmedUnsavedText: string | undefined) => {
    const outcome = await onDelete(version.id, confirmedUnsavedText);
    if (outcome === "asks-again") {
      setDeletion((asked) => ({
        status: "open",
        question: asked.status === "closed" ? 2 : asked.question + 1,
      }));
    }
  };
  const [contextAnchor, setContextAnchor] = useState<{
    getBoundingClientRect: () => DOMRect;
  } | null>(null);
  const isContextOpen = contextAnchor !== null;
  const [isRestoring, setIsRestoring] = useState(false);

  const [element, setElement] = useState<HTMLLIElement | null>(null);
  const isNear = useIntersecting(element, { once: true, rootMargin: "200px" });
  const hasText = version.file?.mimeType === DOCX_MIME_TYPE;
  const inDocument = useShowInDocument({ entityId, fieldId: currentFieldId });
  const changesKey = {
    workspaceId,
    entityId,
    versionId: version.id,
    fieldId: version.file?.fieldId ?? "",
    previousVersionId: previousVersionId ?? "",
  };
  const changes = useQuery({
    ...versionChangesOptions(changesKey),
    enabled: isNear && hasText && previousVersionId !== null,
  });
  const origin = version.importOrigin;
  const savedAt = savedAtOf(version);
  const savedBy = origin?.authorName ?? version.author?.name ?? null;

  const saveLabel = async (label: string) =>
    await onSetLabel(version.id, label);

  return (
    <>
      <ContextMenuSurface
        onOpenContextMenu={({ anchor }) => setContextAnchor(anchor)}
      >
        <VersionEntry
          actions={
            <Button
              aria-expanded={isContextOpen}
              aria-haspopup="menu"
              aria-label={t("fileDetail.versionActions", {
                version: String(version.versionNumber),
              })}
              onClick={({ currentTarget }) => setContextAnchor(currentTarget)}
              size="icon-xs"
              variant="muted"
            >
              <EllipsisIcon className="size-3.5" />
            </Button>
          }
          byline={[
            savedBy,
            getFormatter().dateTime(
              new Date(savedAt),
              MEDIUM_DATE_SHORT_TIME_FORMAT,
            ),
          ]
            .filter((part) => part !== null)
            .join(" · ")}
          changes={changesView(changes, hasText && previousVersionId !== null, {
            inDocument,
            source: changesKey,
          })}
          details={
            <VersionDetails
              isCurrent={isCurrent}
              onCompare={onCompare}
              onDownload={onDownload}
              onRestore={() => setIsRestoring(true)}
              summarize={previousVersionId === null ? null : summarize}
              version={version}
            />
          }
          isCurrent={isCurrent}
          isOpen={isSelected}
          name={
            versionDisplayLabel(version, t) ??
            (version.versionNumber === 1 ? t("fileDetail.firstVersion") : null)
          }
          onOpen={
            version.file === null
              ? null
              : () => {
                  if (version.file) {
                    detached(
                      onSwitchVersion(version.file.fieldId, version.id),
                      "versions-sidebar.switch-version",
                    );
                  }
                }
          }
          ref={setElement}
          versionNumber={version.versionNumber}
          warning={
            countUnresolvedTrackedChanges(version.unresolvedTrackedChanges) >
            0 ? (
              <UnresolvedTrackedChanges
                className="text-warning-foreground text-xs text-pretty"
                counts={version.unresolvedTrackedChanges}
              />
            ) : undefined
          }
        />
      </ContextMenuSurface>

      <Menu
        open={isContextOpen}
        onOpenChange={(o) => {
          if (!o) {
            setContextAnchor(null);
          }
        }}
      >
        <MenuPopup anchor={contextAnchor ?? undefined}>
          {/* Label presets with color dots */}
          {LABEL_PRESETS.map((preset) => {
            const label = t(`fileDetail.labelPresets.${preset.key}`);
            const isActive = version.label === label;
            return (
              <MenuItem
                key={preset.key}
                onClick={() => {
                  detached(
                    onSetLabel(version.id, isActive ? null : label),
                    "versions-sidebar.set-label",
                  );
                }}
              >
                <span
                  className={cn("size-2.5 shrink-0 rounded-full", preset.color)}
                />
                {label}
                {isActive && <CheckIcon className="ms-auto size-3" />}
              </MenuItem>
            );
          })}

          <div className="px-2 py-1.5">
            <VersionLabelForm
              onSaved={() => setContextAnchor(null)}
              onSubmit={saveLabel}
            />
          </div>

          <MenuSeparator />

          {/* Download */}
          {version.file !== null && (
            <MenuItem
              onClick={() => {
                // SAFETY: guarded by version.file !== null above
                onDownload(version.file?.fieldId ?? "");
              }}
            >
              <DownloadIcon />
              {t("common.download")}
            </MenuItem>
          )}

          {/* Restore */}
          {!isCurrent && (
            <MenuItem onClick={() => setIsRestoring(true)}>
              <HistoryIcon />
              {t("clauses.restoreVersion")}
            </MenuItem>
          )}

          {/* Delete */}
          {canDelete && (
            <>
              <MenuSeparator />
              <MenuItem
                onClick={() => setDeletion({ status: "open", question: 1 })}
                variant="destructive"
              >
                <Trash2Icon />
                {t("fileDetail.deleteVersion")}
              </MenuItem>
            </>
          )}
        </MenuPopup>
      </Menu>
      {/* Outside the menu so the menu can close under the confirmation. */}
      <AlertDialog onOpenChange={setIsRestoring} open={isRestoring}>
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {t("fileDetail.restoreQuestion", {
                version: String(version.versionNumber),
              })}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {t("fileDetail.restoreKeepsVersions")}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <DecisionBar
              cancel={
                <AlertDialogClose render={<Button variant="ghost" />}>
                  {t("common.cancel")}
                </AlertDialogClose>
              }
              footer
              main={
                <AlertDialogClose
                  onClick={() => onRestore(version.id)}
                  render={<Button />}
                >
                  {t("clauses.restoreVersion")}
                </AlertDialogClose>
              }
            />
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
      {deletion.status !== "closed" && (
        <VersionDeleteDialog
          onClose={() =>
            setDeletion({ status: "closing", question: deletion.question })
          }
          onClosed={() =>
            setDeletion((asked) =>
              asked.status === "closing" ? { status: "closed" } : asked,
            )
          }
          onConfirm={(confirmedUnsavedText) =>
            detached(
              deleteVersion(confirmedUnsavedText),
              "versions-sidebar.delete",
            )
          }
          open={deletion.status === "open"}
          question={deletion.question}
          versionId={version.id}
          versionNumber={version.versionNumber}
          workspaceId={workspaceId}
        />
      )}
    </>
  );
};

type ReadyChanges = Extract<VersionChangesState, { status: "ready" }>;

const changesView = (
  query: UseQueryResult<{ changes: VersionChanges }, unknown>,
  canCompare: boolean,
  reading: Pick<ReadyChanges, "inDocument" | "source">,
): VersionChangesState => {
  if (!canCompare) {
    return { status: "none" };
  }
  if (query.data !== undefined) {
    return { status: "ready", changes: query.data.changes, ...reading };
  }
  if (!query.isError) {
    return { status: "loading" };
  }
  return APIError.is(query.error) &&
    query.error.code === VERSION_PREDECESSOR_NOT_DOCX_ERROR_CODE
    ? { status: "incomparable" }
    : { status: "failed" };
};

type VersionDetailsProps = {
  version: Version;
  isCurrent: boolean;
  summarize: (() => Promise<string | null>) | null;
  onCompare: (() => void) | undefined;
  onRestore: () => void;
  onDownload: (fieldId: string) => void;
};

/** What only the open version shows: where it came from and what to do next. */
const VersionDetails = ({
  version,
  isCurrent,
  summarize,
  onCompare,
  onRestore,
  onDownload,
}: VersionDetailsProps) => {
  const t = useTranslations();
  const [summary, setSummary] = useState<AsyncContent<string | null>>({
    status: "idle",
  });
  const { file, importOrigin } = version;
  const showSummary = async () => {
    if (!summarize) {
      return;
    }
    setSummary({ status: "loading" });
    const written = await Result.tryPromise(summarize);
    if (Result.isOk(written)) {
      setSummary({ status: "ready", value: written.value });
      return;
    }
    const { cause } = written.error;
    setSummary(
      APIError.is(cause) && cause.code === VERSION_NOTES_UNREAD_ERROR_CODE
        ? { status: "error", message: t("fileDetail.notesUnread") }
        : { status: "error" },
    );
  };
  return (
    <>
      {version.description !== null && (
        <p className="text-sm text-pretty wrap-anywhere" dir="auto">
          {version.description}
        </p>
      )}
      <div className="text-muted-foreground flex flex-col gap-0.5 text-xs">
        {importOrigin !== null && (
          <span>
            {t("fileDetail.importedOn", {
              date: getFormatter().dateTime(
                new Date(version.createdAt),
                MEDIUM_DATE_FORMAT,
              ),
              name: version.author?.name ?? importOrigin.source,
            })}
          </span>
        )}
        {file !== null && file.uploadedFileName !== null && (
          <span className="wrap-anywhere">
            {t("fileDetail.uploadedAs", { name: file.uploadedFileName })}
          </span>
        )}
        {version.stamp !== null && (
          <span>
            {t("common.documentReference")}{" "}
            <BidiText as="span" className="wrap-anywhere" direction="ltr">
              {version.stamp}
            </BidiText>
          </span>
        )}
      </div>
      <VersionSummaryBlock state={summary} />
      <div className="flex flex-wrap items-center gap-1.5">
        {onCompare !== undefined && (
          <Button onClick={onCompare} size="sm" variant="outline">
            {t("fileDetail.compareWithCurrent")}
          </Button>
        )}
        {!isCurrent && (
          <Button onClick={onRestore} size="sm" variant="outline">
            {t("clauses.restoreVersion")}
          </Button>
        )}
        {isCurrent && file !== null && (
          <Button
            onClick={() => onDownload(file.fieldId)}
            size="sm"
            variant="outline"
          >
            {t("common.download")}
          </Button>
        )}
        {summarize !== null && summary.status !== "ready" && (
          <Button
            disabled={summary.status === "loading"}
            disabledReason={t("common.loading")}
            onClick={() =>
              detached(showSummary(), "versions-sidebar.summarize")
            }
            size="sm"
            variant="ghost"
          >
            <AiActionIcon className="size-3.5" />
            {t("common.summarizeChanges")}
          </Button>
        )}
      </div>
    </>
  );
};

type VersionsBetweenProps = {
  /** Newest first. */
  versions: readonly Version[];
  children: React.ReactNode;
};

/** Ordinary saves between two named versions. */
const VersionsBetween = ({ versions, children }: VersionsBetweenProps) => {
  const t = useTranslations();
  const [isOpen, setIsOpen] = useState(false);
  const newest = versions.at(0);
  const oldest = versions.at(-1);
  const dates =
    newest !== undefined && oldest !== undefined
      ? getFormatter().dateTimeRange(
          new Date(savedAtOf(oldest)),
          new Date(savedAtOf(newest)),
          DAY_AND_MONTH_FORMAT,
        )
      : "";
  return (
    <li>
      <Button
        aria-expanded={isOpen}
        onClick={() => setIsOpen(!isOpen)}
        size="sm"
        variant="muted"
      >
        <DisclosureChevron className="size-3.5" open={isOpen} />
        {t("fileDetail.versionsBetween", { count: versions.length, dates })}
      </Button>
      {isOpen && <ol className="flex flex-col gap-3 pt-2">{children}</ol>}
    </li>
  );
};

type VersionDeletion =
  | { status: "closed" }
  /** `question` counts how often it was asked; a refusal asks once more. */
  | { status: "open" | "closing"; question: number };

type VersionDeleteDialogProps = {
  onClose: () => void;
  /** After the closing motion. */
  onClosed: () => void;
  onConfirm: (confirmedUnsavedText: string | undefined) => void;
  open: boolean;
  question: number;
  versionId: string;
  versionNumber: number;
  workspaceId: string;
};

const VersionDeleteDialog = ({
  onClose,
  onClosed,
  onConfirm,
  open: isOpen,
  question,
  versionId,
  versionNumber,
  workspaceId,
}: VersionDeleteDialogProps) => {
  const t = useTranslations();
  const endingText = useEndingText({
    workspaceId,
    target: { type: "version", versionId },
    question,
  });
  return (
    <AlertDialog
      onOpenChange={(open) => {
        if (!open) {
          onClose();
        }
      }}
      onOpenChangeComplete={(open) => {
        if (!open) {
          onClosed();
        }
      }}
      open={isOpen}
    >
      <AlertDialogPopup>
        <AlertDialogHeader>
          <AlertDialogTitle>{t("fileDetail.deleteVersion")}</AlertDialogTitle>
          <AlertDialogDescription>
            {question > 1 && (
              <>
                {t("workspaces.endingText.nothingDeletedYet")}
                <br />
              </>
            )}
            {t("fileDetail.confirmDeleteVersion", {
              version: `v${versionNumber}`,
            })}
          </AlertDialogDescription>
        </AlertDialogHeader>
        {endingText.type !== "empty" && (
          <AlertDialogPanel>
            <EndingTextQuestion view={endingText} />
          </AlertDialogPanel>
        )}
        <AlertDialogFooter>
          <AlertDialogClose render={<Button variant="ghost" />}>
            {t("common.cancel")}
          </AlertDialogClose>
          <ConfirmDeletion endingText={endingText} onConfirm={onConfirm} />
        </AlertDialogFooter>
      </AlertDialogPopup>
    </AlertDialog>
  );
};

type VersionLabelFormProps = {
  /** Resolves to whether the label was saved. */
  onSubmit: (label: string) => Promise<boolean>;
  onSaved: () => void;
};

/** A custom label. The typed text stays until it is saved. It is free text in
 * any language; `Input` resolves its direction from the typed content. */
const VersionLabelForm = ({ onSubmit, onSaved }: VersionLabelFormProps) => {
  const t = useTranslations();
  const draft = useTextSubmission({ onSubmit, onAcknowledged: onSaved });

  return (
    <Form
      onSubmit={(event) => {
        event.preventDefault();
        if (draft.text.trim() !== "") {
          draft.save();
        }
      }}
    >
      <Input
        aria-label={t("fileDetail.label")}
        autoComplete="off"
        maxLength={DOCUMENT_VERSION_ANNOTATION_LIMITS.labelMaxLength}
        name="customLabel"
        onChange={(event) => draft.edit(event.target.value)}
        onKeyDown={(event) => {
          if (!isMenuNavigationKey(event.key, "field")) {
            event.stopPropagation();
          }
        }}
        placeholder={t("fileDetail.label")}
        size="sm"
        value={draft.text}
      />
    </Form>
  );
};
