import { expect, test } from "bun:test";
import {
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { buildImportGraph } from "./api-test-impact";
import {
  AUTOFIX_PROTECTED_PATHS,
  isAutofixProtectedPath,
} from "./autofix-protected-paths";
import {
  allowedOutputs,
  GENERATORS,
  generatorsForFiles,
  matchesGeneratedGlob,
} from "./generated-files";
import { PR_GENERATORS } from "./pr-regeneration";

// Generators that autofix may run because their output is a pure function of
// committed source: no network, secrets, clock, randomness, or untracked
// machine state. Each entry names what was checked.
const PURE_AUTOFIX = {
  // Converts the static manifest schema and shared version policy; no DB imports.
  "data-export-schema": "apps/api/scripts/generate-data-export-schema.ts",
  // Emits export lines from committed entry filenames, and the id, lifecycle and
  // index definitions the entries evaluate to; importing them opens no database.
  "online-migration-entries": "scripts/generate-online-migration-entries.ts",
  // Compares committed entries with the release tag the committed manifest
  // names; a release tag never moves, and a tagless checkout fetches just it.
  // Only removes exemptions; never adds or rewrites one.
  "online-migration-lifecycle-exemptions":
    "scripts/check-online-migration-lifecycle.ts",
  "db-registry-entries": "scripts/db-registry-entries.ts",
  // Reads canonical source-entry JSON; Git staging never changes the literal maps.
  "parser-registry": "scripts/generate-parser-registry.ts",
  "withdrawn-decision-labels":
    "apps/web/scripts/sync-withdrawn-decision-labels.ts",
  // Runs local Oxlint against committed web and Tailwind sources; cache keys and
  // contents use content hashes and never consult the network, clock, or env.
  // Toolchain pins are read from committed manifests; temporary git state
  // merely exposes those files to the pinned cloud-setup renderer.
  "cloud-setup": "scripts/generate-cloud-setup.ts",
  // Parses the install tooling import closure and replaces one Docker block.
  "api-image-install-tooling": "scripts/docker-source-closure.ts",
  // Serializes package.json's packageManager pin.
  "bun-toolchain": "scripts/generate-bun-toolchain.ts",
  // Serializes the committed key, channel and queue registries; no I/O but
  // the one output file.
  "valkey-acl-manifest": "scripts/valkey-acl-manifest.ts",
  // Parses the committed CI workflow and formats a deterministic JSON map.
  "main-heavy-infrastructure-steps":
    "scripts/generate-main-heavy-infrastructure-steps.ts",
  // Parses schema source without opening a database connection.
  "status-tables": "apps/api/scripts/generate-status-tables.ts",
  "account-export-tables": "apps/api/scripts/generate-account-export-tables.ts",
  // Reads declaration syntax and committed migration inventory; writes only its owner block.
  "online-unique-index-names":
    "apps/api/scripts/generate-online-unique-index-names.ts",
  "schema-index": "apps/api/scripts/generate-schema-index.ts",
  // Walks the MCP apps' committed imports through workspace sources and
  // rewrites only the stylesheet's sources block.
  "mcp-app-style-sources": "packages/mcp-apps/scripts/style-sources.ts",
  // Renders the versioned transition spec into its existing migration;
  // directory discovery chooses exactly one committed version-one migration.
  "transition-triggers": "apps/api/scripts/generate-transition-triggers.ts",
  // Static source analysis and pinned formatters render the coverage table and
  // CLI contracts; setup-env supplies static validation defaults, never live data.
  "capability-coverage": "apps/api/scripts/export-capability-catalog.ts",
  "cli-registry": "codegen:registry",
  // Static imports of the registry commands, less their declared inputs.
  "cli-registry-check-inputs": "scripts/generate-cli-registry-check-inputs.ts",
  // Projects the committed registry snapshot and the derived route map.
  "cli-tool-reference": "packages/cli/scripts/generate-tool-reference.ts",
  // Compiler input discovery and pinned bundlers consume repository sources.
  "api-typecheck-projects": "packages/scripts/src/api-typecheck-regenerate.ts",
  "visual-sandbox-bundle": "build:visual-sandbox",
  // Fixed image construction uses integer pixels, not external image tools.
  "scan-engine-fixtures": "generate:fixtures",
  // Source-owned module metadata and CSS tokens render Markdown blocks.
  "module-ownership": "scripts/ownership.ts",
  "design-tokens": "scripts/design-tokens-doc.ts",
  // Resolves the committed web theme against the lockfile-pinned Tailwind
  // palette with lightningcss; no network, clock or environment.
  "mobile-ui-theme": "scripts/generate-mobile-ui-theme.ts",
  // The same resolution for the extension popup's token sheet.
  "extension-popup-theme": "scripts/generate-extension-popup-theme.ts",
  // Rewrites the web's icon module and wordmark for lucide's native build,
  // and copies lucide-static's outlines, pinned by the lockfile, into the
  // app's asset catalog folder; reads only committed and installed files.
  "mobile-icons": "scripts/generate-mobile-icons.ts",
  // Reads the installed @stll/folio-fonts catalogue, pinned by the lockfile.
  "mobile-folio-fonts": "scripts/generate-mobile-folio-fonts.ts",
  // Renders a committed component with the lockfile-pinned React and compiles
  // its utilities with the pinned Tailwind; reads only committed files.
  "outcome-page": "packages/ui/scripts/generate-outcome-page.ts",
  // The committed release policy renders package names inside fixed markers.
  "published-package-list": "scripts/check-published-package-lists.ts",
  // Reads glossary data, normalizes Unicode and formats fixed Markdown tables.
  "i18n-glossary": "packages/scripts/src/glossary-gen.ts",
  // Validates the committed holiday snapshot against its recorded SHA-256 and
  // renders a typed table; the Python exporter is a separate manual refresh.
  holidays: "scripts/generate-holidays.ts",
  // Computes from the pinned base map and CLDR packages; no network, clock or
  // locale enters the table.
  "nearby-countries": "scripts/generate-nearby-countries.ts",
  // Keys the committed statute-title projections and lists the shared ones;
  // `--refresh-inputs` re-projects a corpus export and is run by hand.
  "shared-subject-titles": "scripts/generate-shared-subject-titles.ts",
  // Reads sorted in-tree manifests, icons and skill files; GitHub entries
  // remain references and never trigger network access.
  catalogue: "generate",
  // Hashes pinned content-submodule and fixture DOCX bytes, reading their
  // committed manifests, public-pack policy and README files only.
  "template-packs": "generate",
  // Validates sorted in-tree skill packages and emits literal imports.
  "skill-manifests": "generate",
  // Pinned shared shell renders the manifest, local fragments and skills;
  // temporary paths never enter output and no network commands are invoked.
  "ai-instructions": "sync-ai",
  // Reads `<dir>/en.json` alone and prints its key tree in source order.
  "i18n-messages-landing": "packages/scripts/src/i18n-typegen.ts",
  "i18n-messages-transactional": "packages/scripts/src/i18n-typegen.ts",
  // `generate` renders the env catalog and schema defaults plus the web
  // Dockerfile; only `doctor` reads the process environment or env files.
  "env-examples": "env:generate",
  // Renders the env catalog and the self-host contract, formatted by
  // bun fmt; `check` alone reads workflows and runs the manifest script.
  selfhost: "selfhost:generate",
  // Parsers and AST repairs are pure (no clock, network or database on the
  // re-parse path); it fails rather than re-stamping an analysis.
  "case-law-fixture-reparse": "apps/api/scripts/reparse-case-law-fixtures.ts",
} as const;

// A committed generator must have an explicit purity decision. Native builds
// need toolchains outside the Bun install, and recorders need live services.
const EXCLUDED_AUTOFIX = {
  "request-replay-routes":
    "Mounted handler discovery runs API module initialization under its test preload",
  "granted-read-routes":
    "Mounted route discovery runs API module initialization under its test preload",
  "playwright-devices":
    "Device descriptors are refreshed explicitly from the installed SDK",
  "ci-job-classification-decisions":
    "Protected workflow metadata is pruned outside pull-request autofix",
  "merge-group-parser":
    "Workflow script blocks are refreshed outside pull-request autofix",
  "failure-tags": "Generated census is excluded by the current owner policy",
  "migration-lock-baseline": "Migration lock decisions require human review",
  "model-catalog-inputs": "Fetches upstream model catalogs",
  "model-rates": "Model catalogs are explicitly excluded from automatic repair",
  "model-capabilities":
    "Model catalogs are explicitly excluded from automatic repair",
  "model-benchmarks": "Fetches upstream benchmark data",
  "catalogue-pinned-facts": "Fetches upstream content facts",
  "harness-releases": "Fetches upstream release metadata",
  "us-courts": "Upstream court data refresh is excluded",
  "us-reporters": "Fetches pinned upstream reporter data",
  snowball: "Fetches/builds upstream Snowball sources",
  "infosoud-codes": "Fetches live code tables",
  "mojibake-exemplars": "Extracts upstream exemplars",
  "mcp-surface": "Human-reviewed protected baseline",
  "desktop-activity-data-map":
    "Cargo test requires native platform dependencies and toolchain state",
  "desktop-rpc":
    "Cargo test requires native platform dependencies and toolchain state",
  "pdf-editor-wasm":
    "Downloads pinned Darkline sources and requires Rust and wasm-bindgen",
  "pdf-engine-wasm":
    "Downloads pinned Darkline sources and requires Rust and wasm-bindgen",
  "scan-engine-wasm":
    "Requires canonical Linux Rust host and external WASM toolchain",
  "heic-decoder-wasm":
    "Requires canonical Linux Rust host and external WASM toolchain",
  "pst-reader-wasm":
    "Requires canonical Linux Rust host and external WASM toolchain",
  "recording-wasm":
    "Requires canonical Linux Rust host and external WASM toolchain",
  // Recording rewrites happen only on request, through the pull request
  // regeneration dispatch (scripts/pr-regeneration.ts).
  "chat-transcripts":
    "Rewrites the committed chat recordings, which only a request may do",
  "case-law-publication-migration":
    "Migration SQL requires review rather than automatic rewriting",
  "package-api-reports":
    "API changes require explicit review and release intent",
  "ui-api-snapshot":
    "Public UI exports and closed prop unions require explicit review and DESIGN.md intent",
  "web-browser-floor":
    "The browser floor moves only through an explicit reviewed change",
  "web-browser-api-probes":
    "Derived from a production web build and checked by the supported browser API check",
} as const;

test("every committed generator has an explicit autofix purity decision", () => {
  const committed = GENERATORS.filter(
    ({ outputKind }) => outputKind === "committed",
  );
  expect(
    Object.keys({ ...PURE_AUTOFIX, ...EXCLUDED_AUTOFIX }).toSorted(),
  ).toEqual(committed.map(({ id }) => id).toSorted());
  for (const id of Object.keys(EXCLUDED_AUTOFIX)) {
    expect(generator(id).autofix, id).toBe(false);
  }
});

test("a requestable generator stays out of automatic autofix", () => {
  const requestable = GENERATORS.filter(({ id }) =>
    Object.hasOwn(PR_GENERATORS, id),
  );
  expect(requestable.map(({ id }) => id)).toEqual(["chat-transcripts"]);
  for (const { id, autofix } of requestable) {
    expect(autofix, id).toBe(false);
    expect(Object.keys(EXCLUDED_AUTOFIX), id).toContain(id);
  }
});

const generator = (id: string) => {
  const found = GENERATORS.find((candidate) => candidate.id === id);
  if (!found) {
    throw new TypeError(`Unknown generator ${id}`);
  }
  return found;
};

test("pure generators are autofix-eligible and write only their own outputs", () => {
  for (const [id, script] of Object.entries(PURE_AUTOFIX)) {
    const entry = generator(id);
    expect(entry.autofix, id).toBe(true);
    expect(entry.outputKind, id).toBe("committed");
    expect(entry.write, id).toContain(script);
    // A refresh or network flag would make the output depend on the outside.
    expect(
      entry.write.some((part) => /refresh|fetch|network|update/u.test(part)),
      id,
    ).toBe(false);
  }
});

test("env and self-host generation never reads the process environment", () => {
  for (const [script, file] of [
    ["env:generate", "scripts/env-tool.ts generate"],
    ["selfhost:generate", "scripts/selfhost-tool.ts generate"],
  ] as const) {
    const scripts: unknown = JSON.parse(
      readFileSync("package.json", "utf-8"),
    ).scripts;
    expect(
      typeof scripts === "object" && scripts !== null
        ? Reflect.get(scripts, script)
        : undefined,
    ).toBe(`bun --no-env-file ${file}`);
  }
  // oxlint-disable-next-line no-source-text-assertion/no-source-text-assertion -- the generator runs only as a command over the whole checkout, and the text shows every variable it could read
  const envTool = readFileSync("scripts/env-tool.ts", "utf-8");
  const generate = envTool.slice(
    envTool.indexOf("const generatedEnvironmentArtifacts = () => ["),
    envTool.indexOf("const generateEnvironmentArtifacts = () => {"),
  );
  expect(generate.length).toBeGreaterThan(0);
  expect(generate).not.toContain("process.env");
  // Every file the generator reads selects it when a pull request changes it.
  for (const [id, file] of [
    ["env-examples", "apps/web/Dockerfile"],
    ["env-examples", "apps/api/src/lib/rate-limit/budget-config-schema.ts"],
    ["selfhost", "apps/api/src/db/role-names.ts"],
    ["selfhost", "scripts/env-catalog.ts"],
  ] as const) {
    expect(
      generatorsForFiles([file]).map((entry) => entry.id),
      file,
    ).toContain(id);
  }
});

test("every module the case-law re-parse imports selects it", () => {
  // Inputs decide when autofix reruns a generator; a module that shapes the
  // output but is missing here would leave stale fixtures behind.
  const entry = "apps/api/scripts/reparse-case-law-fixtures.ts";
  const root = realpathSync(path.join(import.meta.dirname, ".."));
  const graph = buildImportGraph(root, [entry]);
  const closure = graph.closure(entry);
  // An unresolved or computed import would hide part of the graph.
  expect([...graph.failed].filter((file) => closure.has(file))).toEqual([]);
  expect(
    [...graph.computedImports].filter((file) => closure.has(file)),
  ).toEqual([]);
  // The segmenter shapes every re-parsed section; the payload reads it
  // directly, not through the ingestion re-export.
  expect(closure).toContain(
    "packages/case-law-parsers/src/segment-decision.ts",
  );
  const { inputs } = generator("case-law-fixture-reparse");
  expect(
    [...closure].filter(
      (file) => !inputs.some((input) => matchesGeneratedGlob(input, file)),
    ),
  ).toEqual([]);
});

test("export schema inputs select the canonical producer without database initialization", () => {
  const entry = "apps/api/src/handlers/data-exports/manifest-schema.ts";
  const root = realpathSync(path.join(import.meta.dirname, ".."));
  const closure = buildImportGraph(root, [entry]).closure(entry);
  expect(closure).toContain("apps/api/src/lib/data-export/version-scope.ts");
  expect(
    [...closure].filter((file) => file.startsWith("apps/api/src/db/")),
  ).toEqual([]);
  for (const file of [
    "apps/api/scripts/generate-data-export-schema.ts",
    "scripts/generated-artifacts.ts",
    "packages/scripts/src/generated-artifact-format.ts",
    "bunfig.toml",
    "apps/api/src/handlers/data-exports/manifest-json-schema.ts",
    "apps/api/src/handlers/data-exports/manifest-schema.ts",
    "apps/api/src/lib/data-export/version-scope.ts",
    "packages/api-contract/src/api-date.ts",
    "apps/api/src/lib/json-schema/valibot-to-json-schema.ts",
    "packages/api-contract/src/json-schema-regex.ts",
    "packages/legal-ast/src/analysis.ts",
  ]) {
    expect(
      generatorsForFiles([file]).map(({ id }) => id),
      file,
    ).toContain("data-export-schema");
  }
});

test("translation content never becomes an autofix output", () => {
  // `i18n:sync` copies English into other locales; that is translation
  // content, so no generator may write a locale catalogue.
  const catalogues = [
    "apps/web/src/i18n/namespaces/cs/core.json",
    "apps/web/src/i18n/namespaces/en/core.json",
    "apps/landing/src/i18n/messages/de.json",
    "packages/transactional/i18n/langs/sk.json",
  ];
  for (const entry of GENERATORS) {
    expect(entry.write.join(" "), entry.id).not.toMatch(/i18n:sync|--sync/u);
    for (const catalogue of catalogues) {
      expect(
        entry.outputs.some((output) => matchesGeneratedGlob(output, catalogue)),
        `${entry.id} writes ${catalogue}`,
      ).toBe(false);
    }
  }
  const selected = generatorsForFiles([
    "apps/landing/src/i18n/messages/cs.json",
  ]);
  expect(selected.map(({ id }) => id)).toContain("i18n-messages-landing");
  const allowed = allowedOutputs(selected);
  expect(allowed).toContain("apps/landing/src/i18n/messages/messages.gen.ts");
  for (const catalogue of catalogues) {
    expect(
      allowed.some((output) => matchesGeneratedGlob(output, catalogue)),
      catalogue,
    ).toBe(false);
  }
});

test("message changes select their own catalogues", () => {
  expect(
    generatorsForFiles(["apps/landing/src/i18n/messages/en.json"]).map(
      ({ id }) => id,
    ),
  ).toContain("i18n-messages-landing");
  expect(
    generatorsForFiles(["packages/transactional/i18n/langs/en.json"]).map(
      ({ id }) => id,
    ),
  ).toContain("i18n-messages-transactional");
});

test("message type generation is byte-stable without any environment", () => {
  const directory = mkdtempSync(path.join(tmpdir(), "i18n-typegen-"));
  try {
    writeFileSync(
      path.join(directory, "en.json"),
      JSON.stringify({ zeta: { b: "B {count}", a: "A" }, alpha: "Alpha" }),
    );
    const typegen = (...args: string[]) =>
      Bun.spawnSync(
        [
          process.execPath,
          "packages/scripts/src/i18n-typegen.ts",
          directory,
          ...args,
        ],
        {
          // Nothing but the binary search path: the output may not depend on
          // tokens, locale, time zone or any other variable.
          env: { PATH: process.env["PATH"] ?? "" },
          stdout: "pipe",
          stderr: "pipe",
        },
      );
    const output = path.join(directory, "messages.gen.ts");
    expect(typegen().exitCode).toBe(0);
    const first = readFileSync(output, "utf-8");
    expect(typegen().exitCode).toBe(0);
    expect(readFileSync(output, "utf-8")).toBe(first);
    expect(typegen("--check").exitCode).toBe(0);
    // Keys keep en.json's order, so the declaration is reviewable as a diff.
    expect(first.indexOf('"zeta"')).toBeLessThan(first.indexOf('"alpha"'));
    expect(first.indexOf('"b"')).toBeLessThan(first.indexOf('"a"'));

    writeFileSync(
      path.join(directory, "en.json"),
      JSON.stringify({ alpha: "Alpha" }),
    );
    expect(typegen("--check").exitCode).toBe(1);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("no autofix generator writes a protected decision record", () => {
  const witness = (glob: string) =>
    glob.replaceAll("**", "example/generated.json").replaceAll("*", "example");
  for (const entry of GENERATORS.filter(
    ({ autofix, outputKind }) => autofix && outputKind === "committed",
  )) {
    for (const output of entry.outputs) {
      expect(
        isAutofixProtectedPath(witness(output)),
        `${entry.id}: ${output}`,
      ).toBe(false);
      for (const pattern of AUTOFIX_PROTECTED_PATHS) {
        expect(
          isAutofixProtectedPath(witness(pattern)) &&
            matchesGeneratedGlob(output, witness(pattern)),
          `${entry.id}: ${output} covers ${pattern}`,
        ).toBe(false);
      }
    }
  }
  expect(generator("mcp-surface").autofix).toBe(false);
});
