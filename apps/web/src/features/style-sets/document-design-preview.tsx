import { Suspense, useState } from "react";

import { useQuery } from "@tanstack/react-query";
import { useTranslations } from "use-intl";

import type {
  DesignOptions,
  DocumentStarter,
} from "@stll/api-contract/document-design";
import { Heading } from "@stll/ui/heading";

import { useDocxPreviewZoom } from "@/components/docx-preview-zoom";
import { DocxLoadingSheet } from "@/components/docx/docx-loading-sheet";
import { ReadOnlyDocxViewport } from "@/components/docx/read-only-docx-document";
import { FloatingZoomControls } from "@/components/inspector/zoom-controls";
import { QueryViewFeedback } from "@/components/query-view-feedback";
import { designPreviewOptions } from "@/features/style-sets/document-design-queries";
import { queryView } from "@/lib/query-view.logic";
import { useQueryViewError } from "@/lib/use-query-view";

import { DesignCheck } from "./document-design-controls";

type PreviewProps = {
  organizationId: string;
  options: DesignOptions;
  starter: DocumentStarter | undefined;
};

export const DocumentDesignPreview = ({
  organizationId,
  options,
  starter,
}: PreviewProps) => {
  const t = useTranslations();
  const { containerRef, targetZoom, onWheelZoom, controls } =
    useDocxPreviewZoom();
  const [example, setExample] = useState(false);
  // Only the preview may substitute sample text. No document name or user text
  // is needed in the query key, saved design, or preview request.
  const content =
    starter ??
    (example
      ? ({
          body: {
            kind: "outline",
            heading: t("styleSets.editor.previewLevel1"),
            subheading: t("styleSets.editor.previewLevel2"),
            paragraph: t("styleSets.editor.previewBody"),
          },
        } satisfies DocumentStarter)
      : undefined);
  const preview = useQuery(
    designPreviewOptions({
      organizationId,
      styleSetId: options.styleSetId,
      stationery: options.stationery,
      ...(content === undefined ? {} : { starter: content }),
    }),
  );
  const view = queryView(preview);
  useQueryViewError(view, "DocumentDesignPreview:preview");
  let page;
  if (preview.isError) {
    page = (
      <div className="flex h-full items-center justify-center p-5">
        <QueryViewFeedback
          view={view}
          message={t("styleSets.editor.previewFailed")}
        />
      </div>
    );
  } else if (preview.data === undefined || preview.isPlaceholderData) {
    page = <DocxLoadingSheet zoom={targetZoom} />;
  } else {
    page = (
      <>
        <Suspense fallback={<DocxLoadingSheet zoom={targetZoom} />}>
          <ReadOnlyDocxViewport
            key={preview.dataUpdatedAt}
            documentBuffer={preview.data}
            fileName={t("styleSets.editor.previewDocument")}
            targetZoom={targetZoom}
            onWheelZoom={onWheelZoom}
          />
        </Suspense>
        <FloatingZoomControls {...controls} />
      </>
    );
  }
  return (
    <section
      aria-label={t("common.preview")}
      className="bg-muted-subtle flex min-h-96 min-w-0 flex-col overflow-hidden rounded-lg sm:min-h-0"
    >
      <div className="flex min-h-11 flex-wrap items-center justify-between gap-2 px-4 py-2">
        <Heading level={3} variant="label">
          {t("common.preview")}
        </Heading>
        {starter === undefined && (
          <DesignCheck
            label={t("styleSets.compose.example")}
            checked={example}
            onChange={setExample}
          />
        )}
      </div>
      <div
        ref={containerRef}
        className="relative min-h-0 flex-1 overflow-hidden"
        aria-busy={preview.isFetching}
      >
        {page}
      </div>
    </section>
  );
};
