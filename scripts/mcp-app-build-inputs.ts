// The files the MCP app build can read, and the check that it read no others.
import { panic } from "better-result";
import path from "node:path";

import { repoRelativePath } from "@stll/portable-path";

import { CAPABILITY_CACHE_EXCLUSIONS } from "../packages/scripts/src/generated-files";
import { GENERATORS } from "./generated-files";

const OWNER_IDS = ["mcp-app-contracts", "mcp-app-bundles"];
export const MCP_APP_OWNERS = OWNER_IDS.map(
  (id) =>
    GENERATORS.find((owner) => owner.id === id) ??
    panic(`Missing MCP app generator: ${id}`),
);

/** Scripts whose own import graphs are part of the build. */
export const BUILD_SCRIPTS = [
  "scripts/prepare-mcp-apps.ts",
  "apps/api/scripts/generate-mcp-app-contracts.ts",
  "packages/mcp-apps/scripts/build-mcp-apps.ts",
];

// Reached by the bundles but not named by the generator declarations.
const REACHED_PACKAGES = ["collation", "errors", "sha256"];

/**
 * A declared file stands for everything that could take its place in module
 * resolution: its whole package, or inside an application the same name with
 * another extension (`x.tsx` wins over `x.ts`, and either over `x/index.ts`).
 */
const widen = (input: string) => {
  const [group, name] = input.split("/");
  if (group === "packages" && name !== undefined && !name.includes("*")) {
    return `packages/${name}/**`;
  }
  return input.startsWith("apps/") ? input.replace(/\.tsx?$/u, ".*") : input;
};

const included = [
  ...new Set([
    ...MCP_APP_OWNERS.flatMap(({ inputs, checkInputs = [] }) => [
      ...inputs,
      ...checkInputs,
    ]).map(widen),
    ...REACHED_PACKAGES.map((name) => `packages/${name}/**`),
    ...BUILD_SCRIPTS,
    "scripts/mcp-app-build-inputs.ts",
    "apps/api/tsconfig*.json",
    "packages/*/package.json",
    "packages/typescript-config/**",
    "package.json",
    "tsconfig*.json",
    "bun.lock",
    "bunfig.toml",
    "patches/**",
  ]),
].toSorted();

export const MCP_APP_BUILD_INPUTS = [
  ...included,
  ...CAPABILITY_CACHE_EXCLUSIONS,
  // Other generators rewrite their derived outputs concurrently (the API
  // capability runtime under apps/api/src/mcp/generated among them); they
  // are not this preparation's sources.
  ...GENERATORS.filter(
    (generator) =>
      generator.outputKind === "derived" && !MCP_APP_OWNERS.includes(generator),
  ).flatMap(({ outputs }) => outputs.map((output) => `!${output}`)),
  // Concurrent package builds write these; the Turbo task excludes them too.
  "!packages/**/dist/**",
  "!packages/**/*.tsbuildinfo",
  // Concurrent Cargo tests of the Rust packages write their build here.
  "!packages/**/target/**",
  "!packages/**/.env*",
  // Release notes feed no module.
  "!packages/*/CHANGELOG.md",
  "!apps/api/src/**/.env*",
];

const inputGlobs = MCP_APP_BUILD_INPUTS.filter(
  (pattern) => !pattern.startsWith("!"),
).map((pattern) => new Bun.Glob(pattern));
const excludedGlobs = MCP_APP_BUILD_INPUTS.filter((pattern) =>
  pattern.startsWith("!"),
).map((pattern) => new Bun.Glob(pattern.slice(1)));
const outputGlobs = MCP_APP_OWNERS.flatMap(({ outputs }) => outputs).map(
  (pattern) => new Bun.Glob(pattern),
);

export const isMcpAppBuildInput = (file: string) =>
  inputGlobs.some((glob) => glob.match(file)) &&
  !excludedGlobs.some((glob) => glob.match(file));

/** Repository files the build read that no input pattern covers. */
export const uncoveredMcpAppReads = (files: readonly string[]) =>
  files.filter(
    (file) =>
      !file.includes("node_modules/") &&
      !outputGlobs.some((glob) => glob.match(file)) &&
      !isMcpAppBuildInput(file),
  );

/** The repository modules the build scripts themselves import. */
export const buildScriptModules = async (root: string) => {
  const built = await Bun.build({
    entrypoints: BUILD_SCRIPTS.map((file) => path.join(root, file)),
    target: "bun",
    metafile: true,
    throw: false,
  });
  if (!built.success || built.metafile === undefined) {
    return panic("The MCP app build scripts did not resolve", built.logs);
  }
  return Object.keys(built.metafile.inputs).map((file) =>
    repoRelativePath(root, path.resolve(file)),
  );
};
