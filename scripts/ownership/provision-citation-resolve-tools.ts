import type { OwnershipEntry } from "../ownership-types.ts";

export default {
  id: "provision-citation-resolve-tools",
  capability:
    "Reading provision citations with a profile the admission map has not admitted",
  owner: ["packages/legal-atlas/src/provision-citation-resolve-tools.ts"],
  summary:
    "Request paths and writers read provision citations through " +
    "`@stll/legal-atlas/provision-citation-resolve`, which refuses any profile " +
    "that is not one of the admitted registry's own objects. The reader over " +
    "any profile is for tests, tools and offline measurement only, so no " +
    "shipped module imports its entry.",
  enforcement: {
    kind: "import",
    specifiers: [
      "@stll/legal-atlas/provision-citation-resolve-tools",
      "packages/legal-atlas/src/provision-citation-resolve-tools.ts",
    ],
    allowed: [
      {
        path: "packages/legal-atlas/src/pl-provision-citation-profile.test.ts",
        reason:
          "Exercises the Polish profile, which the admission map has not admitted.",
      },
      {
        path: "packages/legal-atlas/src/provision-profile-round-trip.test-support.ts",
        reason:
          "The round-trip self-check every registered profile must pass reads and prints with the profile under check.",
      },
      {
        path: "packages/legal-atlas/src/provision-profile-position.test.ts",
        reason:
          "Exercises terms after their values and wrapped values with a built Hungarian-style profile.",
      },
      {
        path: "packages/legal-atlas/src/provision-checked-path.test.ts",
        reason:
          "Checks that a profile-checked path is made only by a check and refused by another profile's renderer.",
      },
      {
        path: "packages/legal-atlas/src/provision-citation-resolve.test.ts",
        reason: "Exercises the reader with built Slovak profiles.",
      },
      {
        path: "packages/legal-atlas/src/provision-citation-resolve.property.test.ts",
        reason: "Generates titles and citations against the raw Czech profile.",
      },
      {
        path: "packages/legal-atlas/src/provision-path-schema.test.ts",
        reason:
          "Round-trips paths read with built Polish and Hungarian-style profiles.",
      },
      {
        path: "packages/legal-atlas/src/provision-profile-designators.test.ts",
        reason:
          "Exercises section designators, the paragraph level and value spellings with built Polish and Hungarian-style profiles.",
      },
      {
        path: "packages/legal-atlas/src/provision-profile-order.test.ts",
        reason:
          "Exercises the reader with built Polish and Hungarian-style profiles.",
      },
    ],
  },
} as const satisfies OwnershipEntry;
