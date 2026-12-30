import { useQuery } from "@tanstack/react-query";
import { useTranslations } from "use-intl";

import { readableTextState } from "@/components/viewer/document-unavailable.logic";
import { useOptionalPDFStore } from "@/lib/pdf/pdf-context";
import { queryView } from "@/lib/query-view.logic";
import { useQueryViewError } from "@/lib/use-query-view";
import { entityOptions } from "@/lib/workspaces/queries/entities";

type PdfTextSource = {
  entityId: string;
  fieldId: string;
  workspaceId: string;
};

export const OpenPdfTextNotice = ({
  anonymized,
  file,
  workspaceId,
}: {
  anonymized: boolean;
  file: { entityId: string; fileFieldId?: string | undefined } | undefined;
  workspaceId: string | undefined;
}) => {
  const openFieldId = useOptionalPDFStore((state) => state.document?.fileId);
  if (!workspaceId || !file?.fileFieldId || openFieldId !== file.fileFieldId) {
    return null;
  }
  return (
    <p
      role="status"
      className="text-muted-foreground mb-2 px-2 text-center text-xs text-balance empty:sr-only"
    >
      {anonymized && (
        <PartialText
          entityId={file.entityId}
          fieldId={file.fileFieldId}
          workspaceId={workspaceId}
        />
      )}
    </p>
  );
};

const PartialText = ({ workspaceId, entityId, fieldId }: PdfTextSource) => {
  const t = useTranslations();
  const view = queryView(useQuery(entityOptions(workspaceId, entityId)));
  useQueryViewError(view, "OpenPdfTextNotice:entity");
  return view.type === "items" &&
    readableTextState(view.items.fileText, fieldId) === "partial"
    ? t("fileDetail.displayTextPartial")
    : null;
};
