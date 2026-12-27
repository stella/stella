import { useTranslations } from "use-intl";

import { ZoomInIcon } from "@stll/ui/icons";

import { DocxEditorMenuRow } from "@/components/docx/docx-editor-action-bar";
import { DocumentZoomControls } from "@/routes/_protected.workspaces/-components/document-zoom-controls";

/** The document's zoom, with its name where the editor's "…" menu holds it. */
export const DocxZoomMenuRow = () => {
  const t = useTranslations();
  return (
    <DocxEditorMenuRow icon={<ZoomInIcon />} label={t("folio.adjustZoom")}>
      <DocumentZoomControls />
    </DocxEditorMenuRow>
  );
};
