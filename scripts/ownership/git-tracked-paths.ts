import type { OwnershipEntry } from "../ownership-types.ts";

const id = "git-tracked-paths";

export default {
  id,
  capability: "Listing Git index and working tree paths",
  owner: ["packages/scripts/src/git-tracked-paths.ts"],
  summary:
    "Workspace inventories share NUL-delimited Git reads and reject unresolved index stages before consuming tracked paths.",
  enforcement: {
    kind: "literal-pattern",
    // A whole argv element, a shell command (also through a path such as
    // /usr/bin/git), or the template text after an interpolated `-C ${root}`.
    pattern: String.raw`^ls-files$|(?:^|[\s;&|(/])git\s+(?:[^\n]*?\s)?ls-files\b|^\s+ls-files\b`,
    within: ["apps/", "packages/", "scripts/"],
    rollout: id,
    allowed: [],
  },
} as const satisfies OwnershipEntry;
