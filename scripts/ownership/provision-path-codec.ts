import type { OwnershipEntry } from "../ownership-types.ts";

export default {
  id: "provision-path-codec",
  capability: "Storing and reading provision paths over any profile",
  owner: ["packages/legal-atlas/src/provision-path-codec.ts"],
  summary:
    "Writers store and read provision paths through " +
    "`@stll/legal-atlas/provision-path-schema`, which admits only the admitted " +
    "registry's own profiles. The codec over any profile is reached only " +
    "through that entry and the tools-only " +
    "`provision-citation-resolve-tools`. The package's export map does not " +
    "list it.",
  enforcement: {
    kind: "import",
    specifiers: [
      "@stll/legal-atlas/provision-path-codec",
      "packages/legal-atlas/src/provision-path-codec.ts",
    ],
    allowed: [
      {
        path: "packages/legal-atlas/src/provision-path-schema.ts",
        reason:
          "The admitted entry re-exports the schemas and gates the codec.",
      },
      {
        path: "packages/legal-atlas/src/provision-citation-resolve-tools.ts",
        reason: "The tools entry re-exports the codec over any profile.",
      },
    ],
  },
} as const satisfies OwnershipEntry;
