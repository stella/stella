import { useState } from "react";

import { AnonymizedExportNotice } from "@/components/inspector/anonymized-export-notice";

export const AnonymizedExportPlayground = () => {
  const [confirmed, setConfirmed] = useState(false);
  return (
    <section
      className="w-full max-w-[300px] space-y-4"
      data-playground-section="anonymized-export"
    >
      <AnonymizedExportNotice
        blockedPages={
          confirmed ? null : { pageCount: 6, pageNumbers: [2, 3, 5] }
        }
        disabledReason={undefined}
        onBlackout={() => setConfirmed(true)}
        pdfTabId="sample-pdf"
      />
      <AnonymizedExportNotice
        blockedPages={{ pageCount: 3, pageNumbers: [1, 2, 3] }}
        disabledReason={undefined}
        onBlackout={() => setConfirmed(true)}
        pdfTabId={null}
      />
    </section>
  );
};
