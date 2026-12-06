// The desktop Rust jobs run steps from ci.yml and root package.json scripts
// they call. A change to either file selects those jobs only when it changes
// what they run, so an unrelated script or workflow edit stays cheap.
//
// The planner runs before the dependency install, so this module imports no
// packages: Bun builtins and plain TypeScript only.

import path from "node:path";

const WORKFLOW = ".github/workflows/ci.yml";
const MANIFEST = "package.json";
export const DESKTOP_RUST_DEFINITION_FILES = [WORKFLOW, MANIFEST] as const;
const SCOPE_OUTPUT = "needs.ci-plan.outputs.desktop_rust_checks_required";
const GIT_TIMEOUT_MS = 10_000;

class DesktopRustDefinitionError extends Error {
  override name = "DesktopRustDefinitionError";
  readonly _tag = "DesktopRustDefinitionError";
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

type RevisionReader = (revision: string, file: string) => string;

const gitRevisionReader =
  (root: string): RevisionReader =>
  (revision, file) => {
    const result = Bun.spawnSync(["git", "show", `${revision}:${file}`], {
      cwd: root,
      stdout: "pipe",
      stderr: "pipe",
      timeout: GIT_TIMEOUT_MS,
    });
    if (result.exitedDueToTimeout === true) {
      throw new DesktopRustDefinitionError(
        `git show ${revision}:${file} took longer than ${String(GIT_TIMEOUT_MS)} ms`,
      );
    }
    if (result.exitCode !== 0) {
      throw new DesktopRustDefinitionError(
        `git show ${revision}:${file} exited ${String(result.exitCode)}: ${result.stderr.toString().trim()}`,
      );
    }
    return result.stdout.toString();
  };

// Words, with shell quotes removed, of each command a run string chains.
const SHELL_SEPARATORS = new Set(["&&", "||", ";", "|", "&"]);

const shellCommands = (script: string): string[][] => {
  const commands: string[][] = [];
  let words: string[] = [];
  let word = "";
  let quote: string | undefined;
  let started = false;
  const endWord = () => {
    if (started) {
      words.push(word);
    }
    word = "";
    started = false;
  };
  const endCommand = () => {
    endWord();
    if (words.length > 0) {
      commands.push(words);
    }
    words = [];
  };
  for (let index = 0; index < script.length; index += 1) {
    const character = script.charAt(index);
    if (quote !== undefined) {
      if (character === quote) {
        quote = undefined;
      } else {
        word += character;
      }
      continue;
    }
    if (character === "'" || character === '"') {
      quote = character;
      started = true;
    } else if (character === "\\" && script[index + 1] === "\n") {
      index += 1;
    } else if (character === "\n") {
      endCommand();
    } else if (character === " " || character === "\t") {
      endWord();
    } else if (character === "#" && !started) {
      while (index + 1 < script.length && script[index + 1] !== "\n") {
        index += 1;
      }
    } else {
      const separator = [script.slice(index, index + 2), character].find(
        (candidate) => SHELL_SEPARATORS.has(candidate),
      );
      if (separator === undefined) {
        word += character;
        started = true;
      } else {
        endCommand();
        index += separator.length - 1;
      }
    }
  }
  endCommand();
  return commands;
};

// Bun's own commands, which never name a package script.
const BUN_COMMANDS = new Set([
  "add",
  "audit",
  "build",
  "check",
  "create",
  "exec",
  "fmt",
  "info",
  "init",
  "install",
  "link",
  "outdated",
  "patch",
  "pm",
  "publish",
  "remove",
  "repl",
  "test",
  "unlink",
  "update",
  "upgrade",
  "why",
  "x",
]);
// Options whose value is the next word.
const OPTIONS_WITH_VALUE = new Set([
  "--config",
  "--cwd",
  "--elide-lines",
  "--env-file",
  "--filter",
  "--preload",
  "-F",
  "-c",
  "-r",
]);
// Options that run a workspace's script rather than the root manifest's.
const WORKSPACE_OPTIONS = new Set(["--cwd", "--filter", "-F", "--workspaces"]);

const ASSIGNMENT = /^[A-Za-z_]\w*=/u;
// Commands that run the rest of their words as a command, and their options
// that take the next word as a value.
const WRAPPER_VALUE_OPTIONS: ReadonlyMap<string, ReadonlySet<string>> = new Map(
  [
    ["command", new Set<string>()],
    [
      "env",
      new Set(["-C", "-S", "-u", "--chdir", "--split-string", "--unset"]),
    ],
    ["exec", new Set(["-a"])],
    ["nice", new Set(["-n", "--adjustment"])],
    ["time", new Set(["-f", "-o", "--format", "--output"])],
  ],
);
// `command -v` and `-V` describe a command instead of running it.
const LOOKUP_OPTIONS = new Set(["-V", "-v"]);

/**
 * Where the executable starts in a command's words: past variable
 * assignments and wrappers such as `env`, `exec`, `command`, `time` and
 * `nice`, with their options. `undefined` when the command runs nothing.
 */
const executableIndex = (words: readonly string[]): number | undefined => {
  let index = 0;
  for (;;) {
    while (ASSIGNMENT.test(words[index] ?? "")) {
      index += 1;
    }
    const valueOptions = WRAPPER_VALUE_OPTIONS.get(words[index] ?? "");
    if (valueOptions === undefined) {
      return index;
    }
    const wrapper = words[index];
    index += 1;
    for (
      let word = words[index];
      word?.startsWith("-") === true;
      word = words[index]
    ) {
      index += 1;
      if (word === "--") {
        break;
      }
      if (wrapper === "command" && LOOKUP_OPTIONS.has(word)) {
        return undefined;
      }
      if (valueOptions.has(word)) {
        index += 1;
      }
    }
  }
};

/**
 * The root package.json script a `bun` command runs: `bun run <name>` or the
 * `bun <name>` shorthand, after Bun's options. Commands, file paths and
 * workspace runs (`--filter`, `--cwd`) name no root script.
 */
const rootScriptOf = (words: readonly string[]): string | undefined => {
  const start = executableIndex(words);
  if (start === undefined || words[start] !== "bun") {
    return undefined;
  }
  let viaRun = false;
  for (let index = start + 1; index < words.length; index += 1) {
    const word = words[index] ?? "";
    const option = word.split("=", 1)[0] ?? word;
    if (WORKSPACE_OPTIONS.has(option)) {
      return undefined;
    }
    if (word.startsWith("-")) {
      if (OPTIONS_WITH_VALUE.has(word)) {
        index += 1;
      }
      continue;
    }
    if (word === "run" && !viaRun) {
      viaRun = true;
      continue;
    }
    if (!viaRun && BUN_COMMANDS.has(word)) {
      return undefined;
    }
    return word.includes("/") || /\.[cm]?[jt]sx?$/u.test(word)
      ? undefined
      : word;
  }
  return undefined;
};

const rootScripts = (script: string) =>
  shellCommands(script).flatMap((words) => rootScriptOf(words) ?? []);

const stepRuns = (job: unknown): string[] => {
  if (!isRecord(job) || !Array.isArray(job["steps"])) {
    return [];
  }
  return job["steps"].flatMap((step: unknown) =>
    isRecord(step) && typeof step["run"] === "string" ? [step["run"]] : [],
  );
};

type RunDefinition = {
  jobs: Readonly<Record<string, unknown>>;
  scripts: ReadonlyMap<string, string>;
};

const parsedWorkflowJobs = (text: string, revision: string) => {
  const workflow: unknown = Bun.YAML.parse(text);
  if (!isRecord(workflow) || !isRecord(workflow["jobs"])) {
    throw new DesktopRustDefinitionError(
      `${WORKFLOW} at ${revision} has no jobs`,
    );
  }
  return workflow["jobs"];
};

const parsedManifestScripts = (text: string, revision: string) => {
  const manifest: unknown = JSON.parse(text);
  if (!isRecord(manifest)) {
    throw new DesktopRustDefinitionError(
      `${MANIFEST} at ${revision} is not an object`,
    );
  }
  const scripts = manifest["scripts"] ?? {};
  if (!isRecord(scripts)) {
    throw new DesktopRustDefinitionError(
      `${MANIFEST} at ${revision} has no scripts object`,
    );
  }
  const commands = new Map<string, string>();
  for (const [name, command] of Object.entries(scripts)) {
    if (typeof command === "string") {
      commands.set(name, command);
    }
  }
  return commands;
};

/** The jobs gated on the desktop Rust scope and every root script they reach. */
const runDefinition = (
  read: RevisionReader,
  revision: string,
): RunDefinition => {
  const jobs = parsedWorkflowJobs(read(revision, WORKFLOW), revision);
  const scripts = parsedManifestScripts(read(revision, MANIFEST), revision);
  const rustJobs = Object.fromEntries(
    Object.entries(jobs).filter(
      ([, job]) =>
        isRecord(job) && JSON.stringify(job["if"] ?? "").includes(SCOPE_OUTPUT),
    ),
  );
  if (Object.keys(rustJobs).length === 0) {
    throw new DesktopRustDefinitionError(
      `${WORKFLOW} at ${revision} has no job gated on ${SCOPE_OUTPUT}`,
    );
  }
  const reached = new Map<string, string>();
  const pending = Object.values(rustJobs)
    .flatMap(stepRuns)
    .flatMap(rootScripts);
  for (let name = pending.pop(); name !== undefined; name = pending.pop()) {
    const command = scripts.get(name);
    if (command === undefined || reached.has(name)) {
      continue;
    }
    reached.set(name, command);
    pending.push(...rootScripts(command));
  }
  return { jobs: rustJobs, scripts: reached };
};

const sameDefinition = (base: RunDefinition, head: RunDefinition) =>
  JSON.stringify(base.jobs) === JSON.stringify(head.jobs) &&
  [...base.scripts.keys(), ...head.scripts.keys()].every(
    (name) => base.scripts.get(name) === head.scripts.get(name),
  );

type DesktopRustDefinitionOptions = {
  base: string;
  head: string;
  root?: string | undefined;
  read?: RevisionReader;
};

/**
 * Whether the desktop Rust jobs' workflow definition, or a root package.json
 * script their steps run, differs between `base` and `head`. Throws when
 * either side cannot be read, so the planner fails closed.
 */
export const desktopRustDefinitionChanged = ({
  base,
  head,
  root = path.resolve(import.meta.dirname, ".."),
  read = gitRevisionReader(root),
}: DesktopRustDefinitionOptions) => {
  if (base === "") {
    throw new DesktopRustDefinitionError(
      "no comparison base to compare the desktop Rust jobs against",
    );
  }
  return !sameDefinition(runDefinition(read, base), runDefinition(read, head));
};
