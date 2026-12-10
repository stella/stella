import type { OwnershipEntry } from "../ownership-types.ts";

export default {
  id: "case-law-decision-removal-sql",
  capability: "Removing a case-law decision row in SQL text",
  owner: ["apps/api/src/handlers/case-law/decision-removal.ts"],
  summary:
    "The SQL spelling of `case-law-decision-removal`: a statement that deletes from or truncates `case_law_decisions` goes through the owner as well.",
  enforcement: {
    kind: "literal-pattern",
    // The rule compiles the pattern without flags, so the keywords spell both cases.
    // A TRUNCATE may list other tables first; an unquoted name folds to lower case;
    // a qualified name may space its dot.
    pattern: String.raw`(?:[Dd][Ee][Ll][Ee][Tt][Ee]\s+[Ff][Rr][Oo][Mm]|[Tt][Rr][Uu][Nn][Cc][Aa][Tt][Ee](?:\s+[Tt][Aa][Bb][Ll][Ee])?(?:\s+[Oo][Nn][Ll][Yy])?(?:\s+[\w"]+(?:\s*\.\s*[\w"]+)?\s*,)*)(?:\s+[Oo][Nn][Ll][Yy])?\s*(?:"?[Pp][Uu][Bb][Ll][Ii][Cc]"?\s*\.\s*)?(?:"case_law_decisions"|[Cc][Aa][Ss][Ee]_[Ll][Aa][Ww]_[Dd][Ee][Cc][Ii][Ss][Ii][Oo][Nn][Ss])(?![A-Za-z0-9_"])`,
    allowed: [
      {
        path: "scripts/ownership/case-law-decision-removal-sql.ts",
        reason: "Declares the pattern.",
      },
    ],
  },
} as const satisfies OwnershipEntry;
