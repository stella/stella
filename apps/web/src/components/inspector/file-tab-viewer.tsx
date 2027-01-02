import {
  type ComponentProps,
  type ComponentType,
  memo,
  type ReactNode,
  Suspense,
  useRef,
  useState,
} from "react";

import { panic } from "better-result";
import { useTranslations } from "use-intl";

import { signatureFormatCandidate } from "@stll/api-contract/document-format";
import type { LegalFileFormatKind } from "@stll/api-contract/legal-file-formats";
import { PDF_MIME_TYPE } from "@stll/api-contract/mime-types";
import { useLatestCallback, useMountEffect } from "@stll/ui/effects";
import { cn } from "@stll/ui/utils";

import { FileChatWarmup } from "@/components/ai-suggestions/file-chat-warmup";
import { useUnreadableDocx } from "@/components/docx/docx-document-status-store";
import { DocxEditorSlot } from "@/components/docx/docx-editor-host";
import { DOCX_EDITOR_SLOT } from "@/components/docx/docx-editor-host.logic";
import { DocxLoadingSheet } from "@/components/docx/docx-loading-sheet";
import type { DocxReadingPosition } from "@/components/docx/docx-reading-position";
import { framePart } from "@/components/frame-part";
import { AudioFileViewer } from "@/components/inspector/audio-file-viewer";
import { DocumentAiSourceBar } from "@/components/inspector/document-ai-source-bar";
import { EmailFilingNotice } from "@/components/inspector/email-filing-notice";
import { EmailFileViewer } from "@/components/inspector/email-html-viewer";
import {
  EMAIL_CHAT_HOST,
  EMAIL_CHAT_MODE,
} from "@/components/inspector/email-html-viewer.logic";
import { downloadTabFile } from "@/components/inspector/file-download-service";
import type { FileTabDisplayState } from "@/components/inspector/file-tab-panel.logic";
import {
  releaseInlinePdfTab,
  useInlinePdfTabs,
  useIsInlinePdfHeld,
} from "@/components/inspector/inline-pdf-tabs";
import {
  ConversionRefusalFallback,
  FilePreviewUnavailable,
  InspectorPdfErrorFallback,
} from "@/components/inspector/inspector-pdf-error-fallback";
import { InspectorRestoreHold } from "@/components/inspector/inspector-restore-hold";
import { useInspectorTabsStore } from "@/components/inspector/inspector-tabs-store";
import type { FileTab } from "@/components/inspector/inspector-tabs-store";
import type { LegalFilePdfView } from "@/components/inspector/legal-file-pdf-view";
import {
  isClickIntoText,
  useLockedEditAttemptStore,
} from "@/components/inspector/locked-edit-attempt";
import { MarkdownFileViewer } from "@/components/inspector/markdown-file-viewer";
import { OlderVersionNotice } from "@/components/inspector/older-version-notice";
import { PlainTextFileViewer } from "@/components/inspector/plain-text-file-viewer";
import { useIsCurrentVersion } from "@/components/inspector/shown-version";
import type { DesktopOpenTarget } from "@/components/inspector/use-desktop-file-open";
import type { DocxEditorBindings } from "@/components/inspector/use-docx-editor-bindings";
import type { EmailAttachmentSelection } from "@/components/inspector/use-email-attachment-selection";
import type { FileTabEntity } from "@/components/inspector/use-file-tab-entity";
import type { MarkdownFileDraft } from "@/components/inspector/use-markdown-file-draft";
import { ViewerOverlayBar } from "@/components/inspector/viewer-overlay-bar";
import { isOfficeEditIntentKey } from "@/components/office/office-edit-intent";
import type { InlinePdfEditorHandle } from "@/components/pdf/inline-pdf-viewer";
import {
  PeekPdfControls,
  PeekPdfViewer,
  PeekSuspenseFallback,
} from "@/components/pdf/peek/peek-pdf-viewer";
import { QuerySuspenseBoundary } from "@/components/query-suspense-boundary";
import { UnsavedWorkDialog } from "@/components/unsaved-work-dialog";
import {
  RecoverableViewerBoundary,
  type ViewerSurface,
} from "@/components/viewer/recoverable-viewer-boundary";
import { env } from "@/env";
import { useUnsavedWork } from "@/hooks/use-unsaved-work";
import type { TranslationKey } from "@/i18n/types";
import { TOOLBAR_ROW_HEIGHT } from "@/lib/consts";
import { detached } from "@/lib/detached";
import { isPreviewUnavailableError } from "@/lib/errors/api";
import { notifyUserError } from "@/lib/errors/user-toast";
import type { InlinePdfReceipt } from "@/lib/pdf/page-editor/use-inline-pdf-save";
import type { PDFColorMode } from "@/lib/pdf/pdf-color-mode";
import { useOptionalPDFStore } from "@/lib/pdf/pdf-context";

import { ManualRedactionPreview } from "./manual-redaction-preview";

const AsicFileViewer = framePart(
  async () => {
    const m = await import("@/components/inspector/asic-file-viewer");
    return { default: m.AsicFileViewer };
  },
  "inline",
  () => <PeekSuspenseFallback />,
);

const CadesFileViewer = framePart(
  async () => {
    const m = await import("@/components/inspector/cades-file-viewer");
    return { default: m.CadesFileViewer };
  },
  "inline",
  () => <PeekSuspenseFallback />,
);

const SignatureFileViewer = framePart(
  async () => {
    const m = await import("@/components/inspector/signature-file-viewer");
    return { default: m.SignatureFileViewer };
  },
  "inline",
  () => <PeekSuspenseFallback />,
);

const DataBoxFileViewer = framePart(
  async () => {
    const m = await import("@/features/correspondence/data-box-file-viewer");
    return { default: m.DataBoxFileViewer };
  },
  "inline",
  () => <PeekSuspenseFallback />,
);

const EInvoiceViewer = framePart(
  async () => {
    const m = await import("@/components/inspector/e-invoice-viewer");
    return { default: m.EInvoiceViewer };
  },
  "inline",
  () => <PeekSuspenseFallback />,
);

const SignedDossierViewer = framePart(
  async () => {
    const m = await import("@/components/inspector/signed-dossier-viewer");
    return { default: m.SignedDossierViewer };
  },
  "inline",
  () => <PeekSuspenseFallback />,
);

const ZipArchiveViewer = framePart(
  async () => {
    const m = await import("@/components/inspector/zip-archive-viewer");
    return { default: m.ZipArchiveViewer };
  },
  "inline",
  () => <PeekSuspenseFallback />,
);

const MailboxViewer = framePart(
  async () => {
    const m = await import("@/components/inspector/mailbox-viewer");
    return { default: m.MailboxViewer };
  },
  "inline",
  () => <PeekSuspenseFallback />,
);

const StructuredDocumentViewer = framePart(
  async () => {
    const m = await import("@/components/inspector/structured-document-viewer");
    return { default: m.StructuredDocumentViewer };
  },
  "inline",
  () => <PeekSuspenseFallback />,
);

type LegalFileViewer = {
  Viewer: ComponentType<{
    onDownload: () => void;
    pdfView: LegalFilePdfView;
    tab: FileTab;
  }>;
  unreadable: TranslationKey;
  download: TranslationKey;
  surface: ViewerSurface;
};

const asicFileViewer = {
  Viewer: AsicFileViewer,
  unreadable: "signedFile.unreadable",
  download: "common.downloadOriginal",
  surface: "inspector-asic",
} as const satisfies LegalFileViewer;

const signedDossierViewer = {
  Viewer: SignedDossierViewer,
  unreadable: "signedFile.unreadable",
  download: "common.downloadOriginal",
  surface: "inspector-signed-dossier",
} as const satisfies LegalFileViewer;

const structuredDocumentViewer = {
  Viewer: StructuredDocumentViewer,
  unreadable: "structuredDocument.noReadableContent",
  download: "common.downloadOriginal",
  surface: "inspector-structured-document",
} as const satisfies LegalFileViewer;

const eInvoiceViewer = {
  Viewer: EInvoiceViewer,
  unreadable: "eInvoice.unreadable",
  download: "common.downloadOriginal",
  surface: "inspector-e-invoice",
} as const satisfies LegalFileViewer;

const signatureFileViewer = {
  Viewer: SignatureFileViewer,
  unreadable: "signedFile.unreadable",
  download: "common.downloadOriginal",
  surface: "inspector-signature",
} as const satisfies LegalFileViewer;

const legalFileViewers = {
  asicE: asicFileViewer,
  asicS: asicFileViewer,
  eAkta: signedDossierViewer,
  zep: signedDossierViewer,
  xadesZep: signedDossierViewer,
  cades: {
    Viewer: CadesFileViewer,
    unreadable: "signedFile.unreadable",
    download: "common.downloadOriginal",
    surface: "inspector-cades",
  },
  cadesDetached: signatureFileViewer,
  xades: signatureFileViewer,
  ofd: structuredDocumentViewer,
  uyap: structuredDocumentViewer,
  isdoc: eInvoiceViewer,
  isdocx: eInvoiceViewer,
  // Any XML file opens here: an invoice as one, other XML as its text.
  xml: { ...eInvoiceViewer, unreadable: "eInvoice.xmlUnreadable" },
  dataBox: {
    Viewer: DataBoxFileViewer,
    unreadable: "correspondence.dataBox.unreadable",
    download: "common.download",
    surface: "inspector-data-box",
  },
  zip: {
    Viewer: ZipArchiveViewer,
    unreadable: "inspector.fileParts.archiveUnreadable",
    download: "common.downloadOriginal",
    surface: "inspector-zip",
  },
  mbox: {
    Viewer: MailboxViewer,
    unreadable: "inspector.mailbox.unreadable",
    download: "common.downloadOriginal",
    surface: "inspector-mbox",
  },
  pst: {
    Viewer: MailboxViewer,
    unreadable: "inspector.mailbox.unreadable",
    download: "common.downloadOriginal",
    surface: "inspector-mbox",
  },
} as const satisfies Record<LegalFileFormatKind, LegalFileViewer>;

/**
 * A legal file in its format's viewer; a file its reader refuses shows why,
 * with its download.
 */
const LegalFileTabViewer = ({
  kind,
  onDownload,
  pdfView,
  tab,
}: {
  kind: LegalFileFormatKind;
  onDownload: () => void;
  pdfView: LegalFilePdfView;
  tab: FileTab;
}) => {
  const t = useTranslations();
  const { Viewer, unreadable, download, surface } = legalFileViewers[kind];
  return (
    <RecoverableViewerBoundary
      finalFallback={(error) =>
        isPreviewUnavailableError(error) ? (
          <FilePreviewUnavailable
            downloadLabel={t(download)}
            message={t(unreadable)}
            onDownload={onDownload}
          />
        ) : undefined
      }
      onDownload={onDownload}
      surface={surface}
    >
      <Viewer onDownload={onDownload} pdfView={pdfView} tab={tab} />
    </RecoverableViewerBoundary>
  );
};

const OfficePending = () => {
  const t = useTranslations();
  return (
    <div className="text-muted-foreground flex min-h-0 flex-1 items-center justify-center text-sm">
      {t("common.loading")}
    </div>
  );
};

const OfficeFileViewer = framePart(
  async () => {
    const m = await import("@/components/office/office-file-viewer");
    return { default: m.OfficeFileViewer };
  },
  "inline",
  () => <OfficePending />,
);

type GetPeekPDFColorControlOptions = {
  colorMode: PDFColorMode;
  mimeType: string | null | undefined;
  onColorModeChange: (colorMode: PDFColorMode) => void;
};

const getPeekPDFColorControl = ({
  colorMode,
  mimeType,
  onColorModeChange,
}: GetPeekPDFColorControlOptions) => {
  if (mimeType !== PDF_MIME_TYPE) {
    return undefined;
  }
  return { colorMode, onColorModeChange };
};

const viewerErrorFallback = ({ reset }: { reset: () => void }) => (
  <InspectorPdfErrorFallback onRetry={reset} />
);

type FileTabViewerProps = {
  canUpdateEntity: boolean;
  closeAll: () => void;
  desktopEditTarget: Pick<DesktopOpenTarget, "fileType" | "propertyId"> | null;
  display: FileTabDisplayState;
  docxEditor: DocxEditorBindings;
  docxInitialPosition: DocxReadingPosition | undefined;
  emailAttachments: EmailAttachmentSelection;
  entity: FileTabEntity;
  handleResetZoom: (tabId: string) => void;
  handleWheelZoom: (tabId: string, deltaY: number, docxFit?: number) => void;
  handleZoom: (tabId: string, direction: "in" | "out") => void;
  isEditingNativeDocx: boolean;
  isZoomOverlayVisible: boolean;
  markdown: MarkdownFileDraft;
  onPdfColorModeChange: (colorMode: PDFColorMode) => void;
  onViewerError: (error: unknown) => void;
  pdfColorMode: PDFColorMode;
  peekPdfViewId: string;
  tab: FileTab;
};

/**
 * The file itself, in the viewer its format needs, under the AI source bar
 * when the tab carries a justification.
 */
/**
 * A `.sig` or `.xml` file is a signature only if the server reads one in its
 * bytes; any other file keeps the viewer it always had.
 */
const SignatureProbe = ({
  fallback,
  onDownload,
  tab,
}: {
  fallback: ReactNode;
  onDownload: () => void;
  tab: FileTab;
}): ReactNode =>
  signatureFormatCandidate(tab.mimeType, tab.fileName) === undefined ? (
    fallback
  ) : (
    <RecoverableViewerBoundary
      finalFallback={(error): ReactNode =>
        isPreviewUnavailableError(error) ? fallback : undefined
      }
      key={tab.id}
      onDownload={onDownload}
      surface="inspector-signature"
    >
      <SignatureFileViewer
        notSignature={fallback}
        onDownload={onDownload}
        tab={tab}
      />
    </RecoverableViewerBoundary>
  );

type DocxFilePreviewProps = Pick<
  FileTabViewerProps,
  | "canUpdateEntity"
  | "docxEditor"
  | "docxInitialPosition"
  | "entity"
  | "isEditingNativeDocx"
  | "tab"
> & {
  scaleOffset: FileTabDisplayState["scaleOffset"];
  onWheelZoom: (deltaY: number, fitZoom: number) => void;
  onResetZoom: (() => void) | undefined;
  onZoom: ((direction: "in" | "out") => void) | undefined;
};

const DocxFilePreview = ({
  canUpdateEntity,
  docxEditor,
  docxInitialPosition,
  entity,
  isEditingNativeDocx,
  scaleOffset,
  tab,
  onResetZoom,
  onWheelZoom,
  onZoom,
}: DocxFilePreviewProps) => {
  const t = useTranslations();
  const unreadable = useUnreadableDocx(tab.workspaceId, tab.entityId, tab.id);
  const bindings = { ...docxEditor.bindings, onResetZoom, onWheelZoom, onZoom };
  const docxDocument = {
    entityId: tab.entityId,
    fileFieldId: tab.id,
    propertyId: entity.filePropertyId ?? "",
    workspaceId: tab.workspaceId,
  };
  const docxFallback = (
    <div
      aria-busy="true"
      aria-label={t("common.loading")}
      className="flex h-full min-h-0 w-full flex-1 flex-col"
      role="status"
    >
      <DocxLoadingSheet scaleOffset={scaleOffset} />
    </div>
  );
  if (entity.filePropertyId === undefined) {
    // Still resolving the field's property, or the entity no longer
    // holds this field: never fall through to the PDF viewer, which has
    // nothing to draw for a DOCX.
    return entity.query.data === undefined && !entity.query.isError ? (
      docxFallback
    ) : (
      <InspectorPdfErrorFallback />
    );
  }
  return (
    <>
      {/* Beside the slot, not inside the editor: the chat overlay travels
                with the editor's chunk, and its two reads would otherwise queue
                behind that fetch instead of running alongside it. */}
      <FileChatWarmup
        entityId={tab.entityId}
        fileFieldId={tab.id}
        workspaceId={tab.workspaceId}
      />
      <InspectorRestoreHold ready={docxEditor.isDocumentReady || unreadable} />
      <DocxEditorSlot
        bindings={bindings}
        canUnlock={canUpdateEntity}
        document={docxDocument}
        fallback={docxFallback}
        initialPosition={docxInitialPosition}
        isEditing={isEditingNativeDocx}
        scaleOffset={scaleOffset}
        slot={DOCX_EDITOR_SLOT.inspector}
      />
    </>
  );
};

/** Text already typed over a version that has become older stays editable. */
const MarkdownTabViewer = ({
  canUpdateEntity,
  markdown,
  tab,
}: Pick<FileTabViewerProps, "canUpdateEntity" | "markdown" | "tab">) => {
  const isCurrentVersion = useIsCurrentVersion({
    workspaceId: tab.workspaceId,
    entityId: tab.entityId,
    fieldId: tab.id,
  });
  const isLocked = !isCurrentVersion && !markdown.isDirty;
  const report = useLockedEditAttemptStore((state) => state.report);
  const reportAttempt = () => {
    if (isLocked) {
      report(tab.id);
    }
  };
  return (
    <div
      className="contents"
      onClickCapture={({ target }) => {
        if (isClickIntoText(target)) {
          reportAttempt();
        }
      }}
      onKeyDownCapture={({ nativeEvent }) => {
        if (isOfficeEditIntentKey(nativeEvent)) {
          reportAttempt();
        }
      }}
      onPasteCapture={reportAttempt}
      role="presentation"
    >
      <MarkdownFileViewer
        draft={markdown}
        readOnly={!canUpdateEntity || isLocked}
        tabId={tab.id}
      />
    </div>
  );
};

/** What the file on screen is, said above it. */
const FileTabNotices = ({
  entity,
  tab,
}: Pick<FileTabViewerProps, "entity" | "tab">) => {
  const savedFieldId = useInlinePdfTabs(
    (state) => state[tab.id]?.receipt?.fieldId,
  );
  return (
    <>
      <EmailFilingNotice
        refusal={entity.query.data?.emailFilingRefusal}
        fieldId={tab.id}
      />
      <OlderVersionNotice
        entityId={tab.entityId}
        fieldId={savedFieldId ?? tab.id}
        filePropertyId={entity.filePropertyId}
        workspaceId={tab.workspaceId}
      />
    </>
  );
};

type InspectorPdfViewerProps = Omit<
  ComponentProps<typeof PeekPdfViewer>,
  "entityId" | "workspaceId" | "fieldId" | "mimeType" | "activePropertyId"
> &
  Pick<FileTabViewerProps, "tab" | "canUpdateEntity" | "entity"> & {
    editOriginal: boolean;
  };

export const InspectorPdfViewer = ({
  tab,
  entity,
  editOriginal,
  canUpdateEntity,
  onError,
  ...viewer
}: InspectorPdfViewerProps) => {
  const editorRef = useRef<InlinePdfEditorHandle>(null);
  const [pdfDirty, setPdfDirty] = useState(false);
  const pdfBlocker = useUnsavedWork({
    surface: "pdf-content-editor",
    guard: "confirm-navigation",
    isDirty: pdfDirty,
    isDirtyNow: () => editorRef.current?.dirty === true,
    shouldBlockNavigation: () => editorRef.current?.dirty === true,
  });
  const currentEntity = entity.query.data;
  const currentFile = currentEntity?.fields.find(
    (field) =>
      field.id === tab.id &&
      field.content.type === "file" &&
      field.content.mimeType === PDF_MIME_TYPE,
  );
  const availableSource =
    currentFile && currentEntity && canUpdateEntity
      ? {
          workspaceId: tab.workspaceId,
          entityId: tab.entityId,
          fieldId: tab.id,
          fileName: tab.fileName,
          propertyId: currentFile.propertyId,
          versionId: currentEntity.currentVersionId,
        }
      : null;
  const activeSession = useInlinePdfTabs((state) => state[tab.id]);
  const held = useIsInlinePdfHeld(tab.id);
  const source = activeSession?.source ?? availableSource;
  const onDirtyChange = (dirty: boolean) => {
    setPdfDirty(dirty);
    const previous = useInlinePdfTabs.getState()[tab.id];
    if (previous) {
      if (previous.dirty !== dirty) {
        useInlinePdfTabs.setState({ [tab.id]: { ...previous, dirty } });
      }
    } else if (dirty && source && editorRef.current) {
      useInlinePdfTabs.setState({
        [tab.id]: { editorRef, receipt: null, source, dirty },
      });
    }
  };
  const onSaved = (receipt: InlinePdfReceipt) => {
    const session = useInlinePdfTabs.getState()[tab.id];
    if (session) {
      useInlinePdfTabs.setState({ [tab.id]: { ...session, receipt } });
    }
  };
  const openSavedFile = () => {
    const receipt = releaseInlinePdfTab(tab.id);
    if (receipt) {
      useInspectorTabsStore
        .getState()
        .replaceFileFieldId(tab.id, receipt.fieldId);
    }
  };
  useMountEffect(() => openSavedFile);
  const inlineEditor =
    source && editOriginal
      ? {
          source,
          currentVersionId: currentEntity?.currentVersionId ?? null,
          canUpdateEntity,
          held,
          editorRef,
          onDirtyChange,
          onSaved,
        }
      : undefined;
  return (
    <>
      <UnsavedWorkDialog blocker={pdfBlocker} />
      <PeekPdfViewer
        {...viewer}
        activePropertyId={entity.filePropertyId ?? ""}
        entityId={tab.entityId}
        fieldId={tab.id}
        mimeType={tab.mimeType ?? undefined}
        workspaceId={tab.workspaceId}
        savedPdfFieldId={activeSession?.receipt?.fieldId}
        inlineEditor={inlineEditor}
        onError={(error) => {
          // The editor is gone with the pages; trying again on the file this
          // tab was opened with would show it as it was before the edits.
          openSavedFile();
          onError?.(error);
        }}
      />
    </>
  );
};

const FileTabViewerComponent = ({
  canUpdateEntity,
  closeAll,
  desktopEditTarget,
  display: {
    isActive,
    isEmailDisplay,
    isMarkdownDisplay,
    nativePreviewKind,
    scaleOffset,
  },
  docxEditor,
  docxInitialPosition,
  emailAttachments: { emailPreviewOverlayActivation, openEmailAttachment },
  entity,
  handleResetZoom,
  handleWheelZoom,
  handleZoom,
  isEditingNativeDocx,
  isZoomOverlayVisible,
  markdown,
  onPdfColorModeChange,
  onViewerError,
  pdfColorMode,
  peekPdfViewId,
  tab,
}: FileTabViewerProps) => {
  const t = useTranslations();
  const hasPages = useOptionalPDFStore((state) => state.document !== null);
  const pdfColorControl = getPeekPDFColorControl({
    colorMode: pdfColorMode,
    mimeType: tab.mimeType,
    onColorModeChange: onPdfColorModeChange,
  });
  const officeResetKeys = [tab.id];
  const handleTabWheelZoom = useLatestCallback(
    (deltaY: number, docxFit?: number) =>
      handleWheelZoom(tab.id, deltaY, docxFit),
  );
  const handleReset = useLatestCallback(() => handleResetZoom(tab.id));
  const handleZoomDirection = useLatestCallback((direction: "in" | "out") =>
    handleZoom(tab.id, direction),
  );
  const zoomOverlay = (
    colorControl: ReturnType<typeof getPeekPDFColorControl>,
  ) => (
    <ViewerOverlayBar>
      <PeekPdfControls
        onReset={handleReset}
        onZoom={handleZoomDirection}
        pdfColorControl={colorControl}
        scaleOffset={scaleOffset}
      />
    </ViewerOverlayBar>
  );
  // A legal file that holds a PDF draws it with the same zoom, colour mode
  // and controls as a PDF tab; the viewer places the controls over its PDF.
  const legalFilePdfView: LegalFilePdfView = {
    colorMode: pdfColorMode,
    controls: zoomOverlay({
      colorMode: pdfColorMode,
      onColorModeChange: onPdfColorModeChange,
    }),
    onWheelZoom: handleTabWheelZoom,
    scaleOffset,
  };

  const handleDownload = () => {
    detached(
      downloadTabFile({
        content: "screen",
        target: desktopEditTarget
          ? {
              ...desktopEditTarget,
              entityId: tab.entityId,
              workspaceId: tab.workspaceId,
            }
          : null,
        fieldId:
          useInlinePdfTabs.getState()[tab.id]?.receipt?.fieldId ?? tab.id,
        fileName: tab.fileName,
        variant: "original",
        workspaceId: tab.workspaceId,
        onError: (message, error) => {
          notifyUserError(error, message);
        },
      }),
      "file-tab-viewer.download",
    );
  };

  const probeSignature = (fallback: ReactNode): ReactNode => (
    <SignatureProbe fallback={fallback} onDownload={handleDownload} tab={tab} />
  );

  // Keep the floating controls inside the page area, below any marking notice.
  const markingPreview =
    env.VITE_FEATURE_PDF_AREA_REDACTION &&
    (nativePreviewKind === "pdf" || nativePreviewKind === null) &&
    entity.conversionRefusal === undefined;
  const previewControls =
    isZoomOverlayVisible &&
    nativePreviewKind !== "docx" &&
    (tab.mimeType !== PDF_MIME_TYPE || hasPages)
      ? zoomOverlay(pdfColorControl)
      : null;

  // Explicit ReactNode: a probed fallback is typed ReactNode, whose React 19
  // Promise<AwaitedReactNode> member promise-function-async would flag.
  const fileViewer = ((): ReactNode => {
    switch (nativePreviewKind) {
      case "asicE":
      case "asicS":
      case "cades":
      case "cadesDetached":
      case "xades":
      case "dataBox":
      case "eAkta":
      case "xadesZep":
      case "zep":
      case "ofd":
      case "uyap":
      case "isdoc":
      case "isdocx":
      case "xml":
      case "zip":
      case "mbox":
      case "pst": {
        const legalViewer = (
          <LegalFileTabViewer
            key={tab.id}
            kind={nativePreviewKind}
            onDownload={handleDownload}
            pdfView={legalFilePdfView}
            tab={tab}
          />
        );
        // An `.xml` file may be an XAdES signature; the server decides from
        // its bytes, and any other XML keeps its own viewer.
        return nativePreviewKind === "xml"
          ? probeSignature(legalViewer)
          : legalViewer;
      }
      case "email":
        if (entity.shouldSurfaceEmailResolutionError) {
          return (
            <EmailFileViewer
              chatMode={EMAIL_CHAT_MODE.resolutionError}
              entityId={tab.entityId}
              fieldId={tab.id}
              fileName={tab.fileName}
              onOpenAttachment={openEmailAttachment}
              overlayActivation={emailPreviewOverlayActivation}
              onRetryChatResolution={() => {
                detached(entity.query.refetch(), "file-tab-panel.refetch");
              }}
              chatHost={EMAIL_CHAT_HOST.parent}
              workspaceId={tab.workspaceId}
            />
          );
        }
        return (
          <EmailFileViewer
            chatMode={entity.resolvedEmailChatMode}
            entityId={tab.entityId}
            fieldId={tab.id}
            fileName={tab.fileName}
            onOpenAttachment={openEmailAttachment}
            overlayActivation={emailPreviewOverlayActivation}
            chatHost={EMAIL_CHAT_HOST.parent}
            workspaceId={tab.workspaceId}
          />
        );
      case "markdown":
        return (
          <MarkdownTabViewer
            canUpdateEntity={canUpdateEntity}
            markdown={markdown}
            tab={tab}
          />
        );
      case "text":
        return probeSignature(<PlainTextFileViewer tab={tab} />);
      case "audio":
        return <AudioFileViewer onDownload={handleDownload} tab={tab} />;
      case "xlsx":
      case "pptx":
        return (
          <QuerySuspenseBoundary
            area="office-file-viewer"
            errorFallback={viewerErrorFallback}
            resetKeys={officeResetKeys}
            suspenseFallback={<OfficePending />}
          >
            <OfficeFileViewer
              desktopEditTarget={desktopEditTarget}
              entityId={tab.entityId}
              fieldId={tab.id}
              fileName={tab.fileName}
              format={nativePreviewKind}
              key={tab.id}
              workspaceId={tab.workspaceId}
            />
          </QuerySuspenseBoundary>
        );
      case "docx":
        return (
          <DocxFilePreview
            canUpdateEntity={canUpdateEntity}
            docxEditor={docxEditor}
            docxInitialPosition={docxInitialPosition}
            entity={entity}
            isEditingNativeDocx={isEditingNativeDocx}
            scaleOffset={scaleOffset}
            tab={tab}
            onWheelZoom={handleTabWheelZoom}
            onResetZoom={isZoomOverlayVisible ? handleReset : undefined}
            onZoom={isZoomOverlayVisible ? handleZoomDirection : undefined}
          />
        );
      case "pdf":
      case null: {
        const renderPdf = (overlay?: (pageId: string) => ReactNode) => (
          <InspectorPdfViewer
            editOriginal={nativePreviewKind === "pdf"}
            canUpdateEntity={canUpdateEntity}
            entity={entity}
            tab={tab}
            pdfPageSource="portfolio"
            errorFallback={viewerErrorFallback}
            filePurpose="display"
            colorMode={pdfColorMode}
            onDocxScrollTopChange={docxEditor.handleScrollTopChange}
            onDownload={handleDownload}
            onError={onViewerError}
            onPeekNavigate={closeAll}
            onWheelZoom={handleTabWheelZoom}
            pdfPageOverlay={overlay}
            scaleOffset={scaleOffset}
            timingSurface="inspector"
            underOverlayBar={isZoomOverlayVisible}
            viewId={peekPdfViewId}
          />
        );
        const renderPreview = () => {
          if (entity.conversionRefusal !== undefined) {
            return (
              <ConversionRefusalFallback
                onDownload={handleDownload}
                refusal={entity.conversionRefusal}
              />
            );
          }
          if (!markingPreview) {
            return renderPdf();
          }
          return (
            <ManualRedactionPreview
              key={tab.id}
              controls={previewControls}
              fieldId={tab.id}
            >
              {renderPdf}
            </ManualRedactionPreview>
          );
        };
        const pdfViewer = renderPreview();
        return nativePreviewKind === null
          ? probeSignature(pdfViewer)
          : pdfViewer;
      }
      default:
        nativePreviewKind satisfies never;
        return panic("Unhandled native file preview");
    }
  })();

  return (
    <div className="relative flex min-h-0 min-w-0 flex-1 overflow-hidden">
      <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
        <FileTabNotices entity={entity} tab={tab} />
        {tab.justificationFieldId && !isEmailDisplay && !isMarkdownDisplay && (
          <Suspense
            fallback={
              <div
                className={cn(
                  "text-muted-foreground flex items-center border-b px-3 text-xs italic",
                  TOOLBAR_ROW_HEIGHT,
                )}
              >
                {t("common.loading")}...
              </div>
            }
          >
            <DocumentAiSourceBar
              activeTab={tab}
              fieldId={tab.justificationFieldId}
              isActiveTab={isActive}
              workspaceId={tab.workspaceId}
            />
          </Suspense>
        )}
        <div className="relative flex min-h-0 min-w-0 flex-1 overflow-hidden">
          {fileViewer}
          {!markingPreview && previewControls}
        </div>
      </div>
    </div>
  );
};

export const FileTabViewer = memo(FileTabViewerComponent);
