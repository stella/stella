import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import nodePath from "node:path";

import { REPLAY_WRITER_REGISTRY } from "../.oxlint-plugins/case-law-replay-writer-registry.ts";
import runnerPackage from "../apps/legal-atlas-runner/package.json" with { type: "json" };
import { commandsReachingOwners } from "./publisher-gate-scripts.ts";

// Bind builder entrypoints and their sidecars to the runner filesystem so
// documented command overrides keep loading after dependency changes.
const dockerfile = readFileSync(
  nodePath.resolve(import.meta.dirname, "../apps/api/Dockerfile"),
  "utf-8",
);

const stage = (name: string): string => {
  const start = dockerfile.search(new RegExp(`^FROM .* AS ${name}$`, "mu"));
  expect(start, name).toBeGreaterThan(-1);
  const rest = dockerfile.slice(start + 1);
  const next = rest.search(/^FROM /mu);
  return next === -1 ? rest : rest.slice(0, next);
};

const logicalInstructions = (body: string): string[] => {
  const instructions: string[] = [];
  let current = "";
  for (const line of body.split("\n")) {
    current += `${current ? " " : ""}${line.trim()}`;
    if (current.endsWith("\\")) {
      current = current.slice(0, -1).trimEnd();
      continue;
    }
    if (current) {
      instructions.push(current);
    }
    current = "";
  }
  return instructions;
};

const bundleBuilds = (body: string): string[] =>
  logicalInstructions(body)
    .filter((instruction) => instruction.startsWith("RUN "))
    .flatMap((instruction) =>
      instruction
        .split(/\bbun build\b/u)
        .slice(1)
        .map((invocation) => invocation.split("&&").at(0)?.trim() ?? ""),
    );

const outfileBundles = (body: string): string[] =>
  bundleBuilds(body).filter(
    (bundle) =>
      !/--compile(?:\s|$)/u.test(bundle) &&
      /--outfile(?:=|\s+)\/app\//u.test(bundle),
  );

const builderCopies = () =>
  logicalInstructions(stage("runner")).flatMap((instruction) => {
    const match = /^COPY .*--from=builder (\/\S+) (\/\S+)$/u.exec(instruction);
    const source = match?.at(1);
    const destination = match?.at(2);
    return source && destination ? [{ source, destination }] : [];
  });

const SOURCE_ENTRY = /^apps\/\S+\.[cm]?tsx?$/u;

const buildEntries = (bundle: string): string[] =>
  bundle.split(/\s+/u).filter((token) => SOURCE_ENTRY.test(token));

// One output per entry: a fixed --entry-naming names a single-entry build's
// output, and `[name]` names each entry of a split build by its source file.
const buildOutputs = (bundle: string): string[] => {
  const outfile = /--outfile(?:=|\s+)(\S+)/u.exec(bundle)?.at(1);
  if (outfile) {
    return [outfile];
  }
  const outdir = /--outdir(?:=|\s+)(\S+)/u.exec(bundle)?.at(1);
  // A `[name]` pattern is quoted in the Dockerfile so the shell never globs it.
  const naming = /--entry-naming(?:=|\s+)(\S+)/u
    .exec(bundle)
    ?.at(1)
    ?.replace(/^"(.*)"$/u, "$1");
  if (!outdir || !naming) {
    throw new TypeError(`Bundle needs an explicit output path: ${bundle}`);
  }
  if (!naming.includes("[name]")) {
    return [nodePath.posix.join(outdir, naming)];
  }
  return buildEntries(bundle).map((entry) =>
    nodePath.posix.join(
      outdir,
      naming.replace("[name]", () => nodePath.posix.parse(entry).name),
    ),
  );
};

const buildOutput = (bundle: string): string => {
  const outputs = buildOutputs(bundle);
  const [output] = outputs;
  if (outputs.length !== 1 || output === undefined) {
    throw new TypeError(`Bundle builds ${outputs.length} entries: ${bundle}`);
  }
  return output;
};

const runnerOutputs = (output: string): string[] =>
  builderCopies().flatMap(({ source, destination }) => {
    if (source === output) {
      return [destination];
    }
    if (source.endsWith("/") && output.startsWith(source)) {
      return [nodePath.posix.join(destination, output.slice(source.length))];
    }
    return [];
  });

const buildForOutput = (output: string): string | undefined =>
  bundleBuilds(stage("builder")).find((bundle) =>
    buildOutputs(bundle).some((built) => runnerOutputs(built).includes(output)),
  );

test("the usage policy seed is available at the documented operator path", () => {
  const docs = readFileSync(
    nodePath.resolve(import.meta.dirname, "../docs/self-hosting.md"),
    "utf-8",
  );
  const commands = [
    ...docs.matchAll(
      /^<!-- usage-policy-seed-command -->\n\n```bash\n([\s\S]+?)\n```$/gmu,
    ),
  ];
  expect(commands).toHaveLength(1);
  const command = commands.at(0)?.at(1);
  expect(command).toBeDefined();
  const invocation = logicalInstructions(command ?? "").at(0);
  expect(invocation).toStartWith(
    "docker compose --env-file deploy/selfhost/.env ",
  );
  expect(invocation).toContain(
    "-f docker-compose.selfhost.yml run --rm --no-deps api bun ",
  );
  const output = invocation?.match(/\bbun (\/app\/\S+)/u)?.at(1);
  if (output === undefined) {
    throw new TypeError("Missing documented seed entrypoint");
  }
  expect(buildForOutput(output)).toContain(
    "apps/api/scripts/seed-usage-policies.ts",
  );
  const startup = logicalInstructions(stage("runner")).filter((instruction) =>
    /^(?:CMD|ENTRYPOINT) /u.test(instruction),
  );
  expect(startup.length).toBeGreaterThan(0);
  expect(startup.join(" ")).not.toContain("seed-usage-policies");
});

test("every script bundle and its sidecars reach the runner at the documented path", () => {
  const bundles = bundleBuilds(stage("builder")).filter(
    (bundle) => !/--compile(?:\s|$)/u.test(bundle),
  );
  expect(bundles.length).toBeGreaterThan(0);
  expect(builderCopies()).toContainEqual({
    source: "/app/bundles/",
    destination: "/app/",
  });
  for (const output of bundles.flatMap(buildOutputs)) {
    expect(output).toStartWith("/app/bundles/");
    expect(runnerOutputs(output), output).toEqual([
      output.replace("/app/bundles/", "/app/"),
    ]);
  }
  expect(buildForOutput("/app/apps/api/src/db/migrate.js")).toContain(
    "apps/api/src/db/migrate.ts",
  );
  expect(buildForOutput("/app/runtime/workers/extraction-worker.js")).toContain(
    "apps/api/src/lib/search/extraction-worker.ts",
  );
  expect(buildForOutput("/app/image-smoke-model-ingress.js")).toContain(
    "apps/api/src/scripts/image-smoke-model-ingress.ts",
  );
});

test("no uncompiled /app bundle uses outfile, including chained worker builds", () => {
  expect(outfileBundles(dockerfile)).toEqual([]);
});

test("the outfile guard detects every script bundle when regressed individually", () => {
  // --outfile names one output, so only a single-entry build can regress to it.
  const scripts = bundleBuilds(stage("builder")).filter(
    (bundle) =>
      !/--compile(?:\s|$)/u.test(bundle) && buildOutputs(bundle).length === 1,
  );
  expect(scripts.length).toBeGreaterThan(0);
  for (const bundle of scripts) {
    const output = buildOutput(bundle);
    const regressed = bundle
      .replace(/--outdir(?:=|\s+)\S+/u, () => `--outfile ${output}`)
      .replace(/--entry-naming(?:=|\s+)\S+/u, "");
    expect(regressed, output).not.toBe(bundle);
    // Mutate the normalized instruction, including builds after &&.
    const body = logicalInstructions(stage("builder"))
      .join("\n")
      .replace(bundle, () => regressed);
    expect(outfileBundles(body), output).toEqual([regressed.trim()]);
  }
  expect(
    outfileBundles("RUN bun build --compile --outfile /app/server src.ts"),
  ).toEqual([]);
});

test("API and collaboration share the image runtime without config autoloading", () => {
  const compiled = bundleBuilds(stage("builder")).filter((bundle) =>
    /--compile(?:\s|$)/u.test(bundle),
  );
  expect(compiled.map(buildOutput)).toEqual([
    "/app/bundles/server.aot",
    "/app/bundles/collab.aot",
  ]);
  expect(compiled.flatMap(buildEntries)).toEqual([
    "apps/api/src/server.ts",
    "apps/collab/src/index.ts",
  ]);
  for (const flag of [
    "--aot",
    "--no-compile-runtime",
    "--no-compile-autoload-dotenv",
    "--no-compile-autoload-bunfig",
  ]) {
    for (const command of compiled) {
      expect(command.split(" ")).toContain(flag);
    }
  }
  expect(
    compiled
      .filter((command) => command.includes("--aot-allow-code-from-disk"))
      .flatMap(buildEntries),
  ).toEqual(["apps/api/src/server.ts"]);
  for (const file of ["server.aot", "collab.aot"]) {
    expect(runnerOutputs(`/app/bundles/${file}`)).toEqual([`/app/${file}`]);
  }
  expect(logicalInstructions(stage("runner"))).toContain(
    'CMD ["bun", "--aot-program-file", "/app/server.aot"]',
  );
});

// Bun emits a `with { type: "file" }` import as "./name-hash.ext" unless the
// build names a public path, and that relative path resolves against the
// process working directory (/app/apps/api), not the bundle. Each bundle must
// therefore name the absolute directory its output occupies on the runner.
test("every bundle resolves its file assets from its runner directory", () => {
  const bundles = bundleBuilds(stage("builder"));
  expect(bundles.length).toBeGreaterThan(0);
  for (const bundle of bundles) {
    if (bundle.includes("--compile ")) {
      continue;
    }
    const publicPath = /--public-path(?:=|\s+)(\S+)/u.exec(bundle)?.at(1);
    for (const output of buildOutputs(bundle)) {
      const runnerDirectories = runnerOutputs(output).map(
        (runnerOutput) => `${nodePath.posix.dirname(runnerOutput)}/`,
      );
      expect(runnerDirectories, output).toHaveLength(1);
      expect(publicPath, output).toBe(runnerDirectories.at(0));
    }
  }
});

// Operator scripts share most of their code, and a standalone bundle repeats
// all of it: built one by one, the scripts shipped about 125 MB more. The
// long-running services keep their own bundles; every other /app script joins
// the one split build.
const STANDALONE_BUNDLES = [
  "/app/bundles/document-processing-worker.js",
  "/app/bundles/file-derivative-worker.js",
];

test("the planning command ships through the existing split operator bundle", () => {
  const output = "/app/plan-decision-body-restoration.js";
  const bundle = buildForOutput(output);
  expect(bundle).toContain(
    "apps/api/src/scripts/plan-decision-body-restoration.ts",
  );
  expect(bundle).toContain("--splitting");
  expect(bundle).toContain("--define __STELLA_RELEASE__=true");
  expect(
    runnerOutputs("/app/bundles/plan-decision-body-restoration.js"),
  ).toEqual([output]);
});

// Backfill files the image leaves out: scripts that run from a checkout only,
// and modules that other scripts import.
const BACKFILLS_LEFT_OUT = {
  "apps/api/scripts/backfill-image-thumbnails.helpers.ts":
    "Thumbnail helper only",
  "apps/api/src/scripts/backfill-chat-content-v3-lock.ts": "Chat lock module",
  "apps/api/src/scripts/backfill-citation-keys-plan.ts": "Key planner module",
  "apps/api/src/scripts/backfill-entrypoint.ts": "Shared launcher module",
  "apps/api/src/scripts/backfill-organization-file-usage.helpers.ts":
    "File usage helper only",
  "apps/api/scripts/backfill-chat-search.ts": "Local chat reindex",
  "apps/api/scripts/backfill-document-extraction-sources.ts":
    "Extraction data repair",
  "apps/api/scripts/backfill-image-thumbnails.ts": "Local image tooling",
  "apps/api/scripts/backfill-search-previews.ts": "Local preview rebuild",
  "apps/api/src/scripts/backfill-chat-content-v3.ts": "Checkout chat upgrade",
  "apps/api/src/scripts/backfill-citation-authority.ts": "Graph maintenance",
  "apps/api/src/scripts/backfill-citation-keys.ts": "Key repair workflow",
  "apps/api/src/scripts/backfill-corpus-storage.ts": "Storage migration",
  "apps/api/src/scripts/backfill-cz-regional-chain.ts": "Regional chain repair",
  "apps/api/src/scripts/backfill-cz-us-judges.ts": "Roster import",
  "apps/api/src/scripts/backfill-document-structure.ts": "Local parser pass",
  "apps/api/src/scripts/backfill-legislation-corpus-storage.ts":
    "Object verification",
  "apps/api/src/scripts/backfill-legislation-version-changes.ts":
    "Import diff generation",
  "apps/api/src/scripts/backfill-legislation-work-names.ts":
    "Catalogue maintenance",
  "apps/api/src/scripts/backfill-organization-file-usage.ts":
    "Usage reconciliation",
  "apps/api/src/scripts/backfill-property-roles.ts": "Role migration",
  "apps/api/src/scripts/backfill-skill-citations.ts": "Local skill files",
  "apps/api/src/scripts/backfill-source-document-ids.ts": "Identity repair",
  "apps/api/src/scripts/backfill-statute-citation-counts.ts": "Graph recount",
  "apps/api/src/scripts/backfill-statute-slugs.ts": "Route repair",
};

test("every backfill ships in the image or is named as left out", () => {
  const root = nodePath.resolve(import.meta.dirname, "..");
  const shipped = new Set(bundleBuilds(stage("builder")).flatMap(buildEntries));
  const leftOut = ["apps/api/scripts", "apps/api/src/scripts"]
    .flatMap((directory) =>
      readdirSync(nodePath.join(root, directory), {
        recursive: true,
        encoding: "utf-8",
      }).map((name) => nodePath.posix.join(directory, name)),
    )
    .filter(
      (file) =>
        /\/backfill-[^/]+\.ts$/u.test(file) &&
        !file.endsWith(".test.ts") &&
        !shipped.has(file),
    );
  expect(
    leftOut.toSorted(),
    "add a backfill that a deployment has to run to the split build in apps/api/Dockerfile, or name it in BACKFILLS_LEFT_OUT",
  ).toEqual(Object.keys(BACKFILLS_LEFT_OUT).toSorted());
});

const CHECKOUT_COMMANDS = {
  "apps/api/scripts/benchmark-mcp-call.ts": "Local benchmark",
  "apps/api/scripts/capability-description-guard.ts":
    "Checks source descriptions",
  "apps/api/scripts/capability-file-transport-guard.ts":
    "Checks transport contracts",
  "apps/api/scripts/deployment-feature-guard.ts": "Checks deploy manifests",
  "apps/api/scripts/export-capability-catalog.ts": "Writes tracked catalogue",
  "apps/api/scripts/export-mcp-surface.ts": "Writes contract artifact",
  "apps/api/scripts/export-mcp-tool-registry.ts": "Writes tool registry",
  "apps/api/scripts/generate-capability-runtime.ts": "Prebuild generator",
  "apps/api/scripts/granted-read-routes.ts": "Inspects route grants",
  "apps/api/scripts/idempotent-create-routes.ts": "Checks create routes",
  "apps/api/scripts/mcp-coverage-guard.ts": "Checks MCP coverage",
  "apps/api/scripts/mcp-surface-baseline.ts": "Updates tracked baseline",
  "apps/api/scripts/mcp-surface-token-calibration.ts": "Local calibration",
  "apps/api/scripts/update-role-privilege-census.ts":
    "Updates privilege census",
  "apps/api/scripts/migrate-shared-test-template.ts": "Test template only",
  "apps/api/scripts/reclassify-form-citations.ts": "Form import repair",
  "apps/api/scripts/reparse-case-law-fixtures.ts": "Writes test fixtures",
  "apps/api/scripts/restore-e2e-route-smoke-owner.ts": "Smoke test teardown",
  "apps/api/scripts/seed-case-law.ts": "Local court fixtures",
  "apps/api/scripts/seed-dev.ts": "Development data",
  "apps/api/scripts/seed-e2e-feature-access.ts": "Browser test setup",
  "apps/api/scripts/seed-marketing-locales.ts": "Locale fixtures",
  "apps/api/scripts/seed-templates.ts": "Local templates",
  "apps/api/scripts/seed-test-user.ts": "Test identity",
  "apps/api/src/scripts/assert-online-migration-rehearsal.ts":
    "Test database only",
  "apps/api/src/scripts/case-law-isir-attachment-raw.ts": "Insolvency import",
  "apps/api/src/scripts/case-law-source-total.ts": "Collector diagnostics",
  "apps/api/src/scripts/cz-regional-repair.ts": "Regional repair",
  "apps/api/src/scripts/eu-ecj-maintenance.ts": "Court import upkeep",
  "apps/api/src/scripts/eu-ecj-refetch.ts": "Collector refetch",
  "apps/api/src/scripts/fold-pl-courts-reasons.ts": "Polish importer",
  "apps/api/src/scripts/link-republished-decisions.ts": "Alias maintenance",
  "apps/api/src/scripts/normalize-case-numbers.ts": "Docket repair",
  "apps/api/src/scripts/readjudicate-ambiguous-citations.ts":
    "Graph adjudication",
  "apps/api/src/scripts/refresh-case-law-note-call-projections.ts":
    "Annotation rebuild",
  "apps/api/src/scripts/repair-case-law-jsonb.ts": "Import data repair",
  "apps/api/src/scripts/repair-decision-dates.ts": "Date repair plan",
  "apps/api/src/scripts/requeue-sk-emptied-documents.ts": "Collector recovery",
  "apps/api/src/scripts/sync-soft-law.ts": "Local collector",
  "apps/api/src/scripts/end-organization-evaluation.ts":
    "Account administration",
  "apps/api/src/scripts/move-keyless-organizations-to-free.ts":
    "Plan migration",
  "apps/api/src/scripts/service-oauth-client.ts": "OAuth provisioning",
  "apps/api/src/scripts/synthetic-session.ts": "Synthetic tests only",
};

test("audited and replay operator commands ship in the API image or have a reason", () => {
  const root = nodePath.resolve(import.meta.dirname, "..");
  const scripts = ["apps/api/scripts", "apps/api/src/scripts"].flatMap(
    (directory) =>
      readdirSync(nodePath.join(root, directory), {
        recursive: true,
        encoding: "utf-8",
      })
        .filter((name) => name.endsWith(".ts") && !name.endsWith(".test.ts"))
        .map((name) => nodePath.posix.join(directory, name)),
  );
  const commands = commandsReachingOwners(root, scripts, [
    ...REPLAY_WRITER_REGISTRY,
    {
      file: "apps/api/src/lib/system-audit/record.ts",
      owner: "recordSystemAudit",
    },
    {
      file: "apps/api/src/lib/system-audit/record.ts",
      owner: "systemAuditRow",
    },
  ]);
  expect(commands).toContain("apps/api/scripts/reread.ts");
  const omitted = commands.filter((file) => {
    const output = `/app/${nodePath.basename(file, ".ts")}.js`;
    return !buildForOutput(output)?.split(/\s+/u).includes(file);
  });
  // The existing checkout-only backfill inventory already covers those commands.
  expect(
    omitted
      .filter((file) => !Object.hasOwn(BACKFILLS_LEFT_OUT, file))
      .toSorted(),
  ).toEqual(Object.keys(CHECKOUT_COMMANDS).toSorted());
});

test("operator scripts build once, sharing their code through chunks", () => {
  const scripts = bundleBuilds(stage("builder")).filter((bundle) =>
    /--outdir(?:=|\s+)\/app\/bundles(?:\s|$)/u.test(bundle),
  );
  const split = scripts.filter((bundle) => /--splitting(?:\s|$)/u.test(bundle));
  expect(split).toHaveLength(1);
  expect(buildOutputs(split.at(0) ?? "").length).toBeGreaterThan(1);
  // The image smoke finds the split scripts by their chunk imports.
  expect(split.at(0)).toContain('--chunk-naming "chunk-[hash].js"');
  expect(
    scripts
      .filter((bundle) => !split.includes(bundle))
      .flatMap(buildOutputs)
      .toSorted(),
    "add a new /app script to the split build instead of its own bun build",
  ).toEqual(STANDALONE_BUNDLES);
});

// Error fingerprints need source positions, so long-running bundles ship a
// linked map beside the bundle. The map's embedded source text is never read
// at runtime, so each build strips it in the same instruction.
const STRIP_SOURCE_MAP = "bun apps/api/scripts/strip-source-map-content.ts";

test("long-running API builds map frames to source without embedded source text", () => {
  const instructions = logicalInstructions(stage("builder"));
  for (const output of [
    "/app/document-processing-worker.js",
    "/app/file-derivative-worker.js",
  ]) {
    const bundle = buildForOutput(output);
    expect(bundle, output).toContain("--sourcemap=linked");
    const map = `${buildOutput(bundle ?? "")}.map`;
    expect(runnerOutputs(map), output).toEqual([`${output}.map`]);
    const instruction = instructions.find((candidate) =>
      candidate.includes(bundle ?? "\0"),
    );
    expect(instruction, output).toContain(`&& ${STRIP_SOURCE_MAP} ${map}`);
  }
});

test("no builder bundle embeds an inline source map", () => {
  expect(
    bundleBuilds(stage("builder")).filter((bundle) =>
      /--sourcemap(?:=inline)?(?:\s|$)/u.test(bundle),
    ),
  ).toEqual([]);
});

// The case-law runner is the third long-running bundle that reports errors
// through `captureError`, which keeps the top stack frame and folds it into
// the issue fingerprint. Without a source map those frames are offsets into
// the bundle: they name no source position, and they move whenever a rebuild
// shifts the layout, so one recurring failure splits across as many issues as
// it sees builds. Both image stages and the CI production smoke bundle the
// runner through its own package script, so the flags are asserted there rather
// than at each `bun --filter` call site. The images rename each bundle, so the
// map is external (Bun finds `<bundle>.map` beside it, with no URL comment
// naming the old file) and each image copies it beside the renamed bundle.
const RUNNER_BUNDLES = [
  { dist: "dist/index.js", runner: "/app/legal-atlas.js" },
  { dist: "dist/eu-ecj-refetch.js", runner: "/app/eu-ecj-refetch.js" },
] as const;
const RUNNER_DOCKERFILES = [
  "apps/api/Dockerfile",
  "apps/legal-atlas-runner/Dockerfile",
];

test("the long-running case-law runner build maps frames to source", () => {
  const build = runnerPackage.scripts.build;
  expect(build).not.toMatch(/--sourcemap(?:=inline)?(?:\s|$)/u);
  expect(build.match(/--sourcemap=external/gu)).toHaveLength(
    RUNNER_BUNDLES.length,
  );
  expect(build).toContain(
    `&& bun ../api/scripts/strip-source-map-content.ts ${RUNNER_BUNDLES.map(
      ({ dist }) => `${dist}.map`,
    ).join(" ")}`,
  );
  for (const file of RUNNER_DOCKERFILES) {
    const source = readFileSync(
      nodePath.resolve(import.meta.dirname, "..", file),
      "utf-8",
    );
    for (const { dist, runner } of RUNNER_BUNDLES) {
      expect(source, file).toContain(
        `--from=builder /app/apps/legal-atlas-runner/${dist}.map ${runner}.map\n`,
      );
    }
  }
});

// Bun inlines direct `process.env.NODE_ENV` reads at bundle time, and inlines
// "development" when the variable is unset, so the builder must set it before
// its first bundle. The runner stage setting it too proves nothing here.
const BUNDLE_INSTRUCTION = /\bbun build\b|\bbun --filter \S+ build\b/u;
const RELEASE_DEFINE = "--define __STELLA_RELEASE__=true";

test("the builder stage sets NODE_ENV before its first bundle", () => {
  const instructions = logicalInstructions(stage("builder"));
  const nodeEnv = instructions.indexOf("ENV NODE_ENV=production");
  const firstBundle = instructions.findIndex(
    (instruction) =>
      instruction.startsWith("RUN ") && BUNDLE_INSTRUCTION.test(instruction),
  );
  expect(firstBundle).toBeGreaterThan(-1);
  expect(nodeEnv).toBeGreaterThan(-1);
  expect(nodeEnv).toBeLessThan(firstBundle);
});

// A published artifact refuses local development access at startup only if
// the release flag is compiled into it.
// Minified with kept names: error tags and logs read class and function names
// (errorClassName), which plain --minify would rename.
const RELEASE_FLAGS = [RELEASE_DEFINE, "--minify", "--keep-names"] as const;

test("every builder bundle is a minified release build", () => {
  const bundles = bundleBuilds(stage("builder"));
  expect(bundles.length).toBeGreaterThan(0);
  for (const flag of RELEASE_FLAGS) {
    expect(bundles.filter((bundle) => !bundle.includes(flag))).toEqual([]);
  }
  const runnerBuilds = runnerPackage.scripts.build
    .split(/\bbun build\b/u)
    .slice(1);
  expect(runnerBuilds.length).toBeGreaterThan(0);
  for (const flag of RELEASE_FLAGS) {
    expect(runnerBuilds.filter((build) => !build.includes(flag))).toEqual([]);
  }
});

// A package that loads its native binding by a path relative to its own module
// (`createRequire(import.meta.url)("../index.cjs")`) resolves that path next to
// the bundle once it is bundled or compiled, so the entrypoint crashes at start
// with "Cannot find module ../index.cjs". The bundler follows a static import of
// the loader, so only this relative shape is refused.
const RELATIVE_NATIVE_LOADER =
  /createRequire\(import\.meta\.url\)\(\s*["']\.\.\/index\.cjs["']\s*\)/u;
const REPOSITORY_ROOT = nodePath.resolve(import.meta.dirname, "..");

const bundledEntrypoints = (): string[] => {
  const image = bundleBuilds(stage("builder")).flatMap(buildEntries);
  const runner = runnerPackage.scripts.build
    .split("&&")
    .filter((command) => /\bbun build\b/u.test(command))
    .flatMap((command) =>
      command
        .split(/\s+/u)
        .filter((token) => /\.[cm]?tsx?$/u.test(token))
        .map((token) => nodePath.posix.join("apps/legal-atlas-runner", token)),
    );
  return [...new Set([...image, ...runner])].toSorted();
};

const entrypoints = bundledEntrypoints();

// A scoped install may leave an app's third-party dependency absent. Those
// imports stay external so the graph still builds; every @stll package keeps
// resolving normally, so a missing one still fails the build.
const UNINSTALLED_THIRD_PARTY_EXTERNAL: Bun.BunPlugin = {
  name: "uninstalled-third-party-external",
  setup: (build) => {
    build.onResolve({ filter: /^[^./]/u }, ({ path, importer }) => {
      if (path.startsWith("@stll/") || path.startsWith("@/")) {
        return undefined;
      }
      try {
        Bun.resolveSync(path, nodePath.dirname(importer));
        return undefined;
      } catch {
        return { path, external: true };
      }
    });
  },
};

test("the native-loader guard covers the server and the case-law runner", () => {
  expect(entrypoints).toContain("apps/api/src/server.ts");
  expect(entrypoints).toContain("apps/legal-atlas-runner/src/index.ts");
});

// One build over every entrypoint resolves the shared graph once: per-entry
// builds repeat it dozens of times and starve the checks that share the pool.
let entrypointGraph: Promise<Bun.BuildOutput> | undefined;
const buildEntrypointGraph = async (): Promise<Bun.BuildOutput> => {
  entrypointGraph ??= Bun.build({
    entrypoints: entrypoints.map((entry) =>
      nodePath.join(REPOSITORY_ROOT, entry),
    ),
    target: "bun",
    metafile: true,
    plugins: [UNINSTALLED_THIRD_PARTY_EXTERNAL],
  });
  return await entrypointGraph;
};

test("no bundled entrypoint reaches a package that loads its native binding by a relative path", async () => {
  const result = await buildEntrypointGraph();
  expect(result.success).toBe(true);
  const inputs = Object.entries(result.metafile?.inputs ?? {});
  const relativeLoaders = new Set(
    inputs
      .map(([file]) => file)
      .filter(
        (file) =>
          file.includes("node_modules/") &&
          RELATIVE_NATIVE_LOADER.test(
            readFileSync(nodePath.resolve(file), "utf-8"),
          ),
      ),
  );
  const offenders = inputs.flatMap(([file, input]) =>
    file.includes("node_modules/")
      ? []
      : input.imports
          .filter((imported) => relativeLoaders.has(imported.path))
          .map(
            (imported) =>
              `${file} -> ${imported.path.replace(/^.*node_modules\//u, "")}`,
          ),
  );
  expect(offenders).toEqual([]);
});

// The split build moves a module that several entries import into a shared
// chunk. An entry imported by another module would move there too, and its
// `if (import.meta.main)` block, now in a chunk that is never the main
// module, would never run: the script would exit 0 having done nothing. Code
// another module needs lives in a module of its own, as replay-tick-command.ts.
test("no bundled module imports another entrypoint", async () => {
  const result = await buildEntrypointGraph();
  expect(result.success).toBe(true);
  const entries = new Set(
    entrypoints.map((entry) => nodePath.join(REPOSITORY_ROOT, entry)),
  );
  const offenders = Object.entries(result.metafile?.inputs ?? {}).flatMap(
    ([file, input]) =>
      input.imports
        .filter((imported) => entries.has(nodePath.resolve(imported.path)))
        .map((imported) => `${file} -> ${imported.path}`),
  );
  expect(offenders).toEqual([]);
});
