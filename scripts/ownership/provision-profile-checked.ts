import type { OwnershipEntry } from "../ownership-types.ts";

export default {
  id: "provision-profile-checked",
  capability: "Making a value a provision profile's check passed",
  owner: ["packages/legal-atlas/src/provision-profile-checked.ts"],
  summary:
    "A profile-checked path is made only by the profile's check: the " +
    "reader's core and the path codec import the module that makes one, " +
    "and the package's entries export its type alone. Renderers read the " +
    "checked value through it and refuse a path another profile checked.",
  enforcement: {
    kind: "import",
    specifiers: [
      "@stll/legal-atlas/provision-profile-checked",
      "packages/legal-atlas/src/provision-profile-checked.ts",
    ],
    allowed: [
      {
        path: "packages/legal-atlas/src/provision-citation-resolve-core.ts",
        reason:
          "The reader's check makes checked paths and its renderers read them.",
      },
      {
        path: "packages/legal-atlas/src/provision-path-codec.ts",
        reason:
          "The profile's check of a stored selection makes a checked selection.",
      },
      {
        path: "packages/legal-atlas/src/provision-checked-path.test.ts",
        reason:
          "Asserts that no package export reaches the function that makes a checked path.",
      },
    ],
  },
} as const satisfies OwnershipEntry;
