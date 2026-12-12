import { lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { untrackedPaths } from "../packages/scripts/src/git-tracked-paths";

type GeneratorCommand = {
  command: readonly string[];
  environment: Readonly<Record<string, string>>;
  services: readonly string[];
  prerequisites: readonly string[];
};

type GeneratorDefinition =
  | (GeneratorCommand & {
      verify: "outputs";
      outputs: readonly string[];
      /** Whether the generator may remove a tracked output it no longer writes. */
      allowDeletions: boolean;
    })
  // A re-stamp writes no fixed set of files: it moves migrations and every
  // file named after them, and rewrites their names wherever they appear. Its
  // check admits exactly those moves and rewrites (assertRestampTree).
  | (GeneratorCommand & {
      verify: "migration-restamp";
      /** The ref the re-stamp stamps after; its migrations never move. */
      base: string;
    });

export const PR_GENERATORS = {
  "migration-restamp": {
    command: [
      "bun",
      "scripts/migration-restamp.ts",
      "--write",
      "--base",
      "origin/main",
    ],
    environment: {},
    services: [],
    prerequisites: [],
    verify: "migration-restamp",
    base: "origin/main",
  },
  "query-plan-contracts": {
    command: [
      "bun",
      "--no-env-file",
      "--cwd=apps/api",
      "test",
      "--preload",
      "./src/tests/setup-env.ts",
      "./src/tests/query-plans/query-plans.db.test.ts",
    ],
    environment: { STELLA_UPDATE_PLAN_CONTRACTS: "1" },
    services: [],
    prerequisites: ["cli-runtime", "capability-runtime"],
    verify: "outputs",
    outputs: [
      "apps/api/src/tests/query-plans/contracts.json",
      "apps/api/src/tests/query-plans/workspace-rls-plan.fixture.json",
    ],
    allowDeletions: false,
  },
  // The recorded-conversation suites run on the embedded PGlite fixture, as
  // the API test shards that replay these recordings do, so the recordings
  // need no external services. The recorder deletes a recording whose
  // scenario is gone, so this generator alone may remove an output.
  "chat-transcripts": {
    command: ["bun", "--cwd=apps/api", "run", "gen:chat-transcripts"],
    environment: {},
    services: [],
    prerequisites: [],
    verify: "outputs",
    outputs: [
      "apps/web/src/components/chat/__fixtures__/recorded-conversations/*.gen.json",
    ],
    allowDeletions: true,
  },
} as const satisfies Record<string, GeneratorDefinition>;

// These controls run before installation, so errors are tagged without a dependency.
export class PrRegenerationRefusalError extends Error {
  override name = "PrRegenerationRefusalError";
  readonly _tag = "PrRegenerationRefusalError";
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const isStrings = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((entry) => typeof entry === "string");

export const selectedGenerator = (id: string) => {
  const entry = Object.entries(PR_GENERATORS).find(([name]) => name === id);
  if (entry === undefined) {
    throw new PrRegenerationRefusalError("Unknown regeneration generator");
  }
  return entry[1];
};

type TargetOptions = {
  pullRequest: unknown;
  number: string;
  repository: string;
  ref: string;
  runSha: string;
};

export const regenerationTarget = ({
  pullRequest: pull,
  number,
  repository,
  ref,
  runSha,
}: TargetOptions) => {
  if (!/^[1-9][0-9]*$/u.test(number) || !Number.isSafeInteger(Number(number))) {
    throw new PrRegenerationRefusalError("Invalid pull request number");
  }
  if (
    !isRecord(pull) ||
    pull["number"] !== Number(number) ||
    pull["state"] !== "open" ||
    !isRecord(pull["head"]) ||
    !isRecord(pull["head"]["repo"]) ||
    !isRecord(pull["base"]) ||
    !isRecord(pull["base"]["repo"])
  ) {
    throw new PrRegenerationRefusalError("Expected an open pull request");
  }
  if (
    pull["head"]["repo"]["full_name"] !== repository ||
    pull["base"]["repo"]["full_name"] !== repository
  ) {
    throw new PrRegenerationRefusalError("Fork pull requests are not eligible");
  }
  if (
    typeof pull["base"]["repo"]["default_branch"] !== "string" ||
    pull["base"]["repo"]["default_branch"].length === 0 ||
    typeof pull["head"]["ref"] !== "string" ||
    pull["head"]["ref"].length === 0 ||
    /[\r\n\0]/u.test(pull["head"]["ref"]) ||
    pull["head"]["ref"] === pull["base"]["repo"]["default_branch"] ||
    ref !== `refs/heads/${pull["head"]["ref"]}`
  ) {
    throw new PrRegenerationRefusalError(
      "Dispatch must run on the pull request branch",
    );
  }
  if (
    typeof pull["head"]["sha"] !== "string" ||
    !/^[a-f0-9]{40}$/u.test(pull["head"]["sha"]) ||
    pull["head"]["sha"] !== runSha
  ) {
    throw new PrRegenerationRefusalError(
      "Pull request head changed; dispatch the current head",
    );
  }
  return { head: pull["head"]["sha"], branch: pull["head"]["ref"] };
};

// Every generator output is a path of visible ASCII segments; a traversal,
// separator, control character or hidden name is refused before matching,
// since an output glob such as `**` would admit it.
const PLAIN_PATH =
  /^(?:[A-Za-z0-9_@+-][A-Za-z0-9._@+-]*\/)*[A-Za-z0-9_@+-][A-Za-z0-9._@+-]*$/u;

const assertPlainPaths = (files: readonly string[]) => {
  const irregular = files.filter((file) => !PLAIN_PATH.test(file));
  if (irregular.length > 0) {
    throw new PrRegenerationRefusalError(
      `Generated paths must be plain repository paths: ${irregular.map((file) => JSON.stringify(file)).join(", ")}`,
    );
  }
};

const outputGenerator = (generator: string) => {
  const selected = selectedGenerator(generator);
  if (selected.verify !== "outputs") {
    throw new PrRegenerationRefusalError(
      `${generator} has no fixed outputs; its changes are checked as moves`,
    );
  }
  return selected;
};

export const assertOutputPaths = (
  generator: string,
  files: readonly string[],
) => {
  const selected = outputGenerator(generator);
  assertPlainPaths(files);
  // The same matcher as the generated-file registry, which owns these globs.
  const globs = selected.outputs.map((output) => new Bun.Glob(output));
  const unexpected = files.filter(
    (file) => !globs.some((glob) => glob.match(file)),
  );
  if (unexpected.length > 0) {
    throw new PrRegenerationRefusalError(
      `Changes outside generator outputs: ${unexpected.join(", ")}`,
    );
  }
};

export const assertRequiredServices = (
  required: readonly string[],
  available: unknown,
) => {
  if (available !== null && !isRecord(available)) {
    throw new PrRegenerationRefusalError("Invalid job service metadata");
  }
  const names = new Set(Object.keys(available ?? {}));
  const missing = required.filter((name) => !names.has(name));
  if (missing.length > 0) {
    throw new PrRegenerationRefusalError(
      `Generator requires unavailable services: ${missing.join(", ")}`,
    );
  }
};

const gitEnvironment = () =>
  Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")),
  );
const gitBytes = (root: string, args: readonly string[]) => {
  const result = Bun.spawnSync(["git", "-C", root, ...args], {
    env: gitEnvironment(),
    stdout: "pipe",
    stderr: "pipe",
  });
  if (result.exitCode !== 0) {
    throw new PrRegenerationRefusalError(
      `Git inspection failed: ${result.stderr.toString()}`,
    );
  }
  return result.stdout;
};
const gitRead = (root: string, args: readonly string[]) =>
  gitBytes(root, args).toString();

const textOf = (bytes: Uint8Array) => {
  if (bytes.includes(0)) {
    return undefined;
  }
  try {
    // The re-stamp keeps a byte order mark, so the comparison keeps it too.
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
      bytes,
    );
  } catch {
    return undefined;
  }
};

const MIGRATIONS = "apps/api/drizzle";
const MIGRATION_NAME = /^([0-9]{14})_(.+)$/u;

/**
 * Pairs each migration the branch adds with the name the re-stamp gave it.
 * The branch's migrations are the ones its head holds and the base does not.
 * The re-stamp keeps their order and their SQL and stamps each one after the
 * base's newest (a stale stamp moves later, a far-future one back toward the
 * clock), so the n-th added name at the head pairs with the n-th added name
 * on disk. A base migration never moves: it stays where the head has it.
 */
const restampMoves = ({
  baseDirectories,
  headDirectories,
  diskDirectories,
  headSql,
  diskSql,
}: {
  baseDirectories: ReadonlySet<string>;
  headDirectories: readonly string[];
  diskDirectories: readonly string[];
  headSql: (name: string) => Uint8Array | undefined;
  diskSql: (name: string) => Uint8Array | undefined;
}) => {
  const from = headDirectories
    .filter((name) => !baseDirectories.has(name))
    .toSorted();
  const to = diskDirectories
    .filter((name) => !baseDirectories.has(name))
    .toSorted();
  if (from.length !== to.length) {
    throw new PrRegenerationRefusalError(
      `Re-stamp did not move each added migration to one new name: ${[...from, ...to].join(", ")}`,
    );
  }
  let newestBase = "";
  for (const name of baseDirectories) {
    const stamp = MIGRATION_NAME.exec(name)?.[1];
    if (stamp !== undefined && stamp > newestBase) {
      newestBase = stamp;
    }
  }
  const moves = new Map<string, string>();
  for (const [index, oldName] of from.entries()) {
    const newName = to[index] ?? "";
    const before = MIGRATION_NAME.exec(oldName);
    const after = MIGRATION_NAME.exec(newName);
    const sql = headSql(oldName);
    const movedSql = diskSql(newName);
    if (
      before === null ||
      after === null ||
      before[2] !== after[2] ||
      (after[1] ?? "") <= newestBase ||
      sql === undefined ||
      movedSql === undefined ||
      !Buffer.from(sql).equals(movedSql)
    ) {
      throw new PrRegenerationRefusalError(
        `Re-stamp must keep ${oldName}'s name, order and SQL and stamp it after the base's newest migration (${newestBase})`,
      );
    }
    if (newName !== oldName) {
      moves.set(oldName, newName);
    }
  }
  return moves;
};

/**
 * Every file the head names after a moved migration, or whose text names one,
 * must be among the changes, so the re-stamp is whole as well as exact.
 */
const assertNoOldName = ({
  root,
  head,
  names,
  oldNames,
  changed,
  tracked,
  movedPath,
}: {
  root: string;
  head: string;
  names: readonly string[];
  oldNames: RegExp;
  changed: readonly string[];
  tracked: ReadonlySet<string>;
  movedPath: (file: string) => string;
}) => {
  const changedSet = new Set(changed);
  const leftBehind = [...tracked].filter(
    (file) => !changedSet.has(file) && movedPath(file) !== file,
  );
  // git grep exits 1 when nothing matches.
  const grep = Bun.spawnSync(
    [
      "git",
      "-C",
      root,
      "grep",
      "-l",
      "-z",
      "-I",
      "-F",
      ...names.flatMap((name) => ["-e", name]),
      head,
      "--",
    ],
    { env: gitEnvironment(), stdout: "pipe", stderr: "pipe" },
  );
  if (grep.exitCode !== 0 && grep.exitCode !== 1) {
    throw new PrRegenerationRefusalError(
      `Git inspection failed: ${grep.stderr.toString()}`,
    );
  }
  const exactName = new RegExp(oldNames.source, "u");
  const referencing = grep.stdout
    .toString()
    .split("\0")
    .filter(Boolean)
    .map((entry) => entry.slice(head.length + 1))
    .filter(
      (file) =>
        path.posix.basename(file) !== "migration.sql" &&
        !changedSet.has(file) &&
        exactName.test(
          textOf(gitBytes(root, ["cat-file", "blob", `${head}:${file}`])) ?? "",
        ),
    );
  if (leftBehind.length > 0 || referencing.length > 0) {
    throw new PrRegenerationRefusalError(
      `Re-stamp left a moved migration's name behind: ${[...new Set([...leftBehind, ...referencing])].join(", ")}`,
    );
  }
};

/**
 * A re-stamp's whole change, judged against the head and the base it
 * re-stamps onto: each migration the branch adds keeps its order and SQL
 * under a stamp after the base's newest, every file named after a moved
 * migration moves with it, every other byte equals the head's with each old
 * name replaced by its new one, and no reference to an old name remains.
 * Anything else, such as an edit beside a reference or a move of a base
 * migration, is refused, so the push that keeps the arm carries a re-stamp
 * and nothing more.
 */
const assertRestampTree = ({
  root,
  head,
  base,
  changed,
}: {
  root: string;
  head: string;
  base: string;
  changed: readonly string[];
}) => {
  if (changed.length === 0) {
    return;
  }
  // The re-stamp writes the working tree only; what it pushes is judged here
  // from disk, so nothing may wait in the index.
  const staged = gitRead(root, [
    "diff",
    "--cached",
    "--name-only",
    "--no-renames",
    "-z",
    head,
    "--",
  ])
    .split("\0")
    .filter(Boolean);
  if (staged.length > 0) {
    throw new PrRegenerationRefusalError(
      `A re-stamp stages nothing: ${staged.join(", ")}`,
    );
  }
  const physicalRoot = realpathSync(root);
  // Each tracked path with its mode, so a move keeps the executable bit and
  // nothing changes a mode alone.
  const modes = new Map(
    gitRead(root, ["ls-tree", "-r", "-z", head])
      .split("\0")
      .filter(Boolean)
      .map((entry) => {
        const tab = entry.indexOf("\t");
        return [entry.slice(tab + 1), entry.slice(0, entry.indexOf(" "))];
      }),
  );
  const tracked = new Set(modes.keys());
  const atHead = (file: string) =>
    tracked.has(file)
      ? gitBytes(root, ["cat-file", "blob", `${head}:${file}`])
      : undefined;
  const onDisk = (file: string) => {
    const full = path.join(physicalRoot, file);
    const entry = lstatSync(full, { throwIfNoEntry: false });
    if (entry === undefined) {
      return undefined;
    }
    if (!entry.isFile() || realpathSync(full) !== full) {
      throw new PrRegenerationRefusalError(
        `Generated output must be a regular file: ${file}`,
      );
    }
    return {
      bytes: readFileSync(full),
      // The owner's execute bit, the one Git records as mode 100755.
      executable: Math.floor(entry.mode / 0o100) % 2 === 1,
    };
  };
  const migrationNames = (ref: string) =>
    gitRead(root, ["ls-tree", "--name-only", "-z", ref, "--", `${MIGRATIONS}/`])
      .split("\0")
      .filter(Boolean)
      .map((entry) => path.posix.basename(entry))
      .filter((name) => MIGRATION_NAME.test(name));
  const sqlOf = (name: string) => `${MIGRATIONS}/${name}/migration.sql`;
  const diskDirectory = path.join(physicalRoot, MIGRATIONS);
  // A migration is a folder holding migration.sql; Git keeps no empty folder.
  const moves = restampMoves({
    baseDirectories: new Set(migrationNames(base)),
    headDirectories: migrationNames(head).filter((name) =>
      tracked.has(sqlOf(name)),
    ),
    diskDirectories: (lstatSync(diskDirectory, { throwIfNoEntry: false })
      ? readdirSync(diskDirectory)
      : []
    ).filter(
      (name) => MIGRATION_NAME.test(name) && onDisk(sqlOf(name)) !== undefined,
    ),
    headSql: (name) => atHead(sqlOf(name)),
    diskSql: (name) => onDisk(sqlOf(name))?.bytes,
  });
  if (moves.size === 0) {
    throw new PrRegenerationRefusalError(
      `A re-stamp changes files only by moving a migration: ${changed.join(", ")}`,
    );
  }
  const oldNames = new RegExp(
    `(?<![\\w_-])(?:${[...moves.keys()]
      .toSorted((left, right) => right.length - left.length)
      .map((name) => name.replaceAll(/[.+]/gu, (character) => `\\${character}`))
      .join("|")})(?![\\w_-])`,
    "gu",
  );
  // The re-stamp's own rule (migration-restamp.ts): a migration's folder
  // moves, and so does every file whose name without its extension is the
  // migration's name; no other path changes.
  const movedPath = (file: string) => {
    const [, folder, rest] =
      /^apps\/api\/drizzle\/([^/]+)(\/.*)$/u.exec(file) ?? [];
    const movedFolder = folder === undefined ? undefined : moves.get(folder);
    if (movedFolder !== undefined) {
      return `${MIGRATIONS}/${movedFolder}${rest ?? ""}`;
    }
    const fileName = path.posix.basename(file);
    const extension = path.posix.extname(fileName);
    const named = moves.get(
      fileName.slice(0, fileName.length - extension.length),
    );
    return named === undefined
      ? file
      : path.posix.join(path.posix.dirname(file), `${named}${extension}`);
  };
  const expected = new Map<
    string,
    { bytes: Uint8Array; executable: boolean }
  >();
  for (const file of changed) {
    const before = atHead(file);
    const mode = modes.get(file);
    if (before === undefined) {
      continue;
    }
    if (mode !== "100644" && mode !== "100755") {
      throw new PrRegenerationRefusalError(
        `A re-stamp changes only regular files: ${file}`,
      );
    }
    const text =
      path.posix.basename(file) === "migration.sql"
        ? undefined
        : textOf(before);
    const target = movedPath(file);
    if (expected.has(target)) {
      throw new PrRegenerationRefusalError(
        `Re-stamp moves two files onto ${target}`,
      );
    }
    expected.set(target, {
      bytes:
        text === undefined
          ? before
          : Buffer.from(
              text.replace(oldNames, (name) => moves.get(name) ?? name),
            ),
      executable: mode === "100755",
    });
  }
  const written = changed.filter((file) => onDisk(file) !== undefined);
  const unexplained = [
    ...written.filter((file) => !expected.has(file)),
    ...[...expected].flatMap(([file, { bytes, executable }]) => {
      const actual = onDisk(file);
      return actual?.executable === executable &&
        Buffer.from(bytes).equals(actual.bytes)
        ? []
        : [file];
    }),
  ];
  if (unexplained.length > 0) {
    throw new PrRegenerationRefusalError(
      `Changes beyond a migration re-stamp: ${[...new Set(unexplained)].join(", ")}`,
    );
  }
  assertNoOldName({
    root,
    head,
    names: [...moves.keys()],
    oldNames,
    changed,
    tracked,
    movedPath,
  });
};

type GeneratedTreeOptions = {
  root: string;
  generator: string;
  head: string;
  /** Overrides the re-stamp's base ref (tests run without a remote). */
  base?: string;
};
export const assertGeneratedTree = ({
  root,
  generator,
  head,
  base,
}: GeneratedTreeOptions) => {
  if (
    !/^[a-f0-9]{40}$/u.test(head) ||
    gitRead(root, ["rev-parse", "HEAD"]).trim() !== head
  ) {
    throw new PrRegenerationRefusalError(
      "Generator moved the checked-out head",
    );
  }
  const changed = new Set(
    [
      ...gitRead(root, [
        "diff",
        "--name-only",
        "--no-renames",
        "--no-ext-diff",
        "-z",
        head,
        "--",
      ]).split("\0"),
      ...gitRead(root, [
        "diff",
        "--cached",
        "--name-only",
        "--no-renames",
        "--no-ext-diff",
        "-z",
        head,
        "--",
      ]).split("\0"),
      ...gitRead(root, [
        "diff",
        "--name-only",
        "--no-renames",
        "--no-ext-diff",
        "-z",
        "--",
      ]).split("\0"),
      ...untrackedPaths(root, {
        env: gitEnvironment(),
        onFailure: (message) => {
          throw new PrRegenerationRefusalError(message);
        },
      }),
    ].filter(Boolean),
  );
  const selected = selectedGenerator(generator);
  if (selected.verify === "migration-restamp") {
    assertPlainPaths([...changed]);
    // No whitespace check: every byte is the head's with names replaced, and
    // a moved file would otherwise answer for whitespace it already had.
    assertRestampTree({
      root,
      head,
      base: base ?? selected.base,
      changed: [...changed],
    });
    return [...changed];
  }
  assertOutputPaths(generator, [...changed]);
  const { allowDeletions } = outputGenerator(generator);
  const physicalRoot = realpathSync(root);
  for (const file of changed) {
    const full = path.join(physicalRoot, file);
    const entry = lstatSync(full, { throwIfNoEntry: false });
    // Every listed path is tracked at the head or untracked on disk, so an
    // absent one is a deleted output; a dangling link still has an entry.
    if (entry === undefined) {
      if (!allowDeletions) {
        throw new PrRegenerationRefusalError(
          `Generator may not delete its outputs: ${file}`,
        );
      }
      continue;
    }
    if (!entry.isFile() || realpathSync(full) !== full) {
      throw new PrRegenerationRefusalError(
        `Generated output must be a regular file: ${file}`,
      );
    }
  }
  gitRead(root, ["diff", "--check", head, "--"]);
  return [...changed];
};

const runCommand = (
  command: readonly string[],
  environment: Readonly<Record<string, string>>,
) => {
  const result = Bun.spawnSync([...command], {
    env: { ...process.env, ...environment },
    stdout: "inherit",
    stderr: "inherit",
  });
  if (result.exitCode !== 0) {
    throw new PrRegenerationRefusalError(
      `Generator command failed: ${command.join(" ")}`,
    );
  }
};

const sourceOwner = (owners: readonly unknown[], id: string) => {
  const owner = owners.find((entry) => isRecord(entry) && entry["id"] === id);
  if (
    !isRecord(owner) ||
    !isStrings(owner["write"]) ||
    !isStrings(owner["outputs"])
  ) {
    throw new PrRegenerationRefusalError(
      `Owning generator is unavailable: ${id}`,
    );
  }
  return { command: owner["write"], outputs: owner["outputs"] };
};

const runGenerator = async (id: string) => {
  const selected = selectedGenerator(id);
  const loaded: unknown = await import(
    pathToFileURL(path.resolve("scripts/generated-files.ts")).href
  );
  if (!isRecord(loaded) || !Array.isArray(loaded["GENERATORS"])) {
    throw new PrRegenerationRefusalError(
      "Owning generator registry is unavailable",
    );
  }
  for (const prerequisite of selected.prerequisites) {
    runCommand(sourceOwner(loaded["GENERATORS"], prerequisite).command, {});
  }
  runCommand(selected.command, selected.environment);
};

if (import.meta.main) {
  try {
    const [mode = "", id = "", argument = ""] = process.argv.slice(2);
    const selected = selectedGenerator(id);
    assertRequiredServices(
      selected.services,
      JSON.parse(process.env["JOB_SERVICES"] ?? "{}"),
    );
    switch (mode) {
      case "plan": {
        const target = regenerationTarget({
          pullRequest: JSON.parse(await Bun.file(argument).text()),
          number: process.env["PR_NUMBER"] ?? "",
          repository: process.env["GITHUB_REPOSITORY"] ?? "",
          ref: process.env["GITHUB_REF"] ?? "",
          runSha: process.env["GITHUB_SHA"] ?? "",
        });
        console.log(`head=${target.head}\nbranch=${target.branch}`);
        console.log(`services=${JSON.stringify(selected.services)}`);
        break;
      }
      case "run":
        await runGenerator(id);
        break;
      case "check":
        console.log(
          `Verified ${assertGeneratedTree({ root: process.cwd(), generator: id, head: argument }).length} generated output(s)`,
        );
        break;
      default:
        throw new PrRegenerationRefusalError(
          "Usage: pr-regeneration.ts plan <generator> <pull-json> | run <generator> | check <generator> <head>",
        );
    }
  } catch (error) {
    if (!(error instanceof PrRegenerationRefusalError)) {
      throw error;
    }
    console.error(error.message);
    process.exit(1);
  }
}
