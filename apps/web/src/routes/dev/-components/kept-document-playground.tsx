import { createEmptyDocument } from "@stll/folio-react";

import { DocxEditor } from "@/components/docx/app-docx-editor";
import type { KeptDocumentReason } from "@/components/docx/folio-collaboration-lifecycle";
import { KeptDocumentNotice } from "@/components/docx/kept-document-notice";

const answerAtOnce = async () => await Promise.resolve();

const LEASE = createEmptyDocument({
  initialText:
    "The Tenant shall pay the rent of EUR 1,850 within 60 days of receiving the invoice.",
});

const KeptDocument = ({ reason }: { reason: KeptDocumentReason }) => (
  <div className="flex h-96 flex-col border" data-playground-state={reason}>
    <KeptDocumentNotice
      isDownloading={false}
      isOpening={false}
      onDownload={answerAtOnce}
      onOpenCurrentVersion={answerAtOnce}
      reason={reason}
    />
    <div className="min-h-0 flex-1 overflow-hidden">
      <DocxEditor
        accessibleName="Lease agreement"
        className="folio-docx-preview folio-peek h-full"
        document={LEASE}
        mode="viewing"
        showOutline={false}
        showToolbar={false}
      />
    </div>
  </div>
);

export const KeptDocumentPlayground = () => (
  <section className="grid gap-6 p-4" data-playground-section="kept-document">
    <KeptDocument reason="newerVersion" />
    <KeptDocument reason="stopped" />
  </section>
);
