import { useState } from "react";
import type { ReactElement } from "react";

import { useQuery } from "@tanstack/react-query";

import type { ChatSourceCitationTarget } from "@stll/api-contract";
import { PDF_MIME_TYPE } from "@stll/api-contract/mime-types";
import { BidiText } from "@stll/ui/bidi-text";
import { TruncatedText } from "@stll/ui/truncated-text";

import { MeasuredPdfProvider } from "@/components/inspector/measured-pdf-provider";
import { PeekPdfViewport } from "@/components/pdf/peek/peek-pdf-viewer";
import { fileOptions } from "@/lib/files/queries";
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
      <div className="min-w-0 border-b px-3 py-2 text-xs font-medium">
        <TruncatedText>
          <BidiText>{file.data.fileName}</BidiText>
        </TruncatedText>
      </div>
      <div className="relative h-[min(22rem,48dvh)]">
        <MeasuredPdfProvider
          active
          surface="search-preview-pdf"
          fieldId={fieldId}
          initialScaleOffset={0}
          fallback={{ suspense: quote, error: quote }}
          onError={() => setMatch({ count: 0, truncated: false })}
        >
          <PeekPdfViewport
            buffer={file.data.buffer}
            fileId={fieldId}
            pageSource="document"
            scaleOffset={0}
            colorMode="light"
            underOverlayBar={false}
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
