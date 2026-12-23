import type { OwnershipEntry } from "../ownership-types.ts";

export default {
  id: "library-markdown-format",
  capability: "The format of a library book in Markdown",
  owner: [
    "packages/api-contract/src/library-markdown.ts",
    "packages/api-contract/src/library-conversion-prompt.ts",
  ],
  summary:
    "Fields, limits, law addresses and link reasons of a Markdown book, each " +
    "with its text for an author. The reader, the upload check and the link " +
    "report enforce these values; `docs/library-markdown-books.md` and the " +
    "prompt a person gives their own agent print them, and " +
    "`library-conversion-prompt.test.ts` compares both with the reader.",
  enforcement: { kind: "none" },
} as const satisfies OwnershipEntry;
