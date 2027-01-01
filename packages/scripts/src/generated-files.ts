export const MCP_APP_GENERATED_OUTPUTS = {
  contracts: [
    "packages/mcp-apps/src/shared/generated/schemas.json",
    "packages/mcp-apps/src/shared/generated/contracts.js",
    "packages/mcp-apps/src/shared/generated/contracts.d.ts",
    "packages/mcp-apps/src/shared/generated/input-schemas.json",
    "packages/mcp-apps/src/shared/generated/input-projections.json",
  ],
  bundles: [
    "packages/mcp-apps/src/shared/generated/messages.json",
    "packages/mcp-apps/src/shared/generated/reader-messages.json",
    "packages/mcp-apps/src/shared/generated/reader-inputs.json",
    "packages/mcp-apps/src/shared/generated/style.css",
    "packages/mcp-apps/src/generated/runtime.js.txt",
    "packages/mcp-apps/src/generated/runtime.css.txt",
    "packages/mcp-apps/src/generated/bundles.ts",
  ],
} as const;

/** What the build writes to `packages/mcp-apps/src/<app>/generated/`. */
export const MCP_APP_DIRECTORY_OUTPUTS = [
  "app.html.txt",
  "app.js.txt",
  "app.css.txt",
] as const;

/**
 * One committed connect-time weight file per default MCP tool, written by the
 * registry export. No file holds a total: the ratchet sums them in the base
 * and head trees, so changes to two different tools never share a line.
 */
export const MCP_CONNECT_WEIGHT_DIRECTORY = "apps/api/mcp-connect-weights";

export const CI_GENERATED_OUTPUTS = {
  // The input hash the shard export stamps; registry codegen checks it.
  capabilityCatalog: ["packages/cli/.cache/capability-catalog-input-hash"],
  capabilityRuntime: [
    "apps/api/src/mcp/generated/capability-dispatch.ts",
    "apps/api/src/mcp/generated/capability-catalog.ts",
    "apps/api/src/mcp/generated/capability-feature-bindings.ts",
  ],
  cliRuntime: [
    "packages/cli/src/generated/route-map.ts",
    "packages/cli/src/generated/tool-annotations.ts",
  ],
  webMessages: [
    "apps/web/src/boot/browser-gate.gen.ts",
    "apps/web/src/i18n/langs/messages.gen.ts",
    "apps/web/src/i18n/langs/loaders.gen.ts",
    "apps/web/src/i18n/langs/ar.json",
    "apps/web/src/i18n/langs/cs.json",
    "apps/web/src/i18n/langs/de.json",
    "apps/web/src/i18n/langs/en.json",
    "apps/web/src/i18n/langs/es.json",
    "apps/web/src/i18n/langs/et.json",
    "apps/web/src/i18n/langs/fr.json",
    "apps/web/src/i18n/langs/hu.json",
    "apps/web/src/i18n/langs/it.json",
    "apps/web/src/i18n/langs/lt.json",
    "apps/web/src/i18n/langs/lv.json",
    "apps/web/src/i18n/langs/pl.json",
    "apps/web/src/i18n/langs/pt-BR.json",
    "apps/web/src/i18n/langs/sk.json",
  ],
  routeTree: [
    "apps/web/src/routeTree.gen.ts",
    "apps/web/src/route-templates.gen.ts",
  ],
  apiTypes: ["apps/web/src/generated/api-routes.gen.ts"],
  apiTypecheckProjects: [
    "apps/api/.cache/typecheck-declarations/roots.json",
    "apps/api/.cache/typecheck-declarations/src.json",
    "apps/api/.cache/typecheck-declarations/tests.json",
  ],
} as const;
export const CI_GENERATED_FILES = Object.values(CI_GENERATED_OUTPUTS).flat();

/** The Tailwind class cache every lint reads; one oxlint pass fills it. */
export const TAILWIND_CLASS_CACHE = {
  directory: ".tailwind-cache",
  file: /^[0-9a-f]{32}(?:\.json|\.decl-[0-9a-f]{2}\.json)$/u,
  command: ["bun", "scripts/generate-tailwind-classes.ts", "--write"],
} as const;

/**
 * Ignored directories the generated-sources producer fills once per CI run,
 * alone on its runner, so no consumer repeats the work beside its own checks.
 * Generation decides the file names, so the manifest lists each file.
 */
export const CI_GENERATED_DIRECTORIES = [TAILWIND_CLASS_CACHE] as const;

// Postinstall may refresh only ignored outputs. Tracked generated files remain
// verification failures so installs never hide a change that belongs in Git.
export const INSTALL_OWNED_IGNORED_GENERATED_OUTPUTS = [
  {
    command: [
      "bun",
      "packages/scripts/src/api-typecheck-partition.ts",
      "--write-projects",
    ],
    outputs: CI_GENERATED_OUTPUTS.apiTypecheckProjects,
  },
] as const;

/** Regenerates the API typecheck projects and their Turbo cache inputs. */
export const API_TYPECHECK_REGENERATE_COMMAND = [
  "bun",
  "packages/scripts/src/api-typecheck-regenerate.ts",
] as const;

export const CI_GENERATION_COMMANDS = [
  ["bun", "--cwd=apps/web", "run", "typegen"],
  ["bun", "--cwd=packages/cli", "run", "codegen:runtime"],
  ["bun", "apps/api/scripts/generate-capability-runtime.ts"],
  ["bun", "scripts/prepare-mcp-apps.ts"],
  ["bun", "--cwd=apps/web", "run", "generate:route-tree"],
  [
    "bun",
    "node_modules/turbo/bin/turbo",
    "run",
    "generate:api-types",
    "--filter=@stll/web",
  ],
  [
    "bun",
    "node_modules/turbo/bin/turbo",
    "run",
    "generate:typecheck-declarations",
    "--filter=@stll/api",
  ],
] as const;

// Handler and feature discovery skip tests. Keep setup-env, helpers, specs and
// assets in the graph. These exclusions apply only to generation caches,
// never to the broader CI selection and drift checks.
export const CAPABILITY_CACHE_EXCLUSIONS = [
  "!apps/api/scripts/**/*.test.ts",
  "!apps/api/scripts/**/*.test.tsx",
  "!apps/api/src/**/*.test.ts",
  "!apps/api/src/**/*.test.tsx",
  "!packages/*/src/**/*.test.ts",
  "!packages/*/src/**/*.test.tsx",
  // The CLI runtime is derived from the same catalog and never feeds it. A
  // tree without a repository of its own has no ignore rules to skip it.
  ...CI_GENERATED_OUTPUTS.cliRuntime.map((file) => `!${file}` as const),
] as const;

/** Travel with the outputs as Turbo outputs; ignored and never inputs. */
export const MCP_APPS_RECORD =
  "packages/mcp-apps/.cache/generated-records/mcp-apps.json";
export const CAPABILITY_RUNTIME_RECORD =
  "apps/api/.cache/generated-records/capability-runtime.json";

// Everything the in-memory catalog's handler graph can read keys the cache.
export const CAPABILITY_RUNTIME_INPUTS = [
  "apps/api/scripts/**",
  "apps/api/src/**",
  "apps/api/package.json",
  "packages/*/src/**",
  "packages/*/package.json",
  "packages/api-contract/assets/**",
  "packages/pdf-engine/generated/**",
  "packages/pdf-engine/editor/generated/**",
  "packages/pdf-engine/fonts/*",
  "packages/pdf-engine/*.ts",
  "packages/catalogue/entries/**",
  "packages/skills/blueprints/**",
  "packages/skills/skills/**",
  "packages/transactional/components/**",
  "packages/transactional/emails/**",
  "packages/transactional/i18n/**",
  "packages/transactional/map/**",
  "packages/transactional/render/**",
  "bunfig.toml",
  "bun.lock",
  "package.json",
  "patches/**",
] as const;

/**
 * Every file the generated model snapshots read. The rates and capabilities
 * generators declare it as their inputs and CI plans the snapshot drift check
 * from it, so both stay one list.
 */
export const MODEL_CATALOG_INPUTS = [
  ".github/workflows/ci.yml",
  "packages/ai-catalog/package.json",
  "packages/ai-catalog/src/adapter-model-metadata.ts",
  "packages/ai-catalog/src/anthropic-thinking.ts",
  "packages/ai-catalog/src/capabilities-overrides.ts",
  "packages/ai-catalog/src/capabilities.gen.ts",
  "packages/ai-catalog/src/document-input-overrides.ts",
  "packages/ai-catalog/src/index.ts",
  "packages/ai-catalog/src/model-defaults-ledger.ts",
  "packages/ai-catalog/src/model-rate-policy.ts",
  "packages/ai-catalog/src/model-rate.ts",
  "packages/ai-catalog/src/model-rates.gen.ts",
  "packages/ai-catalog/src/reasoning-capabilities.ts",
  "packages/fetch/src/body-reader.ts",
  "packages/fetch/src/connection-failure.ts",
  "packages/fetch/src/index.ts",
  "packages/fetch/src/race-abort.ts",
  "packages/scripts/src/model-catalog-capabilities-gen.ts",
  "packages/scripts/src/model-catalog-capabilities.ts",
  "packages/scripts/src/model-catalog-rates-gen.ts",
  "packages/scripts/src/model-catalog-snapshot.ts",
  "packages/scripts/src/offline-check-startup.ts",
] as const;
