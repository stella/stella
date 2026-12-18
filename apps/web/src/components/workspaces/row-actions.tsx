import { useRef, useState } from "react";
import type { ReactNode } from "react";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { panic, Result } from "better-result";
import { useTranslations } from "use-intl";

import { isDocumentTranslationSourceEligible } from "@stll/api-contract/document-translation";
import { DOCX_MIME_TYPE, PDF_MIME_TYPE } from "@stll/api-contract/mime-types";
import { fetchWithTimeout } from "@stll/fetch";
import { BidiText } from "@stll/ui/bidi-text";
import { Button } from "@stll/ui/button";
import { openFilePicker } from "@stll/ui/file-picker";
import {
  ArchiveIcon,
  DownloadIcon,
  DuplicateIcon,
  EditPagesIcon,
  EllipsisVerticalIcon,
  EyeIcon,
  FileDownIcon,
  FileOutputIcon,
  FileTextIcon,
  FolderPlusIcon,
  FolderSyncIcon,
  LanguagesIcon,
  LaptopIcon,
  LockOpenIcon,
  Maximize2Icon,
  MessageSquareIcon,
  PencilIcon,
  RefreshCwIcon,
  ScanTextIcon,
  SignatureIcon,
  Trash2Icon,
  UploadIcon,
} from "@stll/ui/icons";
import { Loader } from "@stll/ui/loader";
import {
  Menu,
  MenuItem,
  MenuPopup,
  MenuSeparator,
  MenuSub,
  MenuSubPopup,
  MenuSubTrigger,
  MenuTrigger,
} from "@stll/ui/menu";
import { useTaskDisplayName } from "@stll/ui/task-name";
import { stellaToast } from "@stll/ui/toast";
import { TruncatedText } from "@stll/ui/truncated-text";
import { cn } from "@stll/ui/utils";

import { buildEntityMentionOption } from "@/components/chat-mention-helpers";
import { useRequestChatAbout } from "@/components/chat/use-request-chat-about";
import { DownloadRenditionMenuItems } from "@/components/inspector/download-rendition-menu";
import { downloadTabFile } from "@/components/inspector/file-download-service";
import {
  canDownloadScrubbed,
  type DownloadRendition,
  type DownloadVariant,
  getDownloadRenditions,
  getPrimaryDownloadVariant,
} from "@/components/inspector/file-download-service.logic";
import { openInspectorSelection } from "@/components/inspector/inspector-actions";
import {
  PdfSignRequiredDialog,
  usePdfSignFromList,
} from "@/components/inspector/pdf-sign-action";
import { resolvePdfSignTarget } from "@/components/inspector/pdf-signing.logic";
import Tooltip from "@/components/tooltip";
import { TranslateDocumentDialog } from "@/components/translate-document-dialog";
import {
  CellLockMenuItem,
  CellMetadataMenuSection,
} from "@/components/workspaces/cell-metadata-flags";
import { CopyToMatterDialog } from "@/components/workspaces/copy-to-matter-dialog";
import {
  buildSelectionParentLookup,
  type CopyToMatterEntity,
  resolveAncestorIds,
} from "@/components/workspaces/copy-to-matter-dialog.logic";
import {
  getEntityName,
  getFirstFile,
} from "@/components/workspaces/entity-utils";
import { useEntitiesCountLimit } from "@/components/workspaces/hooks/use-limits";
import { useRetryCell } from "@/components/workspaces/hooks/use-retry-cell";
import { WithOcrBatchHelp } from "@/components/workspaces/ocr-batch-help";
import {
  manualOcrSuccessKey,
  requestManualOcr,
} from "@/components/workspaces/request-manual-ocr";
import {
  canRunManualOcr,
  getDesktopEditLockState,
  getDuplicateName,
  getOcrExportFileName,
  getOcrExportFormats,
  getOcrSources,
  getRowMenuSections,
  hasOcrExport,
  type OcrExportFormat,
  type OcrSource,
  planFolderFromSelection,
  requestDesktopEditTakeover,
  resolveRowMenuSubject,
  ROW_MENU_ACTION_CONTEXT,
  type RowMenuSection,
  type RowMenuSubject,
} from "@/components/workspaces/row-actions.logic";
import { RowDeleteDialog } from "@/components/workspaces/row-delete-dialog";
import type { TableTreeNode } from "@/components/workspaces/table/types";
import { WorkflowQueryFeedback } from "@/components/workspaces/workflow-query-feedback";
import {
  DesktopRequiredDialog,
  DesktopSetupMenuItem,
  useDesktopActionGate,
} from "@/features/desktop/desktop-action-gate";
import type {
  DesktopActionStatus,
  DesktopSetupStep,
} from "@/features/desktop/desktop-action-gate.logic";
import { SharepointSaveMenuItem } from "@/features/sharepoint/sharepoint-menu-item";
import { SharepointSaveDialog } from "@/features/sharepoint/sync/sharepoint-save-dialog";
import { usePermissions } from "@/hooks/use-permissions";
import { useAnalytics } from "@/lib/analytics/provider";
import { api } from "@/lib/api";
import { externalApiOrigin } from "@/lib/api-origins";
import { apiUrl } from "@/lib/api-url";
import { getFreshLinkedAccount } from "@/lib/auth-session";
import {
  DesktopBridgeIncompatibleError,
  openFileInDesktop,
  type OpenFileInDesktopResult,
} from "@/lib/desktop-bridge";
import {
  canOpenDesktopEdit,
  canReleaseDesktopEditLock,
  DESKTOP_EDIT_FILE_TYPE_DETAILS,
  getDesktopEditFileType,
} from "@/lib/desktop-edit-formats";
import { showDesktopEditOpenResultToast } from "@/lib/desktop-edit-status-toast";
import { detached } from "@/lib/detached";
import { toAPIError, unwrapApiResponse } from "@/lib/errors/api";
import { isUnauthorizedError } from "@/lib/errors/auth";
import { userErrorFromThrown } from "@/lib/errors/user-safe";
import { notifyUserError } from "@/lib/errors/user-toast";
import { getExtension } from "@/lib/files/file-extension";
import type { Capability } from "@/lib/organization/feature-access/action-capabilities.logic";
import { CapabilityAction } from "@/lib/organization/feature-access/capability-actions";
import { queryView } from "@/lib/query-view.logic";
import { toSafeId } from "@/lib/safe-id";
import type {
  OcrExportStatus,
  PropertyId,
  WorkspaceCellMetadata,
  WorkspaceEntity,
} from "@/lib/types";
import { useQueryViewError } from "@/lib/use-query-view";
import { downloadFile } from "@/lib/utils";
import { createUuid } from "@/lib/uuid";
import {
  useCreateEntities,
  useCreateFolderFromSelection,
  useDeleteEntities,
} from "@/lib/workspaces/mutations/entities";
import { useUploadVersion } from "@/lib/workspaces/mutations/use-upload-version";
import { entitiesKeys } from "@/lib/workspaces/queries/entities";
import { propertiesOptions } from "@/lib/workspaces/queries/properties";
import { useIsWorkflowRunning } from "@/lib/workspaces/queries/workspace";
import { workflowActionsDisabled } from "@/lib/workspaces/queries/workspace.logic";
import { useWorkspaceStore } from "@/lib/workspaces/store";
import { useWorkspaceViewParams } from "@/lib/workspaces/use-workspace-view-params";

export type VirtualAnchor = {
  getBoundingClientRect: () => DOMRect;
};

type RowActionsProps = {
  selectionActions?: boolean;
  duplicatePresentation?: "menu-only" | "primary" | undefined;
  entity: WorkspaceEntity;
  ocrSource?: OcrSource | undefined;
  workspaceId: string;
  open?: boolean | undefined;
  onOpenChange?: ((open: boolean) => void) | undefined;
  onRename?: (() => void) | undefined;
  /** A folder was created from this menu under `parentId` (null: the matter
   *  root); the caller reveals it and starts renaming it. */
  onSubfolderCreated?:
    ((entityId: string, parentId: string | null) => void) | undefined;
  triggerClassName?: string | undefined;
  triggerTabIndex?: number | undefined;
  anchor?: VirtualAnchor | null | undefined;
  /** Extra entities included in bulk actions. */
  selectedEntities?: WorkspaceEntity[] | undefined;
  /** Resolves an entity's full ancestor chain, spanning the ancestor folders a
   *  filter/search hid. Supplied by the filesystem tree so cross-matter copy/
   *  move dedupe stays correct across hidden intermediate folders. */
  getAncestorIds?: ((entityId: string) => string[]) | undefined;
  cellMetadataTarget?:
    | { propertyId: PropertyId; metadata: WorkspaceCellMetadata | undefined }
    | null
    | undefined;
};

type TranslationTarget = {
  encrypted: boolean;
  fieldId: string;
  mimeType: string;
};

type GetRowFileTargetOptions = {
  cellMetadataTarget: RowActionsProps["cellMetadataTarget"];
  entity: WorkspaceEntity;
  file: ReturnType<typeof getFirstFile>;
  isBulk: boolean;
};

type TranslationDialogState =
  { type: "closed" } | { target: TranslationTarget; type: "open" };

/** What a confirmed deletion removes, captured when it was requested. */
type DeleteRequest = {
  ids: string[];
  isBulk: boolean;
  name: string;
};

const getRowFileTarget = ({
  cellMetadataTarget,
  entity,
  file,
  isBulk,
}: GetRowFileTargetOptions): TranslationTarget | null => {
  if (isBulk) {
    return null;
  }
  const contextField = cellMetadataTarget
    ? entity.fields[cellMetadataTarget.propertyId]
    : undefined;
  const target = (() => {
    if (!cellMetadataTarget) {
      return file;
    }
    if (contextField?.content.type !== "file") {
      return null;
    }
    return {
      encrypted: contextField.content.encrypted,
      fieldId: contextField.id,
      mimeType: contextField.content.mimeType,
    };
  })();
  return target;
};

const getTranslationTarget = (
  options: GetRowFileTargetOptions,
): TranslationTarget | null => {
  const target = getRowFileTarget(options);
  return target !== null && isDocumentTranslationSourceEligible(target)
    ? target
    : null;
};

const getPDFPageEditorTarget = (
  options: GetRowFileTargetOptions,
): TranslationTarget | null => {
  const target = getRowFileTarget(options);
  return target?.mimeType === PDF_MIME_TYPE ? target : null;
};

type UseOpenPDFPageEditorOptions = {
  entityId: string;
  target: TranslationTarget | null;
  workspaceId: string;
};

const useOpenPDFPageEditor = ({
  entityId,
  target,
  workspaceId,
}: UseOpenPDFPageEditorOptions): (() => void) | undefined => {
  const navigate = useNavigate();
  const viewParams = useWorkspaceViewParams(workspaceId);
  if (target === null) {
    return undefined;
  }
  return () => {
    detached(
      navigate({
        to: "/workspaces/$workspaceId/$viewId/document",
        params: viewParams,
        search: {
          entity: entityId,
          field: target.fieldId,
          pdfMode: "organize",
        },
      }),
      "row-actions.navigate",
    );
  };
};

const OcrExportMenuItems = ({
  exportStatus,
  onDownload,
  searchablePdfLabel,
  textLabel,
}: {
  exportStatus: OcrExportStatus;
  onDownload: (format: OcrExportFormat) => void;
  searchablePdfLabel: string;
  textLabel: string;
}) => {
  const formats = getOcrExportFormats(exportStatus);

  return (
    <>
      {formats.includes("searchable-pdf") && (
        <MenuItem onClick={() => onDownload("searchable-pdf")}>
          <FileOutputIcon />
          {searchablePdfLabel}
        </MenuItem>
      )}
      {formats.includes("text") && (
        <MenuItem onClick={() => onDownload("text")}>
          <FileTextIcon />
          {textLabel}
        </MenuItem>
      )}
    </>
  );
};

type ExportableOcrSourcesOptions = {
  ocrSource: OcrSource | undefined;
  ocrSources: readonly OcrSource[];
  subject: RowMenuSubject;
};

const getExportableOcrSources = ({
  ocrSource,
  ocrSources,
  subject,
}: ExportableOcrSourcesOptions): readonly OcrSource[] => {
  switch (subject) {
    case "bulk":
      return [];
    case "row":
      return ocrSources.filter(hasOcrExport);
    case "row-file-cell":
    case "file-cell":
    case "value-cell":
      return ocrSource && hasOcrExport(ocrSource) ? [ocrSource] : [];
    default:
      subject satisfies never;
      return panic(`Unhandled row menu subject: ${String(subject)}`);
  }
};

type RowMenuSections = ReadonlySet<RowMenuSection>;

/** `value` where the menu's subject offers `section`; nothing elsewhere. */
const offer = <T,>(
  sections: RowMenuSections,
  section: RowMenuSection,
  value: T,
): T | undefined => (sections.has(section) ? value : undefined);

const offerWhen = (
  sections: RowMenuSections,
  section: RowMenuSection,
  condition: boolean,
): boolean => sections.has(section) && condition;

const useSharepointRowActions = ({
  entity,
  workspaceId,
  sections,
  file,
  isBulk,
}: Pick<RowActionsProps, "entity" | "workspaceId"> & {
  sections: RowMenuSections;
  file: ReturnType<typeof getFirstFile>;
  isBulk: boolean;
}) => {
  const [open, setOpen] = useState(false);
  if (
    !sections.has("file-operations") ||
    isBulk ||
    entity.kind !== "document" ||
    entity.readOnly ||
    !file
  ) {
    return { menuItem: null, dialog: null };
  }
  const target = { entityId: entity.entityId, workspaceId };
  return {
    menuItem: (
      <SharepointSaveMenuItem
        {...target}
        currentFileName={file.fileName}
        onSelect={() => setOpen(true)}
      />
    ),
    dialog: open && (
      <SharepointSaveDialog
        {...target}
        fileName={file.fileName}
        onOpenChange={setOpen}
        open
      />
    ),
  };
};

export const RowActions = ({
  selectionActions,
  duplicatePresentation = "menu-only",
  entity,
  workspaceId,
  open,
  onOpenChange,
  onRename,
  onSubfolderCreated,
  triggerClassName,
  triggerTabIndex,
  anchor,
  selectedEntities,
  getAncestorIds,
  cellMetadataTarget,
  ocrSource,
}: RowActionsProps) => {
  const t = useTranslations();
  const analytics = useAnalytics();
  const navigate = useNavigate();
  const viewParams = useWorkspaceViewParams(workspaceId);
  const queryClient = useQueryClient();
  const deleteEntities = useDeleteEntities();
  const uploadVersion = useUploadVersion();
  const requestChatAbout = useRequestChatAbout(workspaceId);
  const retryCell = useRetryCell(toSafeId<"workspace">(workspaceId));
  const canCreateEntity = usePermissions({ entity: ["create"] });
  const [copyToMatterOpen, setCopyToMatterOpen] = useState(false);
  const [deleteRequest, setDeleteRequest] = useState<DeleteRequest | null>(
    null,
  );
  const [copyToMatterEntities, setCopyToMatterEntities] = useState<
    CopyToMatterEntity[]
  >([]);
  const [isRetrying, setIsRetrying] = useState(false);
  const [isDuplicating, setIsDuplicating] = useState(false);
  const [isOcrPending, setIsOcrPending] = useState(false);
  const [translationDialogState, setTranslationDialogState] =
    useState<TranslationDialogState>({ type: "closed" });
  const propertiesQuery = useQuery(propertiesOptions(workspaceId));
  const propertiesView = queryView(propertiesQuery);
  useQueryViewError(propertiesView, "RowActions:query");
  const properties =
    propertiesView.type === "items" ? propertiesView.items : undefined;
  const duplicateTargetIdsRef = useRef(new Map<string, string>());
  const file = getFirstFile(entity);
  const name = getEntityName(entity);
  const taskName = useTaskDisplayName(name);
  const isFolder = entity.kind === "folder";
  const isBulk = selectedEntities !== undefined && selectedEntities.length > 1;
  const bulkTargets = isBulk ? selectedEntities : [entity];
  const menuSubject = resolveRowMenuSubject({
    cellPropertyId: cellMetadataTarget?.propertyId ?? null,
    fields: entity.fields,
    isBulk,
    rowFilePropertyId: file?.propertyId ?? null,
  });
  const sections = getRowMenuSections(menuSubject);
  const sharepoint = useSharepointRowActions({
    entity,
    workspaceId,
    sections,
    file,
    isBulk,
  });
  const rowActionContext = ROW_MENU_ACTION_CONTEXT[menuSubject];
  const translationTarget = getTranslationTarget({
    cellMetadataTarget,
    entity,
    file,
    isBulk,
  });
  const pdfPageEditorTarget = getPDFPageEditorTarget({
    cellMetadataTarget,
    entity,
    file,
    isBulk,
  });
  const openPDFPageEditor = useOpenPDFPageEditor({
    entityId: entity.entityId,
    target: pdfPageEditorTarget,
    workspaceId,
  });
  const openTranslationDialog = () => {
    if (translationTarget === null) {
      return;
    }
    setTranslationDialogState({ target: translationTarget, type: "open" });
  };
  const handleTranslationDialogOpenChange = (nextOpen: boolean) => {
    if (!nextOpen) {
      setTranslationDialogState({ type: "closed" });
    }
  };
  const ocrSources = getOcrSources(entity.fields);
  const canRunOcr = canRunManualOcr({
    context: rowActionContext,
    entity,
    ocrSource,
  });
  // A cell runs OCR on its own file; only the row offers every file.
  const isCellOcr = menuSubject !== "row";
  const rowOcrSources = isCellOcr
    ? []
    : ocrSources.filter((source) =>
        canRunManualOcr({
          context: rowActionContext,
          entity,
          ocrSource: source,
        }),
      );
  const desktopEditFileType =
    !isBulk && file
      ? getDesktopEditFileType({
          fileName: file.fileName,
          mimeType: file.mimeType,
        })
      : null;
  const hasDesktopEditFileType = desktopEditFileType !== null;
  const desktopEditLockState = getDesktopEditLockState(entity.activeEditBy);
  const isLockedByMe =
    hasDesktopEditFileType && desktopEditLockState === "locked-by-me";
  const canOpenInDesktop = canOpenDesktopEdit({
    context: rowActionContext,
    fileType: desktopEditFileType,
    lockState: desktopEditLockState,
    readOnly: entity.readOnly,
  });
  const desktopEditGate = useDesktopActionGate("edit-file");
  // A folder has no file; a row always shows the current version.
  const pdfSignTarget = resolvePdfSignTarget({
    canUpdateEntity: !entity.readOnly,
    entityId: entity.entityId,
    file: isBulk ? null : file,
    isCurrentVersion: true,
    workspaceId,
  });
  const { flow: pdfSignFlow, sign: signPdf } = usePdfSignFromList({
    entity,
    target: pdfSignTarget,
    workspaceId,
  });
  const openCopyToMatterDialog = () => {
    setCopyToMatterEntities(
      toCopyToMatterEntities(bulkTargets, getAncestorIds),
    );
    setCopyToMatterOpen(true);
  };
  const handleCopyToMatterOpenChange = (nextOpen: boolean) => {
    setCopyToMatterOpen(nextOpen);
    if (!nextOpen) {
      setCopyToMatterEntities([]);
    }
  };

  const openVersionHistory = file
    ? () => {
        useWorkspaceStore.getState().setPdfViewerState({
          sidebar: "versions",
        });
        detached(
          navigate({
            to: "/workspaces/$workspaceId/$viewId/document",
            params: viewParams,
            search: {
              entity: entity.entityId,
              field: file.fieldId,
              panel: "versions" as const,
            },
          }),
          "row-actions.navigate",
        );
      }
    : undefined;
  // Preview opens every selected entity the inspector can render and focuses
  // the row the menu was opened on, not the first of the selection: the tab
  // that takes focus is the row the user acted on, on every surface.
  const resolvedOnOpen = openInspectorSelection({
    entities: bulkTargets,
    anchor: entity,
    workspaceId,
  });

  const hasPdfConversion =
    file !== null && file.pdfFileId !== null && file.mimeType !== PDF_MIME_TYPE;
  const exportableOcrSources = getExportableOcrSources({
    ocrSource,
    ocrSources,
    subject: menuSubject,
  });
  // A bulk selection keeps the originals: it spans files whose versions do not
  // share one answer, so no rendition is offered for all of them.
  const downloadRenditions =
    isBulk || file === null
      ? []
      : getDownloadRenditions({
          canScrub: canDownloadScrubbed(file),
          currentVersionReference: entity.currentVersionReference,
          encrypted: file.encrypted,
          hasPdfConversion,
          mimeType: file.mimeType,
        });

  const msg: Msg = {
    downloading: t("workspaces.files.downloadAsZip"),
    failed: t("errors.actionFailed"),
  };

  const showDesktopOpenResult = async (result: OpenFileInDesktopResult) => {
    if (desktopEditFileType === null) {
      return;
    }

    const application =
      DESKTOP_EDIT_FILE_TYPE_DETAILS[desktopEditFileType].application;
    await showDesktopEditOpenResultToast({
      messages: {
        accountRequiredTitle: t(
          "workspaces.files.desktopEdit.accountRequiredTitle",
        ),
        notOpenedDescription: t.rich(
          "workspaces.files.desktopEdit.notOpenedDescription",
          {
            application,
            bdi: (chunks) => <bdi dir="ltr">{chunks}</bdi>,
          },
        ),
        openedDescription: t.rich(
          "workspaces.files.desktopEdit.openedDescription",
          {
            application,
            bdi: (chunks) => <bdi dir="ltr">{chunks}</bdi>,
          },
        ),
        openedTitle: t("workspaces.files.desktopEdit.openedTitle"),
        sentDescription: t.rich(
          "workspaces.files.desktopEdit.sentDescription",
          {
            application,
            bdi: (chunks) => <bdi dir="ltr">{chunks}</bdi>,
          },
        ),
        sentTitle: t("workspaces.files.desktopEdit.sentTitle"),
        unavailableTitle: t("workspaces.files.desktopEdit.unavailableTitle"),
        updateRequiredDescription: t(
          "workspaces.files.desktopEdit.updateRequiredDescription",
        ),
        updateRequiredTitle: t(
          "workspaces.files.desktopEdit.updateRequiredTitle",
        ),
      },
      result,
    });
  };

  const handleZipDownload = async () => {
    if (isBulk) {
      for (const e of selectedEntities) {
        await downloadEntityAsZip(workspaceId, e, msg);
      }
      return;
    }

    await downloadEntityAsZip(workspaceId, entity, msg);
  };

  const handleDownload = async (variant: DownloadVariant) => {
    if (isBulk) {
      for (const e of selectedEntities) {
        const f = getFirstFile(e);
        if (f) {
          await downloadSingleFile(workspaceId, f, variant);
        }
      }
      return;
    }

    if (file) {
      await downloadSingleFile(workspaceId, file, variant);
    }
  };

  const handleOcrExport = async (
    source: OcrSource,
    format: OcrExportFormat,
  ) => {
    await downloadOcrExport({ workspaceId, source, format, msg });
  };

  const handleOpenInDesktop = async () => {
    if (!file || desktopEditFileType === null) {
      return;
    }

    try {
      const linkedAccount = await getFreshLinkedAccount();

      const desktopInput = {
        apiBaseUrl: externalApiOrigin(),
        entityId: file.entityId,
        linkedAccount,
        propertyId: file.propertyId,
        workspaceId,
        ...(isLockedByMe ? { force: true as const } : {}),
      };

      const openResult = await openFileInDesktop(desktopInput);
      await showDesktopOpenResult(openResult);
    } catch (error) {
      analytics.captureError(error, {
        fingerprintKey: "RowActions.handleOpenInDesktop:failure",
        scope: {
          type: "handler",
          handlerId: "RowActions.handleOpenInDesktop:failure",
        },
      });
      if (error instanceof Error && isUnauthorizedError(error)) {
        notifyUserError(
          error,
          t("workspaces.files.desktopEdit.authRequiredTitle"),
          {
            description: t(
              "workspaces.files.desktopEdit.authRequiredDescription",
            ),
          },
        );
        return;
      }

      if (error instanceof DesktopBridgeIncompatibleError) {
        notifyUserError(
          error,
          t("workspaces.files.desktopEdit.updateRequiredTitle"),
          {
            description: t(
              "workspaces.files.desktopEdit.updateRequiredDescription",
            ),
          },
        );
        return;
      }

      notifyUserError(
        error,
        t("workspaces.files.desktopEdit.unavailableTitle"),
        {
          description: t("workspaces.files.desktopEdit.unavailableDescription"),
        },
      );
    }
  };

  const doForceTakeover = async () => {
    if (!file || desktopEditFileType === null) {
      return;
    }

    const linkedAccount = await getFreshLinkedAccount();

    const openResult = await openFileInDesktop({
      apiBaseUrl: externalApiOrigin(),
      entityId: file.entityId,
      force: true,
      linkedAccount,
      propertyId: file.propertyId,
      workspaceId,
    });
    await showDesktopOpenResult(openResult);
  };

  // Force-release the lock and surface the same auth-aware feedback
  // whether the caller is the synchronous fallback or the delayed
  // takeover timer, so neither path can fail silently.
  const forceTakeoverWithFeedback = async () => {
    try {
      await doForceTakeover();
    } catch (forceError) {
      analytics.captureError(forceError, {
        fingerprintKey: "RowActions.forceTakeoverWithFeedback:forceError",
        scope: {
          type: "handler",
          handlerId: "RowActions.forceTakeoverWithFeedback:forceError",
        },
      });
      if (forceError instanceof Error && isUnauthorizedError(forceError)) {
        notifyUserError(
          forceError,
          t("workspaces.files.desktopEdit.authRequiredTitle"),
          {
            description: t(
              "workspaces.files.desktopEdit.authRequiredDescription",
            ),
          },
        );
        return;
      }

      if (forceError instanceof DesktopBridgeIncompatibleError) {
        notifyUserError(
          forceError,
          t("workspaces.files.desktopEdit.updateRequiredTitle"),
          {
            description: t(
              "workspaces.files.desktopEdit.updateRequiredDescription",
            ),
          },
        );
        return;
      }

      notifyUserError(
        forceError,
        t("workspaces.files.desktopEdit.unavailableTitle"),
        {
          description: t("workspaces.files.desktopEdit.unavailableDescription"),
        },
      );
    }
  };

  const handleReleaseLock = async () => {
    if (!file || desktopEditFileType === null) {
      return;
    }

    if (desktopEditLockState === "locked-by-me") {
      const requested = await Result.tryPromise(async () => {
        const entitiesApi = api.entities({
          workspaceId: toSafeId<"workspace">(workspaceId),
        });
        return unwrapApiResponse(
          await entitiesApi["desktop-edit-sessions"].release.post({
            entityId: toSafeId<"entity">(file.entityId),
            propertyId: toSafeId<"property">(file.propertyId),
          }),
        );
      });
      if (Result.isError(requested)) {
        analytics.captureError(requested.error, {
          fingerprintKey: "RowActions.handleReleaseLock:failure",
          scope: {
            type: "handler",
            handlerId: "RowActions.handleReleaseLock:failure",
          },
        });
        notifyUserError(requested.error, t("errors.actionFailed"), {
          description: userErrorFromThrown(
            requested.error,
            t("common.unexpectedError"),
          ),
        });
        return;
      }

      await queryClient.invalidateQueries({
        queryKey: entitiesKeys.all(workspaceId),
      });
      return;
    }

    const lockedByName = entity.activeEditBy?.name ?? "";

    await requestDesktopEditTakeover({
      // Resolves false on an error response (e.g. no active session), which
      // forces the release.
      requestTakeover: async () => {
        const entitiesApi = api.entities({
          workspaceId: toSafeId<"workspace">(workspaceId),
        });

        const response = await entitiesApi["desktop-edit-sessions"][
          "request-takeover"
        ].post({
          entityId: toSafeId<"entity">(file.entityId),
          propertyId: toSafeId<"property">(file.propertyId),
        });
        return !response.error;
      },
      forceTakeover: forceTakeoverWithFeedback,
      awaitConsent: () => {
        // Consent request sent — show waiting toast with 30s timeout
        const toastId = stellaToast.add({
          title: t("workspaces.files.desktopEdit.takeoverWaiting"),
          description: t(
            "workspaces.files.desktopEdit.takeoverWaitingDescription",
            { name: lockedByName },
          ),
          type: "loading",
        });

        // After 30 seconds, close the waiting toast and force-release.
        // If the lock holder responds before the timeout, the SSE
        // resource update refetches the entity list and
        // the "Release lock" option disappears; the loading toast
        // becomes stale but harmless (force-release on an already-
        // released lock is a no-op on the API side).
        setTimeout(() => {
          stellaToast.close(toastId);
          detached(
            forceTakeoverWithFeedback(),
            "row-actions.force-takeover-with-feedback",
          );
        }, 30_000);
      },
      reportError: (error) => {
        analytics.captureError(error, {
          fingerprintKey: "RowActions.handleReleaseLock.reportError:failure",
          scope: {
            type: "handler",
            handlerId: "RowActions.handleReleaseLock.reportError:failure",
          },
        });
      },
    });
  };

  const cellProperty =
    cellMetadataTarget && properties
      ? properties.find((p) => p.id === cellMetadataTarget.propertyId)
      : undefined;
  const cellField = cellMetadataTarget
    ? entity.fields[cellMetadataTarget.propertyId]
    : undefined;
  const canRetryCell =
    cellProperty?.tool.type === "ai-model" &&
    cellProperty.content.type !== "file";
  const retryDisabled =
    isRetrying ||
    entity.readOnly ||
    cellMetadataTarget?.metadata?.locked === true ||
    cellField?.content.type === "pending";

  const handleRetryCell = async () => {
    if (!cellMetadataTarget || isRetrying) {
      return;
    }
    setIsRetrying(true);
    try {
      await retryCell({
        entityId: entity.entityId,
        propertyId: cellMetadataTarget.propertyId,
      });
    } finally {
      setIsRetrying(false);
    }
  };

  const handleChatAbout = () => {
    const mentions = bulkTargets.map((target) =>
      buildEntityMentionOption({ entity: target, matterId: workspaceId }),
    );
    requestChatAbout(mentions);
  };

  const handleDuplicate = async () => {
    if (isDuplicating) {
      return;
    }

    setIsDuplicating(true);
    const toastId = stellaToast.add({
      title: t("common.duplicating"),
      type: "loading",
    });
    let failedCount = 0;
    let firstFailure: unknown;
    let openedDuplicate: { entityId: string; fieldId: string } | null = null;
    try {
      for (const target of bulkTargets) {
        const targetEntityId =
          duplicateTargetIdsRef.current.get(target.entityId) ?? createUuid();
        duplicateTargetIdsRef.current.set(target.entityId, targetEntityId);
        const result = await Result.tryPromise(async () => {
          // oxlint-disable-next-line no-network-await-in-loop/no-network-await-in-loop -- sequential bulk action: each source owns a stable target identity, so retries converge and a partial failure has an exact per-item result
          const response = await api
            .entities({ workspaceId: toSafeId<"workspace">(workspaceId) })
            .duplicate.post({
              entityId: toSafeId<"entity">(target.entityId),
              name: getDuplicateName({
                duplicateLabel: t("common.duplicate"),
                kind: target.kind,
                name: getEntityName(target),
              }),
              targetEntityId: toSafeId<"entity">(targetEntityId),
            });
          return unwrapApiResponse(response);
        });
        if (Result.isError(result)) {
          failedCount++;
          firstFailure ??= result.error;
          analytics.captureError(result.error, {
            fingerprintKey: "RowActions.handleDuplicate:failure",
            scope: {
              type: "handler",
              handlerId: "RowActions.handleDuplicate:failure",
            },
          });
          continue;
        }
        duplicateTargetIdsRef.current.delete(target.entityId);
        if (bulkTargets.length === 1 && result.value.fieldId !== null) {
          openedDuplicate = {
            entityId: result.value.entityId,
            fieldId: result.value.fieldId,
          };
        }
      }

      if (failedCount === bulkTargets.length) {
        notifyUserError(firstFailure, t("errors.actionFailed"), { toastId });
        return;
      }

      await queryClient.invalidateQueries({
        queryKey: entitiesKeys.all(workspaceId),
      });
      stellaToast.update(toastId, {
        title: t("common.duplicated"),
        ...(failedCount > 0
          ? { description: t("errors.actionFailed"), type: "warning" }
          : { type: "success" }),
      });

      if (openedDuplicate) {
        await navigate({
          to: "/workspaces/$workspaceId/$viewId/document",
          params: viewParams,
          search: {
            entity: openedDuplicate.entityId,
            field: openedDuplicate.fieldId,
          },
        });
      }
    } finally {
      setIsDuplicating(false);
    }
  };

  // The menu clears the bulk selection as it closes, so the targets are
  // captured when deletion is requested, not when it is confirmed.
  const requestDelete = () => {
    setDeleteRequest({
      ids: bulkTargets.map((target) => target.entityId),
      isBulk,
      name: entity.kind === "task" ? taskName.label : name,
    });
  };
  const handleDelete = ({ ids, isBulk: bulk, name: label }: DeleteRequest) => {
    deleteEntities.mutate(
      { workspaceId, entityIds: ids },
      {
        onSuccess: () => {
          stellaToast.add({
            title: bulk
              ? t("common.deletedCount", { count: ids.length })
              : t("workspaces.deletedItem", { name: label }),
            type: "success",
          });
        },
        onError: (error) => {
          notifyUserError(error, t("errors.failedToDeleteEntities"));
        },
      },
    );
  };

  const handleUploadVersionSelect = () => {
    openFilePicker({
      accept: versionAccept,
      onPick: ([uploadedFile]) => {
        if (!file) {
          return;
        }

        uploadVersion.mutate({
          workspaceId,
          entityId: entity.entityId,
          entityFileName: file.fileName,
          file: uploadedFile,
        });
      },
    });
  };

  const handleRunOcr = async (source: OcrSource | undefined) => {
    if (!source || isOcrPending) {
      return;
    }

    setIsOcrPending(true);
    try {
      const response = await requestManualOcr({
        entityId: entity.entityId,
        fieldId: source.fieldId,
        workspaceId,
      });
      await queryClient.invalidateQueries({
        queryKey: entitiesKeys.all(workspaceId),
      });
      stellaToast.add({
        title: t(manualOcrSuccessKey(response)),
        type: "success",
      });
    } catch (error) {
      analytics.captureError(error, {
        fingerprintKey: "RowActions.handleRunOcr:failure",
        scope: {
          type: "handler",
          handlerId: "RowActions.handleRunOcr:failure",
        },
      });
      notifyUserError(error, t("workspaces.files.ocrQueueFailed"), {
        description: userErrorFromThrown(error, t("errors.actionFailed")),
      });
    } finally {
      setIsOcrPending(false);
    }
  };

  // Whether any selected entity has a downloadable file.
  const hasAnyFile = isBulk
    ? selectedEntities.some((e) => getFirstFile(e) !== null)
    : file !== null;
  const hasAnyFolder = isBulk
    ? selectedEntities.some((e) => e.kind === "folder")
    : isFolder;

  // Show "Upload new version" for non-folder, non-bulk entities with a file
  const canUploadVersion =
    !isBulk && !isFolder && !entity.readOnly && file !== null;
  // Extension-based filter for the OS file picker. Browser-reported MIME
  // strings vary across platforms for the same extension; matching by
  // extension is consistent across Chrome, Safari, Firefox, and Edge.
  // Falls back to `*/*` for extensionless files (e.g. `Dockerfile`).
  const versionAcceptExtension = file ? getExtension(file.fileName) : null;
  const versionAccept = versionAcceptExtension
    ? `.${versionAcceptExtension}`
    : "*/*";

  // Each action is offered only where the menu's subject has it: a gated-out
  // handler is undefined, so the item hides.
  const openAction = offer(sections, "open", openVersionHistory);
  const editPagesAction = offer(sections, "edit-pages", openPDFPageEditor);
  const { menuChatAction, selectionChatButton } = placeChatAction(
    offer(sections, "chat", handleChatAbout),
    selectionActions,
  );
  const offeredTranslationTarget =
    offer(sections, "translate", translationTarget) ?? null;
  const hasFeatureActions = [
    openAction,
    editPagesAction,
    menuChatAction,
    offeredTranslationTarget,
  ].some((action) => action !== undefined && action !== null);

  return (
    <Menu onOpenChange={onOpenChange} open={open}>
      {selectionChatButton}
      {selectionActions &&
        offer(
          sections,
          "file-operations",
          <SelectionButtons
            isDuplicating={isDuplicating}
            onDuplicate={handleDuplicate}
            onDelete={requestDelete}
          />,
        )}
      <RowDuplicatePrimaryAction
        label={t("common.duplicate")}
        onDuplicate={handleDuplicate}
        pending={isDuplicating}
        presentation={
          offer(sections, "file-operations", duplicatePresentation) ??
          "menu-only"
        }
      />
      <Tooltip
        content={t("common.actions")}
        render={
          <MenuTrigger
            aria-label={t("common.actions")}
            className={cn(
              triggerClassName ??
                "opacity-0! transition-opacity group-hover/row:opacity-100! focus-visible:opacity-100! data-popup-open:opacity-100! pointer-coarse:opacity-100!",
            )}
            onClick={(event) => event.stopPropagation()}
            onPointerDown={(event) => event.stopPropagation()}
            render={<Button size="icon-xs" variant="ghost" />}
            tabIndex={triggerTabIndex}
          />
        }
      >
        <EllipsisVerticalIcon />
      </Tooltip>
      <MenuPopup anchor={anchor ?? undefined}>
        {offer(
          sections,
          "new-folder-from-selection",
          <CreateFolderFromSelectionMenuItem
            getAncestorIds={getAncestorIds}
            onFolderCreated={onSubfolderCreated}
            targets={bulkTargets}
            workspaceId={workspaceId}
          />,
        )}
        {/* --- View / Edit --- */}
        <RowOpenMenuActions
          canUploadVersion={offerWhen(
            sections,
            "upload-version",
            canUploadVersion,
          )}
          isBulk={isBulk}
          onOpen={offer(sections, "preview", resolvedOnOpen)}
          onRename={offer(sections, "rename", onRename)}
          onUploadVersion={handleUploadVersionSelect}
          uploadVersionPending={uploadVersion.isPending}
        />
        {sharepoint.menuItem}
        <RowOcrMenuActions
          canRunOcr={offerWhen(sections, "run-ocr", canRunOcr)}
          isPending={isOcrPending}
          onRun={handleRunOcr}
          rowSources={rowOcrSources}
          selectedSource={ocrSource}
        />
        <RowFolderMenuActions
          entity={entity}
          isBulk={isBulk}
          isFolder={isFolder}
          onSubfolderCreated={offer(
            sections,
            "new-subfolder",
            onSubfolderCreated,
          )}
          workspaceId={workspaceId}
        />
        {offer(
          sections,
          "cell-review",
          <RowCellMenuActions
            canRetry={canRetryCell}
            entityId={entity.entityId}
            isBulk={isBulk}
            metadataTarget={cellMetadataTarget}
            onRetry={handleRetryCell}
            retryDisabled={retryDisabled}
            workspaceId={workspaceId}
          />,
        )}
        <RowDesktopMenuActions
          edit={
            offerWhen(sections, "desktop-edit", canOpenInDesktop) &&
            desktopEditFileType !== null
              ? {
                  capability: "desktop",
                  label: t.rich(
                    "workspaces.files.desktopEdit.editInApplication",
                    {
                      application:
                        DESKTOP_EDIT_FILE_TYPE_DETAILS[desktopEditFileType]
                          .application,
                      bdi: (chunks) => <bdi dir="ltr">{chunks}</bdi>,
                    },
                  ),
                  onSelect: () => {
                    desktopEditGate.run(() => {
                      detached(
                        handleOpenInDesktop(),
                        "row-actions.open-in-desktop",
                      );
                    });
                  },
                  onSetUp: desktopEditGate.setUp,
                  status: desktopEditGate.status,
                }
              : null
          }
          onReleaseLock={
            offerWhen(
              sections,
              "desktop-edit",
              canReleaseDesktopEditLock({
                context: rowActionContext,
                fileType: desktopEditFileType,
                lockState: desktopEditLockState,
                readOnly: entity.readOnly,
              }),
            )
              ? handleReleaseLock
              : null
          }
          sign={
            offerWhen(sections, "sign", pdfSignTarget !== null)
              ? {
                  capability: "desktop",
                  label: pdfSignFlow.actionLabel,
                  onSelect: signPdf,
                  onSetUp: pdfSignFlow.setUp,
                  status: pdfSignFlow.status,
                }
              : null
          }
        />

        {hasFeatureActions && <MenuSeparator />}

        {/* --- Features --- */}
        <RowFeatureMenuActions
          canCreateEntity={canCreateEntity}
          entity={entity}
          file={file}
          isBulk={isBulk}
          isFolder={isFolder}
          onChatAbout={menuChatAction}
          onOpenVersionHistory={openAction}
          onEditPages={editPagesAction}
          onTranslate={openTranslationDialog}
          translationTarget={offeredTranslationTarget}
        />
        {offer(
          sections,
          "cell-ocr-export",
          <RowCellOcrExportMenuActions
            onExport={handleOcrExport}
            sources={exportableOcrSources}
          />,
        )}
        {offer(
          sections,
          "file-operations",
          <RowFileOperationsMenu
            downloadRenditions={downloadRenditions}
            exportableOcrSources={exportableOcrSources}
            hasAnyFile={hasAnyFile}
            hasAnyFolder={hasAnyFolder}
            onCopyToMatter={openCopyToMatterDialog}
            onDelete={requestDelete}
            onDownload={handleDownload}
            onDuplicate={handleDuplicate}
            duplicatePending={isDuplicating}
            onOcrExport={handleOcrExport}
            onZipDownload={handleZipDownload}
          />,
        )}
      </MenuPopup>
      {sharepoint.dialog}
      <CopyToMatterDialog
        entities={copyToMatterEntities}
        onOpenChange={handleCopyToMatterOpenChange}
        open={copyToMatterOpen}
        sourceWorkspaceId={workspaceId}
      />
      {deleteRequest !== null && (
        <RowDeleteDialog
          isBulk={deleteRequest.isBulk}
          name={deleteRequest.name}
          onConfirm={() => handleDelete(deleteRequest)}
          onOpenChange={(nextOpen) => {
            if (!nextOpen) {
              setDeleteRequest(null);
            }
          }}
          open
          selectedCount={deleteRequest.ids.length}
        />
      )}
      <RowTranslationDialog
        canCreateEntity={canCreateEntity}
        entity={entity}
        onOpenChange={handleTranslationDialogOpenChange}
        open={translationDialogState.type === "open"}
        target={
          translationDialogState.type === "open"
            ? translationDialogState.target
            : null
        }
        workspaceId={workspaceId}
      />
      {pdfSignTarget !== null && <PdfSignRequiredDialog flow={pdfSignFlow} />}
      <DesktopRequiredDialog {...desktopEditGate.requiredDialog} />
    </Menu>
  );
};

const placeChatAction = (
  action: (() => void) | undefined,
  selectionActions: boolean | undefined,
) => {
  if (selectionActions && action !== undefined) {
    return {
      menuChatAction: undefined,
      selectionChatButton: <SelectionChatButton onChatAbout={action} />,
    };
  }
  return { menuChatAction: action, selectionChatButton: null };
};

export const SelectionChatButton = ({
  onChatAbout,
}: {
  onChatAbout: () => void;
}) => {
  const t = useTranslations();
  return (
    <CapabilityAction action={{ capability: "ai" }} surface="control">
      {(capabilityProps) => (
        <Button
          size="sm"
          variant="ghost"
          tooltip={t("common.askInChat")}
          onClick={onChatAbout}
          {...capabilityProps}
        >
          <MessageSquareIcon />
          <span className="@max-xl/selection:sr-only">{t("common.ask")}</span>
        </Button>
      )}
    </CapabilityAction>
  );
};

const SelectionButtons = ({
  isDuplicating,
  onDuplicate,
  onDelete,
}: {
  isDuplicating: boolean;
  onDuplicate: () => Promise<void>;
  onDelete: () => void;
}) => {
  const t = useTranslations();
  const duplicateLabel = isDuplicating
    ? t("common.duplicating")
    : t("common.duplicate");
  return (
    <>
      <Button
        size="sm"
        variant="ghost"
        tooltip={duplicateLabel}
        disabled={isDuplicating}
        disabledReason={t("workspaces.duplicatingRow")}
        onClick={() =>
          detached(onDuplicate(), "row-actions.duplicate-selection")
        }
      >
        <DuplicateIcon />
        <span className="@max-xl/selection:sr-only">{duplicateLabel}</span>
      </Button>
      <Button
        size="sm"
        tooltip={t("common.delete")}
        variant="destructive-ghost"
        onClick={onDelete}
      >
        <Trash2Icon />
        <span className="@max-xl/selection:sr-only">{t("common.delete")}</span>
      </Button>
    </>
  );
};
type RowDuplicatePrimaryActionProps = {
  label: string;
  onDuplicate: () => Promise<void>;
  pending: boolean;
  presentation: "menu-only" | "primary";
};

const RowDuplicatePrimaryAction = ({
  label,
  onDuplicate,
  pending,
  presentation,
}: RowDuplicatePrimaryActionProps) => {
  const t = useTranslations();
  if (presentation !== "primary") {
    return null;
  }

  return (
    <Button
      aria-label={label}
      className="opacity-0 transition-opacity group-hover/row:opacity-100 focus-visible:opacity-100 pointer-coarse:opacity-100"
      disabled={pending}
      disabledReason={t("workspaces.duplicatingRow")}
      onClick={(event) => {
        event.stopPropagation();
        detached(onDuplicate(), "row-actions.duplicate-primary");
      }}
      onPointerDown={(event) => event.stopPropagation()}
      size="icon-xs"
      variant="ghost"
    >
      {pending ? <Loader label={label} size="sm" /> : <DuplicateIcon />}
    </Button>
  );
};

const RowOpenMenuActions = ({
  canUploadVersion,
  isBulk,
  onOpen,
  onRename,
  onUploadVersion,
  uploadVersionPending,
}: {
  canUploadVersion: boolean;
  isBulk: boolean;
  onOpen: (() => void) | undefined;
  onRename: (() => void) | undefined;
  onUploadVersion: () => void;
  uploadVersionPending: boolean;
}) => {
  const t = useTranslations();
  return (
    <>
      {onOpen !== undefined && (
        <MenuItem onClick={onOpen}>
          <EyeIcon />
          {t("common.preview")}
        </MenuItem>
      )}
      {!isBulk && onRename !== undefined && (
        <MenuItem onClick={onRename}>
          <PencilIcon />
          {t("common.rename")}
        </MenuItem>
      )}
      {canUploadVersion && (
        <MenuItem disabled={uploadVersionPending} onClick={onUploadVersion}>
          <UploadIcon />
          {t("fileDetail.uploadNewVersion")}
        </MenuItem>
      )}
    </>
  );
};

export const RowOcrMenuActions = ({
  canRunOcr,
  isPending,
  onRun,
  rowSources,
  selectedSource,
}: {
  canRunOcr: boolean;
  isPending: boolean;
  onRun: (source: OcrSource | undefined) => Promise<void>;
  rowSources: readonly OcrSource[];
  selectedSource: OcrSource | undefined;
}) => {
  const t = useTranslations();
  return (
    <>
      {canRunOcr && (
        <WithOcrBatchHelp>
          <CapabilityAction action={{ capability: "ocr" }}>
            {(capabilityProps) => (
              <MenuItem
                className="min-w-0 flex-1"
                disabled={isPending}
                onClick={() =>
                  detached(onRun(selectedSource), "row-actions.run-ocr")
                }
                {...capabilityProps}
              >
                <ScanTextIcon />
                {t("workspaces.files.queueForOcr")}
              </MenuItem>
            )}
          </CapabilityAction>
        </WithOcrBatchHelp>
      )}
      {rowSources.length > 0 && (
        <MenuSub>
          <WithOcrBatchHelp>
            <CapabilityAction action={{ capability: "ocr" }}>
              {(capabilityProps) => (
                <MenuSubTrigger className="min-w-0 flex-1" {...capabilityProps}>
                  <ScanTextIcon />
                  {t("workspaces.files.queueForOcr")}
                </MenuSubTrigger>
              )}
            </CapabilityAction>
          </WithOcrBatchHelp>
          <MenuSubPopup>
            {rowSources.map((source) => (
              <CapabilityAction
                key={source.fieldId}
                action={{ capability: "ocr" }}
              >
                {(capabilityProps) => (
                  <MenuItem
                    disabled={isPending}
                    onClick={() =>
                      detached(onRun(source), "row-actions.run-ocr")
                    }
                    {...capabilityProps}
                  >
                    <ScanTextIcon />
                    <TruncatedText
                      className="max-w-64"
                      render={<BidiText as="span" />}
                    >
                      {source.fileName}
                    </TruncatedText>
                  </MenuItem>
                )}
              </CapabilityAction>
            ))}
          </MenuSubPopup>
        </MenuSub>
      )}
    </>
  );
};

const RowCellMenuActions = ({
  canRetry,
  entityId,
  isBulk,
  metadataTarget,
  onRetry,
  retryDisabled,
  workspaceId,
}: {
  canRetry: boolean;
  entityId: string;
  isBulk: boolean;
  metadataTarget: RowActionsProps["cellMetadataTarget"];
  onRetry: () => Promise<void>;
  retryDisabled: boolean;
  workspaceId: string;
}) => {
  const t = useTranslations();
  if (isBulk || metadataTarget === null || metadataTarget === undefined) {
    return null;
  }
  return (
    <>
      {canRetry && (
        <MenuItem
          disabled={retryDisabled}
          onClick={() => detached(onRetry(), "row-actions.retry-cell")}
        >
          <RefreshCwIcon />
          {t("common.retry")}
        </MenuItem>
      )}
      <CellLockMenuItem
        entityId={entityId}
        metadata={metadataTarget.metadata}
        propertyId={metadataTarget.propertyId}
        workspaceId={workspaceId}
      />
      <MenuSeparator />
      <CellMetadataMenuSection
        entityId={entityId}
        metadata={metadataTarget.metadata}
        propertyId={metadataTarget.propertyId}
        workspaceId={workspaceId}
      />
    </>
  );
};

const RowFolderMenuActions = ({
  entity,
  isBulk,
  isFolder,
  onSubfolderCreated,
  workspaceId,
}: {
  entity: WorkspaceEntity;
  isBulk: boolean;
  isFolder: boolean;
  onSubfolderCreated: RowActionsProps["onSubfolderCreated"];
  workspaceId: string;
}) => {
  if (isBulk || !isFolder || onSubfolderCreated === undefined) {
    return null;
  }
  return (
    <CreateSubfolderMenuItem
      entity={entity}
      onSubfolderCreated={onSubfolderCreated}
      workspaceId={workspaceId}
    />
  );
};

/** A file action stella desktop runs, with the desktop status it depends on. */
type RowDesktopAction = {
  capability: Capability;
  label: ReactNode;
  onSelect: () => void;
  onSetUp: (step: DesktopSetupStep) => void;
  status: DesktopActionStatus;
};

/**
 * The menu's desktop group: the desktop status first, so it reads as what the
 * actions below need, then actions named by what they do. Editing applies to
 * Office files and signing to PDFs, so at most one of them is offered.
 */
const RowDesktopMenuActions = ({
  edit,
  onReleaseLock,
  sign,
}: {
  edit: RowDesktopAction | null;
  onReleaseLock: (() => Promise<void>) | null;
  sign: RowDesktopAction | null;
}) => {
  const t = useTranslations();
  const statusSource = edit ?? sign;
  if (statusSource === null && onReleaseLock === null) {
    return null;
  }
  return (
    <>
      <MenuSeparator />
      {statusSource !== null && (
        <DesktopSetupMenuItem
          onSetUp={statusSource.onSetUp}
          status={statusSource.status}
        />
      )}
      {edit !== null && (
        <CapabilityAction action={{ capability: edit.capability }}>
          {(capabilityProps) => (
            <MenuItem onClick={edit.onSelect} {...capabilityProps}>
              <LaptopIcon />
              {edit.label}
            </MenuItem>
          )}
        </CapabilityAction>
      )}
      {sign !== null && (
        <CapabilityAction action={{ capability: sign.capability }}>
          {(capabilityProps) => (
            <MenuItem onClick={sign.onSelect} {...capabilityProps}>
              <SignatureIcon />
              {sign.label}
            </MenuItem>
          )}
        </CapabilityAction>
      )}
      {onReleaseLock !== null && (
        <MenuItem
          onClick={() => detached(onReleaseLock(), "row-actions.release-lock")}
        >
          <LockOpenIcon />
          {t("workspaces.files.desktopEdit.releaseLock")}
        </MenuItem>
      )}
    </>
  );
};

export const RowFeatureMenuActions = ({
  canCreateEntity,
  entity,
  file,
  isBulk,
  isFolder,
  onChatAbout,
  onEditPages,
  onOpenVersionHistory,
  onTranslate,
  translationTarget,
}: {
  canCreateEntity: boolean;
  entity: WorkspaceEntity;
  file: ReturnType<typeof getFirstFile>;
  isBulk: boolean;
  isFolder: boolean;
  onChatAbout: (() => void) | undefined;
  onEditPages: (() => void) | undefined;
  onOpenVersionHistory: (() => void) | undefined;
  onTranslate: () => void;
  translationTarget: TranslationTarget | null;
}) => {
  const t = useTranslations();
  return (
    <>
      {!isBulk &&
        !isFolder &&
        entity.kind !== "task" &&
        file !== null &&
        onOpenVersionHistory !== undefined && (
          // "Open", not the inspector's "Move to main view": from a file
          // row nothing is moved, and "Move" here would read as relocating
          // the file (see "Copy/Move to matter" in the same menu).
          <MenuItem onClick={onOpenVersionHistory}>
            <Maximize2Icon />
            {t("common.open")}
          </MenuItem>
        )}
      {onEditPages !== undefined && (
        <MenuItem onClick={onEditPages}>
          <EditPagesIcon />
          {t("workspaces.pdf.pageEditor.editPages")}
        </MenuItem>
      )}
      {onChatAbout !== undefined && (
        <CapabilityAction action={{ capability: "ai" }}>
          {(capabilityProps) => (
            <MenuItem onClick={onChatAbout} {...capabilityProps}>
              <MessageSquareIcon />
              {t("chat.chatAbout")}
            </MenuItem>
          )}
        </CapabilityAction>
      )}
      {translationTarget !== null && (
        <CapabilityAction
          action={{
            capability:
              translationTarget.mimeType === DOCX_MIME_TYPE
                ? "translation"
                : "deepl",
          }}
        >
          {(capabilityProps) => (
            <MenuItem
              disabled={!canCreateEntity}
              onClick={onTranslate}
              {...capabilityProps}
            >
              <LanguagesIcon />
              {t("common.translate")}
            </MenuItem>
          )}
        </CapabilityAction>
      )}
    </>
  );
};

const RowTranslationDialog = ({
  canCreateEntity,
  entity,
  onOpenChange,
  open,
  target,
  workspaceId,
}: {
  canCreateEntity: boolean;
  entity: WorkspaceEntity;
  onOpenChange: (open: boolean) => void;
  open: boolean;
  target: TranslationTarget | null;
  workspaceId: string;
}) => {
  const { viewId } = useWorkspaceViewParams(workspaceId);
  if (target === null) {
    return null;
  }
  return (
    <TranslateDocumentDialog
      disabled={!canCreateEntity}
      entityId={entity.entityId}
      entityVersionKey={entity.version}
      fieldId={target.fieldId}
      isDocx={target.mimeType === DOCX_MIME_TYPE}
      mode="controlled"
      onOpenChange={onOpenChange}
      open={open}
      viewId={viewId}
      workspaceId={workspaceId}
    />
  );
};

const RowCellOcrExportMenuActions = ({
  onExport,
  sources,
}: {
  onExport: (source: OcrSource, format: OcrExportFormat) => Promise<void>;
  sources: readonly OcrSource[];
}) => {
  const t = useTranslations();
  if (sources.length !== 1) {
    return null;
  }
  return (
    <>
      <MenuSeparator />
      {sources.map((source) => (
        <OcrExportMenuItems
          key={source.fieldId}
          exportStatus={source.exportStatus}
          onDownload={(format) =>
            detached(onExport(source, format), "row-actions.ocr-export")
          }
          searchablePdfLabel={t("workspaces.files.downloadSearchablePdf")}
          textLabel={t("workspaces.files.downloadExtractedText")}
        />
      ))}
    </>
  );
};

type RowFileOperationsMenuProps = {
  duplicatePending: boolean;
  downloadRenditions: readonly DownloadRendition[];
  exportableOcrSources: readonly OcrSource[];
  hasAnyFile: boolean;
  hasAnyFolder: boolean;
  onCopyToMatter: () => void;
  onDelete: () => void;
  onDownload: (variant: DownloadVariant) => Promise<void>;
  onDuplicate: () => Promise<void>;
  onOcrExport: (source: OcrSource, format: OcrExportFormat) => Promise<void>;
  onZipDownload: () => Promise<void>;
};

const RowFileOperationsMenu = ({
  duplicatePending,
  downloadRenditions,
  exportableOcrSources,
  hasAnyFile,
  hasAnyFolder,
  onCopyToMatter,
  onDelete,
  onDownload,
  onDuplicate,
  onOcrExport,
  onZipDownload,
}: RowFileOperationsMenuProps) => {
  const t = useTranslations();
  const hasDownloadAsMenu =
    downloadRenditions.length > 0 || exportableOcrSources.length > 0;
  const renderOcrExport = (source: OcrSource) => (
    <OcrExportMenuItems
      exportStatus={source.exportStatus}
      onDownload={(format) =>
        detached(onOcrExport(source, format), "row-actions.ocr-export")
      }
      searchablePdfLabel={t("workspaces.files.downloadSearchablePdf")}
      textLabel={t("workspaces.files.downloadExtractedText")}
    />
  );
  return (
    <>
      <MenuSeparator />
      {hasAnyFile && (
        <MenuItem
          onClick={() =>
            detached(
              onDownload(getPrimaryDownloadVariant(downloadRenditions)),
              "row-actions.download",
            )
          }
        >
          <DownloadIcon />
          {t("common.download")}
        </MenuItem>
      )}
      {hasDownloadAsMenu && (
        <MenuSub>
          <MenuSubTrigger>
            <FileDownIcon />
            {t("workspaces.files.downloadAs")}
          </MenuSubTrigger>
          <MenuSubPopup>
            <DownloadRenditionMenuItems
              onSelect={(rendition) =>
                detached(onDownload(rendition), "row-actions.download")
              }
              renditions={downloadRenditions}
            />
            {exportableOcrSources.length === 1 &&
              exportableOcrSources.map((source) => (
                <OcrExportMenuItems
                  key={source.fieldId}
                  exportStatus={source.exportStatus}
                  onDownload={(format) =>
                    detached(
                      onOcrExport(source, format),
                      "row-actions.ocr-export",
                    )
                  }
                  searchablePdfLabel={t(
                    "workspaces.files.downloadSearchablePdf",
                  )}
                  textLabel={t("workspaces.files.downloadExtractedText")}
                />
              ))}
            {exportableOcrSources.length > 1 &&
              exportableOcrSources.map((source) => (
                <MenuSub key={source.fieldId}>
                  <MenuSubTrigger>
                    <ScanTextIcon />
                    <TruncatedText
                      className="max-w-64"
                      render={<BidiText as="span" />}
                    >
                      {source.fileName}
                    </TruncatedText>
                  </MenuSubTrigger>
                  <MenuSubPopup>{renderOcrExport(source)}</MenuSubPopup>
                </MenuSub>
              ))}
          </MenuSubPopup>
        </MenuSub>
      )}
      {hasAnyFolder && (
        <MenuItem
          onClick={() => detached(onZipDownload(), "row-actions.zip-download")}
        >
          <ArchiveIcon />
          {t("workspaces.files.downloadAsZip")}
        </MenuItem>
      )}
      <MenuItem
        disabled={duplicatePending}
        onClick={() => detached(onDuplicate(), "row-actions.duplicate")}
      >
        <DuplicateIcon />
        {duplicatePending ? t("common.duplicating") : t("common.duplicate")}
      </MenuItem>
      <MenuItem onClick={onCopyToMatter}>
        <FolderSyncIcon />
        {t("workspaces.copyToMatter.menuItem")}
      </MenuItem>
      <MenuSeparator />
      {/* Only requests the deletion: the confirmation lives outside the menu
          so the menu can close under it like every other dialog here. */}
      <MenuItem onClick={onDelete} variant="destructive">
        <Trash2Icon />
        {t("common.delete")}
      </MenuItem>
    </>
  );
};

type CreateSubfolderMenuItemProps = {
  entity: WorkspaceEntity;
  workspaceId: string;
  onSubfolderCreated: NonNullable<RowActionsProps["onSubfolderCreated"]>;
};

const CreateSubfolderMenuItem = ({
  entity,
  workspaceId,
  onSubfolderCreated,
}: CreateSubfolderMenuItemProps) => {
  const t = useTranslations();
  const createEntities = useCreateEntities();
  const workflowView = useIsWorkflowRunning(workspaceId);
  const workflowDisabled = workflowActionsDisabled(workflowView);
  const isEntitiesLimitReached = useEntitiesCountLimit(workspaceId);

  if (isEntitiesLimitReached) {
    return null;
  }

  const handleCreateSubfolder = () => {
    createEntities.mutate(
      {
        workspaceId,
        type: "manual-input",
        kind: "folder",
        parentId: entity.entityId,
        name: t("workspaces.newFolder"),
      },
      {
        onSuccess: (data) => {
          stellaToast.add({
            title: t("success.folderCreated"),
            type: "success",
          });
          onSubfolderCreated(data.entityId, entity.entityId);
        },
        onError: (error) => {
          notifyUserError(error, t("errors.actionFailed"));
        },
      },
    );
  };

  return (
    <>
      <WorkflowQueryFeedback display="menu" view={workflowView} />
      <MenuItem
        disabled={workflowDisabled || createEntities.isPending}
        onClick={handleCreateSubfolder}
      >
        <FolderPlusIcon />
        {t("workspaces.filesystem.newSubfolder")}
      </MenuItem>
    </>
  );
};

type CreateFolderFromSelectionMenuItemProps = {
  getAncestorIds: RowActionsProps["getAncestorIds"];
  onFolderCreated: RowActionsProps["onSubfolderCreated"];
  targets: readonly WorkspaceEntity[];
  workspaceId: string;
};

const CreateFolderFromSelectionMenuItem = ({
  getAncestorIds,
  onFolderCreated,
  targets,
  workspaceId,
}: CreateFolderFromSelectionMenuItemProps) => {
  const t = useTranslations();
  const createFolder = useCreateFolderFromSelection();
  const workflowView = useIsWorkflowRunning(workspaceId);
  const workflowDisabled = workflowActionsDisabled(workflowView);
  const isEntitiesLimitReached = useEntitiesCountLimit(workspaceId);
  const canCreateAndMove = usePermissions({ entity: ["create", "update"] });
  const plan = planFolderFromSelection(
    toCopyToMatterEntities(targets, getAncestorIds),
  );
  const movedIds = new Set(plan.entityIds);
  const movesReadOnly = targets.some(
    (target) => target.readOnly && movedIds.has(target.entityId),
  );

  if (isEntitiesLimitReached || !canCreateAndMove || movesReadOnly) {
    return null;
  }

  // The menu closes, and the selection with it, before the request settles,
  // so the outcome is read from the request itself rather than from
  // per-call mutation callbacks bound to this item.
  const handleCreate = async () => {
    const created = await Result.tryPromise(
      async () =>
        await createFolder.mutateAsync({
          workspaceId,
          name: t("workspaces.newFolder"),
          parentId: plan.parentId,
          entityIds: plan.entityIds,
        }),
    );
    if (Result.isError(created)) {
      notifyUserError(created.error, t("errors.actionFailed"));
      return;
    }
    stellaToast.add({ title: t("success.folderCreated"), type: "success" });
    onFolderCreated?.(created.value.entityId, plan.parentId);
  };

  return (
    <>
      <WorkflowQueryFeedback display="menu" view={workflowView} />
      <MenuItem
        disabled={workflowDisabled || createFolder.isPending}
        onClick={() =>
          detached(handleCreate(), "row-actions.create-folder-from-selection")
        }
      >
        <FolderPlusIcon />
        {t("workspaces.newFolder")}
      </MenuItem>
      <MenuSeparator />
    </>
  );
};

// -- Helpers (avoid duplicating logic between single/bulk) --

const toCopyToMatterEntities = (
  targets: readonly (WorkspaceEntity | TableTreeNode)[],
  getAncestorIds?: (entityId: string) => string[],
): CopyToMatterEntity[] => {
  // Filesystem callers pass `getAncestorIds`, a resolver spanning the full
  // entity set (including the ancestor folders a filter/search hid), so the
  // chain stays unbroken across hidden intermediate folders. Other callers fall
  // back to a lookup built from the selection's own parent/child links.
  let resolve = getAncestorIds;
  if (!resolve) {
    const parentById = buildSelectionParentLookup(targets);
    resolve = (entityId: string) => resolveAncestorIds(entityId, parentById);
  }

  return targets.map((entity) => ({
    entityId: entity.entityId,
    entityName: getEntityName(entity),
    kind: entity.kind,
    ancestorIds: resolve(entity.entityId),
  }));
};

type FileRef = { fieldId: string; fileName: string };
type Msg = { downloading: string; failed: string };

const downloadEntityAsZip = async (
  workspaceId: string,
  entity: WorkspaceEntity,
  msg: Msg,
) => {
  const name = getEntityName(entity);
  const toastId = stellaToast.add({
    type: "loading",
    title: msg.downloading,
  });

  const responseResult = await Result.tryPromise(
    async () =>
      await fetchWithTimeout(
        apiUrl(`/entities/${workspaceId}/zip/${entity.entityId}`),
        {
          credentials: "include",
          timeoutMs: 60_000,
        },
      ),
  );

  if (Result.isError(responseResult)) {
    notifyUserError(responseResult.error, msg.failed, { toastId });
    return;
  }

  const response = responseResult.value;

  if (!response.ok) {
    const body = await Result.tryPromise(async () => {
      const payload: unknown = await response.json();
      return payload;
    });
    notifyUserError(
      toAPIError({
        status: response.status,
        value: Result.isError(body) ? undefined : body.value,
      }),
      msg.failed,
      { toastId },
    );
    return;
  }

  const blobResult = await Result.tryPromise(async () => await response.blob());

  if (Result.isError(blobResult)) {
    notifyUserError(blobResult.error, msg.failed, { toastId });
    return;
  }

  stellaToast.close(toastId);
  downloadFile(blobResult.value, `${name}.zip`);
};

const downloadOcrExport = async ({
  workspaceId,
  source,
  format,
  msg,
}: {
  workspaceId: string;
  source: OcrSource;
  format: OcrExportFormat;
  msg: Msg;
}) => {
  const responseResult = await Result.tryPromise(
    async () =>
      await fetchWithTimeout(
        apiUrl(
          `/files/${encodeURIComponent(workspaceId)}/ocr-export/${encodeURIComponent(source.fieldId)}?format=${format}`,
        ),
        {
          credentials: "include",
          timeoutMs: 60_000,
        },
      ),
  );
  if (Result.isError(responseResult)) {
    notifyUserError(responseResult.error, msg.failed);
    return;
  }
  if (!responseResult.value.ok) {
    const body = await Result.tryPromise(async () => {
      const payload: unknown = await responseResult.value.json();
      return payload;
    });
    notifyUserError(
      toAPIError({
        status: responseResult.value.status,
        value: Result.isError(body) ? undefined : body.value,
      }),
      msg.failed,
    );
    return;
  }

  const blobResult = await Result.tryPromise(
    async () => await responseResult.value.blob(),
  );
  if (Result.isError(blobResult)) {
    notifyUserError(blobResult.error, msg.failed);
    return;
  }
  downloadFile(blobResult.value, getOcrExportFileName(source.fileName, format));
};

/**
 * One field's file, in the copy the menu asked for. The download itself is
 * owned by `downloadTabFile`, shared with the inspector header, so both entry
 * points hand over the same bytes for the same choice.
 */
const downloadSingleFile = async (
  workspaceId: string,
  file: FileRef,
  variant: DownloadVariant,
) =>
  await downloadTabFile({
    fieldId: file.fieldId,
    fileName: file.fileName,
    variant,
    workspaceId,
    onError: (message, error) => {
      notifyUserError(error, message);
    },
  });
