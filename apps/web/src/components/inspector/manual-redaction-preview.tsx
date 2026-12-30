import { useState } from "react";
import type { ReactNode } from "react";

import { FramePart, framePart } from "@/components/frame-part";
import type { RedactionLayers } from "@/components/pdf/manual-redaction/manual-redaction-tools";

const loadTools = async () => {
  const { ManualRedactionTools } =
    await import("@/components/pdf/manual-redaction/manual-redaction-tools");
  return { default: ManualRedactionTools };
};

const markingNotice = { partLabel: "workspaces.manualRedactionTitle" } as const;
export const ManualRedactionSection = framePart(loadTools, markingNotice);

type Overlay = (pageId: string) => ReactNode;

// One load and one recovery action above the PDF, independent of how many
// pages are mounted. Retrying never replaces the viewer or its chat.
export const ManualRedactionPreview = ({
  children,
  controls,
  fieldId,
  load = loadTools,
}: {
  children: (overlay: Overlay | undefined) => ReactNode;
  controls: ReactNode;
  fieldId: string;
  load?: typeof loadTools;
}) => {
  const [layers, setLayers] = useState<RedactionLayers | null>(null);
  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      <FramePart
        load={load}
        place={markingNotice}
        props={{ onReady: setLayers }}
      />
      <div className="relative flex min-h-0 min-w-0 flex-1">
        {children(
          layers
            ? (pageId) => <layers.PageLayer fieldId={fieldId} pageId={pageId} />
            : undefined,
        )}
        {controls}
      </div>
    </div>
  );
};
