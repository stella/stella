import type { Block } from "@stll/legal-ast/document-ast";

import { FloatingZoomControls } from "@/components/inspector/zoom-controls";

import { LegalReaderBreadcrumb } from "./legal-reader-breadcrumb";
import { LEGAL_READER_CONTROLS_BAR_CLASS_NAME } from "./legal-reader-controls.pending";
import type { ReaderDocumentKind } from "./reader-breadcrumb-paths";
import type { ReaderAnalysisOutline } from "./reader-contents.logic";
import type { useWebReaderTextScale } from "./use-web-reader-text-scale";

type LegalReaderControlsProps = {
  blocks: readonly Block[];
  documentKind: ReaderDocumentKind;
  content: HTMLElement | null;
  analysis?: ReaderAnalysisOutline | undefined;
  viewport: HTMLElement | null;
  textScale: ReturnType<typeof useWebReaderTextScale>;
};

export const LegalReaderControls = ({
  blocks,
  documentKind,
  content,
  analysis,
  viewport,
  textScale,
}: LegalReaderControlsProps) => (
  <FloatingZoomControls
    atMax={textScale.atMax}
    atMin={textScale.atMin}
    className={LEGAL_READER_CONTROLS_BAR_CLASS_NAME}
    level={textScale.level}
    onReset={textScale.reset}
    onZoom={textScale.zoom}
  >
    <LegalReaderBreadcrumb
      blocks={blocks}
      documentKind={documentKind}
      analysis={analysis}
      content={content}
      viewport={viewport}
    />
  </FloatingZoomControls>
);
