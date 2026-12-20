/**
 * Run from the repository root with the usual offline test environment.
 * `bun --no-env-file --preload ./apps/api/src/tests/setup-env.ts apps/api/scripts/generate-case-law-projection-title-golden.ts --write`
 * Omit `--write` to verify the committed bytes against the pinned source.
 */
import { panic } from "better-result";
import { realpathSync } from "node:fs";
import nodePath from "node:path";
import { fileURLToPath } from "node:url";

import { repoRelativePath } from "@stll/portable-path";
import { regExpEscape } from "@stll/text-normalize";

import { writeOrCheckArtifacts } from "../../../scripts/generated-artifacts";

const BASELINE_COMMIT = "7f914e4f0815119573367c63a0f1e028fdc889df";
const ROOT = realpathSync(fileURLToPath(new URL("../../../", import.meta.url)));
const PROJECTION_ROOT = "apps/api/src/lib/legal-search/";
const FIXTURES = `${PROJECTION_ROOT}corpus-index-projection-title.fixtures.ts`;
const PINNED_MODULES = [
  `${PROJECTION_ROOT}corpus-index-projection-descriptor.ts`,
  `${PROJECTION_ROOT}corpus-index-projection-desired-state.ts`,
  `${PROJECTION_ROOT}corpus-index-manifest.ts`,
];
const MODULE_LOADERS = ["ts", "tsx", "js", "json"] as const;
const loaderFor = (file: string) =>
  MODULE_LOADERS.find((type) => file.endsWith(`.${type}`));

const git = (...arguments_: string[]): string => {
  const result = Bun.spawnSync(["git", ...arguments_], {
    cwd: ROOT,
    env: { ...process.env, GIT_NO_LAZY_FETCH: "1" },
  });
  if (result.exitCode !== 0) {
    return panic(
      `Could not read pinned title baseline ${BASELINE_COMMIT}: ${result.stderr.toString()}`,
    );
  }
  return result.stdout.toString();
};

const changedModules = git(
  "diff",
  "--no-renames",
  "--name-only",
  "-z",
  BASELINE_COMMIT,
)
  .split("\0")
  .filter((file) => file !== FIXTURES && loaderFor(file) !== undefined);
const overlay = new Set([...PINNED_MODULES, ...changedModules]);
const loadedFromBaseline = new Set<string>();

// Bun resolves imports in the installed checkout. Supply Git bytes for any
// tracked runtime source whose content in that graph differs from main.
Bun.plugin({
  name: "case-law-title-baseline",
  setup(builder) {
    // Moved modules have no path left for Bun to resolve before onLoad
    // supplies their original bytes.
    builder.onResolve(
      { filter: /^(?:@\/api|\.{1,2})\//u },
      ({ path, importer }) => {
        const file = path.startsWith("@/api/")
          ? nodePath.join(ROOT, "apps/api/src", path.slice("@/api/".length))
          : nodePath.resolve(nodePath.dirname(importer), path);
        const source = `${file}.ts`;
        return overlay.has(repoRelativePath(ROOT, source))
          ? { path: source }
          : undefined;
      },
    );
    builder.onLoad(
      {
        filter: new RegExp(
          `^${regExpEscape(ROOT)}/(?:${[...overlay].map((file) => regExpEscape(file)).join("|")})$`,
          "u",
        ),
      },
      ({ path }) => {
        const file = repoRelativePath(ROOT, path);
        const loader = loaderFor(file);
        if (!overlay.has(file) || loader === undefined) {
          return panic(`Unexpected module path in title baseline: ${file}`);
        }
        loadedFromBaseline.add(file);
        return { contents: git("show", `${BASELINE_COMMIT}:${file}`), loader };
      },
    );
  },
});

const { caseLawProjectionTitle, deriveCorpusIndexProjectionDescriptor } =
  await import("../src/lib/legal-search/corpus-index-projection-descriptor");
const { caseLawProjectionInputFromCanonical } =
  await import("../src/lib/legal-search/corpus-index-projection-desired-state");
const { requireCorpusIndexManifest } =
  await import("../src/lib/legal-search/corpus-index-manifest");
const { TITLE_PROJECTION_FIXTURES, TITLE_PROJECTION_MANIFESTS } =
  await import("../src/lib/legal-search/corpus-index-projection-title.fixtures");

for (const file of PINNED_MODULES) {
  if (!loadedFromBaseline.has(file)) {
    panic(`Title baseline never loaded ${file} at ${BASELINE_COMMIT}`);
  }
}

const cases = TITLE_PROJECTION_FIXTURES.map(({ name, canonical }) => {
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

const path = fileURLToPath(
  new URL(
    "../src/lib/legal-search/corpus-index-projection-title.golden.json",
    import.meta.url,
  ),
);
process.exitCode = await writeOrCheckArtifacts(
  [
    {
      path,
      contents: `${JSON.stringify({ sourceCommit: BASELINE_COMMIT, cases }, null, 2)}\n`,
    },
  ],
  {
    matched: `main at ${BASELINE_COMMIT}`,
    write: Bun.argv.includes("--write"),
  },
);
