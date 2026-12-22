import type {
  ProvenTwinGroup,
  TwinPair,
  TwinShingles,
} from "@/api/lib/case-law/courtlistener-twins";
import {
  detectCourtListenerTwins,
  TWIN_DETECTOR_VERSION,
  twinShingles,
} from "@/api/lib/case-law/courtlistener-twins";

// A proven group comes only from the detector.
export const detected: ProvenTwinGroup | undefined = detectCourtListenerTwins(
  [],
  () => null,
).groups[0];

// Exact shingles come only from a text.
export const counted: TwinShingles | null = twinShingles("text", "text");

// @ts-expect-error Party evidence needs the body apart from the stored text.
export const bodiless: TwinShingles | null = twinShingles("text");

// @ts-expect-error A caller cannot hand in a containment of its own, even with every public member.
export const forged: TwinShingles = {
  belongsTo: () => true,
  containedIn: () => 1,
  bodyNamesPartyOf: () => true,
  isOrderSized: false,
  size: 1,
};

// @ts-expect-error The detector never runs without a source of exact shingles.
export const unverified = detectCourtListenerTwins([]);

// @ts-expect-error A twin group cannot be written by hand.
export const handWritten: ProvenTwinGroup = {
  canonicalClusterId: "1",
  detectorVersion: TWIN_DETECTOR_VERSION,
  pairs: [],
  retiredClusterIds: ["2"],
  toJSON: () => ({
    canonicalClusterId: "1",
    detectorVersion: TWIN_DETECTOR_VERSION,
    pairs: [],
    retiredClusterIds: ["2"],
  }),
};

// A proven group cannot be edited after the detector made it.
export const edit = (group: ProvenTwinGroup, pair: TwinPair): void => {
  // @ts-expect-error The canonical id is read-only.
  group.canonicalClusterId = "9";
  // @ts-expect-error Pair members are read-only.
  pair.left = "9";
  // @ts-expect-error The retired list is read-only.
  group.retiredClusterIds[0] = "9";
};
