import type { OwnershipEntry } from "../ownership-types.ts";

export default {
  id: "public-site-links",
  capability: "Addresses on the public site that product code links to",
  owner: ["packages/api-contract/src/public-site.ts"],
  summary:
    "One module names every public-site page or file product code links " +
    "to, as typed keys over one origin. " +
    "`apps/landing/src/lib/public-site-links.test.ts` proves each path " +
    "against the pages the landing build emits (file routes, the data " +
    "behind dynamic routes, the docs collection and `public/`), with no " +
    "build and no network.",
  enforcement: {
    kind: "custom-rule",
    rule: "public-site-links/no-public-site-literal",
    reason:
      "A site address is a string pattern anywhere in a literal or " +
      "template, not an import the generic ownership rule can follow.",
  },
} as const satisfies OwnershipEntry;
