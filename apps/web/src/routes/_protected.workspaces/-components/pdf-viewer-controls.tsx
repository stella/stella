import { useState } from "react";
import type { ReactNode } from "react";

import { getRouteApi, useNavigate } from "@tanstack/react-router";
import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import {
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
import { PdfSignButton } from "@/components/inspector/pdf-sign-action";
import type { PdfSignTarget } from "@/components/inspector/pdf-sign-action";
import { useIsPdfAddressed } from "@/components/inspector/pdf-sign-selection";
import { PdfPageField } from "@/components/pdf/pdf-viewer.pending";
import { useFormatter } from "@/i18n/formatting-context";
import { detached } from "@/lib/detached";
import { notifyUserError } from "@/lib/errors/user-toast";
import { hasPDFColorControl } from "@/lib/pdf/pdf-color-mode";
import type { PDFColorMode } from "@/lib/pdf/pdf-color-mode";
import { useWorkspaceStore } from "@/lib/workspaces/store";
import { DocumentZoomControls } from "@/routes/_protected.workspaces/-components/document-zoom-controls";
import { usePrintFile } from "@/routes/_protected.workspaces/-components/use-print-file";

const routeApi = getRouteApi(
  "/_protected/workspaces/$workspaceId/$viewId/document",
);

/** The open file as the page already holds it. */
type PdfViewerControlsFile = { fileName: string; mimeType: string };

type PdfViewerControlsProps = {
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
  pdfSignTarget?: PdfSignTarget | null | undefined;
  extraControls?: ReactNode | undefined;
};

export const PdfViewerControls = ({
  workspaceId,
  fieldId,
  file,
  currentPage,
  downloadRenditions,
  pdfDownloadField,
  onEditContent,
  onEditPages,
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
  const isPdfAddressed = useIsPdfAddressed();
  const canAdjustPDFColor = file !== null && hasPDFColorControl(file.mimeType);

  const navigateToPage = (pageNumber: number) => {
    detached(
      navigate({
        replace: true,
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

  const primaryControls = (
    <div className="flex items-center gap-1">
      <DocumentZoomControls
        pdfColorControl={
          canAdjustPDFColor
            ? { colorMode: pdfColorMode, onColorModeChange: setPDFColorMode }
            : undefined
        }
      />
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
      {onEditContent && (
        <ToolbarIconAction
          density="toolbar"
          icon={<PencilIcon className="size-3.5" />}
          label={t("workspaces.pdf.contentEditor.edit")}
          onClick={onEditContent}
        />
      )}
      {onEditPages && (
        <ToolbarIconAction
          density="toolbar"
          disabled={totalPages === 0}
          icon={<EditPagesIcon className="size-3.5" />}
          label={t("workspaces.pdf.pageEditor.editPages")}
          onClick={onEditPages}
        />
      )}
      {pdfSignTarget !== null && pdfSignTarget !== undefined && (
        <PdfSignButton
          prepareField={pdfDownloadField}
          isSelected={isPdfAddressed}
          target={pdfSignTarget}
        />
      )}
      {file !== null && fieldId.length > 0 && (
        <DownloadSplitButton
          onDownload={(downloadVariant) =>
            detached(
              downloadTabFile({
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
