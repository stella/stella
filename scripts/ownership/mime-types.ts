import type { OwnershipEntry } from "../ownership-types.ts";

export default {
  id: "mime-types",
  capability: "Named MIME type values and the email media type helpers",
  owner: ["packages/api-contract/src/mime-types.ts"],
  summary:
    "Every app and package imports a MIME type as its `*_MIME_TYPE` constant " +
    "from `@stll/api-contract/mime-types` instead of spelling the literal or " +
    "keeping a local copy, so one value has one name. The module also owns " +
    "the email media types (EML, MSG, TNEF) and how a file's name resolves " +
    "to one. Helpers that decide what a type means for a feature (which " +
    "types convert, extract or edit on the desktop) stay with that feature " +
    "and import the constants.",
  enforcement: { kind: "none" },
} as const satisfies OwnershipEntry;
