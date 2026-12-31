import { use, useId, useState } from "react";

import { useTranslations } from "use-intl";

import { MeasuredPdfProvider } from "@/components/inspector/measured-pdf-provider";
import { usePdfTabZoom } from "@/components/inspector/use-pdf-tab-zoom";
import { ViewerOverlayBar } from "@/components/inspector/viewer-overlay-bar";
import {
  PeekPdfControls,
  PeekPdfViewport,
} from "@/components/pdf/peek/peek-pdf-viewer";
import {
  PDF_MAX_SCALE_OFFSET,
  PDF_MIN_SCALE_OFFSET,
} from "@/lib/pdf/pdf-zoom.logic";

type PreviewProps = { blob: Blob; fileName: string };
export const BundlePreview = ({ blob, fileName }: PreviewProps) => {
  const id = useId();
  const t = useTranslations("workspaces.pdf.bundle");
  const [bytes] = useState(async () => await blob.arrayBuffer());
  const zoom = usePdfTabZoom();
  const offset = zoom.scaleOffsets.get(id) ?? 0;
  return (
    <section
      aria-label={t("preview")}
      className="relative h-96 min-w-0 shrink-0 overflow-hidden rounded-md border"
    >
      <span className="sr-only">{fileName}</span>
      <MeasuredPdfProvider
        active
        fieldId={id}
        initialScaleOffset={0}
        surface="document-pdf"
      >
        <PreviewPages
          bytes={bytes}
          id={id}
          offset={offset}
          onWheelZoom={(delta) => zoom.handleWheelZoom(id, delta)}
        />
      </MeasuredPdfProvider>
      <ViewerOverlayBar>
        <PeekPdfControls
          atMin={offset <= PDF_MIN_SCALE_OFFSET}
          atMax={offset >= PDF_MAX_SCALE_OFFSET}
          onReset={() => zoom.handleResetZoom(id)}
          onZoom={(direction) => zoom.handleZoom(id, direction)}
          scaleOffset={offset}
        />
      </ViewerOverlayBar>
    </section>
  );
};

const PreviewPages = ({
  bytes,
  id,
  offset,
  onWheelZoom,
}: {
  bytes: Promise<ArrayBuffer>;
  id: string;
  offset: number;
  onWheelZoom: (delta: number) => void;
}) => (
  <PeekPdfViewport
    buffer={use(bytes)}
    colorMode="light"
    fileId={id}
    onWheelZoom={onWheelZoom}
    pageSource="document"
    scaleOffset={offset}
    underOverlayBar
  />
);
