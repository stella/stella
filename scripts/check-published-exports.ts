#!/usr/bin/env bun
// Guard: every subpath a publishable package declares must resolve, ship, and
// load from the published tarball.
//
// The in-repo manifest points `exports` at `./src`, so nothing in ordinary
// development exercises the published shape: a build config that misses an
// entry, an export map naming a file the build never emits, or a `files`
// allowlist that leaves a subpath out of the tarball all stay invisible until
// an install fails. This runs the real publish path — build, prepare-publish,
// `bun pm pack` — and then, with the published manifest in place, resolves
// every subpath the way a consumer's resolver would and imports what it finds
// in plain Node, the runtime an installed consumer most often uses.
//
// usage: bun scripts/check-published-exports.ts <package-dir>

import { panic } from "better-result";
import { existsSync, readdirSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import {
  distEntryFiles,
  isDistModuleEntry,
  isShippedAssetPatternEntry,
  matchShippedAssetPattern,
  shippedAssetPatternDirectory,
  toPublishedManifest,
} from "./publish-manifest";
import {
  importMetaUrlTargets,
  isExpectedPublishedExportResolution,
  isOwnDistLoadFailure,
  isPublishedTestArtifact,
  isShippedUrlTarget,
  resolvePublishedExport,
} from "./published-export-guards";

const repoRoot = path.resolve(import.meta.dir, "..");

const pkgDir = await realpath(
  path.resolve(
    process.argv[2] ??
      panic("usage: bun scripts/check-published-exports.ts <package-dir>"),
  ),
);
const pkgPath = path.join(pkgDir, "package.json");

const run = async (cmd: string[], cwd: string): Promise<string> => {
  const proc = Bun.spawn({ cmd, cwd, stderr: "inherit", stdout: "pipe" });
  const stdout = await new Response(proc.stdout).text();
  if ((await proc.exited) !== 0) {
    panic(`command failed in ${cwd}: ${cmd.join(" ")}`);
  }
  return stdout;
};

/**
 * Load a built module the way an installed consumer does, in plain Node.
 *
 * Bun's resolver fills in an omitted relative extension, so importing the same
 * file from this script would pass on a `./thing` that Node's ESM resolver
 * rejects outright — the published package would then fail at the consumer's
 * first import. Node decides this, so Node runs the load.
 */
type NodeLoad =
  | { readonly type: "loaded"; readonly exportCount: number }
  | { readonly type: "unresolved"; readonly reason: string }
  | { readonly type: "unreported" };

/** The count travels on its own line so module output cannot be read as one. */
const EXPORT_COUNT_MARKER = "__stella_export_count__:";

const parseExportCount = (stdout: string): number | undefined => {
  const marked = stdout
    .split("\n")
    .flatMap((line) =>
      line.startsWith(EXPORT_COUNT_MARKER)
        ? [Number(line.slice(EXPORT_COUNT_MARKER.length))]
        : [],
    );
  const count = marked.at(0);
  return marked.length === 1 && count !== undefined && Number.isInteger(count)
    ? count
    : undefined;
};

const loadInNode = async (file: string): Promise<NodeLoad> => {
  const proc = Bun.spawn({
    cmd: [
      "node",
      "--input-type=module",
      "-e",
      // The loaded module owns this stdout too — a banner, a deprecation
      // notice, a stray console.log — so the count travels on its own marked
      // line rather than as the whole stream. Report the error, not Node's
      // internal stack: the frames are all node:internal paths and say
      // nothing about which import broke.
      `try {
         const module = await import(${JSON.stringify(pathToFileURL(file).href)});
         process.stdout.write(\`\\n${EXPORT_COUNT_MARKER}\${Object.keys(module).length}\\n\`);
       } catch (error) {
         process.stderr.write(\`\${error.code ?? "Error"}: \${error.message}\`);
         process.exit(1);
       }`,
    ],
    cwd: repoRoot,
    stderr: "pipe",
    stdout: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (exitCode !== 0) {
    return {
      reason:
        stderr
          .split("\n")
          .find((line) => line.trim().length > 0)
          ?.trim() ?? `node exited ${exitCode}`,
      type: "unresolved",
    };
  }
  const exportCount = parseExportCount(stdout);
  return exportCount === undefined
    ? { type: "unreported" }
    : { exportCount, type: "loaded" };
};

// `bun pm pack --dry-run` lists the tarball contents as "packed <size> <path>",
// one per line.
// Split on whitespace rather than matching a pattern: the path is everything
// after the size, and a file name may contain spaces.
const packedFiles = (output: string): string[] =>
  output.split("\n").flatMap((line) => {
    const [marker, , ...rest] = line.trim().split(/\s+/u);
    return marker === "packed" && rest.length > 0 ? [rest.join(" ")] : [];
  });

const sourceManifest = await Bun.file(pkgPath).text();
const published = toPublishedManifest(JSON.parse(sourceManifest));

await run([process.execPath, "run", "--bun", "build"], pkgDir);

const failures: string[] = [];
const resolvedBySubpath = new Map<string, string>();
const consumerDir = await mkdtemp(path.join(tmpdir(), "published-consumer-"));
try {
  const consumerPackage = path.join(
    consumerDir,
    "node_modules",
    published.name,
  );
  await mkdir(path.dirname(consumerPackage), { recursive: true });
  await symlink(pkgDir, consumerPackage, "dir");
  await run(
    [
      process.execPath,
      path.join(repoRoot, "scripts/prepare-publish.ts"),
      pkgDir,
    ],
    repoRoot,
  );
  const packed = new Set(
    packedFiles(
      // Match pack-reproducibly.sh. Rebuilding after prepare-publish would
      // feed dist conditions to builders that read the source export map.
      await run(
        [process.execPath, "pm", "pack", "--ignore-scripts", "--dry-run"],
        pkgDir,
      ),
    ),
  );
  const embeddedDependencyFiles = [...packed].filter((file) =>
    file.startsWith("dist/node_modules/"),
  );
  const [firstEmbeddedDependencyFile] = embeddedDependencyFiles;
  if (firstEmbeddedDependencyFile !== undefined) {
    failures.push(
      `tarball embeds ${embeddedDependencyFiles.length} dependency file(s) under dist/node_modules; declare the dependency in runtime or peer metadata (first: ${firstEmbeddedDependencyFile})`,
    );
  }
  const testArtifacts = [...packed].filter(isPublishedTestArtifact);
  const [firstTestArtifact] = testArtifacts;
  if (firstTestArtifact !== undefined) {
    failures.push(
      `tarball includes ${testArtifacts.length} test or fixture artifact(s) (first: ${firstTestArtifact})`,
    );
  }

  const distModules = await Promise.all(
    [...packed]
      .filter((file) => file.startsWith("dist/") && file.endsWith(".js"))
      .map(async (file) => ({
        contents: await Bun.file(path.join(pkgDir, file)).text(),
        file,
      })),
  );

  for (const module of distModules) {
    for (const target of importMetaUrlTargets(module)) {
      if (!isShippedUrlTarget({ target, packed })) {
        failures.push(
          `${module.file}: new URL(…, import.meta.url) names ${target}, which the tarball does not ship`,
        );
      }
    }
  }

  const bundledTestRuntimes = distModules
    .filter(({ contents }) =>
      /from\s*["'](?:node:|@playwright\/test|playwright)["']/u.test(contents),
    )
    .map(({ file }) => file);
  const [firstBundledTestRuntime] = bundledTestRuntimes;
  if (firstBundledTestRuntime !== undefined) {
    failures.push(
      `tarball bundles Node or Playwright imports (first: ${firstBundledTestRuntime})`,
    );
  }

  // A shipped asset pattern names a directory of files rather than one file:
  // every match must ship, at least one must exist, and a concrete specifier
  // has to resolve through the export map to the matching file.
  const checkShippedAssetPattern = async (
    subpath: string,
    pattern: string,
  ): Promise<void> => {
    const directory = shippedAssetPatternDirectory(pattern) ?? "";
    const absolute = path.join(pkgDir, directory);
    const matches = existsSync(absolute)
      ? matchShippedAssetPattern(
          pattern,
          readdirSync(absolute, { withFileTypes: true })
            .filter((dirent) => dirent.isFile())
            .map((dirent) => dirent.name),
        )
      : [];
    const [probe] = matches;
    if (probe === undefined) {
      failures.push(`${subpath}: matches no file in ${directory}/`);
      return;
    }
    const unshipped = matches.filter((file) => !packed.has(file));
    const [firstUnshipped] = unshipped;
    if (firstUnshipped !== undefined) {
      failures.push(
        `${subpath}: ${unshipped.length} matched file(s) are missing from the tarball (first: ${firstUnshipped})`,
      );
    }
    const specifier = `${published.name}/${probe}`;
    let resolved: string;
    try {
      resolved = await realpath(
        resolvePublishedExport({ specifier, repoRoot, consumerDir }),
      );
    } catch {
      failures.push(`${subpath}: "${specifier}" does not resolve`);
      return;
    }
    if (
      !isExpectedPublishedExportResolution({
        entry: `./${probe}`,
        packageDir: pkgDir,
        resolved,
      })
    ) {
      failures.push(`${subpath}: "${specifier}" did not resolve to ./${probe}`);
    }
  };

  // One check per subpath, run together: each pushes its own findings, so the
  // report names every broken entry rather than the first one.
  await Promise.all(
    Object.entries(published.exports).map(async ([subpath, entry]) => {
      if (isShippedAssetPatternEntry(entry)) {
        await checkShippedAssetPattern(subpath, entry);
        return;
      }
      await Promise.all(
        distEntryFiles(entry).map(async (file) => {
          const relative = file.replace(/^\.\//u, "");
          if (!(await Bun.file(path.join(pkgDir, relative)).exists())) {
            failures.push(`${subpath}: the build emitted no ${file}`);
            return;
          }
          if (!packed.has(relative)) {
            failures.push(`${subpath}: ${file} is missing from the tarball`);
          }
        }),
      );

      // Resolve through the package name, so this exercises the export map a
      // consumer's resolver reads rather than the paths this script computed.
      // The isolated fallback avoids package tsconfig aliases. Canonical paths
      // keep symlinks out of comparisons.
      const specifier = `${published.name}${subpath.replace(/^\./u, "")}`;
      let resolved: string;
      try {
        resolved = await realpath(
          resolvePublishedExport({
            specifier,
            repoRoot,
            consumerDir,
          }),
        );
      } catch {
        failures.push(`${subpath}: "${specifier}" does not resolve`);
        return;
      }
      if (
        !isExpectedPublishedExportResolution({
          entry,
          packageDir: pkgDir,
          resolved,
        })
      ) {
        failures.push(
          isDistModuleEntry(entry)
            ? `${subpath}: "${specifier}" resolved outside dist`
            : `${subpath}: "${specifier}" did not resolve to ${JSON.stringify(entry)}`,
        );
      }
      resolvedBySubpath.set(subpath, resolved);

      if (!isDistModuleEntry(entry)) {
        return;
      }
      const loaded = await loadInNode(resolved);
      switch (loaded.type) {
        case "loaded": {
          if (loaded.exportCount === 0) {
            failures.push(`${subpath}: loaded from dist but exports nothing`);
          }
          return;
        }
        case "unreported": {
          failures.push(
            `${subpath}: Node loaded it but reported no export count`,
          );
          return;
        }
        case "unresolved": {
          if (
            isOwnDistLoadFailure({
              distDir: path.join(pkgDir, "dist"),
              reason: loaded.reason,
            })
          ) {
            failures.push(
              `${subpath}: does not load in Node: ${loaded.reason}`,
            );
            return;
          }
          // Node could not reach something this tarball does not decide. Bun's
          // importer still answers whether the entry exports anything.
          const viaBun: Record<string, unknown> = await import(resolved);
          if (Object.keys(viaBun).length === 0) {
            failures.push(`${subpath}: loaded from dist but exports nothing`);
          }
          return;
        }
        default: {
          loaded satisfies never;
          panic(`unhandled Node load result for ${subpath}`);
        }
      }
    }),
  );

  // Static imports exercise the consumer's compiler. An ordinary JS fallback
  // can load successfully while hiding a missing or misordered AOT condition.
  const probes = Object.entries(published.exports).flatMap(
    ([subpath, entry], index) => {
      if (!isDistModuleEntry(entry) || entry.aot === undefined) {
        return [];
      }
      const specifier = published.name + subpath.slice(1);
      const quoted = JSON.stringify(specifier);
      return [
        {
          specifier,
          expected: pathToFileURL(path.join(pkgDir, entry.aot)).href,
          source: `import * as module${index} from ${quoted};
          console.log("entry-${index}", import.meta.resolve(${quoted}), Object.keys(module${index}).length > 0);`,
          marker: `entry-${index}`,
        },
      ];
    },
  );
  if (probes.length > 0 && failures.length === 0) {
    await Bun.write(
      path.join(consumerDir, "consumer.ts"),
      probes.map(({ source }) => source).join("\n"),
    );
    await Bun.write(
      path.join(consumerDir, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          strict: true,
          noEmit: true,
          module: "Preserve",
          moduleResolution: "Bundler",
          target: "ESNext",
          skipLibCheck: true,
        },
      }),
    );
    await run(
      [process.execPath, "check", "--aot", "--all", "./consumer.ts"],
      consumerDir,
    );
    const output = await run(
      [process.execPath, "run", "--aot", "./consumer.ts"],
      consumerDir,
    );
    const lines = new Set(output.split(/\r?\n/u));
    for (const { marker, expected, specifier } of probes) {
      if (!lines.has(`${marker} ${expected} true`)) {
        failures.push(
          `${specifier}: expected a nonempty AOT module at ${expected}`,
        );
      }
    }
  }

  // UI groups are deprecated aliases of flat component names. Other packages
  // can own different modules with the same leaf name in different groups.
  for (const [subpath, entry] of Object.entries(published.exports)) {
    if (published.name !== "@stll/ui" || isShippedAssetPatternEntry(entry)) {
      continue;
    }
    const segments = subpath.split("/");
    const name = segments.at(-1);
    if (segments.length < 3 || name === undefined) {
      continue;
    }
    const flat = `./${name}`;
    const aliased = resolvedBySubpath.get(subpath);
    const primary = resolvedBySubpath.get(flat);
    if (primary === undefined) {
      failures.push(`${subpath}: no flat subpath "${flat}" to alias`);
      continue;
    }
    // An alias that did not resolve already recorded its own failure above.
    if (aliased === undefined) {
      continue;
    }
    if (aliased !== primary) {
      failures.push(
        `${subpath}: alias resolves to ${aliased}, but "${flat}" resolves to ${primary}`,
      );
    }
  }
} finally {
  await Promise.all([
    Bun.write(pkgPath, sourceManifest),
    rm(consumerDir, { recursive: true, force: true }),
  ]);
}

if (failures.length > 0) {
  panic(
    `${published.name}: published export map does not hold\n  ${failures.join("\n  ")}`,
  );
}

console.log(
  `${published.name}@${published.version}: ${Object.keys(published.exports).length} exports resolve and ship; modules load from dist in Node`,
);
