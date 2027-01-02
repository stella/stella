import { useState } from "react";
import type { ReactNode } from "react";

import { getRouteApi, useNavigate } from "@tanstack/react-router";
import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { useExternalSyncEffect } from "@stll/ui/effects";
import {
  BookTextIcon,
  ChevronDownIcon,
  ChevronUpIcon,
  EditPagesIcon,
  PencilIcon,
  PrinterIcon,
} from "@stll/ui/icons";
import { Input } from "@stll/ui/input";
import { Separator } from "@stll/ui/separator";
import { ToolbarIconAction } from "@stll/ui/toolbar-icon-action";

import { DownloadSplitButton } from "@/components/inspector/download-rendition-menu";
import { downloadTabFile } from "@/components/inspector/file-download-service";
import type { DownloadRendition } from "@/components/inspector/file-download-service.logic";
import { PdfSignControl } from "@/components/inspector/pdf-sign-action";
import type {
  PdfSignFlow,
  PdfSignTarget,
} from "@/components/inspector/pdf-sign-action";
import { PdfPageField } from "@/components/pdf/pdf-viewer.pending";
import { useFormatter } from "@/i18n/formatting-context";
import { detached } from "@/lib/detached";
import { notifyUserError } from "@/lib/errors/user-toast";
import { hasPDFColorControl } from "@/lib/pdf/pdf-color-mode";
import type { PDFColorMode } from "@/lib/pdf/pdf-color-mode";
import { useWorkspaceStore } from "@/lib/workspaces/store";
import { DocumentZoomControls } from "@/routes/_protected.workspaces/-components/document-zoom-controls";
import {
  ReadingSettings,
  type ReadingSettingsProps,
} from "@/routes/_protected.workspaces/-components/pdf-reading-settings";
import { usePrintFile } from "@/routes/_protected.workspaces/-components/use-print-file";

const routeApi = getRouteApi(
  "/_protected/workspaces/$workspaceId/$viewId/document",
);

/** The open file as the page already holds it. */
type PdfViewerControlsFile = { fileName: string; mimeType: string };

type PdfViewerControlsProps = {
  reading: ReadingSettingsProps | undefined;
  toggleReading: (() => void) | undefined;
  workspaceId: string;
  fieldId: string;
  /**
   * The open file, from the entity the page loaded; `null` while the page
   * still resolves it. The controls take it from the page rather than a read
   * of their own, so they paint complete with the page and never shift the
   * centred cluster when a late read lands.
   */
  file: PdfViewerControlsFile | null;
  currentPage: number;
  downloadRenditions: readonly DownloadRendition[];
  pdfDownloadField?: (() => Promise<string | null>) | undefined;
  onEditContent?: (() => void) | undefined;
  onEditPages?: (() => void) | undefined;
  /** The current PDF the viewer may sign; `null` offers no signing. */
  pdfSignFlow: PdfSignFlow;
  pdfSignTarget?: PdfSignTarget | null | undefined;
  extraControls?: ReactNode | undefined;
};

export const PdfViewerControls = ({
  reading,
  toggleReading,
  workspaceId,
  fieldId,
  file,
  currentPage,
  downloadRenditions,
  pdfDownloadField,
  onEditContent,
  onEditPages,
  pdfSignFlow,
  pdfSignTarget,
  extraControls,
}: PdfViewerControlsProps) => {
  const t = useTranslations();
  const format = useFormatter();
  const totalPages = useWorkspaceStore((s) => s.pdfPageCount);
  const [editingPage, setEditingPage] = useState<number | null>(null);
  const { isPrinting, print } = usePrintFile({
    fieldId,
    workspaceId,
    pdfDownloadField,
  });
  const pageInputValue = editingPage ?? currentPage;
  const pdfColorMode = routeApi.useSearch({
    select: (search) => search.pdfColorMode ?? "system",
  });
  const navigate = useNavigate({
    from: "/workspaces/$workspaceId/$viewId/document",
  });

  const canAdjustPDFColor = file !== null && hasPDFColorControl(file.mimeType);

  const navigateToPage = (pageNumber: number) => {
    detached(
      navigate({
        replace: true,
        resetScroll: false,
        search: (prev) => ({
          ...prev,
          pdfPage: pageNumber,
        }),
      }),
      "pdf-viewer-controls.navigate",
    );
  };

  const setPDFColorMode = (colorMode: PDFColorMode) => {
    detached(
      navigate({
        replace: true,
        search: (previous) => ({
          ...previous,
          pdfColorMode: colorMode === "system" ? undefined : colorMode,
        }),
      }),
      "pdf-viewer-controls.navigate",
    );
  };

  useExternalSyncEffect(() => {
    if (!toggleReading) {
      return undefined;
    }
    const shortcut = (event: KeyboardEvent) => {
      if (
        event.defaultPrevented ||
        event.repeat ||
        (event.target instanceof Element &&
          event.target.closest(
            'input,textarea,[contenteditable="true"],[role="dialog"],[role="menu"]',
          ))
      ) {
        return;
      }
      if (
        (event.key === "Escape" && reading) ||
        (event.code === "KeyR" &&
          event.altKey &&
          (event.metaKey || event.ctrlKey) &&
          !event.shiftKey)
      ) {
        event.preventDefault();
        toggleReading();
      }
    };
    document.addEventListener("keydown", shortcut);
    return () => document.removeEventListener("keydown", shortcut);
  }, [reading, toggleReading]);

  const primaryControls = (
    <div className="flex items-center gap-1">
      {toggleReading && (
        <ToolbarIconAction
          density="toolbar"
          aria-pressed={Boolean(reading)}
          icon={<BookTextIcon className="size-4" />}
          label={t("workspaces.pdf.reader.readingMode")}
          onClick={toggleReading}
        />
      )}
      {reading ? (
        <ReadingSettings value={reading.value} setValue={reading.setValue} />
      ) : (
        <DocumentZoomControls
          pdfColorControl={
            canAdjustPDFColor
              ? { colorMode: pdfColorMode, onColorModeChange: setPDFColorMode }
              : undefined
          }
        />
      )}
      <Separator className="mx-1 h-4" orientation="vertical" />
      <Button
        aria-label={t("workspaces.pdf.previousPage")}
        disabled={currentPage <= 1}
        disabledReason={t("common.firstPageReached")}
        onClick={() => {
          setEditingPage(null);
          navigateToPage(currentPage - 1);
        }}
        size="icon-xs"
        variant="ghost"
      >
        <ChevronUpIcon className="size-3.5" />
      </Button>
      <Button
        aria-label={t("workspaces.pdf.nextPage")}
        disabled={currentPage >= totalPages}
        disabledReason={t("common.lastPageReached")}
        onClick={() => {
          setEditingPage(null);
          navigateToPage(currentPage + 1);
        }}
        size="icon-xs"
        variant="ghost"
      >
        <ChevronDownIcon className="size-3.5" />
      </Button>
      <PdfPageField
        formattedCount={totalPages > 0 ? format.number(totalPages) : undefined}
        pageLimit={totalPages || currentPage}
      >
        <Input
          aria-label={t("common.currentPage")}
          autoComplete="off"
          className="*:text-center"
          dir="ltr"
          inputMode="numeric"
          onBlur={() => {
            if (
              editingPage !== null &&
              editingPage >= 1 &&
              editingPage <= totalPages
            ) {
              navigateToPage(editingPage);
            }
            setEditingPage(null);
          }}
          onChange={(e) => {
            const value = +e.target.value;
            if (Number.isNaN(value)) {
              return;
            }
            setEditingPage(value);
          }}
          onKeyDown={(e) => {
            if (e.key !== "Enter") {
              return;
            }
            e.currentTarget.blur();
          }}
          size="sm"
          value={pageInputValue}
        />
      </PdfPageField>
    </div>
  );

  const fileActions = (
    <div className="flex items-center">
      {!reading && onEditContent && (
        <ToolbarIconAction
          density="toolbar"
          icon={<PencilIcon className="size-3.5" />}
          label={t("workspaces.pdf.contentEditor.edit")}
          onClick={onEditContent}
        />
      )}
      {!reading && onEditPages && (
        <ToolbarIconAction
          density="toolbar"
          disabled={totalPages === 0}
          icon={<EditPagesIcon className="size-3.5" />}
          label={t("workspaces.pdf.pageEditor.editPages")}
          onClick={onEditPages}
        />
      )}
      {!reading && pdfSignTarget !== null && pdfSignTarget !== undefined && (
        <PdfSignControl
          prepareField={pdfDownloadField}
          flow={pdfSignFlow}
          owner="document-route"
          target={pdfSignTarget}
        />
      )}
      {file !== null && fieldId.length > 0 && (
        <DownloadSplitButton
          onDownload={(downloadVariant) =>
            detached(
              downloadTabFile({
                content: "screen",
                fieldId,
                pdfDownloadField,
                fileName: file.fileName,
                variant: downloadVariant,
                workspaceId,
                onError: (message, error) => {
                  notifyUserError(error, message);
                },
              }),
              "pdf-viewer-controls.download",
            )
          }
          renditions={downloadRenditions}
        />
      )}
      <Button
        aria-label={t("common.print")}
        disabled={isPrinting || fieldId.length === 0}
        disabledReason={
          isPrinting
            ? t("common.printing")
            : t("workspaces.files.pdfSelectToPrint")
        }
        onClick={print}
        size="icon-xs"
        variant="ghost"
      >
        <PrinterIcon className="size-3.5" />
      </Button>
      {extraControls}
    </div>
  );

  return (
    <div className="grid w-full grid-cols-[1fr_auto_1fr] items-center gap-2">
      <div />
      {primaryControls}
      <div className="flex justify-self-end">{fileActions}</div>
    </div>
  );
};
