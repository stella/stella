import { lstatSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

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
  | (GeneratorCommand & { verify: "migration-restamp" });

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

const gitBytes = (root: string, args: readonly string[]) => {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")),
  );
  const result = Bun.spawnSync(["git", "-C", root, ...args], {
    env,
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

const MIGRATION_SQL =
  /^apps\/api\/drizzle\/([0-9]{14})_([^/]+)\/migration\.sql$/u;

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

/**
 * Pairs each migration the re-stamp moved with its new name. Within one name
 * suffix the re-stamp keeps the branch's order (a stale stamp moves later, a
 * far-future one back to the clock), so the n-th name it left pairs with the
 * n-th name it wrote, and the SQL moves byte for byte.
 */
const restampMoves = ({
  changedSql,
  headSql,
  diskSql,
}: {
  changedSql: readonly string[];
  headSql: (file: string) => Uint8Array | undefined;
  diskSql: (file: string) => Uint8Array | undefined;
}) => {
  const bySuffix = new Map<string, { left: string[]; written: string[] }>();
  for (const file of changedSql) {
    const match = MIGRATION_SQL.exec(file);
    if (match === null) {
      continue;
    }
    const suffix = match[2] ?? "";
    const entry = bySuffix.get(suffix) ?? { left: [], written: [] };
    if (headSql(file) !== undefined) {
      entry.left.push(file);
    }
    if (diskSql(file) !== undefined) {
      entry.written.push(file);
    }
    bySuffix.set(suffix, entry);
  }
  const moves = new Map<string, string>();
  for (const { left, written } of bySuffix.values()) {
    const from = left.toSorted();
    const to = written.toSorted();
    if (from.length !== to.length) {
      throw new PrRegenerationRefusalError(
        `Re-stamp did not move each migration to one new name: ${[...from, ...to].join(", ")}`,
      );
    }
    for (const [index, source] of from.entries()) {
      const target = to[index] ?? "";
      const oldName = path.posix.basename(path.posix.dirname(source));
      const newName = path.posix.basename(path.posix.dirname(target));
      const before = headSql(source);
      const after = diskSql(target);
      if (
        newName === oldName ||
        before === undefined ||
        after === undefined ||
        !Buffer.from(before).equals(after)
      ) {
        throw new PrRegenerationRefusalError(
          `Re-stamp must move ${source} to a new stamp with the same SQL`,
        );
      }
      moves.set(oldName, newName);
    }
  }
  return moves;
};

/**
 * A re-stamp's whole change, judged from the head alone: every migration it
 * left reappears under a later stamp with the same SQL, every file named
 * after a moved migration moves with it, and every other byte equals the
 * head's with each old name replaced by its new one. Anything else, such as
 * an edit beside a reference, is refused, so the push that keeps the arm
 * carries a re-stamp and nothing more.
 */
const assertRestampTree = ({
  root,
  head,
  changed,
}: {
  root: string;
  head: string;
  changed: readonly string[];
}) => {
  if (changed.length === 0) {
    return;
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
  const moves = restampMoves({
    changedSql: changed.filter((file) => MIGRATION_SQL.test(file)),
    headSql: atHead,
    diskSql: (file) => onDisk(file)?.bytes,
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
  const movedPath = (file: string) =>
    file
      .split("/")
      .map((segment) => {
        const extension = path.posix.extname(segment);
        const stem = segment.slice(0, segment.length - extension.length);
        return (
          moves.get(segment) ??
          (moves.has(stem) ? `${moves.get(stem) ?? ""}${extension}` : segment)
        );
      })
      .join("/");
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
    const text = MIGRATION_SQL.test(file) ? undefined : textOf(before);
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
      return actual !== undefined &&
        actual.executable === executable &&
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
};

type GeneratedTreeOptions = { root: string; generator: string; head: string };
export const assertGeneratedTree = ({
  root,
  generator,
  head,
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
      ...gitRead(root, [
        "ls-files",
        "--others",
        "--exclude-standard",
        "-z",
      ]).split("\0"),
    ].filter(Boolean),
  );
  const selected = selectedGenerator(generator);
  if (selected.verify === "migration-restamp") {
    assertPlainPaths([...changed]);
    // No whitespace check: every byte is the head's with names replaced, and
    // a moved file would otherwise answer for whitespace it already had.
    assertRestampTree({ root, head, changed: [...changed] });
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
