import { useState } from "react";

import { DockedChatStackProvider } from "@/components/chat/docked-chat-stack";
import {
  DockedComposer,
  PromptBarPending,
} from "@/components/chat/docked-composer";
import { MeasuredPdfProvider } from "@/components/inspector/measured-pdf-provider";
import { ViewerOverlayBar } from "@/components/inspector/viewer-overlay-bar";
import {
  PeekPdfControls,
  PeekPdfViewport,
} from "@/components/pdf/peek/peek-pdf-viewer";

import landscapeUrl from "./fit-width.pdf?url&inline";
import { pdfFixtureBytes } from "./pdf-fixture";

/** The panes the fixture is drawn in: an inspector at its default and a wide one. */
const PANES = [
  { name: "inspector", width: 512 },
  { name: "wide", width: 960 },
] as const;

type PaneName = (typeof PANES)[number]["name"];

const NOOP = () => undefined;

/**
 * Landscape pages fitted to a preview pane's width, with the zoom controls
 * floating over the pane's top corner as the inspector draws them. Measured by
 * `pdf-fit-width.geometry.spec.ts`.
 */
export const PdfFitWidthPlayground = () => {
  const [buffers] = useState<Record<PaneName, ArrayBuffer>>(() => {
    // Each pane transfers its buffer to a separate PDF worker.
    const bytes = pdfFixtureBytes(landscapeUrl);
    return { inspector: bytes.slice(0), wide: bytes };
  });

  return (
    <div className="flex flex-wrap items-start gap-6 p-4">
      {PANES.map((pane) => (
        <section
          className="relative flex h-[420px] min-w-0 overflow-hidden border"
          data-pdf-fit-pane={pane.name}
          key={pane.name}
          style={{ width: pane.width }}
        >
          {/* The inspector's wrapper: the viewer takes the pane's width. */}
          <div className="min-h-0 min-w-0 flex-1">
            <MeasuredPdfProvider
              active
              fieldId={`pdf-fit-width-${pane.name}`}
              initialScaleOffset={0}
              surface="inspector-pdf"
            >
              <PeekPdfViewport
                buffer={buffers[pane.name]}
                colorMode="light"
                fileId={`pdf-fit-width-${pane.name}`}
                pageSource="portfolio"
                scaleOffset={0}
                underOverlayBar
              />
            </MeasuredPdfProvider>
          </div>
          <ViewerOverlayBar>
            <PeekPdfControls onReset={NOOP} onZoom={NOOP} scaleOffset={0} />
          </ViewerOverlayBar>
          <DockedChatStackProvider>
            <DockedComposer
              bar={<PromptBarPending>Ask about this document</PromptBarPending>}
              dock={
                <span className="text-muted-foreground text-xs">Automatic</span>
              }
            />
          </DockedChatStackProvider>
        </section>
      ))}
    </div>
  );
};
