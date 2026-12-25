import { useRef } from "react";

import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { LanguagesIcon, ScanSearchIcon } from "@stll/ui/icons";
import { MenuItem } from "@stll/ui/menu";
import { containedHandler } from "@stll/ui/use-contained-handler";
import { useIsMobile } from "@stll/ui/use-mobile";

import type { DownloadRendition } from "@/components/inspector/file-download-service.logic";
import { TranslateDocumentDialog } from "@/components/translate-document-dialog";
import { CapabilityAction } from "@/lib/organization/feature-access/capability-actions";
import { PdfViewerControls } from "@/routes/_protected.workspaces/-components/pdf-viewer-controls";

type DocxDocumentActionsProps = {
  canCreateEntity: boolean;
  currentPage: number;
  downloadRenditions: readonly DownloadRendition[];
  entityId: string;
  entityVersionKey: number | string;
  fieldId: string;
  file: { fileName: string; mimeType: string } | null;
  /** Opens the document's review; `null` while the review is on screen. */
  onOpenReview: (() => void) | null;
  viewId: string;
  workspaceId: string;
};

/**
 * What stella adds to the document editor's toolbar. On a phone it is one
 * menu: laid out side by side, it leaves the editor's own controls no room.
 */
export const DocxDocumentActions = ({
  canCreateEntity,
  currentPage,
  downloadRenditions,
  entityId,
  entityVersionKey,
  fieldId,
  file,
  onOpenReview,
  viewId,
  workspaceId,
}: DocxDocumentActionsProps) => {
  const t = useTranslations();
  const isMobile = useIsMobile();
  const translateOpener = useRef<HTMLButtonElement>(null);
  const controls = {
    currentPage,
    downloadRenditions,
    fieldId,
    file,
    workspaceId,
  };

  // One dialog for both widths: a resize must not end a translation.
  return (
    <TranslateDocumentDialog
      disabled={!canCreateEntity}
      entityId={entityId}
      entityVersionKey={entityVersionKey}
      fieldId={fieldId}
      isDocx
      mode="opener"
      renderOpener={(openTranslation) =>
        isMobile ? (
          <PdfViewerControls
            {...controls}
            extraControls={
              <>
                <CapabilityAction action={{ capability: "translation" }}>
                  {(capabilityProps) => (
                    <MenuItem
                      disabled={!canCreateEntity}
                      onClick={openTranslation}
                      {...capabilityProps}
                    >
                      <LanguagesIcon />
                      {t("common.translate")}
                    </MenuItem>
                  )}
                </CapabilityAction>
                {onOpenReview !== null && (
                  <MenuItem onClick={onOpenReview}>
                    <ScanSearchIcon />
                    {t("inspector.review.title")}
                  </MenuItem>
                )}
              </>
            }
            menuButtonRef={translateOpener}
            variant="menu"
          />
        ) : (
          <PdfViewerControls
            {...controls}
            extraControls={
              <>
                <CapabilityAction
                  action={{ capability: "translation" }}
                  surface="control"
                >
                  {(capabilityProps) => (
                    <Button
                      aria-label={t("common.translate")}
                      disabled={!canCreateEntity}
                      disabledReason={t("translate.dialog.waitForDocument")}
                      onClick={containedHandler(
                        translateOpener,
                        openTranslation,
                      )}
                      ref={translateOpener}
                      size="icon-xs"
                      tooltip={t("common.translate")}
                      variant="ghost"
                      {...capabilityProps}
                    >
                      <LanguagesIcon className="size-3.5" />
                    </Button>
                  )}
                </CapabilityAction>
                {onOpenReview !== null && (
                  <Button
                    className="ms-1"
                    onClick={onOpenReview}
                    size="sm"
                    variant="outline"
                  >
                    <ScanSearchIcon className="me-1 size-3.5" />
                    {t("inspector.review.title")}
                  </Button>
                )}
              </>
            }
            variant="inline"
          />
        )
      }
      returnFocus={translateOpener}
      viewId={viewId}
      workspaceId={workspaceId}
    />
  );
};
