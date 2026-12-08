import { panic } from "better-result";

import type { AIRanOnAcrossCalls } from "@stll/api-contract/ai-execution";

import { harnessName } from "@/lib/ai-execution/harness-name";

/** The line under an answer that says where it ran, as a message to show. */
export type RanOnLine =
  | { key: "ai.ranOnYourComputer"; values: { harness: string } }
  | {
      key: "ai.ranPartlyOnYourComputer";
      values: { harness: string; desktop: string; total: string };
    };

/**
 * Where an answer ran, for the line under it: the member's computer, or the
 * share of its steps the computer took. Null for an answer from the cloud,
 * which says nothing new.
 */
export const ranOnLine = (ranOn: AIRanOnAcrossCalls): RanOnLine | null => {
  switch (ranOn.target) {
    case "cloud":
      return null;
    case "desktop":
      return {
        key: "ai.ranOnYourComputer",
        values: { harness: harnessName(ranOn.harness) },
      };
    case "mixed": {
      const computer = ranOn.places.find((place) => place.target === "desktop");
      return computer?.target === "desktop"
        ? {
            key: "ai.ranPartlyOnYourComputer",
            values: {
              harness: harnessName(computer.harness),
              desktop: String(ranOn.calls.desktop),
              total: String(ranOn.calls.desktop + ranOn.calls.cloud),
            },
          }
        : null;
    }
    default:
      ranOn satisfies never;
      return panic("Unhandled place an answer ran");
  }
};
