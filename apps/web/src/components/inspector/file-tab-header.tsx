import type { ComponentProps, Dispatch, SetStateAction } from "react";

import { useTranslations } from "use-intl";

import { splitFileName } from "@stll/api-contract/file-name-edit";
import { PDF_MIME_TYPE } from "@stll/api-contract/mime-types";
import { Button } from "@stll/ui/button";
import type { ContextMenuSurfaceOpenEvent } from "@stll/ui/entity-actions";
import { Maximize2Icon, Minimize2Icon, PrinterIcon } from "@stll/ui/icons";

import { DocumentIcon } from "@/components/document-icon";
import { DocxDocumentStatus } from "@/components/docx/docx-document-status";
import { DOCX_EDITOR_SLOT } from "@/components/docx/docx-editor-host.logic";
import { fileExtensionSuffix } from "@/components/file-extension-suffix";
import { DesktopOpenButton } from "@/components/inspector/desktop-open-button";
import { DownloadSplitButton } from "@/components/inspector/download-rendition-menu";
import { downloadTabFile } from "@/components/inspector/file-download-service";
import type {
  DownloadRendition,
  DownloadVariant,
} from "@/components/inspector/file-download-service.logic";
import { useInlinePdfTabs } from "@/components/inspector/inline-pdf-tabs";
import {
  type HeaderAction,
  type InspectorTabHeader,
  MatterOriginLink,
} from "@/components/inspector/inspector-tab-header";
import type { FileTab } from "@/components/inspector/inspector-tabs-store";
import { PdfSignButton } from "@/components/inspector/pdf-sign-action";
import type { PdfSignTarget } from "@/components/inspector/pdf-sign-action";
import { isPdfInFrontInspectorTab } from "@/components/inspector/pdf-sign-selection";
import type { DesktopOpenTarget } from "@/components/inspector/use-desktop-file-open";
import { PdfBatesButton } from "@/components/pdf/bundle/bundle-actions";
import { detached } from "@/lib/detached";
import { notifyUserError } from "@/lib/errors/user-toast";
import {
  AVAILABLE_EVERYWHERE,
  REQUIREMENT,
} from "@/lib/platform/requirements.logic";

export type MatterOrigin = {
  color: string | null;
  id: string;
  name: string;
  onClick: () => void;
};

type GetFileTabHeaderPropsOptions = {
  commitRename: (tab: FileTab) => void;
  editingTabId: string | null;
  editValue: string;
  handleCloseTab: (tabId: string) => void;
  matterOrigin: MatterOrigin | null;
  ribbonLabelContextMenuOpenAt: (details: ContextMenuSurfaceOpenEvent) => void;
  setEditingTabId: Dispatch<SetStateAction<string | null>>;
  setEditValue: Dispatch<SetStateAction<string>>;
  startRename: (tab: FileTab) => void;
  tab: FileTab;
};

/**
 * Label, matter link, close and rename: shared by the peek header and the
 * full-view header, which differ only in their actions.
 */
export const getFileTabHeaderProps = ({
  commitRename,
  editingTabId,
  editValue,
  handleCloseTab,
  matterOrigin,
  ribbonLabelContextMenuOpenAt,
  setEditingTabId,
  setEditValue,
  startRename,
  tab,
}: GetFileTabHeaderPropsOptions) =>
  ({
    label: splitFileName(tab.label).baseName,
    fileIcon: (
      <DocumentIcon
        className="size-3.5 shrink-0"
        fileName={tab.fileName}
        mimeType={tab.mimeType}
      />
    ),
    matter: matterOrigin ? (
      <MatterOriginLink
        color={matterOrigin.color}
        id={matterOrigin.id}
        name={matterOrigin.name}
        onClick={matterOrigin.onClick}
      />
    ) : undefined,
    onClose: () => handleCloseTab(tab.id),
    onLabelContextMenu: ribbonLabelContextMenuOpenAt,
    onStartRename: () => startRename(tab),
    rename: {
      active: editingTabId === tab.id,
      value: editValue,
      onChange: setEditValue,
      onCommit: () => commitRename(tab),
      onCancel: () => setEditingTabId(null),
      suffix: fileExtensionSuffix(tab.label),
    },
    status: (
      <DocxDocumentStatus
        document={{
          entityId: tab.entityId,
          fileFieldId: tab.id,
          workspaceId: tab.workspaceId,
        }}
        header={DOCX_EDITOR_SLOT.inspector}
      />
    ),
  }) satisfies Omit<ComponentProps<typeof InspectorTabHeader>, "actions">;

type FileTabHeaderActionsOptions = {
  desktopEditTarget: Pick<DesktopOpenTarget, "fileType" | "propertyId"> | null;
  downloadRenditions: readonly DownloadRendition[];
  /**
   * The main view's toolbar already offers download and sign for this file,
   * so the header leaves them out rather than showing them twice.
   */
  mainViewHasFileActions: boolean;
  /** The current PDF file the signer may sign, or `null` to offer no signing. */
  pdfSignTarget: PdfSignTarget | null;
  /** The preview is rendered text, which the print stylesheet prints alone. */
  printsTextPreview: boolean;
  tab: FileTab;
};

const PrintTextPreviewButton = () => {
  const t = useTranslations();
  const label = t("common.print");
  return (
    <Button
      aria-label={label}
      onClick={() => {
        window.print();
      }}
      size="icon-xs"
      tooltip={label}
      variant="ghost"
    >
      <PrinterIcon className="size-3.5" />
    </Button>
  );
};

const InspectorBatesButton = ({ tab }: { tab: FileTab }) => {
  const session = useInlinePdfTabs((state) => state[tab.id]);
  if (session?.dirty) {
    return null;
  }
  return (
    <PdfBatesButton
      workspaceId={tab.workspaceId}
      entityId={tab.entityId}
      fieldId={session?.receipt?.fieldId ?? tab.id}
      fileName={tab.fileName}
    />
  );
};

/**
 * Download, print, open-in-desktop-app and sign, shared by the peek header and the
 * full-view header so the two cannot drift apart. Each persona appends its own
 * actions after these.
 */
export const fileTabHeaderActions = ({
  desktopEditTarget,
  downloadRenditions,
  mainViewHasFileActions,
  pdfSignTarget,
  printsTextPreview,
  tab,
}: FileTabHeaderActionsOptions): HeaderAction[] => {
  const startDownload = (variant: DownloadVariant) => {
    detached(
      downloadTabFile({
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
        variant,
        workspaceId: tab.workspaceId,
        onError: (message, error) => {
          notifyUserError(error, message);
        },
      }),
      "file-tab-panel.download-tab-file",
    );
  };
  const actions: HeaderAction[] = [];
  if (!mainViewHasFileActions) {
    actions.push({
      id: "download",
      requires: AVAILABLE_EVERYWHERE,
      render: () => (
        <DownloadSplitButton
          onDownload={startDownload}
          renditions={downloadRenditions}
        />
      ),
    });
  }
  if (!mainViewHasFileActions && tab.mimeType === PDF_MIME_TYPE) {
    actions.push({
      id: "pdf-bates",
      requires: AVAILABLE_EVERYWHERE,
      render: () => <InspectorBatesButton tab={tab} />,
    });
  }
  if (printsTextPreview) {
    actions.push({
      id: "print",
      requires: AVAILABLE_EVERYWHERE,
      render: () => <PrintTextPreviewButton />,
    });
  }
  if (desktopEditTarget !== null) {
    actions.push({
      id: "open-in-desktop-app",
      requires: [REQUIREMENT.desktopAppHost],
      render: () => (
        <DesktopOpenButton
          entityId={tab.entityId}
          fieldId={tab.id}
          fileType={desktopEditTarget.fileType}
          propertyId={desktopEditTarget.propertyId}
          workspaceId={tab.workspaceId}
        />
      ),
    });
  }
  if (pdfSignTarget !== null && !mainViewHasFileActions) {
    actions.push({
      id: "sign",
      requires: AVAILABLE_EVERYWHERE,
      render: () => (
        <PdfSignButton
          isSelected={isPdfInFrontInspectorTab}
          target={pdfSignTarget}
        />
      ),
    });
  }
  return actions;
};

export const MoveToMainButton = ({
  onOpenFullView,
}: {
  onOpenFullView: () => Promise<void>;
}) => {
  const t = useTranslations();
  return (
    <Button
      aria-label={t("inspector.moveToMain")}
      onClick={() => {
        detached(onOpenFullView(), "file-tab-panel.open-full-view");
      }}
      size="icon-xs"
      variant="ghost"
    >
      <Maximize2Icon className="size-3.5" />
    </Button>
  );
};

export const BackToPeekButton = ({
  onMinimize,
}: {
  onMinimize: () => void;
}) => {
  const t = useTranslations();
  return (
    <Button
      aria-label={t("workspaces.pdf.backToPeek")}
      onClick={() => {
        onMinimize();
      }}
      size="icon-xs"
      variant="ghost"
    >
      <Minimize2Icon className="size-3.5" />
    </Button>
  );
};
