import { useId, useMemo, useRef, useState } from "react";
import type { Dispatch, SetStateAction } from "react";

import { combine } from "@atlaskit/pragmatic-drag-and-drop/utils/combine";
import { queryOptions, useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "use-intl";

import {
  ENTITY_DELETE_MODE,
  FOLDER_NOT_EMPTY_REFUSAL_CODE,
} from "@stll/api-contract/entity-delete";
import { compareByLocale } from "@stll/collation";
import { mapWithConcurrency } from "@stll/concurrency";
import { Button } from "@stll/ui/button";
import { Checkbox } from "@stll/ui/checkbox";
import { DecisionBar } from "@stll/ui/decision-bar";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogFormState,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "@stll/ui/dialog";
import { DirectionalIcon } from "@stll/ui/directional-icon";
import {
  useExternalSyncEffect,
  useIsMounted,
  useLatestCallback,
} from "@stll/ui/effects";
import {
  ChevronDownIcon,
  ChevronRightIcon,
  RotateCcwIcon,
  Rows3Icon,
  SparklesIcon,
  Trash2Icon,
  TriangleAlertIcon,
} from "@stll/ui/icons";
import { Input } from "@stll/ui/input";
import { Loader } from "@stll/ui/loader";
import { Skeleton } from "@stll/ui/skeleton";
import { Textarea } from "@stll/ui/textarea";
import { stellaToast } from "@stll/ui/toast";
import { TruncatedText } from "@stll/ui/truncated-text";
import { cn } from "@stll/ui/utils";

import { contactPickerSearchOptions } from "@/components/contact-picker-queries";
import {
  withDragAnnouncementData,
  withDropAnnouncementData,
} from "@/components/drag-and-drop-live-region.logic";
import { EntityKindIcon } from "@/components/workspaces/entity-kind-icon";
import { useSingleFlight } from "@/hooks/use-single-flight";
import { useFormatter } from "@/i18n/formatting-context";
import { selectLoadedLang, useI18nStore } from "@/i18n/i18n-store";
import { useUserStorageState } from "@/lib/account/use-user-storage-state";
import { useAnalytics } from "@/lib/analytics/provider";
import { api } from "@/lib/api";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { useCreateContact } from "@/lib/contacts/mutations";
import { detached } from "@/lib/detached";
import {
  draggable,
  dropTargetForElements,
} from "@/lib/drag-and-drop/element-registration";
import { toAPIError, unwrapApiResponse } from "@/lib/errors/api";
import { userErrorFromThrown } from "@/lib/errors/user-safe";
import { notifyUserError } from "@/lib/errors/user-toast";
import { useIdempotentSubmit } from "@/lib/idempotency/use-idempotent-submit";
import type { ActionDescriptor } from "@/lib/organization/feature-access/action-capabilities.logic";
import { CapabilityAction } from "@/lib/organization/feature-access/capability-actions";
import { toSafeId } from "@/lib/safe-id";
import { useUpdateWorkspace } from "@/lib/workspaces/mutations";
import { workspacesKeys } from "@/lib/workspaces/queries";
import { entitiesKeys } from "@/lib/workspaces/queries/entities";
import { invalidateChangedEntities } from "@/lib/workspaces/queries/entity-refresh.logic";
import { resourceQueryOptions } from "@/lib/workspaces/resource-query-options";
import {
  buildFileNameSuggestions,
  normalizeFolderPath,
  normalizeSuggestedFileName,
} from "@/routes/_protected.workspaces/$workspaceId/-components/import-organizer.logic";
import type { FileNameSuggestion } from "@/routes/_protected.workspaces/$workspaceId/-components/import-organizer.logic";
import { OrganizerMatterFields } from "@/routes/_protected.workspaces/$workspaceId/-components/organizer-matter-fields";
import type { OrganizerMatterDraft } from "@/routes/_protected.workspaces/$workspaceId/-components/organizer-matter-fields";

type ExistingImportFolder = {
  entityId: string;
  name: string;
  path: string;
  parentId: string | null;
};

type ExistingOrganizerFile = {
  entityId: string;
  originalName: string;
  parentId: string | null;
  mimeType: string | null;
};

const ORGANIZE_ACTION = {
  capability: "ai",
  actionKind: "entities.suggest-placements",
} as const satisfies ActionDescriptor;

const decodeInstructions = (raw: string | null) => raw ?? "";
const encodeInstructions = (value: string) => value;

type ExistingFileOrganizerDialogProps = {
  workspaceId: string;
  files: ExistingOrganizerFile[];
  existingFolders: ExistingImportFolder[];
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Personal matter: also suggest a matter name and client to promote it. */
  suggestMatter?: boolean;
};

type ExistingOrganizerRow = FileNameSuggestion & {
  entityId: string;
  parentId: string | null;
  mimeType: string | null;
};

type SuggestionState =
  | { status: "generating" }
  | { status: "ready" }
  | { status: "failed"; error: unknown };

type OrganizerCache = {
  key: string;
  rows: ExistingOrganizerRow[];
  deleteFolders: FolderDeletionSuggestion[];
  matter: OrganizerMatterDraft | null;
  /** Files the suggestions judged by name alone. */
  nameOnlyCount: number;
};

type FolderPreviewNode = {
  name: string;
  path: string;
  children: Map<string, FolderPreviewNode>;
  rows: ExistingOrganizerRow[];
};

type FolderDeletionSuggestion = {
  entityId: string;
  folderPath: string;
  reason: string;
  selected: boolean;
};

/** Deletions of a run in flight at once; each takes the matter's lock. */
const FOLDER_DELETIONS_IN_FLIGHT = 4;

type DeleteEmptyFoldersOptions = {
  workspaceId: string;
  folders: readonly FolderDeletionSuggestion[];
};

/**
 * Deletes the folders that are still empty and returns those that are not:
 * something may have been filed in one since it was suggested. One request per
 * folder, so a folder that stays does not keep the others.
 */
const deleteEmptyFolders = async ({
  workspaceId,
  folders,
}: DeleteEmptyFoldersOptions): Promise<FolderDeletionSuggestion[]> => {
  const kept = await mapWithConcurrency({
    items: folders,
    limit: FOLDER_DELETIONS_IN_FLIGHT,
    operation: async (folder) => {
      const response = await api
        .entities({ workspaceId: toSafeId<"workspace">(workspaceId) })
        .delete({
          entityIds: [toSafeId<"entity">(folder.entityId)],
          mode: ENTITY_DELETE_MODE.onlyIfEmpty,
        });
      if (!response.error) {
        return [];
      }
      const error = toAPIError(response.error);
      if (error.code === FOLDER_NOT_EMPTY_REFUSAL_CODE) {
        return [folder];
      }
      throw error;
    },
  });
  return kept.flat();
};

type RowChangeSummary = {
  movedCount: number;
  renamedCount: number;
  unchangedCount: number;
};

const organizerRequestKey = (
  files: readonly ExistingOrganizerFile[],
  existingFolders: readonly ExistingImportFolder[],
) =>
  JSON.stringify({
    existingFolders: existingFolders.map((folder) => ({
      id: folder.entityId,
      name: folder.name,
      path: folder.path,
      parentId: folder.parentId,
    })),
    files: files.map((file) => ({
      id: file.entityId,
      name: file.originalName,
      parentId: file.parentId,
    })),
  });

export const ExistingFileOrganizerDialog = ({
  workspaceId,
  files,
  existingFolders,
  open,
  onOpenChange,
  suggestMatter = false,
}: ExistingFileOrganizerDialogProps) => {
  // An apply keeps running after it closes the dialog, so its guard lives
  // here: reopening the dialog cannot start a second one alongside it.
  const applyOnce = useSingleFlight();
  // AI results outlive one opening: reopening the dialog on the same files
  // shows them again without another call.
  const [cachedSuggestions, setCachedSuggestions] =
    useState<OrganizerCache | null>(null);
  const [showInstructions, setShowInstructions] = useState(false);
  const [showDeleteSection, setShowDeleteSection] = useState(true);
  const requestKey = organizerRequestKey(files, existingFolders);

  return (
    <Dialog onOpenChange={onOpenChange} open={open}>
      <DialogPopup className="max-w-3xl">
        {/* The popup mounts its content only while open, so the editable rows
            start over on each opening (from the cached AI result for these
            files, or the local suggestions), and again when the files change. */}
        <ExistingFileOrganizerBody
          applyOnce={applyOnce}
          cachedSuggestions={cachedSuggestions}
          existingFolders={existingFolders}
          files={files}
          key={requestKey}
          onCachedSuggestionsChange={setCachedSuggestions}
          onOpenChange={onOpenChange}
          onShowDeleteSectionChange={setShowDeleteSection}
          onShowInstructionsChange={setShowInstructions}
          open={open}
          requestKey={requestKey}
          showDeleteSection={showDeleteSection}
          showInstructions={showInstructions}
          suggestMatter={suggestMatter}
          workspaceId={workspaceId}
        />
      </DialogPopup>
    </Dialog>
  );
};

type ExistingFileOrganizerBodyProps = {
  applyOnce: ReturnType<typeof useSingleFlight>;
  workspaceId: string;
  files: ExistingOrganizerFile[];
  existingFolders: ExistingImportFolder[];
  open: boolean;
  onOpenChange: (open: boolean) => void;
  suggestMatter: boolean;
  requestKey: string;
  cachedSuggestions: OrganizerCache | null;
  onCachedSuggestionsChange: Dispatch<SetStateAction<OrganizerCache | null>>;
  showInstructions: boolean;
  onShowInstructionsChange: Dispatch<SetStateAction<boolean>>;
  showDeleteSection: boolean;
  onShowDeleteSectionChange: Dispatch<SetStateAction<boolean>>;
};

const ExistingFileOrganizerBody = ({
  applyOnce,
  workspaceId,
  files,
  existingFolders,
  open,
  onOpenChange,
  suggestMatter,
  requestKey,
  cachedSuggestions,
  onCachedSuggestionsChange: setCachedSuggestions,
  showInstructions,
  onShowInstructionsChange: setShowInstructions,
  showDeleteSection,
  onShowDeleteSectionChange: setShowDeleteSection,
}: ExistingFileOrganizerBodyProps) => {
  const submit = useIdempotentSubmit();
  const { activeOrganizationId } = useAuthenticatedUser();
  const createContact = useCreateContact();
  const updateWorkspace = useUpdateWorkspace();
  const isMounted = useIsMounted();
  // The AI result for these files when one is cached, else the local ones.
  const cachedForFiles =
    cachedSuggestions?.key === requestKey ? cachedSuggestions : null;
  const [matterDraft, setMatterDraft] = useState<OrganizerMatterDraft | null>(
    () => (suggestMatter && cachedForFiles ? cachedForFiles.matter : null),
  );
  const t = useTranslations();
  // organize-suggestions caps locale at 16 chars; send the base language.
  const locale = useI18nStore(selectLoadedLang);
  const format = useFormatter();
  const queryClient = useQueryClient();
  const analytics = useAnalytics();
  const { value: userInstructions, setValue: setUserInstructions } =
    useUserStorageState({
      baseKey: `stella.organize-suggestions.user-instructions.${workspaceId}`,
      area: "local",
      decode: decodeInstructions,
      encode: encodeInstructions,
    });
  const getSuggestionRequestContext = useLatestCallback(() => ({
    locale,
    userInstructions: userInstructions.trim(),
  }));
  const [suggestionState, setSuggestionState] = useState<SuggestionState>({
    status: "ready",
  });
  const [deleteFolders, setDeleteFolders] = useState<
    FolderDeletionSuggestion[]
  >(() => (cachedForFiles === null ? [] : cachedForFiles.deleteFolders));
  // Files the suggestions judged by name alone.
  const [nameOnlyCount, setNameOnlyCount] = useState(
    () => cachedForFiles?.nameOnlyCount ?? 0,
  );
  const suggestionRequestTokenRef = useRef(0);

  // oxlint-disable-next-line no-manual-memo/no-manual-memo -- load-bearing, without this memo boundary the React Compiler does not cache this value
  const folderByEntityId = useMemo(
    () => new Map(existingFolders.map((folder) => [folder.entityId, folder])),
    [existingFolders],
  );
  // oxlint-disable-next-line no-manual-memo/no-manual-memo -- load-bearing, without this memo boundary the React Compiler does not cache this value
  const fileByEntityId = useMemo(
    () => new Map(files.map((file) => [file.entityId, file])),
    [files],
  );
  // oxlint-disable-next-line no-manual-memo/no-manual-memo -- load-bearing, without this memo boundary the React Compiler does not cache this value
  const initialRows = useMemo(
    () =>
      buildFileNameSuggestions(
        files.map((file) => ({
          id: file.entityId,
          originalName: file.originalName,
        })),
      ).map((suggestion) => {
        const file = fileByEntityId.get(suggestion.id);
        const parentFolder = file?.parentId
          ? folderByEntityId.get(file.parentId)
          : undefined;
        return {
          detectedDate: suggestion.detectedDate,
          documentType: suggestion.documentType,
          entityId: suggestion.id,
          folderPath: parentFolder ? parentFolder.path : "",
          id: suggestion.id,
          mimeType: file?.mimeType ?? null,
          parentId: file?.parentId ?? null,
          originalName: suggestion.originalName,
          suggestedName: suggestion.suggestedName,
        };
      }),
    [files, fileByEntityId, folderByEntityId],
  );
  // The local suggestions show at once and stay actionable; the expensive AI
  // call runs only from the Generate/Regenerate handler below.
  const [rows, setRows] = useState<ExistingOrganizerRow[]>(
    () => cachedForFiles?.rows ?? initialRows,
  );

  const isGeneratingSuggestions = suggestionState.status === "generating";
  const selectedDeleteFolders = deleteFolders.filter(
    (folder) => folder.selected,
  );
  const canApply =
    suggestionState.status !== "generating" &&
    (rows.length > 0 || selectedDeleteFolders.length > 0);

  const getSuggestionRequestState = useLatestCallback(() => ({
    open,
    requestKey,
  }));
  const suggestionRequestFolders = existingFolders.map((folder) => ({
    entityId: toSafeId<"entity">(folder.entityId),
    name: folder.name,
    path: folder.path,
  }));
  const suggestionRequestFiles = files.map((file) => ({
    entityId: toSafeId<"entity">(file.entityId),
    originalName: file.originalName,
  }));

  const updateRow = (
    id: string,
    updates:
      | Pick<ExistingOrganizerRow, "folderPath">
      | Pick<ExistingOrganizerRow, "suggestedName">,
  ) => {
    setRows((current) =>
      current.map((row) => (row.id === id ? { ...row, ...updates } : row)),
    );
  };
  const updateFolderDeletion = (entityId: string, selected: boolean) => {
    setDeleteFolders((current) =>
      current.map((folder) =>
        folder.entityId === entityId ? { ...folder, selected } : folder,
      ),
    );
  };

  const moveFileToFolder = (rowId: string, targetFolderPath: string) => {
    const target = normalizeFolderPath(targetFolderPath);
    setRows((current) =>
      current.map((row) =>
        row.id === rowId ? { ...row, folderPath: target } : row,
      ),
    );
  };

  const moveFolder = (sourceFolderPath: string, targetFolderPath: string) => {
    const source = normalizeFolderPath(sourceFolderPath);
    const target = normalizeFolderPath(targetFolderPath);
    if (source.length === 0 || source === target) {
      return;
    }
    if (target === source || target.startsWith(`${source}/`)) {
      return;
    }
    const segments = source.split("/");
    const folderName = segments.at(-1);
    if (!folderName) {
      return;
    }
    const newPath =
      target.length === 0 ? folderName : `${target}/${folderName}`;
    if (newPath === source) {
      return;
    }
    setRows((current) =>
      current.map((row) => {
        const rowFolder = normalizeFolderPath(row.folderPath);
        if (rowFolder === source) {
          return { ...row, folderPath: newPath };
        }
        if (rowFolder.startsWith(`${source}/`)) {
          return {
            ...row,
            folderPath: `${newPath}${rowFolder.slice(source.length)}`,
          };
        }
        return row;
      }),
    );
  };

  const renameFolder = (folderPath: string, newName: string) => {
    const source = normalizeFolderPath(folderPath);
    if (source.length === 0) {
      return;
    }
    const sanitizedName = newName.replace(/\//gu, " ").trim();
    if (sanitizedName.length === 0) {
      return;
    }
    const segments = source.split("/");
    segments[segments.length - 1] = sanitizedName;
    const newPath = segments.join("/");
    if (newPath === source) {
      return;
    }
    setRows((current) =>
      current.map((row) => {
        const rowFolder = normalizeFolderPath(row.folderPath);
        if (rowFolder === source) {
          return { ...row, folderPath: newPath };
        }
        if (rowFolder.startsWith(`${source}/`)) {
          return {
            ...row,
            folderPath: `${newPath}${rowFolder.slice(source.length)}`,
          };
        }
        return row;
      }),
    );
  };

  const summary: RowChangeSummary = (() => {
    // Move and rename are counted independently: a file that both
    // moves and renames increments both "moved" and "renamed". Only
    // files that neither move nor rename count as "unchanged". The
    // three counts therefore do not sum to rows.length.
    let moved = 0;
    let renamed = 0;
    let unchanged = 0;
    for (const row of rows) {
      const file = fileByEntityId.get(row.entityId);
      const currentParentPath = file?.parentId
        ? (folderByEntityId.get(file.parentId)?.path ?? "")
        : "";
      const targetPath = normalizeFolderPath(row.folderPath);
      const targetName = normalizeSuggestedFileName(
        row.suggestedName,
        row.originalName,
      );
      const willMove = currentParentPath !== targetPath;
      const willRename = targetName !== row.originalName;
      if (willMove) {
        moved++;
      }
      if (willRename) {
        renamed++;
      }
      if (!willMove && !willRename) {
        unchanged++;
      }
    }
    return {
      movedCount: moved,
      renamedCount: renamed,
      unchangedCount: unchanged,
    };
  })();

  const handleApply = async () => {
    const rowsSnapshot = rows;
    const deleteSnapshot = selectedDeleteFolders;
    const existingFoldersSnapshot = existingFolders;
    const matterSnapshot = matterDraft;

    onOpenChange(false);

    const toastId = stellaToast.add({
      type: "loading",
      title: t("workspaces.importOrganizer.applying"),
    });

    const run = async () => {
      if (matterSnapshot) {
        const name = matterSnapshot.name.trim();
        if (name.length > 0) {
          await updateWorkspace.mutateAsync({
            workspaceId,
            update: { type: "name", value: name },
          });
        }
        const { client } = matterSnapshot;
        if (client) {
          let clientId = client.id;
          if (clientId === null) {
            const created = await createContact.mutateAsync({
              type: client.type,
              displayName: client.displayName,
            });
            clientId = created.id;
            // A retry after a failed client update reuses this contact
            // instead of creating it again.
            const createdClient = { ...client, id: created.id };
            setCachedSuggestions((cached) =>
              cached
                ? {
                    ...cached,
                    matter: { ...matterSnapshot, client: createdClient },
                  }
                : cached,
            );
          }
          await updateWorkspace.mutateAsync({
            workspaceId,
            update: {
              type: "clientId",
              value: clientId,
              expectedClientId: null,
            },
          });
        }
      }

      const folderIds = await ensureFolders({
        submit,
        workspaceId,
        rows: rowsSnapshot,
        existingFolders: existingFoldersSnapshot,
        locale,
      });

      for (const row of rowsSnapshot) {
        const folderPath = normalizeFolderPath(row.folderPath);
        const targetParentId = folderIds.get(folderPath) ?? null;
        const targetName = normalizeSuggestedFileName(
          row.suggestedName,
          row.originalName,
        );

        if (row.parentId !== targetParentId) {
          // oxlint-disable-next-line no-network-await-in-loop/no-network-await-in-loop -- ordered writes: the move must land before this row's rename, and the first failure stops the run with the remaining rows untouched
          const moveResponse = await api
            .entities({ workspaceId: toSafeId<"workspace">(workspaceId) })
            .move.patch({
              entityId: toSafeId<"entity">(row.entityId),
              parentId:
                targetParentId === null
                  ? null
                  : toSafeId<"entity">(targetParentId),
            });

          if (moveResponse.error) {
            throw toAPIError(moveResponse.error);
          }
        }

        if (targetName !== row.originalName) {
          // oxlint-disable-next-line no-network-await-in-loop/no-network-await-in-loop -- ordered writes: the rename follows this row's move; see above
          const renameResponse = await api
            .entities({ workspaceId: toSafeId<"workspace">(workspaceId) })
            .rename.patch({
              entityId: toSafeId<"entity">(row.entityId),
              name: targetName,
            });

          if (renameResponse.error) {
            throw toAPIError(renameResponse.error);
          }
        }
      }

      const usedFolderPaths = [
        ...new Set(
          rowsSnapshot.flatMap((row) => {
            const folderPath = normalizeFolderPath(row.folderPath);
            return folderPath ? [folderPath] : [];
          }),
        ),
      ];
      const unusedFolders: FolderDeletionSuggestion[] = [];
      for (const folder of deleteSnapshot) {
        const folderPath = normalizeFolderPath(folder.folderPath);
        const isStillUsed = usedFolderPaths.some(
          (path) => path === folderPath || path.startsWith(`${folderPath}/`),
        );
        if (!isStillUsed) {
          unusedFolders.push(folder);
        }
      }

      const keptFolders = await deleteEmptyFolders({
        workspaceId,
        folders: unusedFolders,
      });

      await Promise.all([
        invalidateChangedEntities({
          queryClient,
          workspaceId,
          entityIds: [
            ...rowsSnapshot.map((row) => row.entityId),
            ...unusedFolders.map((folder) => folder.entityId),
          ],
        }),
        queryClient.invalidateQueries({
          queryKey: workspacesKeys.overview(workspaceId),
        }),
      ]);
      return keptFolders;
    };

    await run()
      .then((keptFolders) => {
        stellaToast.update(toastId, {
          type: "success",
          title: t("workspaces.importOrganizer.organized"),
          ...(keptFolders.length > 0 && {
            description: t("workspaces.importOrganizer.foldersKept", {
              folders: format.list(
                keptFolders.map((folder) => folder.folderPath),
              ),
            }),
          }),
        });
        return;
      })
      .catch((error: unknown) => {
        analytics.captureError(error, {
          fingerprintKey: "ExistingFileOrganizerDialog.handleApply:failure",
          scope: {
            type: "handler",
            handlerId: "ExistingFileOrganizerDialog.handleApply:failure",
          },
        });
        notifyUserError(error, t("workspaces.importOrganizer.failed"), {
          toastId,
        });
      });
  };

  const requestAiSuggestions = async () => {
    const requestToken = suggestionRequestTokenRef.current + 1;
    suggestionRequestTokenRef.current = requestToken;
    setCachedSuggestions(null);
    setRows(initialRows);
    setDeleteFolders([]);
    setNameOnlyCount(0);
    setMatterDraft(null);
    setSuggestionState({ status: "generating" });

    try {
      const { locale: requestLocale, userInstructions: trimmedInstructions } =
        getSuggestionRequestContext();
      const data = await queryClient.query(
        resourceQueryOptions(
          queryOptions({
            queryKey: [
              ...entitiesKeys.all(workspaceId),
              "organize-suggestions",
              requestKey,
              suggestionRequestFolders,
              suggestionRequestFiles,
              requestLocale,
              trimmedInstructions,
              suggestMatter,
            ],
            queryFn: async ({ signal }) => {
              const entitiesApi = api.entities({
                workspaceId: toSafeId<"workspace">(workspaceId),
              });

              const response = await entitiesApi["organize-suggestions"].post(
                {
                  existingFolders: suggestionRequestFolders,
                  files: suggestionRequestFiles,
                  locale: requestLocale,
                  ...(suggestMatter ? { suggestMatter: true } : {}),
                  ...(trimmedInstructions.length > 0
                    ? { userInstructions: trimmedInstructions }
                    : {}),
                },
                { fetch: { signal } },
              );

              return unwrapApiResponse(response);
            },
          }),
          { type: "no-live-refresh" },
        ),
      );

      const aiSuggestions = new Map(
        data.suggestions.map((suggestion) => [suggestion.entityId, suggestion]),
      );
      const nextRows = initialRows.map((row) => {
        const suggestion = aiSuggestions.get(row.entityId);
        if (!suggestion) {
          return row;
        }
        return {
          detectedDate: suggestion.detectedDate,
          documentType: suggestion.documentType,
          entityId: row.entityId,
          folderPath: suggestion.folderPath,
          id: row.id,
          mimeType: row.mimeType,
          originalName: row.originalName,
          parentId: row.parentId,
          suggestedName: suggestion.suggestedName,
        };
      });
      const nextDeleteFolders = data.deleteFolders.map((folder) => ({
        entityId: folder.entityId,
        folderPath: folder.folderPath,
        reason: folder.reason,
        selected: true,
      }));
      const suggestedClient = suggestMatter ? data.matter?.client : undefined;
      const matchedClient = suggestedClient
        ? (
            await queryClient.query(
              contactPickerSearchOptions({
                organizationId: activeOrganizationId,
                q: suggestedClient.displayName,
                type: undefined,
              }),
            )
          ).find(
            (contact) =>
              contact.displayName.toLocaleLowerCase() ===
              suggestedClient.displayName.toLocaleLowerCase(),
          )
        : undefined;
      const draftClient = suggestedClient
        ? {
            id: matchedClient?.id ?? null,
            displayName:
              matchedClient?.displayName ?? suggestedClient.displayName,
            type: matchedClient?.type ?? suggestedClient.type,
          }
        : null;
      const nextMatterDraft = suggestMatter
        ? { name: data.matter?.name ?? "", client: draftClient }
        : null;
      const latestRequestState = getSuggestionRequestState();
      if (
        !isMounted() ||
        suggestionRequestTokenRef.current !== requestToken ||
        !latestRequestState.open ||
        latestRequestState.requestKey !== requestKey
      ) {
        return;
      }

      setRows(nextRows);
      setDeleteFolders(nextDeleteFolders);
      const nextNameOnlyCount = data.coverage.filter(
        (file) => file.basis === "name",
      ).length;
      setNameOnlyCount(nextNameOnlyCount);
      setMatterDraft(nextMatterDraft);
      setCachedSuggestions({
        key: requestKey,
        rows: nextRows,
        deleteFolders: nextDeleteFolders,
        matter: nextMatterDraft,
        nameOnlyCount: nextNameOnlyCount,
      });
      setSuggestionState({ status: "ready" });
    } catch (error) {
      const latestRequestState = getSuggestionRequestState();
      if (
        !isMounted() ||
        suggestionRequestTokenRef.current !== requestToken ||
        !latestRequestState.open ||
        latestRequestState.requestKey !== requestKey
      ) {
        return;
      }
      analytics.captureError(error, {
        fingerprintKey:
          "ExistingFileOrganizerDialog.requestAiSuggestions:failure",
        scope: {
          type: "handler",
          handlerId: "ExistingFileOrganizerDialog.requestAiSuggestions:failure",
        },
      });
      setSuggestionState({ status: "failed", error });
    }
  };
  const hasAiSuggestions = cachedSuggestions?.key === requestKey;
  const interactionsDisabled = isGeneratingSuggestions;

  return (
    <>
      <DialogFormState
        dirty={
          (rows.length > 0 &&
            JSON.stringify(rows) !== JSON.stringify(initialRows)) ||
          selectedDeleteFolders.length > 0
        }
        onDiscard={() => {
          setRows(initialRows);
          setDeleteFolders([]);
        }}
      />
      <DialogHeader>
        <DialogTitle>{t("workspaces.importOrganizer.title")}</DialogTitle>
        <DialogDescription>
          {t("workspaces.importOrganizer.description", {
            count: rows.length,
          })}
        </DialogDescription>
      </DialogHeader>
      <DialogPanel className="pt-0">
        <SummaryBar isGenerating={isGeneratingSuggestions} summary={summary} />
        {!isGeneratingSuggestions && nameOnlyCount > 0 && (
          <p className="text-muted-foreground text-sm">
            {t("workspaces.importOrganizer.nameOnly", { count: nameOnlyCount })}
          </p>
        )}
        <UserInstructionsSection
          disabled={false}
          expanded={showInstructions}
          onChange={setUserInstructions}
          onRegenerate={() => {
            detached(
              requestAiSuggestions(),
              "existing-file-organizer-dialog.request-ai-suggestions",
            );
          }}
          onToggle={() => setShowInstructions((current) => !current)}
          value={userInstructions}
        />
        {suggestionState.status === "failed" && (
          <FailureBanner
            disabled={false}
            error={suggestionState.error}
            onRetry={() => {
              detached(
                requestAiSuggestions(),
                "existing-file-organizer-dialog.request-ai-suggestions",
              );
            }}
          />
        )}
        {matterDraft && !isGeneratingSuggestions && (
          <OrganizerMatterFields
            disabled={interactionsDisabled}
            onChange={setMatterDraft}
            value={matterDraft}
          />
        )}
        {isGeneratingSuggestions ? (
          <OrganizerSkeleton />
        ) : (
          <OrganizerTreePreview
            disabled={interactionsDisabled}
            onMoveFile={moveFileToFolder}
            onMoveFolder={moveFolder}
            onRenameFolder={renameFolder}
            onUpdateRow={updateRow}
            rows={rows}
          />
        )}
        {deleteFolders.length > 0 && (
          <DeleteFoldersSection
            disabled={interactionsDisabled}
            expanded={showDeleteSection}
            folders={deleteFolders}
            onToggle={() => setShowDeleteSection((current) => !current)}
            onUpdate={updateFolderDeletion}
          />
        )}
      </DialogPanel>
      <DialogFooter>
        <DecisionBar
          footer
          start={
            !hasAiSuggestions && (
              <CapabilityAction action={ORGANIZE_ACTION} surface="control">
                {(unavailable) => (
                  <Button
                    disabled={isGeneratingSuggestions || rows.length === 0}
                    disabledReason={
                      isGeneratingSuggestions
                        ? t("common.loading")
                        : t("workspaces.importOrganizer.noFilesToOrganize")
                    }
                    onClick={() => {
                      detached(
                        requestAiSuggestions(),
                        "existing-file-organizer-dialog.request-ai-suggestions",
                      );
                    }}
                    type="button"
                    variant="outline"
                    {...unavailable}
                  >
                    {isGeneratingSuggestions ? (
                      <Loader label={t("common.loading")} size="sm" />
                    ) : (
                      <SparklesIcon />
                    )}
                    {t("workspaces.importOrganizer.generateAi")}
                  </Button>
                )}
              </CapabilityAction>
            )
          }
          others={[
            <Button
              key="cancel"
              onClick={() => onOpenChange(false)}
              type="button"
              variant="outline"
            >
              {t("common.cancel")}
            </Button>,
          ]}
          main={
            <Button
              disabled={isGeneratingSuggestions || !canApply}
              disabledReason={
                isGeneratingSuggestions
                  ? t("common.loading")
                  : t("workspaces.importOrganizer.noChangesToApply")
              }
              onClick={() =>
                detached(
                  applyOnce.run(handleApply),
                  "existing-file-organizer-dialog.apply",
                )
              }
              type="button"
            >
              <Rows3Icon />
              {t("workspaces.importOrganizer.apply")}
            </Button>
          }
        />
      </DialogFooter>
    </>
  );
};

type SummaryBarProps = {
  isGenerating: boolean;
  summary: RowChangeSummary;
};

const SummaryBar = ({ isGenerating, summary }: SummaryBarProps) => {
  const t = useTranslations();

  return (
    <div className="bg-muted-subtle mb-3 flex flex-wrap items-center gap-x-3 gap-y-1.5 rounded-md border px-3 py-2 text-sm">
      {isGenerating ? (
        <span
          aria-busy="true"
          className="text-muted-foreground flex items-center gap-2"
          role="status"
        >
          <Loader className="size-3.5" size="sm" variant="decorative" />
          {t("workspaces.importOrganizer.generating")}
        </span>
      ) : (
        <>
          <SummaryStat
            count={summary.movedCount}
            label={t("workspaces.importOrganizer.summaryToMove")}
            tone="primary"
          />
          <span className="bg-border h-3 w-px" />
          <SummaryStat
            count={summary.renamedCount}
            label={t("workspaces.importOrganizer.summaryToRename")}
            tone="primary"
          />
          <span className="bg-border h-3 w-px" />
          <SummaryStat
            count={summary.unchangedCount}
            label={t("workspaces.importOrganizer.summaryUnchanged")}
            tone="muted"
          />
        </>
      )}
    </div>
  );
};

type SummaryStatProps = {
  count: number;
  label: string;
  tone: "primary" | "muted";
};

const SummaryStat = ({ count, label, tone }: SummaryStatProps) => {
  const format = useFormatter();
  return (
    <span
      className={cn(
        "flex items-center gap-1.5",
        tone === "muted" && "text-muted-foreground",
      )}
    >
      <span className="font-medium tabular-nums">{format.number(count)}</span>
      <span className="text-muted-foreground">{label}</span>
    </span>
  );
};

type UserInstructionsSectionProps = {
  disabled: boolean;
  expanded: boolean;
  onChange: (value: string) => void;
  onRegenerate: () => void;
  onToggle: () => void;
  value: string;
};

const USER_INSTRUCTIONS_MAX = 1500;

const UserInstructionsSection = ({
  disabled,
  expanded,
  onChange,
  onRegenerate,
  onToggle,
  value,
}: UserInstructionsSectionProps) => {
  const t = useTranslations();
  const titleId = useId();
  const trimmed = value.trim();
  const summary =
    trimmed.length > 0
      ? trimmed.slice(0, 80) + (trimmed.length > 80 ? "…" : "")
      : t("workspaces.importOrganizer.instructionsEmpty");

  return (
    <div className="mb-3 rounded-md border">
      <div className="flex items-center gap-2 px-3 py-2 text-sm">
        <Button
          aria-expanded={expanded}
          className="min-w-0 flex-1"
          onClick={onToggle}
          variant="plain"
        >
          <span className="flex w-full min-w-0 items-center gap-2">
            {expanded ? (
              <ChevronDownIcon className="text-muted-foreground size-3.5 shrink-0" />
            ) : (
              <DirectionalIcon
                className="text-muted-foreground size-3.5 shrink-0"
                icon={ChevronRightIcon}
              />
            )}
            <span className="shrink-0 font-medium" id={titleId}>
              {t("workspaces.importOrganizer.instructionsTitle")}
            </span>
            {!expanded && (
              <TruncatedText className="text-muted-foreground text-xs">
                {summary}
              </TruncatedText>
            )}
          </span>
        </Button>
        {expanded && (
          <CapabilityAction action={ORGANIZE_ACTION} surface="control">
            {(unavailable) => (
              <Button
                disabled={disabled}
                disabledReason={t("common.loading")}
                onClick={onRegenerate}
                size="xs"
                type="button"
                variant="outline"
                {...unavailable}
              >
                <RotateCcwIcon className="size-3.5" />
                {t("common.regenerate")}
              </Button>
            )}
          </CapabilityAction>
        )}
      </div>
      {expanded && (
        <div className="border-t p-2">
          <Textarea
            aria-labelledby={titleId}
            className="min-h-16"
            disabled={disabled}
            maxLength={USER_INSTRUCTIONS_MAX}
            onChange={(event) => onChange(event.currentTarget.value)}
            placeholder={t(
              "workspaces.importOrganizer.instructionsPlaceholder",
            )}
            rows={2}
            value={value}
          />
        </div>
      )}
    </div>
  );
};

type FailureBannerProps = {
  disabled: boolean;
  error: unknown;
  onRetry: () => void;
};

const FailureBanner = ({ disabled, error, onRetry }: FailureBannerProps) => {
  const t = useTranslations();

  return (
    <div className="border-destructive/24 bg-destructive/8 mb-3 flex items-center justify-between gap-3 rounded-md border px-3 py-2 text-sm">
      <div className="text-foreground flex min-w-0 items-center gap-2">
        <TriangleAlertIcon className="text-destructive size-4 shrink-0" />
        <span>
          {userErrorFromThrown(error, t("errors.apiCodes.aiUnknown"))}
        </span>
      </div>
      <Button
        disabled={disabled}
        disabledReason={t("common.loading")}
        onClick={onRetry}
        size="xs"
        type="button"
        variant="outline"
      >
        {t("common.retry")}
      </Button>
    </div>
  );
};

const OrganizerSkeleton = () => (
  <div className="space-y-2 py-2" role="status" aria-busy="true">
    <div className="flex items-center gap-2">
      <Skeleton className="size-4" />
      <Skeleton className="h-4 w-40" />
    </div>
    <div className="ms-4 space-y-2">
      {[0, 1].map((index) => (
        <div className="space-y-1.5" key={index}>
          <div className="flex items-center gap-2">
            <Skeleton className="size-4" />
            <Skeleton className="h-3.5 w-64" />
          </div>
          <Skeleton className="ms-6 h-3 w-40" />
        </div>
      ))}
    </div>
    <div className="flex items-center gap-2">
      <Skeleton className="size-4" />
      <Skeleton className="h-4 w-32" />
    </div>
    <div className="ms-4 space-y-2">
      {[0, 1].map((index) => (
        <div className="space-y-1.5" key={index}>
          <div className="flex items-center gap-2">
            <Skeleton className="size-4" />
            <Skeleton className="h-3.5 w-72" />
          </div>
          <Skeleton className="ms-6 h-3 w-32" />
        </div>
      ))}
    </div>
  </div>
);

const ORGANIZER_DRAG_TYPE = "stella.organizer-drag";

type OrganizerDragData =
  | { type: typeof ORGANIZER_DRAG_TYPE; kind: "file"; rowId: string }
  | {
      type: typeof ORGANIZER_DRAG_TYPE;
      kind: "folder";
      folderPath: string;
    };

const isOrganizerDragData = (
  data: Record<string, unknown>,
): data is OrganizerDragData => data["type"] === ORGANIZER_DRAG_TYPE;

type OrganizerTreePreviewProps = {
  rows: ExistingOrganizerRow[];
  disabled: boolean;
  onUpdateRow: (
    id: string,
    updates:
      | Pick<ExistingOrganizerRow, "folderPath">
      | Pick<ExistingOrganizerRow, "suggestedName">,
  ) => void;
  onMoveFile: (rowId: string, targetFolderPath: string) => void;
  onMoveFolder: (sourceFolderPath: string, targetFolderPath: string) => void;
  onRenameFolder: (folderPath: string, newName: string) => void;
};

const OrganizerTreePreview = ({
  rows,
  disabled,
  onUpdateRow,
  onMoveFile,
  onMoveFolder,
  onRenameFolder,
}: OrganizerTreePreviewProps) => {
  const t = useTranslations();
  const locale = useI18nStore(selectLoadedLang);
  // oxlint-disable-next-line no-manual-memo/no-manual-memo -- load-bearing, without this memo boundary the React Compiler does not cache this value
  const root = useMemo(() => buildOrganizerTree(rows, locale), [rows, locale]);
  const containerRef = useRef<HTMLDivElement>(null);
  const [isRootOver, setIsRootOver] = useState(false);
  const handleMoveFile = useLatestCallback(onMoveFile);
  const handleMoveFolder = useLatestCallback(onMoveFolder);
  const rootFolderAnnouncementName = t("workspaces.copyToMatter.rootFolder");

  useExternalSyncEffect(() => {
    const el = containerRef.current;
    if (!el) {
      return undefined;
    }
    return dropTargetForElements({
      element: el,
      canDrop: ({ source }) => isOrganizerDragData(source.data),
      getData: () =>
        withDropAnnouncementData(
          { folderPath: "" },
          {
            type: "container",
            name: rootFolderAnnouncementName,
          },
        ),
      onDragEnter: ({ location }) => {
        if (location.current.dropTargets[0]?.element === el) {
          setIsRootOver(true);
        }
      },
      onDrag: ({ location }) => {
        setIsRootOver(location.current.dropTargets[0]?.element === el);
      },
      onDragLeave: () => setIsRootOver(false),
      onDrop: ({ source, location }) => {
        setIsRootOver(false);
        if (location.current.dropTargets[0]?.element !== el) {
          return;
        }
        const data = source.data;
        if (!isOrganizerDragData(data)) {
          return;
        }
        if (data.kind === "file") {
          handleMoveFile(data.rowId, "");
        } else {
          handleMoveFolder(data.folderPath, "");
        }
      },
    });
  }, [handleMoveFile, handleMoveFolder, rootFolderAnnouncementName]);

  if (rows.length === 0) {
    return (
      <p className="text-muted-foreground py-6 text-center text-sm">
        {t("workspaces.importOrganizer.empty")}
      </p>
    );
  }

  return (
    <div
      className={cn(
        "border-border rounded-md border",
        isRootOver && "border-primary/40 bg-primary/4",
      )}
      ref={containerRef}
    >
      <ul className="py-1">
        {root.rows.map((row) => (
          <OrganizerFileNode
            disabled={disabled}
            key={row.id}
            onUpdateRow={onUpdateRow}
            row={row}
          />
        ))}
        {[...root.children.values()].map((folder) => (
          <OrganizerFolderNode
            disabled={disabled}
            folder={folder}
            key={folder.path}
            onMoveFile={onMoveFile}
            onMoveFolder={onMoveFolder}
            onRenameFolder={onRenameFolder}
            onUpdateRow={onUpdateRow}
          />
        ))}
      </ul>
    </div>
  );
};

type OrganizerFolderNodeProps = {
  folder: FolderPreviewNode;
  disabled: boolean;
  onUpdateRow: OrganizerTreePreviewProps["onUpdateRow"];
  onMoveFile: OrganizerTreePreviewProps["onMoveFile"];
  onMoveFolder: OrganizerTreePreviewProps["onMoveFolder"];
  onRenameFolder: OrganizerTreePreviewProps["onRenameFolder"];
};

const OrganizerFolderNode = ({
  folder,
  disabled,
  onUpdateRow,
  onMoveFile,
  onMoveFolder,
  onRenameFolder,
}: OrganizerFolderNodeProps) => {
  const headerRef = useRef<HTMLDivElement>(null);
  const dragHandleRef = useRef<HTMLDivElement>(null);
  const [isDropTarget, setIsDropTarget] = useState(false);
  const [isExpanded, setIsExpanded] = useState(true);
  const [isEditing, setIsEditing] = useState(false);

  const t = useTranslations();
  const handleMoveFile = useLatestCallback(onMoveFile);
  const handleMoveFolder = useLatestCallback(onMoveFolder);

  useExternalSyncEffect(() => {
    const el = headerRef.current;
    const handle = dragHandleRef.current;
    if (!el || !handle) {
      return undefined;
    }
    return combine(
      draggable({
        element: el,
        dragHandle: handle,
        getInitialData: () =>
          withDragAnnouncementData(
            {
              type: ORGANIZER_DRAG_TYPE,
              kind: "folder",
              folderPath: folder.path,
            },
            folder.name,
          ),
      }),
      dropTargetForElements({
        element: el,
        canDrop: ({ source }) => {
          const data = source.data;
          if (!isOrganizerDragData(data)) {
            return false;
          }
          if (data.kind === "folder") {
            if (data.folderPath === folder.path) {
              return false;
            }
            if (folder.path.startsWith(`${data.folderPath}/`)) {
              return false;
            }
          }
          return true;
        },
        getData: () =>
          withDropAnnouncementData(
            { folderPath: folder.path },
            { type: "container", name: folder.name },
          ),
        onDragEnter: () => setIsDropTarget(true),
        onDragLeave: () => setIsDropTarget(false),
        onDrop: ({ source }) => {
          setIsDropTarget(false);
          const data = source.data;
          if (!isOrganizerDragData(data)) {
            return;
          }
          if (data.kind === "file") {
            handleMoveFile(data.rowId, folder.path);
          } else if (data.folderPath !== folder.path) {
            handleMoveFolder(data.folderPath, folder.path);
          }
        },
      }),
    );
  }, [folder.name, folder.path, handleMoveFolder, handleMoveFile]);

  const hasChildren = folder.children.size + folder.rows.length > 0;

  return (
    <li>
      <div
        className={cn(
          "text-foreground flex items-center gap-1.5 rounded-sm px-2 py-1 text-sm font-medium",
          isDropTarget && "bg-primary/8 ring-primary/40 ring-1",
        )}
        ref={headerRef}
      >
        {hasChildren ? (
          <Button
            aria-label={
              isExpanded
                ? t("workspaces.importOrganizer.collapseFolder")
                : t("workspaces.importOrganizer.expandFolder")
            }
            className="shrink-0"
            onClick={() => setIsExpanded((prev) => !prev)}
            size="icon-xs"
            variant="muted"
          >
            {isExpanded ? (
              <ChevronDownIcon className="size-3.5" />
            ) : (
              <DirectionalIcon className="size-3.5" icon={ChevronRightIcon} />
            )}
          </Button>
        ) : (
          // A leaf folder has nothing to expand: keep the toggle's column so
          // names line up, without a focusable control that does nothing.
          <span aria-hidden="true" className="size-7 shrink-0 sm:size-6" />
        )}
        <div
          className={cn(
            "flex shrink-0 items-center",
            !disabled && "cursor-grab active:cursor-grabbing",
          )}
          ref={dragHandleRef}
        >
          <EntityKindIcon
            className="text-muted-foreground size-4"
            kind="folder"
          />
        </div>
        {isEditing ? (
          <InlineNameInput
            disabled={disabled}
            onCommit={(value) => {
              onRenameFolder(folder.path, value);
              setIsEditing(false);
            }}
            placeholder={folder.name}
            value={folder.name}
          />
        ) : (
          <Button
            className="min-w-0 shrink"
            onClick={() => setIsEditing(true)}
            variant="plain"
          >
            <TruncatedText className="hover:bg-muted-subtle rounded-sm px-1 font-medium">
              {folder.name}
            </TruncatedText>
          </Button>
        )}
        <span className="text-muted-foreground shrink-0 text-xs tabular-nums">
          {countFilesInFolder(folder)}
        </span>
      </div>
      {isExpanded && hasChildren && (
        <ul className="border-border ms-4 border-s">
          {[...folder.children.values()].map((child) => (
            <OrganizerFolderNode
              disabled={disabled}
              folder={child}
              key={child.path}
              onMoveFile={onMoveFile}
              onMoveFolder={onMoveFolder}
              onRenameFolder={onRenameFolder}
              onUpdateRow={onUpdateRow}
            />
          ))}
          {folder.rows.map((row) => (
            <OrganizerFileNode
              disabled={disabled}
              key={row.id}
              onUpdateRow={onUpdateRow}
              row={row}
            />
          ))}
        </ul>
      )}
    </li>
  );
};

type OrganizerFileNodeProps = {
  row: ExistingOrganizerRow;
  disabled: boolean;
  onUpdateRow: OrganizerTreePreviewProps["onUpdateRow"];
};

const OrganizerFileNode = ({
  row,
  disabled,
  onUpdateRow,
}: OrganizerFileNodeProps) => {
  const t = useTranslations();
  const liRef = useRef<HTMLLIElement>(null);
  const [isDragging, setIsDragging] = useState(false);
  const targetName = normalizeSuggestedFileName(
    row.suggestedName,
    row.originalName,
  );

  useExternalSyncEffect(() => {
    const el = liRef.current;
    if (!el) {
      return undefined;
    }
    return draggable({
      element: el,
      getInitialData: () =>
        withDragAnnouncementData(
          { type: ORGANIZER_DRAG_TYPE, kind: "file", rowId: row.id },
          targetName,
        ),
      onDragStart: () => setIsDragging(true),
      onDrop: () => setIsDragging(false),
    });
  }, [row.id, targetName]);
  const isRenamed = targetName !== row.originalName;
  const secondaryParts: string[] = [];
  if (isRenamed) {
    secondaryParts.push(
      t("workspaces.importOrganizer.wasNamed", {
        name: row.originalName,
      }),
    );
  }
  if (row.documentType) {
    secondaryParts.push(row.documentType);
  }

  return (
    <li
      className={cn(
        "group hover:bg-muted-subtle flex items-start gap-2 rounded-sm px-2 py-1.5 transition-opacity",
        isDragging && "opacity-50",
      )}
      ref={liRef}
    >
      <EntityKindIcon
        className="text-muted-foreground mt-1.5 size-4 shrink-0"
        fileName={row.originalName}
        kind="document"
        mimeType={row.mimeType}
      />
      <div className="min-w-0 flex-1 text-sm">
        <InlineNameInput
          disabled={disabled}
          onCommit={(value) => onUpdateRow(row.id, { suggestedName: value })}
          placeholder={row.originalName}
          value={row.suggestedName}
        />
        {secondaryParts.length > 0 && (
          <TruncatedText
            className="text-muted-foreground ps-3 text-xs"
            render={<p />}
          >
            {secondaryParts.join(" · ")}
          </TruncatedText>
        )}
      </div>
    </li>
  );
};

type InlineNameInputProps = {
  disabled: boolean;
  onCommit: (value: string) => void;
  placeholder: string;
  value: string;
};

const InlineNameInput = ({
  disabled,
  onCommit,
  placeholder,
  value,
}: InlineNameInputProps) => {
  const t = useTranslations();
  const [draft, setDraft] = useState(value);

  // Sync the external value into the local draft. Adjust state during render
  // (the React-sanctioned pattern): a key prop would remount and drop focus
  // mid-edit, and this avoids the extra commit an effect would cost.
  const [prevValue, setPrevValue] = useState(value);
  if (prevValue !== value) {
    setPrevValue(value);
    setDraft(value);
  }

  return (
    <Input
      aria-label={t("common.name")}
      className="hover:border-input/40 focus-within:bg-background focus-within:border-input border-transparent bg-transparent shadow-none"
      disabled={disabled}
      onBlur={() => {
        if (draft !== value) {
          onCommit(draft);
        }
      }}
      onChange={(event) => setDraft(event.currentTarget.value)}
      onKeyDown={(event) => {
        if (event.key === "Enter") {
          event.preventDefault();
          event.currentTarget.blur();
        }
      }}
      placeholder={placeholder}
      size="sm"
      value={draft}
    />
  );
};

type DeleteFoldersSectionProps = {
  disabled: boolean;
  expanded: boolean;
  folders: FolderDeletionSuggestion[];
  onToggle: () => void;
  onUpdate: (entityId: string, selected: boolean) => void;
};

const DeleteFoldersSection = ({
  disabled,
  expanded,
  folders,
  onToggle,
  onUpdate,
}: DeleteFoldersSectionProps) => {
  const t = useTranslations();
  const selectedCount = folders.filter((folder) => folder.selected).length;

  return (
    <div className="mt-3 rounded-md border">
      <Button
        aria-expanded={expanded}
        className="block w-full"
        onClick={onToggle}
        variant="plain"
      >
        <span className="flex w-full items-center gap-2 px-3 py-2 text-sm">
          {expanded ? (
            <ChevronDownIcon className="text-muted-foreground size-3.5" />
          ) : (
            <DirectionalIcon
              className="text-muted-foreground size-3.5"
              icon={ChevronRightIcon}
            />
          )}
          <Trash2Icon className="text-muted-foreground size-4" />
          <span className="font-medium">
            {t("workspaces.importOrganizer.emptyFoldersToDelete", {
              count: folders.length,
            })}
          </span>
          <span className="text-muted-foreground ms-auto text-xs tabular-nums">
            {t("workspaces.importOrganizer.selectedOfTotal", {
              selected: selectedCount,
              total: folders.length,
            })}
          </span>
        </span>
      </Button>
      {expanded && (
        <ul className="border-t">
          {folders.map((folder) => (
            <li
              className="flex items-start gap-2 px-3 py-2 text-sm"
              key={folder.entityId}
            >
              <Checkbox
                aria-label={folder.folderPath}
                checked={folder.selected}
                className="mt-0.5"
                disabled={disabled}
                onCheckedChange={(checked) =>
                  onUpdate(folder.entityId, checked)
                }
              />
              <div className="min-w-0 flex-1">
                <TruncatedText className="font-medium" render={<p />}>
                  {folder.folderPath}
                </TruncatedText>
                <p className="text-muted-foreground text-xs">{folder.reason}</p>
              </div>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
};

const countFilesInFolder = (folder: FolderPreviewNode): number => {
  let total = folder.rows.length;
  for (const child of folder.children.values()) {
    total += countFilesInFolder(child);
  }
  return total;
};

const buildOrganizerTree = (
  rows: readonly ExistingOrganizerRow[],
  locale: string,
): FolderPreviewNode => {
  const root = createFolderNode("", "");

  for (const row of rows) {
    const folderPath = normalizeFolderPath(row.folderPath);
    if (folderPath.length === 0) {
      root.rows.push(row);
      continue;
    }

    let current = root;
    const segments = folderPath.split("/");
    const currentPath: string[] = [];
    for (const segment of segments) {
      currentPath.push(segment);
      const path = currentPath.join("/");
      const existing = current.children.get(segment);
      if (existing) {
        current = existing;
        continue;
      }

      const node = createFolderNode(segment, path);
      current.children.set(segment, node);
      current = node;
    }
    current.rows.push(row);
  }

  sortFolderNode(root, locale);
  return root;
};

const createFolderNode = (name: string, path: string): FolderPreviewNode => ({
  name,
  path,
  children: new Map(),
  rows: [],
});

const sortFolderNode = (node: FolderPreviewNode, locale: string): void => {
  const compareText = compareByLocale(locale);
  node.children = new Map(
    [...node.children.entries()].toSorted(([a], [b]) => compareText(a, b)),
  );
  node.rows.sort((a, b) => compareText(a.suggestedName, b.suggestedName));
  for (const child of node.children.values()) {
    sortFolderNode(child, locale);
  }
};

type EnsureFoldersOptions = {
  submit: ReturnType<typeof useIdempotentSubmit>;
  workspaceId: string;
  rows: readonly FileNameSuggestion[];
  existingFolders: readonly ExistingImportFolder[];
  locale: string;
};

// Folder paths returned from the AI and seen on the dialog rows are
// always absolute (relative to the workspace root). We therefore
// resolve them from `null` regardless of which folder the user opened
// the dialog from — matching them against `existingFolders` is what
// keeps the user's existing structure intact, and an empty path means
// "place at workspace root".
const ensureFolders = async ({
  submit,
  workspaceId,
  rows,
  existingFolders,
  locale,
}: EnsureFoldersOptions): Promise<Map<string, string | null>> => {
  const folderIds = new Map<string, string | null>([["", null]]);
  const knownFolders = new Map<string, string>();

  for (const folder of existingFolders) {
    knownFolders.set(folderKey(folder.parentId, folder.name), folder.entityId);
  }

  const folderPaths = [
    ...new Set(rows.map((row) => normalizeFolderPath(row.folderPath))),
  ].toSorted(compareByLocale(locale));

  for (const folderPath of folderPaths) {
    let currentParentId: string | null = null;
    const segments = folderPath.split("/").filter((segment) => segment !== "");
    const currentPath: string[] = [];

    for (const segment of segments) {
      currentPath.push(segment);
      const pathKey = currentPath.join("/");
      const key = folderKey(currentParentId, segment);
      const existingId = knownFolders.get(key);

      if (existingId) {
        currentParentId = existingId;
        folderIds.set(pathKey, existingId);
        continue;
      }

      const parentSafeId =
        currentParentId === null ? null : toSafeId<"entity">(currentParentId);
      const response = await submit.run({
        operation: `organizer-folder:${workspaceId}:${pathKey}`,
        body: {
          kind: "folder",
          name: segment,
          parentId: parentSafeId,
        } as const,
        send: async (body, request) =>
          api
            .entities({ workspaceId: toSafeId<"workspace">(workspaceId) })
            .put(body, request),
      });

      const newEntityId: string = unwrapApiResponse(response).entityId;
      currentParentId = newEntityId;
      knownFolders.set(key, newEntityId);
      folderIds.set(pathKey, newEntityId);
    }
  }

  return folderIds;
};

// Folder names are matched case-sensitively. Case-folding here would
// collapse case-distinct siblings (e.g. existing `Clients` and
// `clients` under the same parent) to one ID, and the AI's suggestion
// could then move files into the wrong real folder. If the AI returns
// a different casing than what exists, that just means a separate
// folder gets created — surprising but not destructive.
const folderKey = (parentId: string | null, name: string): string =>
  `${parentId ?? "root"}:${name}`;
