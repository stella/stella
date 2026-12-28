import { panic, Result } from "better-result";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import * as v from "valibot";

import { repoRelativePath } from "@stll/portable-path";
import { createSha256, sha256Hex } from "@stll/sha256/bun";

import { withGenerationLock } from "./generation-lock";
import { untrackedPaths } from "./git-tracked-paths";
import { openInputHashMemo } from "./input-hash-memo";

const cacheManifestSchema = v.record(
  v.string(),
  v.pipe(v.string(), v.regex(/^[a-f0-9]{64}$/u)),
);
const GENERATED_OUTPUT_CACHE_IDENTITY_LIMIT = 2;
const ATOMIC_GENERATED_FILE_TEMP_SUFFIX =
  /\.[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.tmp$/u;

// Git-ignored files are build output and local state, never sources. Other
// tasks write them while a generator runs (a Rust test compiling into its
// target directory, for one), so hashing them would race those writers and
// refuse a clean generation. A checkout answers from its ignore rules; a
// source archive without one has only the caller's explicit exclusions.
// Directory mode names a wholly ignored directory once (`target/`)
// and, unlike `check-ignore`, accepts a tree that holds submodules.
const gitIgnoredPredicate = (root: string): ((file: string) => boolean) => {
  if (!existsSync(path.join(root, ".git"))) {
    return () => false;
  }
  const entries = untrackedPaths(root, { ignored: true, directory: true });
  const files = new Set(entries.filter((entry) => !entry.endsWith("/")));
  const directories = new Set(entries.filter((entry) => entry.endsWith("/")));
  return (file) => {
    if (files.has(file)) {
      return true;
    }
    for (
      let slash = file.indexOf("/");
      slash !== -1;
      slash = file.indexOf("/", slash + 1)
    ) {
      if (directories.has(file.slice(0, slash + 1))) {
        return true;
      }
    }
    return false;
  };
};

const generationLockPath = (root: string, name: string) =>
  path.join(root, ".cache/generated-output", `${name}.sqlite`);

// A generator removes its outputs before it writes the new ones. A check that
// reads them while another process may generate holds the generator's lock, so
// it sees one complete set.
export const withGeneratedOutputsAtRest = async <T>(
  { root, name }: { root: string; name: string },
  read: () => Promise<T>,
): Promise<T> => {
  const result = await withGenerationLock({
    lockPath: generationLockPath(root, name),
    run: read,
  });
  if (result.isErr()) {
    return panic(`Reading generated outputs failed: ${name}`, result.error);
  }
  return result.value;
};

type GeneratedOutputCacheOptions = {
  root: string;
  name: string;
  environment: string;
  inputs: readonly string[];
  outputs: readonly string[];
  generate: () => Promise<void>;
};

export const withGeneratedOutputCache = async ({
  root,
  name,
  environment,
  inputs,
  outputs,
  generate,
}: GeneratedOutputCacheOptions) => {
  const scan = (patterns: readonly string[]) =>
    [
      ...new Set(
        patterns.flatMap((pattern) => [
          ...new Bun.Glob(pattern).scanSync({ cwd: root, onlyFiles: true }),
        ]),
      ),
    ].toSorted();
  const generated = outputs.map((pattern) => new Bun.Glob(pattern));
  // A leading "!" excludes matches, as in Turbo inputs: files other tasks
  // write while this generator runs (package builds) are not its sources.
  const included = inputs.filter((pattern) => !pattern.startsWith("!"));
  const excluded = inputs
    .filter((pattern) => pattern.startsWith("!"))
    .map((pattern) => new Bun.Glob(pattern.slice(1)));
  const inputHash = () => {
    // Opened per hash: another generator may have remembered more meanwhile.
    const memo = openInputHashMemo(
      root,
      path.join(root, ".cache/generated-output/input-hashes.json"),
    );
    const hash = createSha256();
    hash.update(
      JSON.stringify([Bun.version, environment, name, inputs, outputs]),
    );
    const ignored = gitIgnoredPredicate(root);
    for (const file of scan(included)) {
      if (ignored(file)) {
        continue;
      }
      // Atomic generated-file writers use UUID-named siblings. A sibling of
      // an excluded output is no more a source than its final destination.
      const destination = file.replace(ATOMIC_GENERATED_FILE_TEMP_SUFFIX, "");
      if (
        generated.some((glob) => glob.match(file) || glob.match(destination)) ||
        excluded.some((glob) => glob.match(file) || glob.match(destination)) ||
        file.includes("/node_modules/") ||
        file.includes("/.cache/") ||
        file.includes("/.turbo/")
      ) {
        continue;
      }
      hash.update(JSON.stringify([file, memo.hash(file)]));
    }
    memo.save();
    return hash.digest("hex");
  };
  const cacheRoot = path.join(root, ".cache/generated-output", name);
  const prune = (currentIdentity: string) => {
    const entries = readdirSync(cacheRoot, { withFileTypes: true });
    const successful: { identity: string; completedAt: number }[] = [];
    for (const entry of entries) {
      if (!entry.isDirectory() || !/^[a-f0-9]{64}$/u.test(entry.name)) {
        continue;
      }
      const directory = path.join(cacheRoot, entry.name);
      const manifestPath = path.join(directory, "manifest.json");
      const inspection = Result.try(() => {
        if (!lstatSync(manifestPath).isFile()) {
          return undefined;
        }
        const parsed = v.safeParse(
          cacheManifestSchema,
          JSON.parse(readFileSync(manifestPath, "utf-8")),
        );
        if (!parsed.success) {
          return undefined;
        }
        const files = Object.keys(parsed.output);
        if (
          files.length === 0 ||
          !files.every(
            (file) =>
              generated.some((glob) => glob.match(file)) &&
              repoRelativePath(root, path.resolve(root, file)) === file &&
              lstatSync(path.join(directory, file)).isFile(),
          )
        ) {
          return undefined;
        }
        return statSync(manifestPath).mtimeMs;
      });
      if (inspection.isErr() || inspection.value === undefined) {
        rmSync(directory, { recursive: true, force: true });
        continue;
      }
      successful.push({ identity: entry.name, completedAt: inspection.value });
    }
    const keep = new Set([
      currentIdentity,
      ...successful
        .filter(({ identity }) => identity !== currentIdentity)
        .toSorted((left, right) => right.completedAt - left.completedAt)
        .slice(0, GENERATED_OUTPUT_CACHE_IDENTITY_LIMIT - 1)
        .map(({ identity }) => identity),
    ]);
    for (const { identity } of successful) {
      if (!keep.has(identity)) {
        rmSync(path.join(cacheRoot, identity), {
          recursive: true,
          force: true,
        });
      }
    }
  };
  const result = await withGenerationLock({
    lockPath: generationLockPath(root, name),
    run: async () => {
      // Hash under the lock: sources can change while another caller holds
      // it, and a hash taken before waiting would restore stale outputs.
      const identity = inputHash();
      const cache = path.join(cacheRoot, identity);
      const manifestPath = path.join(cache, "manifest.json");
      if (await Bun.file(manifestPath).exists()) {
        const manifest = v.parse(
          cacheManifestSchema,
          await Bun.file(manifestPath).json(),
        );
        const files = Object.keys(manifest);
        if (
          files.length === 0 ||
          !files.every(
            (file) =>
              generated.some((glob) => glob.match(file)) &&
              repoRelativePath(root, path.resolve(root, file)) === file,
          )
        ) {
          panic("Invalid generated output cache inventory");
        }
        const artifacts = files.map((file) => {
          const bytes = readFileSync(path.join(cache, file));
          if (sha256Hex(bytes) !== manifest[file]) {
            panic(`Generated cache output differs: ${file}`);
          }
          return { file, bytes };
        });
        for (const file of scan(outputs)) {
          if (!files.includes(file)) {
            rmSync(path.join(root, file));
          }
        }
        for (const { file, bytes } of artifacts) {
          const destination = path.join(root, file);
          if (
            (await Bun.file(destination).exists()) &&
            sha256Hex(readFileSync(destination)) === sha256Hex(bytes)
          ) {
            continue;
          }
          mkdirSync(path.dirname(destination), { recursive: true });
          writeFileSync(destination, bytes);
        }
        const now = new Date();
        utimesSync(manifestPath, now, now);
        prune(identity);
        console.error(`${name}: cached`);
        return;
      }
      const started = performance.now();
      rmSync(cache, { recursive: true, force: true });
      for (const file of scan(outputs)) {
        rmSync(path.join(root, file));
      }
      await generate();
      if (inputHash() !== identity) {
        panic(`Generator ${name} changed its source inputs`);
      }
      const files = scan(outputs);
      if (files.length === 0) {
        panic(`Generator ${name} wrote no outputs`);
      }
      for (const file of files) {
        const destination = path.join(cache, file);
        mkdirSync(path.dirname(destination), { recursive: true });
        writeFileSync(destination, readFileSync(path.join(root, file)));
      }
      writeFileSync(
        manifestPath,
        JSON.stringify(
          Object.fromEntries(
            files.map((file) => [
              file,
              sha256Hex(readFileSync(path.join(root, file))),
            ]),
          ),
        ),
      );
      prune(identity);
      console.error(
        `${name}: generated in ${Math.round(performance.now() - started)} ms`,
      );
    },
  });
  if (result.isErr()) {
    panic(`Generation failed: ${name}`, result.error);
  }
};
