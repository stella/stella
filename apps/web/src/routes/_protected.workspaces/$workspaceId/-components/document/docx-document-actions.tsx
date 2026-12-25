import { useState } from "react";

import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { LanguagesIcon, ScanSearchIcon } from "@stll/ui/icons";
import { MenuItem, MenuSeparator } from "@stll/ui/menu";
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
  const [isTranslating, setIsTranslating] = useState(false);
  const translation = {
    disabled: !canCreateEntity,
    entityId,
    entityVersionKey,
    fieldId,
    isDocx: true,
    viewId,
    workspaceId,
  };
  const controls = {
    currentPage,
    downloadRenditions,
    fieldId,
    file,
    workspaceId,
  };

  if (isMobile) {
    return (
      <>
        <PdfViewerControls
          {...controls}
          extraControls={
            <>
              <MenuSeparator />
              <CapabilityAction action={{ capability: "translation" }}>
                {(capabilityProps) => (
                  <MenuItem
                    disabled={!canCreateEntity}
                    onClick={() => setIsTranslating(true)}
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
          variant="menu"
        />
        <TranslateDocumentDialog
          {...translation}
          mode="controlled"
          onOpenChange={setIsTranslating}
          open={isTranslating}
        />
      </>
    );
  }

  return (
    <PdfViewerControls
      {...controls}
      extraControls={
        <>
          <TranslateDocumentDialog {...translation} />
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
  );
};
