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
// Bun options whose value is the next word, unless written `--name=value`.
const BUN_VALUE_OPTIONS = new Set([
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
// Bun options that take no value.
const BUN_FLAGS = new Set([
  "--bun",
  "--hot",
  "--if-present",
  "--no-env-file",
  "--no-install",
  "--silent",
  "--smol",
  "--watch",
]);
// Options that run a workspace's script rather than the root manifest's.
const WORKSPACE_OPTIONS = new Set(["--cwd", "--filter", "-F", "--workspaces"]);

const ASSIGNMENT = /^[A-Za-z_]\w*=/u;
// `bun` as a word or a path's last part, also inside a quoted word or a
// command substitution; `bun.lock`, `setup-bun` and `~/.bun/bin` are not.
const BUN_MENTION = /(?:^|[^\w.-])bun(?![\w.-])/u;

type WrapperOptions = {
  values: ReadonlySet<string>;
  flags: ReadonlySet<string>;
};

// Commands that run the rest of their words as a command, with the options
// each is known to take. Any other option leaves the command unresolved.
const WRAPPERS: ReadonlyMap<string, WrapperOptions> = new Map([
  ["command", { values: new Set<string>(), flags: new Set(["-p"]) }],
  [
    "env",
    {
      values: new Set(["-C", "-u", "--chdir", "--unset"]),
      flags: new Set([
        "-0",
        "-i",
        "-v",
        "--debug",
        "--ignore-environment",
        "--null",
      ]),
    },
  ],
  ["exec", { values: new Set(["-a"]), flags: new Set(["-c", "-l"]) }],
  [
    "nice",
    { values: new Set(["-n", "--adjustment"]), flags: new Set<string>() },
  ],
  [
    "time",
    {
      values: new Set(["-f", "-o", "--format", "--output"]),
      flags: new Set([
        "-a",
        "-p",
        "-q",
        "-v",
        "--append",
        "--portability",
        "--quiet",
        "--verbose",
      ]),
    },
  ],
]);
// `command -v` and `-V` describe a command instead of running it.
const LOOKUP_OPTIONS = new Set(["-V", "-v"]);
// `env -S` splits its value into further arguments.
const SPLIT_STRING_OPTIONS = new Set(["-S", "--split-string"]);

/**
 * What a command means for the root package.json: it runs one root script,
 * runs none, or mentions `bun` in a form this module does not model, which
 * the caller treats as possibly running any script.
 */
type CommandScript =
  { type: "script"; name: string } | { type: "none" } | { type: "unresolved" };

const NO_SCRIPT: CommandScript = { type: "none" };
const UNRESOLVED: CommandScript = { type: "unresolved" };

const optionName = (option: string) => option.split("=", 1)[0] ?? option;

/**
 * The root script a `bun` invocation runs, from the words after `bun`:
 * `bun run <name>` or the `bun <name>` shorthand. Bun's own commands, files
 * and workspace runs (`--filter`, `--cwd`) run none.
 */
const bunScript = (args: readonly string[]): CommandScript => {
  let viaRun = false;
  for (let index = 0; index < args.length; index += 1) {
    const word = args[index] ?? "";
    if (word.startsWith("-")) {
      const name = optionName(word);
      if (WORKSPACE_OPTIONS.has(name)) {
        return NO_SCRIPT;
      }
      if (BUN_VALUE_OPTIONS.has(name)) {
        index += word.includes("=") ? 0 : 1;
        continue;
      }
      if (BUN_FLAGS.has(name)) {
        continue;
      }
      return UNRESOLVED;
    }
    if (word === "run" && !viaRun) {
      viaRun = true;
      continue;
    }
    if (!viaRun && BUN_COMMANDS.has(word)) {
      return NO_SCRIPT;
    }
    if (word.includes("$") || word.includes("`")) {
      return UNRESOLVED;
    }
    return word.includes("/") || /\.[cm]?[jt]sx?$/u.test(word)
      ? NO_SCRIPT
      : { type: "script", name: word };
  }
  return NO_SCRIPT;
};

/**
 * What one shell command runs from the root manifest, past variable
 * assignments and the wrappers `env` (including `env -S`), `exec`,
 * `command`, `time` and `nice`. A command that mentions `bun` in any form
 * not modelled here is unresolved.
 */
const commandScript = (input: readonly string[]): CommandScript => {
  const words = [...input];
  const unmodelled = () =>
    words.some((word) => BUN_MENTION.test(word)) ? UNRESOLVED : NO_SCRIPT;
  let index = 0;
  for (;;) {
    while (ASSIGNMENT.test(words[index] ?? "")) {
      index += 1;
    }
    const executable = words[index];
    if (executable === undefined) {
      return NO_SCRIPT;
    }
    const wrapper = WRAPPERS.get(executable);
    if (wrapper === undefined) {
      return executable === "bun" || executable.endsWith("/bun")
        ? bunScript(words.slice(index + 1))
        : unmodelled();
    }
    index += 1;
    for (
      let option = words[index];
      option?.startsWith("-") === true;
      option = words[index]
    ) {
      index += 1;
      if (option === "--") {
        break;
      }
      const name = optionName(option);
      const inline = option.includes("=");
      if (executable === "command" && LOOKUP_OPTIONS.has(name)) {
        return NO_SCRIPT;
      }
      if (executable === "env" && SPLIT_STRING_OPTIONS.has(name)) {
        const value = inline ? option.slice(name.length + 1) : words[index];
        index += inline ? 0 : 1;
        const split = shellCommands(value ?? "");
        if (value === undefined || split.length > 1) {
          return UNRESOLVED;
        }
        words.splice(index, 0, ...(split.at(0) ?? []));
      } else if (wrapper.values.has(name)) {
        index += inline ? 0 : 1;
      } else if (!wrapper.flags.has(name)) {
        return unmodelled();
      }
    }
  }
};

const stepRuns = (job: unknown): string[] => {
  if (!isRecord(job) || !Array.isArray(job["steps"])) {
    return [];
  }
  return job["steps"].flatMap((step: unknown) =>
    isRecord(step) && typeof step["run"] === "string" ? [step["run"]] : [],
  );
};

/**
 * The jobs, the root scripts they reach, and, when a command could run a
 * script this module cannot name, the whole manifest: then any change to it
 * may change what the jobs run.
 */
type RunDefinition = {
  jobs: Readonly<Record<string, unknown>>;
  scripts: ReadonlyMap<string, string>;
  manifest: string | undefined;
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
  const manifest = read(revision, MANIFEST);
  const scripts = parsedManifestScripts(manifest, revision);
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
  const pending: string[] = [];
  /** Queues the root scripts `script` runs; `true` when one is unresolved. */
  const follow = (script: string) => {
    let unresolvedCommand = false;
    for (const command of shellCommands(script)) {
      const resolved = commandScript(command);
      switch (resolved.type) {
        case "script":
          pending.push(resolved.name);
          break;
        case "unresolved":
          unresolvedCommand = true;
          break;
        case "none":
          break;
      }
    }
    return unresolvedCommand;
  };
  let unresolved = false;
  for (const run of Object.values(rustJobs).flatMap(stepRuns)) {
    unresolved = follow(run) || unresolved;
  }
  for (let name = pending.pop(); name !== undefined; name = pending.pop()) {
    const command = scripts.get(name);
    if (command === undefined || reached.has(name)) {
      continue;
    }
    reached.set(name, command);
    unresolved = follow(command) || unresolved;
  }
  return {
    jobs: rustJobs,
    scripts: reached,
    manifest: unresolved ? manifest : undefined,
  };
};

const sameDefinition = (base: RunDefinition, head: RunDefinition) =>
  JSON.stringify(base.jobs) === JSON.stringify(head.jobs) &&
  base.manifest === head.manifest &&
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
