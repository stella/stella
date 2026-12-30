import { useMountEffect } from "@stll/ui/effects";

import { ManualRedactionPageLayer } from "./manual-redaction-page-layer";
import { ManualRedactionSection } from "./manual-redaction-section";

export type RedactionLayers = { PageLayer: typeof ManualRedactionPageLayer };

const layers = { PageLayer: ManualRedactionPageLayer };

// The preview and the panel are alternate views of the same tools. Neither
// should offer marking when the other half could not load.
export const ManualRedactionTools = (
  props: { fieldId: string } | { onReady: (value: RedactionLayers) => void },
) => {
  useMountEffect(() => {
    if ("onReady" in props) {
      props.onReady(layers);
    }
  });
  return "fieldId" in props ? (
    <ManualRedactionSection fieldId={props.fieldId} />
  ) : null;
};
