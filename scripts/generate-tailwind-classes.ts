import { panic, Result } from "better-result";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import {
  mkdir,
  mkdtemp,
  open,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  utimes,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  cacheArtifactPaths,
  writeDeclarationAnswers,
  writeDesignSystemSnapshot,
} from "oxlint-tailwindcss";
import * as v from "valibot";

import { repoRelativePath } from "@stll/portable-path";

import oxlintConfig from "../oxlint.config.ts";
import { TAILWIND_CLASS_CACHE } from "../packages/scripts/src/generated-files";
import { hasPreparedGeneratedDirectory } from "../packages/scripts/src/prepared-generated-sources";
import { lintCommand } from "./lint-command.ts";

const repositoryRoot = path.resolve(import.meta.dir, "..");
const generatedCache = path.join(
  repositoryRoot,
  TAILWIND_CLASS_CACHE.directory,
);
const artifact = TAILWIND_CLASS_CACHE.file;
const staleLockAgeMs = 5 * 60_000;
const tailwindSettings = v.object({
  tailwindcss: v.object({
    entryPoint: v.array(
      v.object({
        files: v.pipe(v.string(), v.endsWith("/**")),
        use: v.string(),
      }),
    ),
  }),
});

/** Every tree the Tailwind rules lint and the stylesheet each one uses. */
export const tailwindEntryPoints = v
  .parse(tailwindSettings, oxlintConfig.settings)
  .tailwindcss.entryPoint.map(({ files, use }) => ({
    root: files.slice(0, -"/**".length),
    stylesheet: use,
  }));
const lintTargets = tailwindEntryPoints.map(({ root }) => root);
const stylesheets = [
  ...new Set(tailwindEntryPoints.map(({ stylesheet }) => stylesheet)),
].toSorted();

const lintReport = v.object({
  diagnostics: v.array(v.object({ message: v.string() })),
});

/**
 * The diagnostics that mean the Tailwind rules did not run: the design system
 * or its cache was unavailable, or the Tailwind plugin itself threw. Findings
 * of other rules are left to the lint jobs that enforce them.
 */
export const tailwindFailureMessages = (
  messages: readonly string[],
): string[] =>
  [
    ...new Set(
      messages.filter(
        (message) =>
          message.includes("tailwind design system not loaded") ||
          (message.includes("Error running JS plugin") &&
            message.includes("oxlint-tailwindcss")),
      ),
    ),
  ].toSorted();

/**
 * How long one oxlint pass over the Tailwind sources may run. A pass takes
 * well under a minute on a CI runner; one still running after this has
 * stalled, and is stopped so the step fails instead of hanging.
 */
export const lintPassTimeoutMs = 5 * 60_000;

/** The prefix of the Tailwind plugin's debug lines (`DEBUG=oxlint-tailwindcss`). */
export const pluginProgressPrefix = "[oxlint-tailwindcss]";
/** How many of the plugin's latest debug lines a stalled pass reports. */
export const progressTailLines = 40;

/**
 * Forwards a pass's stderr, keeping the plugin's debug lines out of the log
 * and only the latest `progressTailLines` of them in memory: they are the
 * pass's progress, worth printing only when it stalls.
 */
const collectProgress = async (
  stderr: ReadableStream<Uint8Array>,
  tail: string[],
) => {
  const decoder = new TextDecoder();
  let pending = "";
  const take = (line: string) => {
    if (!line.startsWith(pluginProgressPrefix)) {
      process.stderr.write(`${line}\n`);
      return;
    }
    tail.push(line);
    if (tail.length > progressTailLines) {
      tail.shift();
    }
  };
  for await (const chunk of stderr) {
    pending += decoder.decode(chunk, { stream: true });
    const lines = pending.split("\n");
    pending = lines.pop() ?? "";
    for (const line of lines) {
      take(line);
    }
  }
  if (pending !== "") {
    take(pending);
  }
};

/** The cache directory's entries with sizes and ages, to show what a stalled pass had written. */
const describeCacheDirectory = async (directory: string | undefined) => {
  if (directory === undefined) {
    return "no cache directory set";
  }
  const entries = await readdir(directory).catch(() => null);
  if (entries === null) {
    return `${directory} is missing`;
  }
  if (entries.length === 0) {
    return `${directory} is empty`;
  }
  const now = Date.now();
  const described = await Promise.all(
    entries.toSorted().map(async (name) => {
      const info = await stat(path.join(directory, name)).catch(() => null);
      return info === null
        ? `${name} (gone)`
        : `${name} ${info.size} bytes, ${Math.round((now - info.mtimeMs) / 1000)} s old`;
    }),
  );
  return described.join("\n");
};

/**
 * What a process's threads are waiting in, for a stall message: each
 * thread's name, scheduler state and kernel wait channel, from /proc.
 */
export const describeThreads = (pid: number) => {
  const readProc = (file: string) => {
    try {
      return readFileSync(file, "utf-8");
    } catch {
      // The process or thread can exit while it is being read.
      return "";
    }
  };
  let tasks: string[];
  try {
    tasks = readdirSync(`/proc/${pid}/task`);
  } catch {
    return "its threads could not be read on this system";
  }
  const states = new Map<string, number>();
  for (const task of tasks) {
    const directory = `/proc/${pid}/task/${task}`;
    const taskStat = readProc(`${directory}/stat`);
    const wchan = readProc(`${directory}/wchan`);
    const name = taskStat.slice(
      taskStat.indexOf("(") + 1,
      taskStat.lastIndexOf(")"),
    );
    const state = taskStat.slice(taskStat.lastIndexOf(")") + 2).charAt(0);
    const key = `${name} ${state}${wchan === "" || wchan === "0" ? "" : ` in ${wchan}`}`;
    states.set(key, (states.get(key) ?? 0) + 1);
  }
  return `its ${tasks.length} threads were ${[...states]
    .toSorted(([left], [right]) => (left < right ? -1 : 1))
    .map(([key, count]) => `${count}x ${key}`)
    .join(", ")}`;
};

/**
 * Runs one lint pass and returns its exit code and report. The report is read
 * while the pass runs, so a large one cannot fill the pipe and block it. A
 * pass still running after `timeoutMs` is killed and fails generation with a
 * message naming the pass, how much of its report it had written, what its
 * threads were waiting in, its last plugin progress lines and the cache
 * directory's state, so the stall can be diagnosed from the log.
 */
export const runLintPass = async (
  command: readonly string[],
  {
    env,
    pass,
    timeoutMs = lintPassTimeoutMs,
  }: {
    env: Record<string, string | undefined>;
    pass: string;
    timeoutMs?: number;
  },
): Promise<{ exitCode: number; stdout: string }> => {
  const child = Bun.spawn([...command], {
    cwd: repositoryRoot,
    env,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const chunks: Uint8Array[] = [];
  const reading = (async () => {
    for await (const chunk of child.stdout) {
      chunks.push(chunk);
    }
  })();
  const progress: string[] = [];
  const stderr = collectProgress(child.stderr, progress);
  const stall: { threads?: string } = {};
  const timer = setTimeout(() => {
    stall.threads = describeThreads(child.pid);
    child.kill("SIGKILL");
  }, timeoutMs);
  const exitCode = await child.exited;
  clearTimeout(timer);
  await reading;
  await stderr;
  const stdout = Buffer.concat(chunks);
  if (stall.threads !== undefined) {
    panic(
      [
        `Tailwind cache generation (scripts/generate-tailwind-classes.ts --write): the ${pass} oxlint pass was still running after ${timeoutMs / 1000} s and was stopped. It had written ${stdout.byteLength} bytes of its report, and ${stall.threads}. Generation starts no Tailwind worker in a lint pass, so the pass was not waiting on one. Run the command locally to reproduce: ${command.join(" ")}`,
        `Last plugin progress (${progress.length} lines):`,
        progress.length === 0 ? "(none)" : progress.join("\n"),
        "Cache directory:",
        await describeCacheDirectory(env["OXLINT_TAILWINDCSS_CACHE_DIR"]),
      ].join("\n"),
    );
  }
  return { exitCode, stdout: stdout.toString("utf-8") };
};

/**
 * Fails generation with `what` once `work` has run as long as a lint pass may.
 * The work runs in this thread, so it holds no lock and waits on no other
 * thread; this only names it if it never settles.
 */
const withinPassTime = async <T>(what: string, work: Promise<T>) => {
  const timer: { id?: ReturnType<typeof setTimeout> } = {};
  try {
    return await Promise.race([
      work,
      new Promise<never>((_resolve, reject) => {
        timer.id = setTimeout(() => {
          reject(
            new Error(
              `Tailwind cache generation (scripts/generate-tailwind-classes.ts --write): ${what} had not finished after ${lintPassTimeoutMs / 1000} s.`,
            ),
          );
        }, lintPassTimeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer.id);
  }
};

/**
 * Lints every Tailwind entry point and returns why its rules did not run. The
 * pass runs only the Tailwind rules (lint/tailwind/oxlint.config.ts), which ask the
 * design system for the same classes as the repository lint. Bun runs the
 * linter directly, so a timeout ends the whole pass.
 */
const tailwindFailures = async (
  env: Record<string, string | undefined>,
  pass: string,
  targets: readonly string[],
) => {
  const { exitCode, stdout } = await runLintPass(
    lintCommand({ config: "tailwind" }, ["--format", "json", ...targets]),
    // The plugin's debug lines are the pass's progress; runLintPass keeps
    // them out of the log unless the pass stalls.
    { env: { ...env, DEBUG: "oxlint-tailwindcss" }, pass },
  );
  // oxlint exits 1 when it reports findings; anything else is a crash.
  if (exitCode !== 0 && exitCode !== 1) {
    panic(`oxlint exited with ${exitCode} while linting the Tailwind sources.`);
  }
  return tailwindFailureMessages(
    v
      .parse(lintReport, JSON.parse(stdout))
      .diagnostics.map(({ message }) => message),
  );
};

const collectedLine = v.object({
  cssPath: v.string(),
  classes: v.array(v.string()),
});

/**
 * The classes a collecting lint pass found without a declaration answer, by
 * stylesheet, from the lines the plugin appended (one JSON object per line).
 * Sorted, so the answers are computed and written in the same order every run.
 */
export const parseCollectedClasses = (text: string) => {
  const byStylesheet = new Map<string, Set<string>>();
  for (const line of text.split("\n")) {
    if (line.trim() === "") {
      continue;
    }
    const { cssPath, classes } = v.parse(collectedLine, JSON.parse(line));
    const known = byStylesheet.get(cssPath) ?? new Set<string>();
    for (const name of classes) {
      known.add(name);
    }
    byStylesheet.set(cssPath, known);
  }
  return new Map(
    [...byStylesheet]
      .toSorted(([left], [right]) => (left < right ? -1 : 1))
      .map(([cssPath, classes]) => [cssPath, [...classes].toSorted()]),
  );
};

/**
 * Lint passes per generation. A pass asks only about classes in the sources,
 * so the second normally finds every answer; a pass still missing answers
 * after this many means they do not converge.
 */
const collectingPassLimit = 4;

type GenerationScope = {
  targets: readonly string[];
  sheets: readonly string[];
  /** Where compiled design systems are kept between runs; absent to always compile. */
  snapshots?: string | undefined;
};

/** Snapshots kept per clone: each is a few MB, and a branch uses one per stylesheet. */
export const keptSnapshots = 16;

/**
 * The clone's snapshot store, shared by its worktrees. A snapshot's name hashes
 * everything its design system is built from, so equal names mean equal
 * content. Absent outside a git checkout.
 */
const sharedSnapshots = (): string | undefined => {
  const git = Bun.spawnSync(
    ["git", "rev-parse", "--path-format=absolute", "--git-common-dir"],
    { cwd: repositoryRoot, stderr: "ignore" },
  );
  const directory = git.stdout.toString().trim();
  return git.success && directory !== ""
    ? path.join(directory, "tailwind-snapshots")
    : undefined;
};

const snapshotShape = v.looseObject({
  validClasses: v.array(v.unknown()),
  componentClasses: v.array(v.unknown()),
});

/** Copies a kept snapshot to `target`; false when there is no usable one. */
const restoreSnapshot = async (kept: string, target: string) => {
  try {
    const text = await readFile(kept, "utf-8");
    v.parse(snapshotShape, JSON.parse(text));
    await Bun.write(target, text);
    const now = new Date();
    await utimes(kept, now, now);
    return true;
  } catch {
    // Missing, unreadable or damaged: compile it instead.
    return false;
  }
};

/** Keeps a snapshot for later runs and drops the ones unused for longest. */
const keepSnapshot = async (source: string, directory: string) => {
  const name = path.basename(source);
  const partial = path.join(directory, `.${name}.${process.pid}.tmp`);
  try {
    await mkdir(directory, { recursive: true });
    await Bun.write(partial, await readFile(source, "utf-8"));
    await rename(partial, path.join(directory, name));
    const kept = await Promise.all(
      (await readdir(directory))
        .filter((entry) => /^[a-f0-9]{32}\.json$/u.test(entry))
        .map(async (entry) => {
          const file = path.join(directory, entry);
          return { file, used: (await stat(file)).mtimeMs };
        }),
    );
    const unused = kept
      .toSorted((left, right) => right.used - left.used)
      .slice(keptSnapshots);
    await Promise.all(
      unused.map(async ({ file }) => await rm(file, { force: true })),
    );
  } catch {
    // The store only saves time; lint has its own copy.
    await rm(partial, { force: true }).catch(() => undefined);
  }
};

/**
 * Fills `cacheDirectory` from nothing with exactly what the sources need.
 *
 * Generation starts no Tailwind worker thread. A lint pass that starts them
 * blocks oxlint's only JavaScript thread on each worker's answer, and that is
 * the pass that stalled. The snapshots and declaration answers are computed
 * here instead, in this script's own thread. Every lint pass is read-only, as
 * repository lint is, and writes down the classes it has no answer for; those
 * are answered and the pass runs again, until one finds every answer. That
 * last pass is the read-only check that lint can use the cache.
 */
const generate = async (
  cacheDirectory: string,
  { targets, sheets, snapshots }: GenerationScope,
) => {
  await rm(cacheDirectory, { recursive: true, force: true });
  await mkdir(cacheDirectory, { recursive: true });
  for (const stylesheet of sheets) {
    const name = path.basename(
      cacheArtifactPaths(path.resolve(repositoryRoot, stylesheet)).json,
    );
    if (
      snapshots !== undefined &&
      (await restoreSnapshot(
        path.join(snapshots, name),
        path.join(cacheDirectory, name),
      ))
    ) {
      continue;
    }
    const snapshot = await withinPassTime(
      `compiling the design system of ${stylesheet}`,
      writeDesignSystemSnapshot(
        path.resolve(repositoryRoot, stylesheet),
        cacheDirectory,
      ),
    );
    // Timings differ on every compile; the cache keeps only the answers.
    const value = JSON.parse(await readFile(snapshot, "utf-8"));
    delete value.timings;
    await Bun.write(snapshot, `${JSON.stringify(value)}\n`);
    if (snapshots !== undefined) {
      await keepSnapshot(snapshot, snapshots);
    }
  }
  const collected = path.join(cacheDirectory, "collected-classes.jsonl");
  const env = {
    ...process.env,
    OXLINT_TAILWINDCSS_CACHE_DIR: cacheDirectory,
    OXLINT_TAILWINDCSS_CACHE_READ_ONLY: "1",
    OXLINT_TAILWINDCSS_CACHE_COLLECT: collected,
  };
  for (let round = 1; ; round += 1) {
    await rm(collected, { force: true });
    const failures = await tailwindFailures(env, `read-only ${round}`, targets);
    if (failures.length > 0) {
      panic(
        `Tailwind rules failed while generating the cache:\n${failures.join("\n")}`,
      );
    }
    const missing = parseCollectedClasses(
      await readFile(collected, "utf-8").catch(() => ""),
    );
    if (missing.size === 0) {
      break;
    }
    if (round === collectingPassLimit) {
      panic(
        `Read-only lint misses answers in the generated Tailwind cache after ${round} passes: ${[
          ...missing,
        ]
          .map(
            ([cssPath, classes]) =>
              `${repoRelativePath(repositoryRoot, cssPath)} (${classes.slice(0, 5).join(" ")})`,
          )
          .join(", ")}`,
      );
    }
    for (const [cssPath, classes] of missing) {
      await withinPassTime(
        `answering ${classes.length} classes for ${repoRelativePath(repositoryRoot, cssPath)}`,
        writeDeclarationAnswers(cssPath, classes, cacheDirectory),
      );
    }
  }
  for (const name of await readdir(cacheDirectory)) {
    if (!artifact.test(name)) {
      await rm(path.join(cacheDirectory, name), {
        recursive: true,
        force: true,
      });
    }
  }
};

/** A partial cache must never be published as a full generation or replace another writer's answers. */
export const withFileLintCache = async <T>(
  files: readonly string[],
  env: NodeJS.ProcessEnv,
  run: (environment: NodeJS.ProcessEnv) => T | Promise<T>,
  snapshots?: string,
): Promise<T> => {
  const sheets = new Set<string>();
  const targets: string[] = [];
  for (const file of files) {
    const relative = repoRelativePath(
      repositoryRoot,
      path.resolve(repositoryRoot, file),
    );
    const entry = tailwindEntryPoints.find(({ root }) =>
      relative.startsWith(`${root}/`),
    );
    if (entry === undefined || !/\.[cm]?[jt]sx?$/u.test(relative)) {
      continue;
    }
    if (
      !statSync(path.join(repositoryRoot, relative), {
        throwIfNoEntry: false,
      })?.isFile()
    ) {
      continue;
    }
    targets.push(relative);
    sheets.add(entry.stylesheet);
  }
  const directory = env["OXLINT_TAILWINDCSS_CACHE_DIR"] ?? generatedCache;
  if (
    [...sheets].every((sheet) => {
      const name = path.basename(
        cacheArtifactPaths(path.resolve(repositoryRoot, sheet)).json,
      );
      return existsSync(path.join(directory, name));
    })
  ) {
    return run(env);
  }

  const scratch = await mkdtemp(path.join(tmpdir(), "tailwind-lint-"));
  try {
    await generate(path.join(scratch, "cache"), {
      targets,
      sheets: [...sheets],
      snapshots: snapshots ?? sharedSnapshots(),
    });
    return await run({
      ...env,
      OXLINT_TAILWINDCSS_CACHE_DIR: path.join(scratch, "cache"),
      OXLINT_TAILWINDCSS_CACHE_READ_ONLY: "1",
    });
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
};

/** Cache artifacts by file name. */
export type CacheFiles = ReadonlyMap<string, string>;

const readCache = async (directory: string): Promise<CacheFiles> => {
  const files = new Map<string, string>();
  try {
    for (const name of (await readdir(directory)).toSorted()) {
      if (artifact.test(name)) {
        files.set(name, await readFile(path.join(directory, name), "utf-8"));
      }
    }
  } catch {
    // A missing cache directory holds no artifacts.
  }
  return files;
};

const isDeclarationShard = (name: string) => name.includes(".decl-");

/** Class token → its answer as JSON; own properties only, so any token is safe. */
const answersOf = (text: string | undefined) => {
  if (text === undefined) {
    return new Map<string, string>();
  }
  const parsed: unknown = JSON.parse(text);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return new Map<string, string>();
  }
  return new Map(
    Object.entries(parsed).map(([token, answer]) => [
      token,
      JSON.stringify(answer),
    ]),
  );
};

/**
 * Why the generated cache cannot serve lint, decided without compiling. The
 * plugin names each snapshot by the hash of what compiles it (the stylesheet
 * and its imports, including workspace stylesheets imported by package name
 * such as `@stll/ui/theme.css`, the installed packages' versions, the Tailwind
 * engine and the plugin's precompute script), so a committed file of that name
 * is current.
 * A class without an answer fails every read-only lint that meets it.
 */
export const snapshotProblems = (committed: ReadonlySet<string>) =>
  [
    ...new Set(
      tailwindEntryPoints.flatMap(({ stylesheet }) => {
        const name = path.basename(
          cacheArtifactPaths(path.resolve(repositoryRoot, stylesheet)).json,
        );
        return committed.has(name)
          ? []
          : [`- ${stylesheet}: design-system snapshot ${name} missing`];
      }),
    ),
  ].toSorted();

/** The cache check: digests only, so it never starts lint or a worker. */
export const checkCache = async () => {
  try {
    return snapshotProblems(new Set(await readdir(generatedCache)));
  } catch {
    return snapshotProblems(new Set());
  }
};

/**
 * A cache merged after generation. Fresh answers win; an answer the
 * sources no longer use stays, because a concurrent change may use that class
 * again; only artifacts of a snapshot that is no longer generated go.
 */
export const mergeCache = (
  existing: CacheFiles,
  generated: CacheFiles,
): Map<string, string> => {
  const currentSnapshots = new Set(
    [...generated.keys()].map((name) => name.slice(0, 32)),
  );
  const merged = new Map<string, string>();
  for (const [name, text] of existing) {
    if (isDeclarationShard(name) && currentSnapshots.has(name.slice(0, 32))) {
      merged.set(name, text);
    }
  }
  for (const [name, text] of generated) {
    if (!isDeclarationShard(name)) {
      merged.set(name, text);
      continue;
    }
    const answers = answersOf(merged.get(name));
    for (const [token, answer] of answersOf(text)) {
      answers.set(token, answer);
    }
    // Code-unit order, so the bytes do not depend on the machine's locale.
    const sorted = [...answers].toSorted(([left], [right]) =>
      left < right ? -1 : 1,
    );
    merged.set(
      name,
      `${JSON.stringify(
        Object.fromEntries(
          sorted.map(([token, answer]) => [token, JSON.parse(answer)]),
        ),
      )}\n`,
    );
  }
  return merged;
};

const lockValue = (value: unknown) => {
  if (
    typeof value !== "object" ||
    value === null ||
    !("createdAt" in value) ||
    typeof value.createdAt !== "number" ||
    !("pid" in value) ||
    typeof value.pid !== "number" ||
    !("token" in value) ||
    typeof value.token !== "string"
  ) {
    return undefined;
  }
  return { createdAt: value.createdAt, pid: value.pid, token: value.token };
};

/**
 * Takes the writer lock. Returns the writers this call waited behind that
 * took the lock after `requestedAt`: each generated from sources at least as
 * new as this call's.
 */
const acquireLock = async (
  cacheLock: string,
  token: string,
  requestedAt: number,
): Promise<ReadonlySet<string>> => {
  const waitedBehind = new Set<string>();
  while (true) {
    try {
      const lock = await open(cacheLock, "wx");
      await lock.writeFile(
        JSON.stringify({ createdAt: Date.now(), pid: process.pid, token }),
      );
      await lock.close();
      break;
    } catch (error) {
      if (
        !(error instanceof Error) ||
        !("code" in error) ||
        error.code !== "EEXIST"
      ) {
        throw error;
      }
      let staleToken: string | undefined;
      try {
        const value = lockValue(JSON.parse(await readFile(cacheLock, "utf-8")));
        if (value && Date.now() - value.createdAt > staleLockAgeMs) {
          staleToken = value.token;
        } else if (value) {
          try {
            process.kill(value.pid, 0);
            if (value.createdAt >= requestedAt) {
              waitedBehind.add(value.token);
            }
          } catch {
            staleToken = value.token;
          }
        }
      } catch {
        // A writer may be between creating and filling its lock file.
      }
      if (staleToken !== undefined) {
        const current = lockValue(
          JSON.parse(await readFile(cacheLock, "utf-8")),
        );
        if (current?.token === staleToken) {
          await rm(cacheLock, { force: true });
        }
      } else {
        await Bun.sleep(50);
      }
    }
  }
  return waitedBehind;
};

/**
 * Not a cache artifact: names the writer whose generation the cache holds,
 * so a writer that waited behind it can tell that generation succeeded. Like
 * every file in the cache, it is compact JSON.
 */
const lastWriterFile = (cacheDirectory: string) =>
  path.join(cacheDirectory, ".last-writer.json");

const LAST_WRITER = v.object({ token: v.string() });

const lastWriter = async (cacheDirectory: string) => {
  const text = await readFile(lastWriterFile(cacheDirectory), "utf-8").catch(
    () => undefined,
  );
  const parsed =
    text === undefined
      ? undefined
      : v.safeParse(
          LAST_WRITER,
          Result.try((): unknown => JSON.parse(text)).unwrapOr(undefined),
        );
  return parsed?.success === true ? parsed.output.token : undefined;
};

const writeLastWriter = async (cacheDirectory: string, token: string) => {
  await Bun.write(
    lastWriterFile(cacheDirectory),
    `${JSON.stringify({ token })}\n`,
  );
};

/** Generates the cache and publishes what changed, one artifact at a time. */
const generateAndPublish = async (cacheDirectory: string) => {
  const temporaryRoot = await mkdtemp(
    path.join(path.dirname(cacheDirectory), ".tailwind-cache-build-"),
  );
  try {
    await generate(temporaryRoot, {
      targets: lintTargets,
      sheets: stylesheets,
    });
    const generated = await readCache(temporaryRoot);
    const merged = mergeCache(await readCache(cacheDirectory), generated);
    const current = await readCache(cacheDirectory);
    if (
      current.size === merged.size &&
      [...merged].every(([name, text]) => current.get(name) === text)
    ) {
      return;
    }
    await mkdir(cacheDirectory, { recursive: true });
    for (const [name, text] of merged) {
      const temporaryFile = path.join(temporaryRoot, `.publish-${name}`);
      await Bun.write(temporaryFile, text);
      await rename(temporaryFile, path.join(cacheDirectory, name));
    }
    for (const name of await readdir(cacheDirectory)) {
      if (artifact.test(name) && !merged.has(name)) {
        await rm(path.join(cacheDirectory, name), { force: true });
      }
    }
  } finally {
    await rm(temporaryRoot, { recursive: true, force: true });
  }
};

export const writeCache = async (cacheDirectory = generatedCache) => {
  const cacheLock = `${cacheDirectory}.lock`;
  const token = `${process.pid}:${crypto.randomUUID()}`;
  const requestedAt = Date.now();
  const waitedBehind = await acquireLock(cacheLock, token, requestedAt);
  try {
    // A writer that took the lock after this call asked for it read sources
    // at least as new as this call's; once it succeeded, its cache serves
    // this call, and compiling again would only repeat its work.
    const previous = await lastWriter(cacheDirectory);
    if (previous !== undefined && waitedBehind.has(previous)) {
      return;
    }
    await generateAndPublish(cacheDirectory);
    await mkdir(cacheDirectory, { recursive: true });
    await writeLastWriter(cacheDirectory, token);
  } finally {
    try {
      const current: unknown = JSON.parse(await readFile(cacheLock, "utf-8"));
      if (
        typeof current === "object" &&
        current !== null &&
        "token" in current &&
        current.token === token
      ) {
        await rm(cacheLock, { force: true });
      }
    } catch {
      // The lock was already removed or replaced after becoming stale.
    }
  }
};

const check = async () => {
  const problems = await checkCache();
  if (problems.length > 0) {
    process.stderr.write(
      `Tailwind cache is missing or stale:\n${problems.join("\n")}\nRun bun scripts/generate-tailwind-classes.ts --write.\n`,
    );
    process.exitCode = 1;
  }
};

if (import.meta.main) {
  const mode = process.argv[2];
  if (mode === "--write") {
    // A CI consumer restored the cache the generated-sources producer filled
    // for this exact tree. Filling it again would repeat the heaviest pass of
    // the lint jobs beside their type-aware lint, which stalled on CI runners.
    if (
      !hasPreparedGeneratedDirectory(
        repositoryRoot,
        TAILWIND_CLASS_CACHE.directory,
      )
    ) {
      await writeCache();
    }
  } else if (mode === "--check") {
    await check();
  } else {
    panic("Usage: generate-tailwind-classes.ts --write|--check");
  }
}
