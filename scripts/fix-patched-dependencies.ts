#!/usr/bin/env bun
// Carries a root `patchedDependencies` patch to the version a dependency
// update moved its package to, so a bump of a patched package does not leave
// the patch keyed to a version bun.lock no longer resolves.
//
// bun decides whether the patch still applies; nothing here diffs by hand. For
// each stale key with exactly one target version (see planStalePatches):
// 1. A scratch project installs the old and new versions side by side. A
//    bundler chunk that only changed its content hash (`authorize-<hash>.mjs`)
//    is renamed in the patch text, paths and references alike, when the old
//    and new trees pair it unambiguously.
// 2. The scratch project installs the new version with that patch; bun's own
//    patch step applies it or fails the install.
// 3. `bun patch --commit` writes the patch again from the applied tree, so the
//    committed file is exactly what bun produces for the new version.
// A patch bun cannot apply, or a key with no or several target versions,
// fails with the commands that port it by hand, and nothing is written.
//
// The scratch installs run with --ignore-scripts and execute nothing they
// download. No third-party imports: the Dependabot autofix job runs this with
// `bun --no-install` on a checkout without node_modules.

import { appendFileSync, lstatSync } from "node:fs";
import { mkdtemp, rm, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  applyPatchRekeys,
  checkPatchedDependencies,
  isAutofixPatchFile,
  type PatchRekey,
  planStalePatches,
  portPatchCommands,
  stalePatchMessage,
  UNPATCHED_COPIES_FILE,
} from "./check-patched-dependencies";

const ROOT = path.resolve(import.meta.dir, "..");
const BUN_TIMEOUT_MS = 120_000;
const BASELINE_ALIAS = "patch-baseline";
const CANDIDATE_PATCH = "candidate.patch";
const PORTED_DIR = "ported";
const SCRATCH_INSTALL_FLAGS = [
  "--ignore-scripts",
  "--omit=peer",
  "--linker",
  "hoisted",
] as const;
// Rolldown and Rollup name chunks `<stem>-<8-character base64url hash><ext>`.
const HASHED_CHUNK =
  /^(?<stem>.+?)-(?<hash>[\w-]{8})(?<ext>(?:\.[a-z\d]+)+)$/iu;

class PatchFixError extends Error {
  readonly _tag = "PatchFixError";

  constructor(message: string) {
    super(message);
    this.name = "PatchFixError";
  }
}

type BunRun = { status: "ok" } | { status: "failed"; detail: string };

const runBun = (args: readonly string[], cwd: string): BunRun => {
  const result = Bun.spawnSync(["bun", "--no-env-file", ...args], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
    timeout: BUN_TIMEOUT_MS,
  });
  if (result.exitCode === 0) {
    return { status: "ok" };
  }
  const lines = `${result.stderr.toString()}\n${result.stdout.toString()}`
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  const errors = lines.filter((line) => line.startsWith("error:"));
  const detail = (errors.length > 0 ? errors : lines.slice(-3)).join(" ");
  return {
    status: "failed",
    detail:
      detail.length > 0
        ? detail
        : `bun ${args.join(" ")} ended with ${result.signalCode ?? `exit code ${String(result.exitCode)}`}`,
  };
};

/** Files of an installed package, relative to it, without nested installs. */
const packageFiles = (directory: string): string[] =>
  [
    ...new Bun.Glob("**/*").scanSync({
      cwd: directory,
      dot: true,
      onlyFiles: true,
    }),
  ].filter((file) => !file.split("/").includes("node_modules"));

const chunkShapes = (files: readonly string[], other: ReadonlySet<string>) => {
  const shapes = new Map<string, string[]>();
  for (const file of files) {
    if (other.has(file)) {
      continue;
    }
    const groups = HASHED_CHUNK.exec(path.posix.basename(file))?.groups;
    if (
      groups?.["stem"] === undefined ||
      groups["hash"] === undefined ||
      groups["ext"] === undefined
    ) {
      continue;
    }
    const shape = `${path.posix.dirname(file)}\0${groups["stem"]}\0${groups["ext"]}`;
    shapes.set(shape, [
      ...(shapes.get(shape) ?? []),
      `${groups["stem"]}-${groups["hash"]}`,
    ]);
  }
  return shapes;
};

/**
 * Chunk names that changed only by their content hash: per directory, stem
 * and extension, exactly one chunk left the old tree and exactly one joined
 * the new one. Maps `stem-oldhash` to `stem-newhash`; a name that would map
 * two ways is dropped, so the patch keeps it and bun decides.
 */
export const chunkRenames = (
  oldFiles: readonly string[],
  newFiles: readonly string[],
): ReadonlyMap<string, string> => {
  const removed = chunkShapes(oldFiles, new Set(newFiles));
  const added = chunkShapes(newFiles, new Set(oldFiles));
  const renames = new Map<string, string>();
  const conflicting = new Set<string>();
  for (const [shape, [before, ...moreBefore]] of removed) {
    const [after, ...moreAfter] = added.get(shape) ?? [];
    if (
      before === undefined ||
      after === undefined ||
      moreBefore.length > 0 ||
      moreAfter.length > 0
    ) {
      continue;
    }
    const known = renames.get(before);
    if (known !== undefined && known !== after) {
      conflicting.add(before);
    }
    renames.set(before, after);
  }
  for (const name of conflicting) {
    renames.delete(name);
  }
  return renames;
};

/** Applies chunk renames to patch text in one pass, so no rename chains. */
export const renameChunks = (
  patchText: string,
  renames: ReadonlyMap<string, string>,
): string => {
  if (renames.size === 0) {
    return patchText;
  }
  const pattern = new RegExp(
    [...renames.keys()]
      .toSorted((left, right) => right.length - left.length)
      .map((name) => name.replaceAll(/[$()*+./?[\\\]^{|}]/gu, "\\$&"))
      .join("|"),
    "gu",
  );
  return patchText.replace(pattern, (name) => renames.get(name) ?? name);
};

/** Where the scratch project gets a package version from. */
export type PackageSource = {
  /** The dependency specifier that installs `name` at `version`. */
  readonly specifier: (name: string, version: string) => string;
  /** The key bun gives that dependency in `patchedDependencies`. */
  readonly patchKey: (name: string, version: string) => string;
};

const REGISTRY: PackageSource = {
  specifier: (name, version) => `npm:${name}@${version}`,
  patchKey: (name, version) => `${name}@${version}`,
};

export type PortPatchArgs = {
  readonly rekey: PatchRekey;
  readonly patchText: string;
  readonly source: PackageSource;
};

export type PortOutcome =
  | { readonly status: "ported"; readonly patchText: string }
  | { readonly status: "failed"; readonly detail: string };

const writeScratchManifest = async (
  directory: string,
  fields: Record<string, Record<string, string>>,
) => {
  await Bun.write(
    path.join(directory, "package.json"),
    `${JSON.stringify({ name: "patch-port", private: true, ...fields }, null, 2)}\n`,
  );
};

const readPortedPatchFile = async (
  directory: string,
  key: string,
): Promise<string | undefined> => {
  const manifest: unknown = await Bun.file(
    path.join(directory, "package.json"),
  ).json();
  const patches =
    typeof manifest === "object" && manifest !== null
      ? Reflect.get(manifest, "patchedDependencies")
      : undefined;
  const file =
    typeof patches === "object" && patches !== null
      ? Reflect.get(patches, key)
      : undefined;
  return typeof file === "string" && file.startsWith(`${PORTED_DIR}/`)
    ? file
    : undefined;
};

export const portPatchWithBun = async ({
  rekey: { name, from, to },
  patchText,
  source,
}: PortPatchArgs): Promise<PortOutcome> => {
  const directory = await mkdtemp(path.join(tmpdir(), "patch-port-"));
  try {
    const dependencies = { [name]: source.specifier(name, to) };
    await writeScratchManifest(directory, {
      dependencies: {
        ...dependencies,
        [BASELINE_ALIAS]: source.specifier(name, from),
      },
    });
    const fetched = runBun(["install", ...SCRATCH_INSTALL_FLAGS], directory);
    if (fetched.status === "failed") {
      return {
        status: "failed",
        detail: `bun could not install ${name} ${from} and ${to}: ${fetched.detail}`,
      };
    }
    const modules = path.join(directory, "node_modules");
    const candidate = renameChunks(
      patchText,
      chunkRenames(
        packageFiles(path.join(modules, BASELINE_ALIAS)),
        packageFiles(path.join(modules, name)),
      ),
    );
    await Bun.write(path.join(directory, CANDIDATE_PATCH), candidate);
    const key = source.patchKey(name, to);
    // Without the old version, so `bun patch --commit` sees one copy only.
    await writeScratchManifest(directory, {
      dependencies,
      patchedDependencies: { [key]: CANDIDATE_PATCH },
    });
    const applied = runBun(["install", ...SCRATCH_INSTALL_FLAGS], directory);
    if (applied.status === "failed") {
      return {
        status: "failed",
        detail: `bun cannot apply the patch: ${applied.detail}`,
      };
    }
    const committed = runBun(
      [
        "patch",
        "--commit",
        `node_modules/${name}`,
        `--patches-dir=${PORTED_DIR}`,
        ...SCRATCH_INSTALL_FLAGS,
      ],
      directory,
    );
    if (committed.status === "failed") {
      return {
        status: "failed",
        detail: `bun patch --commit failed: ${committed.detail}`,
      };
    }
    const ported = await readPortedPatchFile(directory, key);
    if (ported === undefined) {
      return {
        status: "failed",
        detail: `bun patch --commit recorded no change, so ${to} may already contain it`,
      };
    }
    return {
      status: "ported",
      patchText: await Bun.file(path.join(directory, ported)).text(),
    };
  } finally {
    await rm(directory, { force: true, recursive: true });
  }
};

/**
 * Records the moved patch keys in bun.lock. `--lockfile-only` materializes no
 * dependency and `--ignore-scripts` runs no hook the update carries.
 */
const installLockfileOnly = (root: string): void => {
  const result = runBun(
    ["install", "--lockfile-only", "--ignore-scripts"],
    root,
  );
  if (result.status === "failed") {
    throw new PatchFixError(
      `bun install --lockfile-only failed: ${result.detail}`,
    );
  }
};

export type FixPatchedDependenciesOptions = {
  readonly root: string;
  /** Seam for tests: the real port installs from the npm registry. */
  readonly port?: (args: PortPatchArgs) => Promise<PortOutcome>;
  readonly source?: PackageSource;
  /** Seam for tests: the real hook re-resolves bun.lock with bun install. */
  readonly refresh?: (root: string) => Promise<void> | void;
};

export type FixPatchedDependenciesResult = {
  readonly exitCode: number;
  /** Patch files the fix removed or wrote, relative to the root. */
  readonly changedPatchFiles: readonly string[];
};

const readText = async (root: string, file: string) =>
  await Bun.file(path.join(root, file)).text();

const readInputs = async (root: string) => ({
  manifestText: await readText(root, "package.json"),
  lockText: await readText(root, "bun.lock"),
  unpatchedCopiesText: await readText(root, UNPATCHED_COPIES_FILE),
});

// patches/ itself must be a real directory, or a file "directly under" it
// could resolve anywhere through a symlink.
const inPatchesDirectory = (root: string, file: string) =>
  isAutofixPatchFile(file) &&
  lstatSync(path.join(root, "patches"), {
    throwIfNoEntry: false,
  })?.isDirectory() === true;

const isRegularPatchFile = (root: string, file: string) =>
  inPatchesDirectory(root, file) &&
  lstatSync(path.join(root, file), { throwIfNoEntry: false })?.isFile() ===
    true;

/** A target the fixer may write: absent, or a regular file it replaces. */
const isWritablePatchFile = (root: string, file: string) => {
  if (!inPatchesDirectory(root, file)) {
    return false;
  }
  const stat = lstatSync(path.join(root, file), { throwIfNoEntry: false });
  return stat === undefined || stat.isFile();
};

const failed = (lines: readonly string[]): FixPatchedDependenciesResult => {
  process.stderr.write(`${lines.join("\n")}\n`);
  return { exitCode: 1, changedPatchFiles: [] };
};

export const runFixPatchedDependencies = async ({
  root,
  port = portPatchWithBun,
  source = REGISTRY,
  refresh = installLockfileOnly,
}: FixPatchedDependenciesOptions): Promise<FixPatchedDependenciesResult> => {
  const inputs = await readInputs(root);
  const plan = planStalePatches(inputs);
  if (plan.status === "invalid") {
    return failed(plan.errors);
  }
  if (plan.stale.length === 0) {
    process.stdout.write(
      "patched dependencies: every patch key resolves; nothing to carry.\n",
    );
    return { exitCode: 0, changedPatchFiles: [] };
  }

  const failures: string[] = [];
  const ported: { rekey: PatchRekey; patchText: string }[] = [];
  for (const stale of plan.stale) {
    if (stale.status !== "rekey") {
      failures.push(stalePatchMessage(stale));
      continue;
    }
    const { rekey } = stale;
    if (!isRegularPatchFile(root, rekey.fromFile)) {
      failures.push(
        `${rekey.name}: package.json names ${rekey.fromFile} for ${rekey.name}@${rekey.from}, which is not a regular file directly under patches/.`,
      );
      continue;
    }
    if (!isWritablePatchFile(root, rekey.toFile)) {
      failures.push(
        `${rekey.name}: the patch for ${rekey.name}@${rekey.to} would be written to ${rekey.toFile}, which is not a regular file path directly under patches/.`,
      );
      continue;
    }
    // One port at a time: each runs bun installs that share the global cache.
    const outcome = await port({
      rekey,
      patchText: await readText(root, rekey.fromFile),
      source,
    });
    if (outcome.status === "failed") {
      failures.push(
        [
          `${rekey.name}: ${rekey.fromFile} does not carry over from ${rekey.from} to ${rekey.to}: ${outcome.detail}. Port it by hand or hold ${rekey.name} at ${rekey.from}:`,
          portPatchCommands(rekey),
        ].join("\n"),
      );
      continue;
    }
    ported.push({ rekey, patchText: outcome.patchText });
  }
  if (failures.length > 0) {
    return failed([...failures, "", "Nothing was written."]);
  }

  for (const { rekey, patchText } of ported) {
    await Bun.write(path.join(root, rekey.toFile), patchText);
    await unlink(path.join(root, rekey.fromFile));
  }
  const rekeys = ported.map(({ rekey }) => rekey);
  await Bun.write(
    path.join(root, "package.json"),
    applyPatchRekeys(inputs.manifestText, rekeys),
  );
  await refresh(root);

  const remaining = checkPatchedDependencies({
    ...(await readInputs(root)),
    patchFileExists: (file) => isRegularPatchFile(root, file),
  });
  if (remaining.length > 0) {
    return failed(remaining);
  }
  process.stdout.write(
    `${rekeys
      .map(
        ({ name, from, to, toFile }) =>
          `patched dependencies: carried ${name} ${from} -> ${to} (${toFile}).`,
      )
      .join("\n")}\n`,
  );
  return {
    exitCode: 0,
    changedPatchFiles: rekeys.flatMap(({ fromFile, toFile }) => [
      fromFile,
      toFile,
    ]),
  };
};

if (import.meta.main) {
  const { exitCode, changedPatchFiles } = await runFixPatchedDependencies({
    root: ROOT,
  });
  const output = Bun.env["GITHUB_OUTPUT"];
  if (output !== undefined && exitCode === 0) {
    if (changedPatchFiles.some((file) => /[|\r\n]/u.test(file))) {
      throw new PatchFixError("Invalid patch file path in autofix output");
    }
    appendFileSync(output, `allowed=${changedPatchFiles.join("|")}\n`);
  }
  process.exit(exitCode);
}
