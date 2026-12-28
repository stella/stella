import type { ComponentProps } from "react";

import { PDF_ZOOM_GROUP_CLASS } from "@/components/pdf/pdf-viewer.pending";
import { PeekPdfControls } from "@/components/pdf/peek/peek-pdf-viewer";
import {
  getPDFScaleOffset,
  PDF_MAX_SCALE_OFFSET,
  PDF_MIN_SCALE_OFFSET,
  PDF_SCALE_OFFSET_STEP,
} from "@/lib/pdf/pdf-zoom.logic";
import { useWorkspaceStore } from "@/lib/workspaces/store";

type DocumentZoomControlsProps = Pick<
  ComponentProps<typeof PeekPdfControls>,
  "pdfColorControl"
>;

/** The zoom the document page keeps for whichever file it shows. */
export const DocumentZoomControls = ({
  pdfColorControl,
}: DocumentZoomControlsProps) => {
  const scaleOffset = useWorkspaceStore((s) => s.pdfViewer.scaleOffset);
  const setPdfScaleOffset = useWorkspaceStore((s) => s.setPdfScaleOffset);
  const zoomTo = (offset: number) => {
    setPdfScaleOffset(Math.round(offset * 10) / 10);
  };

  return (
    <div className={PDF_ZOOM_GROUP_CLASS}>
      <PeekPdfControls
        atMax={scaleOffset >= PDF_MAX_SCALE_OFFSET}
        atMin={scaleOffset <= PDF_MIN_SCALE_OFFSET}
        onReset={() => zoomTo(0)}
        onZoom={(direction) =>
          zoomTo(
            getPDFScaleOffset(
              scaleOffset,
              direction === "in"
                ? PDF_SCALE_OFFSET_STEP
                : -PDF_SCALE_OFFSET_STEP,
            ),
          )
        }
        pdfColorControl={pdfColorControl}
        scaleOffset={scaleOffset}
      />
    </div>
  );
};
