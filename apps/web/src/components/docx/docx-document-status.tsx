import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { Loader } from "@stll/ui/loader";
import { useIsMobile } from "@stll/ui/use-mobile";
import { cn } from "@stll/ui/utils";

import type { TranslationKey } from "@/i18n/types";

import { useDocxDocumentStatusStore } from "./docx-document-status-store";
import {
  docxStatusNeedsAttention,
  HEADER_BY_SURFACE,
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
  finishing: "folio.savingDocument",
  loading: "folio.loadingDocument",
  reconnecting: "common.reconnecting",
  saved: "common.saved",
  saveFailed: "common.notSaved",
  saving: "folio.savingDocument",
  storageFull: "folio.notSavedStorageFull",
  synced: "folio.synced",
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
  const toggleCopy = useDocxDocumentStatusStore((s) => s.toggleCopy);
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
  const failed = status === "saveFailed" || status === "storageFull";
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
      aria-live={
        report && HEADER_BY_SURFACE[report.surface] !== header
          ? "off"
          : undefined
      }
    >
      {status === "reconnecting" && (
        <Loader className="size-3.5" size="sm" variant="decorative" />
      )}
      {status === "copyKept" ? (
        <Button
          size="inline"
          variant="link"
          aria-expanded={report?.copyExpanded ?? false}
          onClick={() => toggleCopy(docxEditorHostKey(document))}
        >
          {t(LABELS[status])}
        </Button>
      ) : (
        t(LABELS[status])
      )}
    </span>
  );
};
