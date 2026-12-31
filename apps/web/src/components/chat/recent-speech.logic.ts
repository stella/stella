import { SILENT_DBFS } from "@stll/ui/speech-level";

export const decibels = (samples: Float32Array) => {
  let energy = 0;
  for (const sample of samples) {
    energy += sample * sample;
  }
  return energy > 0 ? 10 * Math.log10(energy / samples.length) : SILENT_DBFS;
};
