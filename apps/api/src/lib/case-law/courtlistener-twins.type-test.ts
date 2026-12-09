import type {
  ProvenTwinGroup,
  TwinPair,
} from "@/api/lib/case-law/courtlistener-twins";
import { detectCourtListenerTwins } from "@/api/lib/case-law/courtlistener-twins";

// A proven group comes only from the detector.
export const detected: ProvenTwinGroup | undefined = detectCourtListenerTwins(
  [],
).groups[0];

// @ts-expect-error A twin group cannot be written by hand.
export const handWritten: ProvenTwinGroup = {
  canonicalClusterId: "1",
  detectorVersion: 1,
  pairs: [],
  retiredClusterIds: ["2"],
};

// A spread copy keeps no proof, so it cannot pass as a group.
export const respread = (group: ProvenTwinGroup): ProvenTwinGroup => {
  // @ts-expect-error The private state does not survive a spread.
  const copy: ProvenTwinGroup = { ...group, canonicalClusterId: "9" };
  return copy;
};

// A proven group cannot be edited after the detector made it.
export const edit = (group: ProvenTwinGroup, pair: TwinPair): void => {
  // @ts-expect-error The canonical id is read-only.
  group.canonicalClusterId = "9";
  // @ts-expect-error Pair members are read-only.
  pair.left = "9";
  // @ts-expect-error The retired list is read-only.
  group.retiredClusterIds.push("9");
};
