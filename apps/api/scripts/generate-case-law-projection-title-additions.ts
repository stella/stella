import { panic } from "better-result";
import { fileURLToPath } from "node:url";

import { writeOrCheckArtifacts } from "../../../scripts/generated-artifacts";
import { requireCorpusIndexManifest } from "../src/lib/legal-search/corpus-index-manifest";
import {
  caseLawProjectionTitle,
  deriveCorpusIndexProjectionDescriptor,
} from "../src/lib/legal-search/corpus-index-projection-descriptor";
import { caseLawProjectionInputFromCanonical } from "../src/lib/legal-search/corpus-index-projection-desired-state";
import {
  TITLE_PROJECTION_FIXTURES,
  TITLE_PROJECTION_MANIFESTS,
} from "../src/lib/legal-search/corpus-index-projection-title.fixtures";
import pinned from "../src/lib/legal-search/corpus-index-projection-title.golden.json";

const pinnedNames = new Set(pinned.cases.map(({ name }) => name));
const cases = TITLE_PROJECTION_FIXTURES.filter(
  ({ name }) => !pinnedNames.has(name),
).map(({ name, canonical }) => {
  const input = {
    ...caseLawProjectionInputFromCanonical(canonical),
    redistributionEligible: true,
  };
  const fingerprints = Object.fromEntries(
    TITLE_PROJECTION_MANIFESTS.map((generation) => {
      const descriptor = deriveCorpusIndexProjectionDescriptor(
        requireCorpusIndexManifest("case_law", generation),
        input,
      );
      if (descriptor.action !== "upsert") {
        return panic(`Expected an upsert for ${name} in ${generation}`);
      }
      return [generation, descriptor.fingerprint];
    }),
  );
  return { name, title: caseLawProjectionTitle(input), fingerprints };
});

const additions = {
  source:
    "Current tree for jurisdictions added since the pinned title baseline",
  command:
    "bun --no-env-file --preload ./apps/api/src/tests/setup-env.ts apps/api/scripts/generate-case-law-projection-title-additions.ts --write",
  cases,
};
process.exitCode = await writeOrCheckArtifacts(
  [
    {
      path: fileURLToPath(
        new URL(
          "../src/lib/legal-search/corpus-index-projection-title.additions.json",
          import.meta.url,
        ),
      ),
      contents: `${JSON.stringify(additions, null, 2)}\n`,
    },
  ],
  { matched: "current title additions", write: Bun.argv.includes("--write") },
);
