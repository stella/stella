// Paths oxlint skips: the library defaults plus this repository's
// generated and vendored files. Shared with scripts/source-globs.ts, so the
// suppression budgets scan exactly what the linter checks.
import path from "node:path";

import { libraryIgnorePatterns } from "@stll/oxlint-config";

import { submodulePaths } from "./submodule-paths.ts";

// Gitlinks have the same lint boundary whether their checkout exists or not.
const gitlinks = submodulePaths(path.resolve(import.meta.dirname, ".."));

export const OXLINT_IGNORE_PATTERNS = [
  ...libraryIgnorePatterns,
  "**/routeTree.gen.ts",
  "apps/web/src/route-templates.gen.ts",
  // Printed API types, bound to the API by the generator's identity check.
  "apps/web/src/generated/api-routes.gen.ts",
  // Bundled API-owned schemas: validate their source and regenerate this artifact.
  "packages/mcp-apps/src/shared/generated/contracts.js",
  // The outcome page rendered from `@stll/ui/outcome-screen`; the
  // generated-files check rebuilds it from the component and the theme.
  "packages/cli/src/auth/outcome-page.gen.ts",
  "**/*.config.js",
  "**/*.config.cjs",
  // Module-augmentation files must use `interface` for declaration
  // merging; oxlint's --fix would rewrite it to `type` and break it.
  "types/**/*.d.ts",
  // Static browser assets (e.g. the CSP-strict dark-mode bootstrap) are
  // untyped JS; type-aware rules flag their DOM globals as `error`.
  "apps/web/public/**",
  // Declaration files carry no runtime code; skip product-code rules.
  "**/*.d.ts",
  // wasm-bindgen glue is committed verbatim and checked by rebuilding it;
  // product-code rewrites would be replaced by the next generation.
  "packages/scan-engine/generated/scan_engine.js",
  "packages/heic-decoder/generated/heic_decoder.js",
  "packages/pst-reader/generated/pst_reader.js",
  "packages/pdf-engine/editor/generated/content.js",
  "packages/pdf-engine/editor/generated/editor.js",
  "packages/pdf-engine/generated/darkline.js",
  "packages/recording-wasm/generated/recording.js",
  // Snowball stemmers: generated output plus the upstream JS runtime,
  // transcribed verbatim. Product-code rules would rewrite the algorithm
  // (prefer-code-point changes UTF-16 semantics; no-bitwise has no
  // equivalent for the grouping bitsets) and every --fix would be undone
  // by the next regeneration. Bound instead by the conformance fixtures
  // in snowball/__fixtures__ and by
  // scripts/generate-snowball-stemmers.ts.
  "packages/legal-morphology/src/snowball/*.gen.ts",
  "packages/legal-morphology/src/snowball/base-stemmer.ts",
  ...gitlinks.map((directory) => `${directory}/**`),
  // Template-pack manifests: generated verbatim from the content
  // repository, down to author names and descriptions. Prose rules would
  // rewrite quoted upstream text, and every --fix would be undone by the
  // next regeneration. Bound instead by scripts/generate-manifest.ts
  // --check and the per-template content hashes.
  "packages/template-packs/src/**/packs.gen.ts",
];
