import { useState } from "react";
import type { ReactElement } from "react";

import { useQuery } from "@tanstack/react-query";

import type { ChatSourceCitationTarget } from "@stll/api-contract";
import { PDF_MIME_TYPE } from "@stll/api-contract/mime-types";
import { BidiText } from "@stll/ui/bidi-text";
import { TruncatedText } from "@stll/ui/truncated-text";

import { DocumentIcon } from "@/components/document-icon";
import { MeasuredPdfProvider } from "@/components/inspector/measured-pdf-provider";
import { fileOptions } from "@/lib/files/queries";
import { PDFPage } from "@/lib/pdf/pdf-page";
import { PDFViewport } from "@/lib/pdf/pdf-viewport";
import type { SearchMatchSummary } from "@/lib/search-match-navigation";
import { fieldFileOptions } from "@/lib/workspaces/queries/entity-versions";

type PdfPassagePreviewProps = {
  target: Extract<ChatSourceCitationTarget, { type: "pdf-passage" }>;
  quote: ReactElement;
};

export const PdfPassagePreview = ({
  target,
  quote,
}: PdfPassagePreviewProps) => {
  const { workspaceId, fieldId, entityVersionId, text } = target;
  const [match, setMatch] = useState<SearchMatchSummary>();
  const source = useQuery({
    ...fieldFileOptions(target),
    retry: false,
    refetchOnMount: "always",
  });
  // Wait for a fresh version check even when the file is in the viewer cache.
  const verified =
    source.isSuccess &&
    !source.isFetching &&
    source.data.entityVersionId === entityVersionId &&
    source.data.file?.mimeType === PDF_MIME_TYPE;
  const file = useQuery({
    ...fileOptions({ workspaceId, fieldId, purpose: "display" }),
    enabled: verified,
    retry: false,
  });
  if (
    !verified ||
    !file.isSuccess ||
    file.data.mimeType !== PDF_MIME_TYPE ||
    match?.count === 0
  ) {
    return quote;
  }
  return (
    <>
      <div className="flex min-w-0 items-center gap-2 border-b px-3 py-2 text-xs font-medium">
        <DocumentIcon
          className="size-4 shrink-0"
          mimeType={file.data.mimeType}
        />
        <TruncatedText>
          <BidiText>{file.data.fileName}</BidiText>
        </TruncatedText>
      </div>
      <div className="document-preview-surface relative h-[min(22rem,48dvh)]">
        <MeasuredPdfProvider
          active
          surface="search-preview-pdf"
          fieldId={fieldId}
          initialScaleOffset={0}
          fallback={{ suspense: quote, error: quote }}
          onError={() => setMatch({ count: 0, truncated: false })}
        >
          <PDFViewport
            buffer={file.data.buffer}
            fileId={fieldId}
            pageSource="document"
            className="h-full"
            contentClassName="relative space-y-2 pt-2"
            invertColors={false}
            renderPage={(props) => <PDFPage {...props} />}
            searchText={{ type: "passage", text }}
            onSearchMatchSummaryChange={setMatch}
          />
        </MeasuredPdfProvider>
        {match === undefined && (
          <div className="bg-popover absolute inset-0">{quote}</div>
        )}
      </div>
    </>
  );
};
