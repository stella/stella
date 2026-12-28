import { useTranslations } from "use-intl";

import { Loader } from "@stll/ui/loader";
import { useIsMobile } from "@stll/ui/use-mobile";
import { cn } from "@stll/ui/utils";

import type { TranslationKey } from "@/i18n/types";

import { useDocxDocumentStatusStore } from "./docx-document-status-store";
import {
  docxStatusNeedsAttention,
  shownDocxDocumentStatus,
} from "./docx-document-status.logic";
import type { DocxDocumentStatus as Status } from "./docx-document-status.logic";
import { docxEditorHostKey } from "./docx-editor-host.logic";
import type {
  DocxEditorDocument,
  DocxEditorSlotName,
} from "./docx-editor-host.logic";

const LABELS = {
  copyKept: "folio.unsavedCopyStatus",
  loading: "folio.loadingDocument",
  reconnecting: "common.reconnecting",
  saved: "common.saved",
  saveFailed: "common.notSaved",
  saving: "folio.savingDocument",
  viewOnly: "folio.viewOnly",
} as const satisfies Record<Status, TranslationKey>;

type DocxDocumentStatusProps = {
  document: Omit<DocxEditorDocument, "propertyId">;
  header: DocxEditorSlotName;
};

/** How the saving of the document under this header stands. */
export const DocxDocumentStatus = ({
  document,
  header,
}: DocxDocumentStatusProps) => {
  const t = useTranslations();
  const isPhone = useIsMobile();
  const report = useDocxDocumentStatusStore(
    (s) => s.reports[docxEditorHostKey(document)],
  );
  const status =
    report === undefined
      ? null
      : shownDocxDocumentStatus({
          header,
          isPhone,
          status: report.status,
          surface: report.surface,
        });
  if (status === null) {
    return null;
  }
  const failed = status === "saveFailed";
  return (
    <span
      className={cn(
        "inline-flex shrink-0 items-center gap-1 text-xs font-normal whitespace-nowrap",
        failed ? "text-destructive" : "text-muted-foreground",
        // In a tight row the name goes first; only what asks for something
        // keeps its place.
        !docxStatusNeedsAttention(status) && "@max-xs/trail:hidden",
      )}
      role={failed ? "alert" : "status"}
    >
      {status === "reconnecting" && (
        <Loader className="size-3.5" size="sm" variant="decorative" />
      )}
      {t(LABELS[status])}
    </span>
  );
};
