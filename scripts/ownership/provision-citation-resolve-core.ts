import type { OwnershipEntry } from "../ownership-types.ts";

export default {
  id: "provision-citation-resolve-core",
  capability:
    "The provision citation reader's implementation behind its entries",
  owner: ["packages/legal-atlas/src/provision-citation-resolve-core.ts"],
  summary:
    "The reader's implementation is read only through its two entries: the " +
    "admitted `provision-citation-resolve` and the tools-only " +
    "`provision-citation-resolve-tools`. The package's export map does not " +
    "list the core.",
  enforcement: {
    kind: "import",
    specifiers: [
      "@stll/legal-atlas/provision-citation-resolve-core",
      "packages/legal-atlas/src/provision-citation-resolve-core.ts",
    ],
    allowed: [
      {
        path: "packages/legal-atlas/src/provision-checked-path.test.ts",
        reason:
          "Asserts that no package export reaches the marker that makes a profile-checked path.",
      },
      {
        path: "packages/legal-atlas/src/provision-citation-resolve.ts",
        reason: "The admitted entry re-exports the gated readers.",
      },
      {
        path: "packages/legal-atlas/src/provision-citation-resolve-tools.ts",
        reason: "The tools entry re-exports the reader over any profile.",
      },
      {
        path: "packages/legal-atlas/src/provision-path-codec.ts",
        reason:
          "The stored form of a provision path checks it with the reader's path check; it is confined to its own two entries.",
      },
    ],
  },
} as const satisfies OwnershipEntry;
