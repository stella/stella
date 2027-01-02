import { Suspense, useMemo, useRef, useState } from "react";

import { dropTargetForExternal } from "@atlaskit/pragmatic-drag-and-drop/adapter/drop-target-for-external";
import { containsFiles } from "@atlaskit/pragmatic-drag-and-drop/utils/contains-files";
import { getFiles } from "@atlaskit/pragmatic-drag-and-drop/utils/get-files";
import { useQuery, useSuspenseQuery } from "@tanstack/react-query";
import { getRouteApi, Navigate, useRouter } from "@tanstack/react-router";
import { Result } from "better-result";
import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { useTaskDisplayName } from "@stll/ui/task-name";

import { framePart } from "@/components/frame-part";
import { usePdfReading } from "@/components/pdf/reading-style";
import {
  OriginalDownload,
  pdfFileRecovery,
} from "@/components/viewer/document-unavailable";
import "@stll/folio-react/editor.css";

import {
  DOCX_MIME_TYPE,
  PDF_MIME_TYPE,
  PPTX_MIME_TYPE,
  XLSX_MIME_TYPE,
} from "@stll/api-contract/mime-types";
import {
  useExternalSyncEffect,
  useLatestCallback,
  useLayoutSyncEffect,
  useMountEffect,
} from "@stll/ui/effects";

import { openEntityInInspector } from "@/components/chat/entity-open";
import { shouldUseDocxBrowserEditor } from "@/components/docx/docx-browser-editor.logic";
import { useUnreadableDocx } from "@/components/docx/docx-document-status-store";
import { DocxEditorActionBar } from "@/components/docx/docx-editor-action-bar";
import { DocxEditorSlot } from "@/components/docx/docx-editor-host";
import {
  DOCX_EDITOR_SLOT,
  docxEditorHostKey,
} from "@/components/docx/docx-editor-host.logic";
import type { DocxEditorSlotBindings } from "@/components/docx/docx-editor-host.logic";
import { DocxLoadingSheet } from "@/components/docx/docx-loading-sheet";
import { ReadOnlyDocxDocument } from "@/components/docx/read-only-docx-document";
import { FileDropOverlay } from "@/components/file-drop-zone";
import { DOCUMENT_PANE } from "@/components/inspector/document-pane";
import type { DocumentPane } from "@/components/inspector/document-pane";
import { downloadTabFile } from "@/components/inspector/file-download-service";
import {
  getEntityFileDownloadRenditions,
  getPrimaryDownloadVariant,
} from "@/components/inspector/file-download-service.logic";
import type { DownloadVariant } from "@/components/inspector/file-download-service.logic";
import { useInspectorCommandStore } from "@/components/inspector/inspector-command-store";
import type { FileFacet } from "@/components/inspector/inspector-store-types";
import { useInspectorTabsStore } from "@/components/inspector/inspector-tabs-store";
import { OlderVersionNotice } from "@/components/inspector/older-version-notice";
import {
  PdfSignRequiredDialog,
  usePdfSignFlow,
} from "@/components/inspector/pdf-sign-action";
import { useIsPdfAddressed } from "@/components/inspector/pdf-sign-selection";
import { resolvePdfSignTarget } from "@/components/inspector/pdf-signing.logic";
import { PlaybookFacet } from "@/components/inspector/playbook-facet";
import { useIsCurrentVersion } from "@/components/inspector/shown-version";
import type { InlinePdfEditorHandle } from "@/components/pdf/inline-pdf-viewer";
import PdfViewer, { PDFSuspenseFallback } from "@/components/pdf/pdf-viewer";
import { PdfLoadingShell } from "@/components/pdf/pdf-viewer.pending";
import { DefaultErrorComponent } from "@/components/route-components";
import { RouteDocumentTitle } from "@/components/route-document-title";
import { UnsavedWorkDialog } from "@/components/unsaved-work-dialog";
import { RecoverableViewerBoundary } from "@/components/viewer/recoverable-viewer-boundary";
import { useSyncJustifications } from "@/components/workspaces/hooks/use-sync-justifications";
import { usePermissions } from "@/hooks/use-permissions";
import { useLeaveQuestion, useUnsavedWork } from "@/hooks/use-unsaved-work";
import { getAnalytics } from "@/lib/analytics/provider";
import { getNativeOfficeViewerFormat } from "@/lib/consts";
import { detached } from "@/lib/detached";
import { APIError } from "@/lib/errors/api";
import { ClientOperationError } from "@/lib/errors/client";
import { notifyUserError } from "@/lib/errors/user-toast";
import { fileOptions } from "@/lib/files/queries";
import { useEntityVersionUpload } from "@/lib/files/use-entity-version-upload";
import type { InlinePdfSource } from "@/lib/pdf/page-editor/use-inline-pdf-save";
import {
  PDFProvider,
  usePDFStore,
  usePDFStoreApi,
} from "@/lib/pdf/pdf-context";
import { getPDFPageIdByNumber } from "@/lib/pdf/utils";
import { entityOptions } from "@/lib/workspaces/queries/entities";
import {
  entityVersionsOptions,
  fieldFileOptions,
} from "@/lib/workspaces/queries/entity-versions";
import { TranslateDocumentDialog } from "@/routes/_protected.workspaces/$workspaceId/-components/translate-document-dialog";
import { usePageOrganizerOpen } from "@/routes/_protected.workspaces/$workspaceId/-hooks/use-page-organizer-open";
import "@/components/pdf/peek/peek-docx.css";
import { useWorkspaceStore } from "@/lib/workspaces/store";
import { getCurrentWorkspaceDocument } from "@/lib/workspaces/use-workspace-view-params";
import {
  InspectorFieldLifecycle,
  InspectorFileOpenLifecycle,
} from "@/routes/_protected.workspaces/$workspaceId/-components/full-view-document-tab";
import { PdfViewerControls } from "@/routes/_protected.workspaces/-components/pdf-viewer-controls";

import {
  DOCUMENT_DROP_ZONE_CLASS,
  DOCUMENT_SHEET_SLOT,
  DOCUMENT_SHEET_SLOT_CLASS,
  DocumentPageFrame,
  DocumentToolbarRow,
} from "./-$viewId.document.pending";
import { DocumentFileActions } from "./-components/document/document-file-actions";
import { DocumentPanelFacet } from "./-components/document/document-panel-facet";
import { DocxZoomMenuRow } from "./-components/document/docx-zoom-menu-row";
import { useDocumentPageEditor } from "./-components/document/use-document-page-editor";

const routeApi = getRouteApi(
  "/_protected/workspaces/$workspaceId/$viewId/document",
);

const OfficeFileViewer = framePart(
  async () => {
    const m = await import("@/components/office/office-file-viewer");
    return { default: m.OfficeFileViewer };
  },
  "inline",
  () => <DocxLoadingSheet />,
);

const PDFPageOrganizer = framePart(
  async () => {
    const m = await import("@/components/pdf/page-organizer");
    return { default: m.PDFPageOrganizer };
  },
  "inline",
  () => <PDFSuspenseFallback />,
);

const AnonymizeScrollSync = () => {
  const pageNumber = routeApi.useSearch({ select: (s) => s.pdfPage ?? 1 });
  const pdfStore = usePDFStoreApi();
  useExternalSyncEffect(() => {
    const applyPendingScroll = () => {
      const pdfState = pdfStore.getState();
      const workspaceState = useWorkspaceStore.getState();
      const pageId = getPDFPageIdByNumber({
        fieldId: pdfState.fieldId,
        pageCount: pdfState.pageCount,
        pageNumber,
      });
      const pendingAnonymizeEntityId =
        workspaceState.pdfViewer.pendingAnonymizeEntityId;
      if (pendingAnonymizeEntityId === null || pageId === undefined) {
        return;
      }

      // Claim the one-shot request before writing the PDF store. Zustand
      // subscriptions run synchronously; writing `scrollTo` first would
      // re-enter this callback while the request was still pending.
      workspaceState.setPendingAnonymizeEntityId(null);
      pdfState.setScrollTo({
        pageId,
        target: {
          kind: "anonymizeEntity",
          entityId: pendingAnonymizeEntityId,
        },
      });
    };

    applyPendingScroll();
    const unsubscribePdf = pdfStore.subscribe(applyPendingScroll);
    const unsubscribeWorkspace =
      useWorkspaceStore.subscribe(applyPendingScroll);
    return () => {
      unsubscribePdf();
      unsubscribeWorkspace();
    };
  }, [pageNumber, pdfStore]);

  return null;
};

/**
 * Which facet the document's inspector tab opens on, per arrangement. Total
 * over the pane vocabulary so a new arrangement cannot leave the inspector on
 * whatever the previous one happened to open; `undefined` is the tab's own
 * default, which the unswapped arrangement keeps.
 */
const INSPECTOR_FACET_BY_PANE = {
  document: undefined,
  review: "preview",
  margin: "playbook",
} as const satisfies Record<DocumentPane, FileFacet | undefined>;

/** Scrolls the PDF viewer to the cited page when the route's
 *  `justification`/`justificationPage` search params change. The peek
 *  flow used to drive scroll directly via PeekJustification, but the
 *  full-view route only sets `activeJustification` (which controls
 *  bbox highlighting); without this sync, clicking a metadata row
 *  highlights the bbox but doesn't move the viewer. */
const JustificationScrollSync = () => {
  const justificationId = routeApi.useSearch({
    select: (s) => s.justification,
  });
  const justificationPage = routeApi.useSearch({
    select: (s) => s.justificationPage,
  });
  const pageId = usePDFStore((s) =>
    justificationPage === undefined
      ? undefined
      : getPDFPageIdByNumber({
          fieldId: s.fieldId,
          pageCount: s.pageCount,
          pageNumber: justificationPage,
        }),
  );
  const setScrollTo = usePDFStore((s) => s.setScrollTo);

  useExternalSyncEffect(() => {
    if (!justificationId || pageId === undefined) {
      return;
    }
    setScrollTo({
      pageId,
      target: { kind: "justification", id: justificationId },
    });
  }, [justificationId, pageId, setScrollTo]);

  return null;
};

export function DocumentPage() {
  const { viewId, workspaceId } = routeApi.useParams({
    select: (p) => ({ viewId: p.viewId, workspaceId: p.workspaceId }),
  });
  const initialFieldId = routeApi.useSearch({ select: (s) => s.field });
  const entityId = routeApi.useSearch({ select: (s) => s.entity });

  // Guard: redirect if required search params are missing (stale URL)
  if (!entityId || !initialFieldId) {
    return <Navigate to="/workspaces/$workspaceId" params={{ workspaceId }} />;
  }

  return (
    <DocumentRoute
      entityId={entityId}
      initialFieldId={initialFieldId}
      viewId={viewId}
      workspaceId={workspaceId}
    />
  );
}

type SavedHistory = {
  fieldId: string;
  entityId: string;
  workspaceId: string;
  history: InlinePdfEditorHandle["history"];
};
function DocumentRoute({
  entityId,
  initialFieldId,
  viewId,
  workspaceId,
}: {
  entityId: string;
  initialFieldId: string;
  viewId: string;
  workspaceId: string;
}) {
  const [savedHistory, setSavedHistory] = useState<SavedHistory | null>(null);
  const editorPdfSignFlow = usePdfSignFlow(
    { entityId, fieldId: initialFieldId, workspaceId },
    useIsPdfAddressed(),
  );

  return (
    <RouteComponentInner
      resume={
        savedHistory?.fieldId === initialFieldId &&
        savedHistory.workspaceId === workspaceId &&
        savedHistory.entityId === entityId
          ? savedHistory.history
          : undefined
      }
      setSavedHistory={setSavedHistory}
      editorPdfSignFlow={editorPdfSignFlow}
      entityId={entityId}
      initialFieldId={initialFieldId}
      key={`${workspaceId}:${entityId}:${initialFieldId}`}
      viewId={viewId}
      workspaceId={workspaceId}
    />
  );
}

function RouteComponentInner({
  resume,
  setSavedHistory,
  editorPdfSignFlow,
  workspaceId,
  viewId,
  entityId,
  initialFieldId,
}: {
  resume: InlinePdfEditorHandle["history"] | undefined;
  setSavedHistory: (history: SavedHistory) => void;
  editorPdfSignFlow: ReturnType<typeof usePdfSignFlow>;
  workspaceId: string;
  viewId: string;
  entityId: string;
  initialFieldId: string;
}) {
  const [activeFieldId, setActiveFieldId] = useState(initialFieldId);
  const fieldId = activeFieldId;
  const panel = routeApi.useSearch({ select: (s) => s.panel });
  const t = useTranslations();
  const canUpdateEntity = usePermissions({ entity: ["update"] });
  const isCurrentVersion = useIsCurrentVersion({
    workspaceId,
    entityId,
    fieldId,
  });
  const canCreateEntity = usePermissions({ entity: ["create"] });
  useSyncJustifications({ workspaceId, entityIds: [entityId] });
  const hasPages = useWorkspaceStore((s) => s.pdfPageCount > 0);
  const scaleOffset = useWorkspaceStore((s) => s.pdfViewer.scaleOffset);
  const docxLoadingFallback = useMemo(
    () => <DocxLoadingSheet scaleOffset={scaleOffset} />,
    [scaleOffset],
  );
  const justificationId = routeApi.useSearch({
    select: (s) => s.justification,
  });
  const justificationPage = routeApi.useSearch({
    select: (s) => s.justificationPage,
  });
  // `editing=true` in the URL means the user landed here from a
  // sidepeek that was already unlocked for editing. Honoring it
  // drops them straight back into the edit session instead of
  // making them click into the doc again.
  const initialEditing = routeApi.useSearch({
    select: (s) => s.editing ?? false,
  });
  const pageNumber = routeApi.useSearch({ select: (s) => s.pdfPage ?? 1 });
  const pdfMode = routeApi.useSearch({ select: (s) => s.pdfMode });
  const initialBlockId = routeApi.useSearch({ select: (s) => s.block });
  const initialCommentId = routeApi.useSearch({ select: (s) => s.comment });
  const pane = routeApi.useSearch({
    select: (s) => s.pane ?? DOCUMENT_PANE.document,
  });
  const requestBlockScroll = useInspectorCommandStore(
    (s) => s.requestBlockScroll,
  );
  const requestDocxComment = useInspectorCommandStore(
    (s) => s.requestDocxComment,
  );
  // A `block` deep link scrolls the DOCX editor once it mounts; the editor's
  // block-scroll hook retries until the block resolves and then clears it.
  useMountEffect(() => {
    if (initialBlockId) {
      requestBlockScroll({ tabId: initialFieldId, blockId: initialBlockId });
    }
    if (initialCommentId) {
      requestDocxComment({
        tabId: initialFieldId,
        commentKey: initialCommentId,
      });
    }
  });
  const { data: entity, error: entityError } = useSuspenseQuery(
    entityOptions(workspaceId, entityId),
  );
  const versionDataQuery = useQuery(
    entityVersionsOptions({ workspaceId, entityId }),
  );
  const versionData = versionDataQuery.data;
  const setActiveJustification = useWorkspaceStore(
    (s) => s.setActiveJustification,
  );
  const resetPdfViewerState = useWorkspaceStore((s) => s.resetPdfViewerState);
  const currentFileFieldIdsByPropertyRef = useRef<Map<string, string> | null>(
    null,
  );
  currentFileFieldIdsByPropertyRef.current ??= new Map();
  const navigate = routeApi.useNavigate();

  const taskName = useTaskDisplayName(entity.name);
  const documentTitle =
    entity.kind === "task"
      ? taskName.label
      : entity.name || t("common.document");

  useExternalSyncEffect(() => {
    if (!(APIError.is(entityError) && entityError.status === 404)) {
      return;
    }

    detached(
      navigate({
        to: "/workspaces/$workspaceId",
        params: { workspaceId },
        replace: true,
      }),
      "document.navigate",
    );
  }, [entityError, navigate, workspaceId]);

  useLayoutSyncEffect(() => {
    if (!justificationId || justificationPage === undefined) {
      setActiveJustification(null);
      return;
    }

    setActiveJustification({
      id: justificationId,
      pageNumber: justificationPage,
    });
  }, [justificationId, justificationPage, setActiveJustification]);

  useMountEffect(() => () => {
    setActiveJustification(null);
    resetPdfViewerState();
  });

  const {
    actionsRef: docxActionsRef,
    handleClose: handleDocxClose,
    handleSaved: handleDocxSaved,
    isLeaving: isLeavingDocx,
    isUnlocked: docxUnlocked,
    setIsUnlocked: setDocxUnlocked,
  } = useDocumentPageEditor({
    fieldId,
    hostKey: docxEditorHostKey({ workspaceId, entityId, fileFieldId: fieldId }),
    onClosed: ({ replace }) =>
      detached(
        navigate({
          replace,
          search: (prev) => ({ ...prev, editing: undefined }),
        }),
        "document.navigate",
      ),
    onSaved: (savedFieldId) =>
      detached(
        navigate({
          replace: true,
          search: (prev) => ({
            ...prev,
            editing: undefined,
            field: savedFieldId,
            pdfPage: undefined,
          }),
        }),
        "document.navigate",
      ),
    onSavedField: setActiveFieldId,
  });
  // What the hosted editor tells this pane. Stable for the route's lifetime:
  // the registry rewrites a claim only when something in it actually changed,
  // and a claim rewritten every render would churn the host on every keystroke.
  const docxEditorBindings = useMemo(
    () =>
      ({
        actionsRef: docxActionsRef,
        onClose: handleDocxClose,
        onSaved: handleDocxSaved,
        onUnlockedChange: setDocxUnlocked,
      }) satisfies DocxEditorSlotBindings,
    [docxActionsRef, handleDocxClose, handleDocxSaved, setDocxUnlocked],
  );
  // Exit the organizer and reveal the upload receipt in one navigation.
  // Closing on the old field first lets a later version refresh choose the target.
  const openSavedPdfField = (savedFieldId: string, savedPage?: number) => {
    useInspectorTabsStore.getState().replaceFileFieldId(fieldId, savedFieldId);
    detached(
      navigate({
        replace: true,
        search: (previous) => ({
          ...previous,
          field: savedFieldId,
          pdfMode: undefined,
          pdfPage: savedPage,
        }),
      }),
      "document.navigate",
    );
  };
  const setPdfMode = (mode: typeof pdfMode) => {
    detached(
      navigate({
        replace: true,
        search: (previous) => ({
          ...previous,
          pdfMode: mode,
        }),
      }),
      "document.navigate",
    );
  };

  // Reset the docx-unlocked flag when fieldId changes, using React's
  // adjust-state-during-render pattern instead of a reset effect. setDocxUnlocked
  // is also called from editor handlers (onClose/onSaved/onUnlockedChange), so it
  // is not pure derived state; tracking the previous fieldId resets only on a
  // real change without remounting unrelated state.
  const [prevFieldId, setPrevFieldId] = useState(fieldId);
  if (fieldId !== prevFieldId) {
    setPrevFieldId(fieldId);
    setDocxUnlocked(false);
  }

  // Find the active file field to determine mimeType and propertyId
  const activeFileField = entity.fields.find((f) => {
    if (f.content.type !== "file") {
      return false;
    }
    return f.id === fieldId;
  });

  // Track the field currently shown for each property so the
  // version-switch effect below can tell whether the user is still on
  // the previously-current field (auto-advance) or has navigated to an
  // older version (leave alone). Ref-assign during render is the
  // sanctioned latest-value pattern; the write is idempotent.
  if (activeFileField !== undefined) {
    /* oxlint-disable react/refs -- sanctioned latest-value ref mirror: idempotent write consumed only by the version-switch effect below, never during render */
    currentFileFieldIdsByPropertyRef.current.set(
      activeFileField.propertyId,
      activeFileField.id,
    );
    /* oxlint-enable react/refs */
  }
  const activeVersionFile =
    versionData?.versions.find((version) => version.file?.fieldId === fieldId)
      ?.file ?? null;
  // The active field can belong to an older version outside the newest
  // version-history page (switch to an old version, then reload). When it is
  // neither the current version nor in the loaded page, resolve its file
  // metadata directly so the viewer renders it instead of showing "missing".
  const needsFieldFileLookup =
    activeFileField === undefined &&
    activeVersionFile === null &&
    versionDataQuery.isSuccess;
  const fieldFileQuery = useQuery(
    fieldFileOptions({
      workspaceId,
      entityId,
      fieldId,
      enabled: needsFieldFileLookup,
    }),
  );
  const resolvedVersionFile =
    activeVersionFile ?? fieldFileQuery.data?.file ?? null;
  const activeFileContent =
    activeFileField?.content.type === "file" ? activeFileField.content : null;
  const activeFile = activeFileContent ?? resolvedVersionFile;
  const activeMimeType = activeFile?.mimeType;
  const isPDFPageOrganizerOpen = usePageOrganizerOpen({
    fieldId,
    isAskedFor: pdfMode === "organize" && activeMimeType === PDF_MIME_TYPE,
    isCurrentVersion,
  });
  const activePdfFileId = activeFileContent?.pdfFileId ?? null;
  const activeFileLabel = activeFile?.fileName ?? fieldId;
  const isDocxFile = activeMimeType === DOCX_MIME_TYPE;
  // Signing from the page editor outlives it: saving first replaces the
  // version, which remounts the editor, and the signing must go on.
  const pdfSignTarget = resolvePdfSignTarget({
    canUpdateEntity,
    entityId,
    file:
      activeFileContent === null
        ? null
        : {
            fieldId,
            mimeType: activeFileContent.mimeType,
            propertyId: activeFileField?.propertyId,
          },
    // `entity.fields` holds the current version only; an older version
    // arrives through the field-file lookup instead.
    isCurrentVersion: activeFileField !== undefined,
    workspaceId,
  });

  const [pinned, setPinned] = useState<InlinePdfSource | null>(null);
  const [pdfEditable, setPdfEditable] = useState(false);
  const reader = usePdfReading({
    fieldId,
    isPdf: activeMimeType === PDF_MIME_TYPE,
    organizing: isPDFPageOrganizerOpen,
  });
  const [pdfDirty, setPdfDirty] = useState(false);
  const pdfEditor = useRef<InlinePdfEditorHandle>(null);
  const [savedPdfFieldId, setSavedPdfFieldId] = useState<string | null>(null);
  const pdfSource =
    pinned ??
    (pdfSignTarget && {
      ...pdfSignTarget,
      versionId: entity.currentVersionId,
      fileName: activeFileLabel,
    });
  const leavePdf = useLeaveQuestion();
  const leavingPdf = useRef(false);
  const flushPdf = async () => (await pdfEditor.current?.flush()) ?? false;
  useUnsavedWork({
    surface: "pdf-content-editor",
    guard: "decide-navigation",
    isDirty: pdfDirty,
    isDirtyNow: () => pdfEditor.current?.dirty === true,
    leavesWork: ({ current, next }) =>
      current.pathname !== next.pathname ||
      !("field" in next.search) ||
      next.search.field !== fieldId ||
      ("pdfMode" in next.search && next.search.pdfMode === "organize") ||
      ("pane" in next.search && next.search.pane !== undefined),
    shouldBlockNavigation: async () => {
      leavingPdf.current = true;
      if (await flushPdf()) {
        return false;
      }
      const stay = (await leavePdf.ask()) === "stay";
      leavingPdf.current = !stay;
      return stay;
    },
    onSessionChange: { type: "save", save: flushPdf },
  });
  const settlePdf = useLatestCallback(() => {
    if (
      leavingPdf.current ||
      !savedPdfFieldId ||
      pdfDirty ||
      pdfEditor.current?.dirty ||
      !pdfEditor.current ||
      savedPdfFieldId === fieldId
    ) {
      return;
    }
    setSavedHistory({
      fieldId: savedPdfFieldId,
      entityId,
      workspaceId,
      history: pdfEditor.current.history,
    });
    openSavedPdfField(savedPdfFieldId, pageNumber);
  });
  useExternalSyncEffect(() => {
    if (savedPdfFieldId && !pdfDirty) {
      settlePdf();
    }
  }, [savedPdfFieldId, pdfDirty, settlePdf]);
  const downloadRenditions = getEntityFileDownloadRenditions({
    entityData: entity,
    fieldId,
  });
  const downloadActiveFile = (
    variant: DownloadVariant = getPrimaryDownloadVariant(downloadRenditions),
  ) => {
    detached(
      downloadTabFile({
        content: "screen",
        target:
          canUpdateEntity &&
          isDocxFile &&
          filePropertyId !== undefined &&
          activeFileField !== undefined
            ? {
                workspaceId,
                entityId,
                propertyId: filePropertyId,
                fileType: "docx",
              }
            : null,
        fieldId,
        fileName: activeFileLabel,
        variant,
        workspaceId,
        onError: (message, error) => {
          notifyUserError(error, message);
        },
      }),
      "document.viewer-download",
    );
  };
  // The panes have traded places: the findings get this column's full width
  // and the document moves to the inspector's preview. Only a DOCX has a
  // review to show, so anything else reads as the default arrangement.
  const unreadable = useUnreadableDocx(workspaceId, entityId, fieldId);
  const showsReviewPane = pane === DOCUMENT_PANE.review && isDocxFile;
  useExternalSyncEffect(() => {
    if (showsReviewPane && unreadable) {
      detached(
        navigate({
          replace: true,
          search: (prev) => ({ ...prev, pane: undefined }),
        }),
        "document.navigate",
      );
    }
  }, [showsReviewPane, unreadable, navigate]);
  // Which facet the document's inspector tab opens on in each arrangement:
  // the document itself exactly when this column is not showing it, and the
  // review otherwise. `undefined` leaves the tab's own default alone, which is
  // what a file with no review to show wants.
  const inspectorFacet = isDocxFile ? INSPECTOR_FACET_BY_PANE[pane] : undefined;
  const usesNativeDocxDisplay = isDocxFile;
  const officeViewerFormat = getNativeOfficeViewerFormat(activeMimeType);
  const filePropertyId =
    activeFileField?.propertyId ?? resolvedVersionFile?.propertyId;
  // The button steps aside while the review it leads to is on screen.
  const reviewOnScreen = useInspectorTabsStore(
    ({ activeId, minimized, tabs }) =>
      !minimized &&
      activeId === fieldId &&
      tabs.some(
        (tab) =>
          tab.id === fieldId && tab.type === "pdf" && tab.facet === "playbook",
      ),
  );
  // Reopens the document's panel when it was closed or put away, so the button
  // always leads to the review.
  const openReview = () => {
    if (filePropertyId === undefined || activeMimeType === undefined) {
      return;
    }
    const inspector = useInspectorTabsStore.getState();
    inspector.openFileForEntity({
      id: fieldId,
      entityId,
      label: activeFileLabel,
      fileName: activeFileLabel,
      workspaceId,
      mimeType: activeMimeType,
      pdfFileId: activePdfFileId,
      propertyId: filePropertyId,
      metadataLane: "expanded",
      facet: "playbook",
    });
    // An open tab of this document stays behind another file until activated.
    inspector.setActive(fieldId);
    inspector.setFileFacet(fieldId, "playbook", { pulse: true });
  };
  const useDocxBrowserEditor = shouldUseDocxBrowserEditor({
    isDocxFile,
    hasFilePropertyId: filePropertyId !== undefined,
  });
  // A 404 from the field-file lookup means a stale/deleted/foreign field id;
  // fall through to "missing" (recover by navigating back to the matter)
  // rather than the error boundary. Only real failures (network/5xx) are fatal.
  const fieldFileFatalError =
    fieldFileQuery.isError &&
    !(APIError.is(fieldFileQuery.error) && fieldFileQuery.error.status === 404);
  const filePreviewState = (() => {
    if (activeMimeType !== undefined) {
      return "ready";
    }
    if (versionDataQuery.isError || fieldFileFatalError) {
      return "error";
    }
    if (
      versionDataQuery.isPending ||
      (needsFieldFileLookup && fieldFileQuery.isPending)
    ) {
      return "loading";
    }
    return "missing";
  })();
  const shouldRenderDocxBrowserShell =
    isDocxFile && filePropertyId !== undefined;
  const usesEmbeddedDocumentToolbar =
    shouldRenderDocxBrowserShell || officeViewerFormat !== null;
  const latestFileFieldForProperty =
    filePropertyId !== undefined
      ? entity.fields.findLast(
          (field) =>
            field.propertyId === filePropertyId &&
            field.content.type === "file",
        )
      : undefined;

  useExternalSyncEffect(() => {
    if (
      pdfDirty ||
      savedPdfFieldId !== null ||
      isPDFPageOrganizerOpen ||
      latestFileFieldForProperty === undefined ||
      latestFileFieldForProperty.id === fieldId
    ) {
      return;
    }

    // Narrowing from the render-scope `??=` does not survive into this
    // closure, so re-establish non-null locally.
    const currentFieldIds = currentFileFieldIdsByPropertyRef.current;
    if (currentFieldIds === null) {
      return;
    }
    const previousCurrentFieldId = currentFieldIds.get(
      latestFileFieldForProperty.propertyId,
    );

    if (previousCurrentFieldId !== fieldId) {
      return;
    }

    currentFieldIds.set(
      latestFileFieldForProperty.propertyId,
      latestFileFieldForProperty.id,
    );
    // Consume a peer publication once, even while the open room owns the view.
    // Losing write access later must never replay it as a new navigation.
    if (docxUnlocked || isLeavingDocx()) {
      return;
    }
    // The route owns the field id: the navigation below remounts this page
    // (keyed on the `field` param) on the newest version.
    useInspectorTabsStore
      .getState()
      .replaceFileFieldId(fieldId, latestFileFieldForProperty.id);
    detached(
      navigate({
        replace: true,
        search: (prev) => ({
          ...prev,
          field: latestFileFieldForProperty.id,
          pdfPage: undefined,
        }),
      }),
      "document.navigate",
    );
  }, [
    docxUnlocked,
    fieldId,
    isLeavingDocx,
    pdfDirty,
    savedPdfFieldId,
    isPDFPageOrganizerOpen,
    latestFileFieldForProperty,
    navigate,
  ]);

  return (
    <DocumentPageFrame
      aside={
        <>
          <RouteDocumentTitle routeId={routeApi.id} title={documentTitle} />
          <UnsavedWorkDialog blocker={leavePdf.blocker} />
          <InspectorFieldLifecycle
            entityId={entityId}
            fieldId={fieldId}
            key={fieldId}
          />
          {pdfSignTarget !== null && (
            <PdfSignRequiredDialog flow={editorPdfSignFlow} />
          )}
          {filePropertyId && activeMimeType !== undefined && (
            <>
              <InspectorFileOpenLifecycle
                entityId={entityId}
                // In the swapped arrangement the inspector is where the document is
                // read, so the tab opens on its preview rather than its metadata; in
                // the margin arrangement it is where the findings are.
                facet={inspectorFacet}
                fieldId={fieldId}
                fileLabel={activeFileLabel}
                // No `pane` here: the arrangement decides which slot reads the
                // document, never which document is open, and keying on it
                // reopened the inspector tab (a fresh `renderId`) on every swap.
                key={`${fieldId}:${filePropertyId}:${activeMimeType}:${activePdfFileId ?? "no-pdf"}:${activeFileLabel}`}
                mimeType={activeMimeType}
                pdfFileId={activePdfFileId}
                propertyId={filePropertyId}
                workspaceId={workspaceId}
              />
              {/* After the file is registered, which picks a panel of its own. */}
              <DocumentPanelFacet
                fieldId={fieldId}
                onShown={() => {
                  detached(
                    navigate({
                      // The page stays, and with it whatever is open on it.
                      ignoreBlocker: true,
                      replace: true,
                      search: (prev) => ({ ...prev, panel: undefined }),
                    }),
                    "document.navigate",
                  );
                }}
                panel={panel}
              />
            </>
          )}
        </>
      }
    >
      {/*
       * The version history, metadata, and AI-suggestions surfaces
       * have moved into the right inspector tab as facets — the
       * inspector tab IS the workbench for the open document. The
       * main view here is just the document.
       */}

      {/* Center: DOCX editor, PDF viewer, or redline comparison */}
      {hasPages &&
        !usesEmbeddedDocumentToolbar &&
        !showsReviewPane &&
        !isPDFPageOrganizerOpen && (
          <DocumentToolbarRow>
            <PdfViewerControls
              reading={reader.settings}
              toggleReading={reader.toggle}
              currentPage={pageNumber}
              downloadRenditions={downloadRenditions}
              extraControls={
                <TranslateDocumentDialog
                  disabled={!canCreateEntity}
                  entityId={entityId}
                  entityVersionKey={entity.currentVersionId}
                  fieldId={fieldId}
                  isDocx={isDocxFile}
                  viewId={viewId}
                  workspaceId={workspaceId}
                />
              }
              fieldId={fieldId}
              file={activeFile}
              pdfDownloadField={async () => {
                const editor = pdfEditor.current;
                return editor ? await editor.downloadField() : fieldId;
              }}
              onEditContent={
                pdfSignTarget !== null && pdfEditable
                  ? () => pdfEditor.current?.toggleTools()
                  : undefined
              }
              onEditPages={
                activeMimeType === PDF_MIME_TYPE && isCurrentVersion
                  ? () => setPdfMode("organize")
                  : undefined
              }
              pdfSignFlow={editorPdfSignFlow}
              pdfSignTarget={pdfSignTarget}
              workspaceId={workspaceId}
            />
          </DocumentToolbarRow>
        )}
      <OlderVersionNotice
        entityId={entityId}
        fieldId={savedPdfFieldId ?? fieldId}
        filePropertyId={filePropertyId}
        workspaceId={workspaceId}
      />
      <div
        className={DOCUMENT_SHEET_SLOT_CLASS}
        data-slot={DOCUMENT_SHEET_SLOT}
      >
        {(() => {
          if (showsReviewPane) {
            if (unreadable) {
              return null;
            }
            return (
              <PlaybookFacet
                entityId={entityId}
                fileFieldId={fieldId}
                workspaceId={workspaceId}
              />
            );
          }

          if (filePreviewState === "error") {
            // The read that failed: the version list, or the direct lookup of
            // a field outside it.
            const failedQuery = versionDataQuery.isError
              ? versionDataQuery
              : fieldFileQuery;
            const error = failedQuery.error;
            return (
              <DefaultErrorComponent
                error={
                  error instanceof Error
                    ? error
                    : new ClientOperationError({
                        action: "load_document_version_metadata",
                        message: "Failed to load document version metadata",
                        cause: error,
                      })
                }
                reset={() => {
                  detached(
                    failedQuery.refetch(),
                    "document.version-metadata-retry",
                  );
                }}
              />
            );
          }

          if (filePreviewState === "loading") {
            return <DocxLoadingSheet scaleOffset={scaleOffset} />;
          }

          if (filePreviewState === "missing") {
            return (
              <Navigate
                params={{ workspaceId }}
                to="/workspaces/$workspaceId"
              />
            );
          }

          if (shouldRenderDocxBrowserShell && filePropertyId) {
            const docxDocument = {
              entityId,
              fileFieldId: fieldId,
              propertyId: filePropertyId,
              workspaceId,
            };
            return (
              <VersionDropZone
                disabled={false}
                entityId={entityId}
                workspaceId={workspaceId}
              >
                <DocxEditorSlot
                  bindings={docxEditorBindings}
                  canUnlock={canUpdateEntity && useDocxBrowserEditor}
                  document={docxDocument}
                  fallback={docxLoadingFallback}
                  isEditing={initialEditing}
                  scaleOffset={scaleOffset}
                  slot={DOCX_EDITOR_SLOT.main}
                />
                <DocumentFileActions
                  canTranslate={canCreateEntity}
                  document={docxDocument}
                  downloadRenditions={downloadRenditions}
                  entityVersionKey={entity.currentVersionId}
                  onDownload={downloadActiveFile}
                  onReview={reviewOnScreen ? null : openReview}
                  viewId={viewId}
                />
                {/* The zoom is the route's, so it stays in this subtree and
                    is published into the hosted editor's action bar. */}
                <DocxEditorActionBar document={docxDocument}>
                  <DocxZoomMenuRow />
                </DocxEditorActionBar>
              </VersionDropZone>
            );
          }

          if (officeViewerFormat !== null) {
            return (
              <VersionDropZone
                disabled={false}
                entityId={entityId}
                workspaceId={workspaceId}
              >
                <RecoverableViewerBoundary
                  key={fieldId}
                  onDownload={() => downloadActiveFile()}
                  pending={<DocxLoadingSheet />}
                  surface="document-office"
                >
                  <OfficeFileViewer
                    desktopEditTarget={
                      canUpdateEntity &&
                      filePropertyId !== undefined &&
                      activeFileField !== undefined
                        ? {
                            fileType: officeViewerFormat,
                            propertyId: filePropertyId,
                          }
                        : null
                    }
                    entityId={entityId}
                    fieldId={fieldId}
                    fileName={activeFileLabel}
                    format={officeViewerFormat}
                    key={fieldId}
                    workspaceId={workspaceId}
                  />
                </RecoverableViewerBoundary>
              </VersionDropZone>
            );
          }

          if (usesNativeDocxDisplay) {
            return (
              <VersionDropZone
                disabled={false}
                entityId={entityId}
                workspaceId={workspaceId}
              >
                <RecoverableViewerBoundary
                  key={fieldId}
                  onDownload={() => downloadActiveFile()}
                  pending={<DocxLoadingSheet scaleOffset={scaleOffset} />}
                  surface="document-docx"
                >
                  <Suspense
                    fallback={<DocxLoadingSheet scaleOffset={scaleOffset} />}
                  >
                    <FullscreenDocxViewer
                      fieldId={fieldId}
                      scaleOffset={scaleOffset}
                      workspaceId={workspaceId}
                    />
                  </Suspense>
                </RecoverableViewerBoundary>
              </VersionDropZone>
            );
          }

          return (
            <VersionDropZone
              disabled={isPDFPageOrganizerOpen}
              entityId={entityId}
              workspaceId={workspaceId}
            >
              <PDFProvider
                recovery={
                  activeMimeType === PDF_MIME_TYPE && !isPDFPageOrganizerOpen
                    ? pdfFileRecovery({
                        fieldId,
                        entityId,
                        workspaceId,
                        fileName: activeFileLabel,
                      })
                    : undefined
                }
                key={fieldId}
                fieldId={fieldId}
                // Keep the normal reading width whenever the page fits.
                fitToWidth={null}
                initialScaleOffset={scaleOffset}
                startPage={pageNumber}
                surface="document-pdf"
                onDownload={() => downloadActiveFile()}
                fallback={{
                  // The viewer's own page placeholder, which the page's
                  // loading view drew first; the page organizer lays out
                  // a grid of its own instead.
                  suspense: isPDFPageOrganizerOpen ? (
                    <PDFSuspenseFallback />
                  ) : (
                    <PdfLoadingShell />
                  ),
                  // A 400 is the server's authoritative "no full-screen
                  // rendition"; every other failure takes the boundary's
                  // own recovery.
                  error: (error) =>
                    APIError.is(error) && error.status === 400 ? (
                      <DocumentDisplayUnavailable
                        entityId={entityId}
                        fieldId={fieldId}
                        fileName={activeFileLabel}
                      />
                    ) : undefined,
                }}
              >
                {isPDFPageOrganizerOpen ? (
                  <PDFPageOrganizer
                    canSaveVersion={canUpdateEntity}
                    entityId={entityId}
                    fieldId={fieldId}
                    fileName={activeFileLabel}
                    onClose={() => setPdfMode(undefined)}
                    pdfSign={
                      pdfSignTarget === null
                        ? null
                        : {
                            flow: editorPdfSignFlow,
                            openSavedField: openSavedPdfField,
                            target: pdfSignTarget,
                          }
                    }
                    workspaceId={workspaceId}
                  />
                ) : (
                  <>
                    <AnonymizeScrollSync />
                    <JustificationScrollSync />
                    <PdfViewer
                      reading={reader.view}
                      inlineEditor={
                        pdfSource
                          ? {
                              resume,
                              source: pdfSource,
                              canUpdateEntity,
                              currentVersionId: entity.currentVersionId,
                              onSaved: (saved) =>
                                setSavedPdfFieldId(saved.fieldId),
                              editorRef: pdfEditor,
                              onDirtyChange: (dirty) => {
                                setPdfDirty(dirty);
                                if (dirty) {
                                  setPinned(pdfSource);
                                }
                              },
                              onAvailabilityChange: setPdfEditable,
                              onCloseTools: () => {
                                if (pdfMode === "edit") {
                                  setPdfMode(undefined);
                                }
                              },
                            }
                          : undefined
                      }
                    />
                  </>
                )}
              </PDFProvider>
            </VersionDropZone>
          );
        })()}
      </div>
    </DocumentPageFrame>
  );
}

// -- Fullscreen DOCX viewer (read-only Folio) --

/** Recovers by opening the file where every format renders, the side panel. */
const DocumentDisplayUnavailable = ({
  entityId,
  fieldId,
  fileName,
}: {
  entityId: string;
  fieldId: string;
  fileName: string;
}) => {
  const t = useTranslations();
  const router = useRouter();
  const navigate = routeApi.useNavigate();
  const { viewId, workspaceId } = routeApi.useParams({
    select: (p) => ({ viewId: p.viewId, workspaceId: p.workspaceId }),
  });

  return (
    <div className="flex h-full flex-col items-center justify-center gap-3 px-6 text-center">
      <p className="text-muted-foreground text-sm">
        {t("fileDetail.noFullScreenPreview")}
      </p>
      <Button
        onClick={() => {
          detached(
            (async () => {
              const opened = await Result.tryPromise(async () => {
                await navigate({
                  to: "/workspaces/$workspaceId/$viewId",
                  params: { viewId, workspaceId },
                });
                await openEntityInInspector({
                  documentOnScreen: getCurrentWorkspaceDocument(
                    router.state.matches,
                  ),
                  entityId,
                  label: "",
                  workspaceId,
                });
              });
              if (Result.isError(opened)) {
                const openError = opened.error;
                getAnalytics().captureError(openError, {
                  fingerprintKey: "DocumentDisplayUnavailable:openError",
                  scope: {
                    type: "handler",
                    handlerId: "DocumentDisplayUnavailable:openError",
                  },
                });
                notifyUserError(openError, t("errors.actionFailed"));
              }
            })(),
            "document.open-in-side-panel",
          );
        }}
        size="sm"
        variant="outline"
      >
        {t("common.openInSidePanel")}
      </Button>
      <OriginalDownload file={{ workspaceId, entityId, fieldId, fileName }} />
    </div>
  );
};

const FullscreenDocxViewer = ({
  workspaceId,
  fieldId,
  scaleOffset,
}: {
  workspaceId: string;
  fieldId: string;
  scaleOffset: number;
}) => {
  // The viewer mounts under its own Suspense and error boundary, keyed by the
  // field: the Suspense fallback is the sheet while the file loads, and a
  // failed read reaches the boundary's recovery.
  const { data: file } = useSuspenseQuery(
    fileOptions({ workspaceId, fieldId, purpose: "native-display" }),
  );

  return (
    <ReadOnlyDocxDocument
      documentBuffer={file.buffer}
      fileName={file.fileName}
      scaleOffset={scaleOffset}
    />
  );
};

// -- Version drop zone for uploading by drag-and-drop --

const ACCEPTED_MIME_TYPES = {
  "application/pdf": true,
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": true,
  "application/msword": true,
  [PPTX_MIME_TYPE]: true,
  [XLSX_MIME_TYPE]: true,
} as const;

type VersionDropZoneProps = React.PropsWithChildren<{
  workspaceId: string;
  entityId: string;
  disabled?: boolean;
}>;

const VersionDropZone = ({
  workspaceId,
  entityId,
  disabled,
  children,
}: VersionDropZoneProps) => {
  const t = useTranslations();
  const dropRef = useRef<HTMLDivElement>(null);
  const [isDropTarget, setIsDropTarget] = useState(false);
  const { isUploading, upload } = useEntityVersionUpload({
    workspaceId,
    entityId,
  });

  const uploadDropped = useLatestCallback((file: File) => {
    if (!isUploading) {
      detached(upload(file), "document.upload-version");
    }
  });

  useExternalSyncEffect(() => {
    const el = dropRef.current;
    if (!el || disabled) {
      return undefined;
    }
    return dropTargetForExternal({
      element: el,
      canDrop: containsFiles,
      onDragEnter: () => setIsDropTarget(true),
      onDragLeave: () => setIsDropTarget(false),
      onDrop: ({ source }) => {
        setIsDropTarget(false);
        const files = getFiles({ source });
        const file = files.find((f) =>
          Object.hasOwn(ACCEPTED_MIME_TYPES, f.type),
        );
        if (!file) {
          return;
        }
        uploadDropped(file);
      },
    });
  }, [disabled, uploadDropped]);

  return (
    <div className={DOCUMENT_DROP_ZONE_CLASS} ref={dropRef}>
      {children}
      {isDropTarget && (
        <FileDropOverlay label={t("fileDetail.dropToUploadVersion")} />
      )}
    </div>
  );
};
