import type { OwnershipEntry } from "../ownership-types.ts";

export default {
  id: "git-objects",
  capability: "Reading files of a commit from Git's object database",
  owner: ["packages/scripts/src/git-objects.ts"],
  summary:
    "Scripts read another commit's files in one batch that fetches or refuses the objects a partial clone lacks, and reports a path the commit does not have apart from one that cannot be read.",
  enforcement: {
    kind: "literal-pattern",
    // A whole argv element or a shell command that asks for object contents.
    // `--batch-check` reads no content and stays open.
    pattern: String.raw`^--batch(?:-command)?(?:=|$)|\bcat-file\s+(?:[^\n]*?\s)?--batch(?:-command)?(?:[=\s]|$)`,
    within: ["apps/", "packages/", "scripts/"],
    allowed: [
      {
        path: "apps/api/src/scripts/",
        reason:
          "Backfill commands take their own `--batch` size flag; they ship in the API image, which has no Git repository.",
      },
    ],
  },
} as const satisfies OwnershipEntry;
