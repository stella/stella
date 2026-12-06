// The desktop Rust jobs run steps from ci.yml, the root package.json scripts
// those steps call, and the repository scripts and local actions they invoke.
// A change to ci.yml or package.json selects the jobs only when it changes
// what they run, so an unrelated script or workflow edit stays cheap.
//
// A command runs no root script only when this module can show it: its
// executable is on EXECUTABLES_WITHOUT_SCRIPTS, is `bun` with arguments
// modelled below, or is a repository script or local action read and
// classified in turn. Any other command may run any root script, so the
// whole manifest joins the definition.
//
// The planner runs before the dependency install, so this module imports no
// packages: Bun builtins and plain TypeScript only.

import path from "node:path";

const WORKFLOW = ".github/workflows/ci.yml";
const MANIFEST = "package.json";
export const DESKTOP_RUST_DEFINITION_FILES = [WORKFLOW, MANIFEST] as const;
const SCOPE_OUTPUT = "needs.ci-plan.outputs.desktop_rust_checks_required";
const GIT_TIMEOUT_MS = 10_000;
// Nesting of repository scripts and local actions read below a step.
const MAX_DEPTH = 8;
// Absolute paths below stand for the checkout under this directory.
const REPOSITORY = "/repository";

class DesktopRustDefinitionError extends Error {
  override name = "DesktopRustDefinitionError";
  readonly _tag = "DesktopRustDefinitionError";
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

type RevisionFile =
  { type: "read"; text: string } | { type: "unreadable"; reason: string };
type RevisionReader = (revision: string, file: string) => RevisionFile;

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
    return result.exitCode === 0
      ? { type: "read", text: result.stdout.toString() }
      : {
          type: "unreadable",
          reason: `git show ${revision}:${file} exited ${String(result.exitCode)}: ${result.stderr.toString().trim()}`,
        };
  };

const requiredFile = (read: RevisionReader, revision: string, file: string) => {
  const outcome = read(revision, file);
  if (outcome.type === "unreadable") {
    throw new DesktopRustDefinitionError(outcome.reason);
  }
  return outcome.text;
};

/**
 * One simple command: its words with shell quotes removed, and the bodies of
 * the command and process substitutions written in it.
 */
type ShellCommand = { words: string[]; substitutions: string[] };
type ParsedShell =
  | { type: "parsed"; commands: ShellCommand[] }
  | { type: "unmodelled"; reason: string };

const NOT_FOUND = -1;
// Operators that end a command, longest first.
const SEPARATORS = [";;&", ";;", ";&", "&&", "||", "|&", ";", "|", "&"];
// Operators that end a case branch; a pattern follows them.
const CASE_SEPARATORS = new Set([";;&", ";;", ";&"]);
const REDIRECTIONS = [">>", ">&", ">|", "<<<", "<&", "<>", ">", "<"];
const WORD_END = /^(?:$|[\s;&|)])/u;

const closingQuote = (text: string, start: number, quote: string) => {
  for (let index = start; index < text.length; index += 1) {
    const character = text.charAt(index);
    if (character === "\\") {
      index += 1;
    } else if (character === quote) {
      return index;
    }
  }
  return NOT_FOUND;
};

const doubleQuoteEnd = (text: string, start: number, found: string[]) => {
  for (let index = start; index < text.length; index += 1) {
    const character = text.charAt(index);
    if (character === "\\") {
      index += 1;
    } else if (character === '"') {
      return index;
    } else if (character === "$" || character === "`") {
      index = expansionEnd(text, index, found);
      if (index === NOT_FOUND) {
        return NOT_FOUND;
      }
    }
  }
  return NOT_FOUND;
};

type GroupEndOptions = {
  text: string;
  start: number;
  open: string;
  close: string;
  depth: number;
  found: string[];
};

/** Index of the `close` that ends a group whose body starts at `start`. */
const groupEnd = ({
  text,
  start,
  open,
  close,
  depth,
  found,
}: GroupEndOptions) => {
  let level = depth;
  for (let index = start; index < text.length; index += 1) {
    const character = text.charAt(index);
    if (character === "\\") {
      index += 1;
    } else if (character === "'") {
      index = text.indexOf("'", index + 1);
    } else if (character === '"') {
      index = doubleQuoteEnd(text, index + 1, found);
    } else if (character === "$" || character === "`") {
      index = expansionEnd(text, index, found);
    } else if (character === open) {
      level += 1;
    } else if (character === close) {
      level -= 1;
      if (level === 0) {
        return index;
      }
    }
    if (index === NOT_FOUND) {
      return NOT_FOUND;
    }
  }
  return NOT_FOUND;
};

/**
 * Index of the last character of the expansion at `start` (`$name`, `${…}`,
 * `$(…)`, `$((…))`, `$'…'` or a backtick command), recording each command
 * substitution body in `found`.
 */
const expansionEnd = (text: string, start: number, found: string[]) => {
  if (text.charAt(start) === "`") {
    const end = closingQuote(text, start + 1, "`");
    if (end !== NOT_FOUND) {
      found.push(text.slice(start + 1, end));
    }
    return end;
  }
  const next = text.charAt(start + 1);
  if (next === "'") {
    return closingQuote(text, start + 2, "'");
  }
  if (text.startsWith("$((", start)) {
    const options = { text, start: start + 3, open: "(", close: ")" };
    return groupEnd({ ...options, depth: 2, found });
  }
  if (next === "(") {
    const options = { text, start: start + 2, open: "(", close: ")" };
    const end = groupEnd({ ...options, depth: 1, found: [] });
    if (end !== NOT_FOUND) {
      found.push(text.slice(start + 2, end));
    }
    return end;
  }
  if (next === "{") {
    const options = { text, start: start + 2, open: "{", close: "}" };
    return groupEnd({ ...options, depth: 1, found });
  }
  return start;
};

// What a scan step returns for a here-document, which it does not model.
const HERE_DOCUMENT = -2;

/** A shell scan: the commands read so far and the one being read. */
type Scanner = {
  text: string;
  commands: ShellCommand[];
  words: string[];
  substitutions: string[];
  word: string;
  started: boolean;
  inTest: boolean;
  caseDepth: number;
  casePattern: boolean;
};

const endCommand = (scanner: Scanner) => {
  if (scanner.words.length > 0 || scanner.substitutions.length > 0) {
    scanner.commands.push({
      words: scanner.words,
      substitutions: scanner.substitutions,
    });
  }
  scanner.words = [];
  scanner.substitutions = [];
  scanner.inTest = false;
};

const endWord = (scanner: Scanner) => {
  if (!scanner.started) {
    return;
  }
  const { word, words } = scanner;
  // `[[` opens a test only in command position; inside one, `&&` and `||`
  // join conditions instead of commands.
  if (word === "[[") {
    scanner.inTest = words.every((previous) => LEADING_KEYWORDS.has(previous));
  } else if (word === "]]") {
    scanner.inTest = false;
  }
  words.push(word);
  scanner.word = "";
  scanner.started = false;
  if (words.length === 3 && words[0] === "case" && words[2] === "in") {
    scanner.caseDepth += 1;
    scanner.casePattern = true;
    endCommand(scanner);
  }
};

const append = (scanner: Scanner, text: string) => {
  scanner.word += text;
  scanner.started = true;
};

const parenEnd = (
  scanner: Scanner,
  start: number,
  depth: number,
  found = scanner.substitutions,
) =>
  groupEnd({ text: scanner.text, start, open: "(", close: ")", depth, found });

/** Skips the pattern that opens a case branch, or reads `esac`. */
const scanCasePattern = (scanner: Scanner, index: number) => {
  const { text } = scanner;
  scanner.casePattern = false;
  if (
    text.startsWith("esac", index) &&
    WORD_END.test(text.slice(index + 4, index + 5))
  ) {
    scanner.caseDepth -= 1;
    append(scanner, "esac");
    return index + 3;
  }
  return parenEnd(scanner, text.charAt(index) === "(" ? index + 1 : index, 1);
};

/** Reads an escape, a quoted string or an expansion into the word. */
const scanQuoting = (scanner: Scanner, index: number) => {
  const { text } = scanner;
  let end: number;
  switch (text.charAt(index)) {
    case "\\":
      if (text.charAt(index + 1) !== "\n") {
        append(scanner, text.charAt(index + 1));
      }
      return index + 1;
    case "'":
      end = text.indexOf("'", index + 1);
      append(scanner, text.slice(index + 1, end));
      return end;
    case '"':
      end = doubleQuoteEnd(text, index + 1, scanner.substitutions);
      append(scanner, text.slice(index + 1, end));
      return end;
    default:
      end = expansionEnd(text, index, scanner.substitutions);
      append(scanner, text.slice(index, end + 1));
      return end;
  }
};

/** Reads a redirection or a process substitution into the word. */
const scanRedirection = (scanner: Scanner, index: number) => {
  const { text } = scanner;
  if (text.charAt(index) !== "&" && text.charAt(index + 1) === "(") {
    const end = parenEnd(scanner, index + 2, 1, []);
    scanner.substitutions.push(text.slice(index + 2, end));
    append(scanner, text.slice(index, end + 1));
    return end;
  }
  if (text.startsWith("<<", index) && !text.startsWith("<<<", index)) {
    return HERE_DOCUMENT;
  }
  const operator =
    ["&>>", "&>", ...REDIRECTIONS].find((candidate) =>
      text.startsWith(candidate, index),
    ) ?? text.charAt(index);
  append(scanner, operator);
  return index + operator.length - 1;
};

/** Reads `((…))`, an array value, `()`, or a subshell's parenthesis. */
const scanParenthesis = (scanner: Scanner, index: number) => {
  const { text, started } = scanner;
  const next = text.charAt(index + 1);
  if (text.charAt(index) === ")") {
    endWord(scanner);
    endCommand(scanner);
    return index;
  }
  if (next === "(" && !started) {
    const end = parenEnd(scanner, index + 2, 2);
    append(scanner, text.slice(index, end + 1));
    return end;
  }
  if (started && scanner.word.endsWith("=")) {
    const end = parenEnd(scanner, index + 1, 1);
    append(scanner, text.slice(index, end + 1));
    return end;
  }
  if (next === ")") {
    endWord(scanner);
    scanner.words.push("()");
    return index + 1;
  }
  if (started) {
    append(scanner, "(");
  } else {
    scanner.words.push("(");
  }
  return index;
};

/** Ends a word or a command, skips a comment, or reads a plain character. */
const scanSeparator = (scanner: Scanner, index: number) => {
  const { text } = scanner;
  const character = text.charAt(index);
  if (character === " " || character === "\t") {
    endWord(scanner);
    return index;
  }
  if (character === "\n") {
    endWord(scanner);
    endCommand(scanner);
    return index;
  }
  if (character === "#" && !scanner.started) {
    const newline = text.indexOf("\n", index);
    return newline === NOT_FOUND ? text.length : newline - 1;
  }
  const separator = SEPARATORS.find((candidate) =>
    text.startsWith(candidate, index),
  );
  if (separator === undefined) {
    append(scanner, character);
    return index;
  }
  endWord(scanner);
  if (scanner.inTest && (separator === "&&" || separator === "||")) {
    scanner.words.push(separator);
  } else {
    endCommand(scanner);
    scanner.casePattern =
      scanner.caseDepth > 0 && CASE_SEPARATORS.has(separator);
  }
  return index + separator.length - 1;
};

/** Reads the character at `index`; returns the index of the last one read. */
const scanCharacter = (scanner: Scanner, index: number) => {
  const { text } = scanner;
  const character = text.charAt(index);
  if (
    scanner.casePattern &&
    !scanner.started &&
    scanner.words.length === 0 &&
    !/[\s#]/u.test(character)
  ) {
    return scanCasePattern(scanner, index);
  }
  if ("\\'\"$`".includes(character)) {
    return scanQuoting(scanner, index);
  }
  if (character === "<" || character === ">" || text.startsWith("&>", index)) {
    return scanRedirection(scanner, index);
  }
  if (character === "(" || character === ")") {
    return scanParenthesis(scanner, index);
  }
  return scanSeparator(scanner, index);
};

/**
 * Splits a shell script into simple commands. Compound commands come apart
 * into their keywords and the commands inside them; a here-document or an
 * unterminated quote leaves the script unmodelled.
 */
const parseShell = (script: string): ParsedShell => {
  const scanner: Scanner = {
    text: script,
    commands: [],
    words: [],
    substitutions: [],
    word: "",
    started: false,
    inTest: false,
    caseDepth: 0,
    casePattern: false,
  };
  for (let index = 0; index < script.length; index += 1) {
    const end = scanCharacter(scanner, index);
    if (end === HERE_DOCUMENT) {
      return { type: "unmodelled", reason: "a here-document" };
    }
    if (end < index) {
      return {
        type: "unmodelled",
        reason: "an unterminated quote, expansion or case pattern",
      };
    }
    index = end;
  }
  endWord(scanner);
  endCommand(scanner);
  return { type: "parsed", commands: scanner.commands };
};

// Executables the desktop Rust jobs run, directly or through the scripts and
// actions they read, that cannot run a root package.json script. Add one only
// for a command those jobs run, with the reason it reads no package.json.
const EXECUTABLES_WITHOUT_SCRIPTS = new Set([
  ":", // shell builtin: does nothing
  "[[", // shell keyword: evaluates a test
  "apt-get", // installs Debian system packages, not npm packages
  "break", // shell builtin: leaves a loop
  "cargo", // Rust toolchain; the crate's build scripts select these jobs by path
  "cargo-deny", // checks the crate graph's licences, bans and sources
  "cat", // prints files
  "chmod", // changes file modes
  "curl", // downloads a URL to a file or stdout
  "cut", // selects fields from its input
  "cygpath", // converts Windows and POSIX paths on the Windows runner
  "dirname", // prints a path's directory
  "echo", // shell builtin: prints its arguments
  "exit", // shell builtin: ends the shell
  "id", // prints user and group ids
  "kill", // shell builtin: signals a process
  "ln", // creates links
  "mkdir", // creates directories
  "mktemp", // creates a temporary file or directory
  "mv", // moves files
  "pwd", // shell builtin: prints the working directory
  "realpath", // resolves a path
  "rm", // removes files
  "sed", // edits text streams
  "set", // shell builtin: sets shell options
  "sha256sum", // hashes files
  "shasum", // hashes files
  "shift", // shell builtin: drops positional parameters
  "sleep", // waits
  "tar", // packs and unpacks archives
  "test", // shell builtin: evaluates a test
  "true", // shell builtin: succeeds
  "wait", // shell builtin: waits for a child process
  "zstd", // compresses and decompresses files
]);

// Repository files and local actions the jobs run that this module cannot
// read as shell, each reviewed as running no root package.json script.
const REVIEWED_OPAQUE_FILES = new Set([
  // PowerShell: creates the Windows signing test certificates.
  "scripts/ci/install-signing-test-certs.ps1",
  // PowerShell: removes those certificates.
  "scripts/ci/remove-signing-test-certs.ps1",
  // JavaScript action that saves the install store to the cache, the same
  // trust as a file `bun` runs.
  ".github/actions/ci-store-save",
]);

// Executables a script names by a variable, keyed by the script and the word
// as written, each reviewed as running no root package.json script.
const REVIEWED_DYNAMIC_EXECUTABLES = new Set([
  // The checksum-verified Vulkan SDK installer the script downloads.
  "scripts/ci/vulkan-sdk.sh $installer",
]);

// Bun's own commands, which never name a package script.
const BUN_COMMANDS = new Set([
  "audit",
  "build",
  "check",
  "create",
  "exec",
  "fmt",
  "info",
  "init",
  "outdated",
  "patch",
  "pm",
  "publish",
  "repl",
  "test",
  "unlink",
  "upgrade",
  "why",
  "x",
]);
// Bun commands that install, running the root lifecycle scripts unless
// `--ignore-scripts` is given.
const BUN_INSTALL_COMMANDS = new Set([
  "a",
  "add",
  "i",
  "install",
  "link",
  "remove",
  "rm",
  "update",
]);
const LIFECYCLE_SCRIPTS = [
  "preinstall",
  "install",
  "postinstall",
  "preprepare",
  "prepare",
  "postprepare",
];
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
// Options that evaluate code given on the command line.
const BUN_EVAL_OPTIONS = new Set(["--eval", "--print", "-e", "-p"]);
// Options that run a workspace's script rather than the root manifest's.
const WORKSPACE_OPTIONS = new Set(["--cwd", "--filter", "-F", "--workspaces"]);

const ASSIGNMENT = /^[A-Za-z_]\w*=/u;
const DYNAMIC = /[$`]/u;
const SHELLS = new Set(["bash", "sh"]);
const SHELL_SHEBANG = /^#!.*\b(?:ba)?sh\b/u;
const BUN_SHEBANG = /^#!.*\bbun\b/u;
const ARRAY_EXPANSION = /^\$\{(\w+)\[@\]\}$/u;
// `$(cd "$(dirname "${BASH_SOURCE[0]}")<relative>" && pwd)<suffix>`: a path
// beside the running script.
const SCRIPT_DIRECTORY =
  /^\$\(cd "\$\(dirname "\$\{BASH_SOURCE\[0\]\}"\)([^"$`]*)" && pwd\)([^"$`]*)$/u;
const VARIABLE_REFERENCE = /\$(?:\{(\w+)\}|(\w+))/gu;
const MAX_EXPANSIONS = 16;

// Words that open or continue a compound command; a command follows them.
const LEADING_KEYWORDS = new Set([
  "!",
  "(",
  "do",
  "elif",
  "else",
  "if",
  "then",
  "until",
  "while",
  "{",
]);
// Words that close a compound command; only redirections follow them.
const CLOSING_KEYWORDS = new Set(["done", "esac", "fi", "}"]);
// Words whose remaining words are data: a loop list or a case subject.
const DATA_KEYWORDS = new Set(["case", "for", "select"]);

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
  ["sudo", { values: new Set<string>(), flags: new Set<string>() }],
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
 * What a `bun` invocation runs from the root manifest: scripts by name, none,
 * or something this module does not model.
 */
type BunRun =
  | { type: "scripts"; names: readonly string[] }
  | { type: "none" }
  | { type: "unresolved" };

const BUN_NONE: BunRun = { type: "none" };
const BUN_UNRESOLVED: BunRun = { type: "unresolved" };

const optionName = (option: string) => option.split("=", 1)[0] ?? option;

/**
 * The root scripts a `bun` invocation runs, from the words after `bun`:
 * `bun run <name>`, the `bun <name>` shorthand, or the lifecycle scripts of
 * an install. Bun's own commands, files, evaluated code and workspace runs
 * (`--filter`, `--cwd`) run none.
 */
const bunRun = (args: readonly string[]): BunRun => {
  let viaRun = false;
  let workspace = false;
  for (let index = 0; index < args.length; index += 1) {
    const word = args[index] ?? "";
    if (word.startsWith("-")) {
      const name = optionName(word);
      workspace ||= WORKSPACE_OPTIONS.has(name);
      if (BUN_EVAL_OPTIONS.has(name)) {
        return BUN_NONE;
      }
      if (BUN_VALUE_OPTIONS.has(name)) {
        index += word.includes("=") ? 0 : 1;
      } else if (!BUN_FLAGS.has(name) && !WORKSPACE_OPTIONS.has(name)) {
        return BUN_UNRESOLVED;
      }
      continue;
    }
    if (!viaRun && BUN_INSTALL_COMMANDS.has(word)) {
      return args.includes("--ignore-scripts")
        ? BUN_NONE
        : { type: "scripts", names: LIFECYCLE_SCRIPTS };
    }
    if (workspace) {
      return BUN_NONE;
    }
    if (word === "run" && !viaRun) {
      viaRun = true;
      continue;
    }
    if (!viaRun && BUN_COMMANDS.has(word)) {
      return BUN_NONE;
    }
    if (DYNAMIC.test(word)) {
      return BUN_UNRESOLVED;
    }
    return word.includes("/") || /\.[cm]?[jt]sx?$/u.test(word)
      ? BUN_NONE
      : { type: "scripts", names: [word] };
  }
  return BUN_NONE;
};

type VariableValue =
  { type: "known"; values: readonly string[] } | { type: "unknown" };
const UNKNOWN_VALUE: VariableValue = { type: "unknown" };

/**
 * Where a run of shell commands comes from: a workflow or action step, whose
 * file holds it, or a repository script, which `BASH_SOURCE` names.
 */
type ShellOrigin =
  { type: "step"; file: string } | { type: "script"; file: string };

type ShellContext = {
  origin: ShellOrigin;
  cwd: string | undefined;
  args: readonly string[] | undefined;
  environment: ReadonlyMap<string, string>;
  variables: Map<string, VariableValue>;
  arrays: Map<string, VariableValue>;
  functions: Set<string>;
  depth: number;
};

/** Every value `word` may take with the variables the script assigned. */
const expansions = (
  word: string,
  variables: ReadonlyMap<string, VariableValue>,
) => {
  let results = [""];
  let last = 0;
  for (const match of word.matchAll(VARIABLE_REFERENCE)) {
    const value = variables.get(match[1] ?? match[2] ?? "");
    const literal = word.slice(last, match.index);
    const options = value?.type === "known" ? value.values : [match[0]];
    results = results.flatMap((prefix) =>
      options.map((option) => `${prefix}${literal}${option}`),
    );
    if (results.length > MAX_EXPANSIONS) {
      return [word];
    }
    last = match.index + match[0].length;
  }
  return results.map((prefix) => `${prefix}${word.slice(last)}`);
};

const assigned = (
  previous: VariableValue | undefined,
  value: string,
): VariableValue => {
  if (previous?.type === "unknown") {
    return UNKNOWN_VALUE;
  }
  return {
    type: "known",
    values: [...new Set([...(previous?.values ?? []), value])],
  };
};

const stepShellRuns = (shell: unknown) =>
  shell === undefined ||
  (typeof shell === "string" &&
    ["bash", "pwsh", "powershell", "sh"].includes(
      shell.split(" ", 1)[0] ?? "",
    ));

const directory = (base: string | undefined, value: unknown) => {
  if (value === undefined) {
    return base;
  }
  return typeof value === "string" && !DYNAMIC.test(value) && base !== undefined
    ? path.posix.resolve(base, value)
    : undefined;
};

type RunDefaults = { shell: unknown; workingDirectory: unknown };

const runDefaults = (owner: unknown, outer: RunDefaults): RunDefaults => {
  const defaults = isRecord(owner) ? owner["defaults"] : undefined;
  const run = isRecord(defaults) ? defaults["run"] : undefined;
  return {
    shell: isRecord(run) && "shell" in run ? run["shell"] : outer.shell,
    workingDirectory:
      isRecord(run) && "working-directory" in run
        ? run["working-directory"]
        : outer.workingDirectory,
  };
};

/** What a walk over the gated jobs has found so far. */
type Walk = {
  read: RevisionReader;
  revision: string;
  scripts: string[];
  files: Map<string, string>;
  unresolved: string[];
  visited: Set<string>;
};

/** A walk at one point in a run of shell commands. */
type Shell = { walk: Walk; context: ShellContext };

const fail = ({ walk, context }: Shell, detail: string) => {
  walk.unresolved.push(`${context.origin.file}: ${detail}`);
};

const readFile = (walk: Walk, file: string) => {
  const outcome = walk.read(walk.revision, file);
  if (outcome.type === "read") {
    walk.files.set(file, outcome.text);
  }
  return outcome;
};

const subshell = ({ walk, context }: Shell): Shell => ({
  walk,
  context: {
    ...context,
    variables: new Map(context.variables),
    arrays: new Map(context.arrays),
    functions: new Set(context.functions),
  },
});

const environmentVariables = (environment: ReadonlyMap<string, string>) =>
  new Map(
    [...environment].map(([name, value]): [string, VariableValue] => [
      name,
      { type: "known", values: [value] },
    ]),
  );

const collectFunctions = (
  commands: readonly ShellCommand[],
  functions: Set<string>,
) => {
  for (const { words } of commands) {
    const start = words.findIndex((word) => !LEADING_KEYWORDS.has(word));
    const name = words[start] === "function" ? words[start + 1] : words[start];
    if (
      name !== undefined &&
      (words[start] === "function" || words[start + 1] === "()")
    ) {
      functions.add(name);
    }
  }
};

const runShell = (shell: Shell, script: string) => {
  const parsed = parseShell(script);
  if (parsed.type === "unmodelled") {
    fail(shell, `${parsed.reason} in ${JSON.stringify(script)}`);
    return;
  }
  collectFunctions(parsed.commands, shell.context.functions);
  for (const { words, substitutions } of parsed.commands) {
    for (const body of substitutions) {
      runShell(subshell(shell), body);
    }
    runWords(shell, words);
  }
};

/** A scalar's value: a literal, a path beside the running script, or unknown. */
const scalarValue = (value: string, context: ShellContext) => {
  const beside = SCRIPT_DIRECTORY.exec(value);
  if (beside === null) {
    const values = expansions(value, context.variables);
    return values.length === 1 ? values[0] : undefined;
  }
  if (context.origin.type !== "script") {
    return undefined;
  }
  const scriptDirectory = path.posix.dirname(context.origin.file);
  const [, relative = "", suffix = ""] = beside;
  return `${path.posix.join(REPOSITORY, scriptDirectory, relative)}${suffix}`;
};

const assign = (context: ShellContext, assignments: readonly string[]) => {
  for (const assignment of assignments) {
    const equals = assignment.indexOf("=");
    const name = assignment.slice(0, equals);
    const value = assignment.slice(equals + 1);
    if (value.startsWith("(") && value.endsWith(")")) {
      const items = value.slice(1, -1);
      context.arrays.set(
        name,
        /[$`"'\\]/u.test(items)
          ? UNKNOWN_VALUE
          : assigned(context.arrays.get(name), items.trim()),
      );
    } else {
      const scalar = scalarValue(value, context);
      context.variables.set(
        name,
        scalar === undefined || DYNAMIC.test(scalar)
          ? UNKNOWN_VALUE
          : assigned(context.variables.get(name), scalar),
      );
    }
  }
};

/** Runs `words`, past compound-command keywords and assignments. */
const runWords = (shell: Shell, input: readonly string[]) => {
  const { context } = shell;
  const words = input.flatMap((word) =>
    (word === "$@" || word === "$*") && context.args !== undefined
      ? context.args
      : [word],
  );
  let index = 0;
  for (let word = words[index]; word !== undefined; word = words[index]) {
    if (CLOSING_KEYWORDS.has(word) || word.startsWith("((")) {
      return;
    }
    if (DATA_KEYWORDS.has(word)) {
      if (word !== "case") {
        context.variables.set(words[index + 1] ?? "", UNKNOWN_VALUE);
      }
      return;
    }
    if (LEADING_KEYWORDS.has(word)) {
      index += 1;
    } else if (word === "function") {
      index += words[index + 2] === "()" ? 3 : 2;
    } else if (words[index + 1] === "()") {
      index += 2;
    } else {
      break;
    }
  }
  const assignments: string[] = [];
  while (ASSIGNMENT.test(words[index] ?? "")) {
    assignments.push(words[index] ?? "");
    index += 1;
  }
  if (index < words.length) {
    runCommand(shell, words.slice(index));
  } else {
    assign(context, assignments);
  }
};

/** Runs one command whose first word is its executable or a wrapper. */
const runCommand = (shell: Shell, input: readonly string[]) => {
  const words = [...input];
  let index = 0;
  for (;;) {
    while (ASSIGNMENT.test(words[index] ?? "")) {
      index += 1;
    }
    const executable = words[index];
    if (executable === undefined) {
      return;
    }
    const wrapper = WRAPPERS.get(executable);
    if (wrapper === undefined) {
      runExecutable(shell, executable, words.slice(index + 1));
      return;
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
        return;
      }
      if (executable === "env" && SPLIT_STRING_OPTIONS.has(name)) {
        const value = inline ? option.slice(name.length + 1) : words[index];
        index += inline ? 0 : 1;
        const split = parseShell(value ?? "");
        if (split.type === "unmodelled" || split.commands.length > 1) {
          fail(shell, `env ${option} ${value ?? ""}`);
          return;
        }
        const [command] = split.commands;
        for (const body of command?.substitutions ?? []) {
          runShell(subshell(shell), body);
        }
        words.splice(index, 0, ...(command?.words ?? []));
      } else if (wrapper.values.has(name)) {
        index += inline ? 0 : 1;
      } else if (!wrapper.flags.has(name)) {
        fail(shell, `${executable} ${option}`);
        return;
      }
    }
  }
};

const runExecutable = (
  shell: Shell,
  written: string,
  args: readonly string[],
) => {
  const { context } = shell;
  const array = ARRAY_EXPANSION.exec(written);
  const elements =
    array === null ? undefined : context.arrays.get(array[1] ?? "");
  if (elements?.type === "known") {
    for (const element of elements.values) {
      runWords(shell, [...element.split(/\s+/u).filter(Boolean), ...args]);
    }
    return;
  }
  for (const executable of expansions(written, context.variables)) {
    runResolved(shell, { executable, written, args });
  }
};

/** Runs a builtin that changes the shell; `false` for any other command. */
const runBuiltin = (
  shell: Shell,
  executable: string,
  args: readonly string[],
) => {
  const { context } = shell;
  switch (executable) {
    case "trap": {
      const [handler] = args;
      if (handler !== undefined && !handler.startsWith("-")) {
        runShell(subshell(shell), handler);
      }
      return true;
    }
    // Later relative paths name files this module no longer knows.
    case "cd":
      context.cwd = undefined;
      return true;
    // `read` assigns its operands values this module cannot know.
    case "read":
      for (const operand of args.filter((arg) => /^\w+$/u.test(arg))) {
        context.variables.set(operand, UNKNOWN_VALUE);
        context.arrays.set(operand, UNKNOWN_VALUE);
      }
      return true;
    default:
      return false;
  }
};

const runBun = (shell: Shell, args: readonly string[]) => {
  const run = bunRun(args);
  switch (run.type) {
    case "scripts":
      shell.walk.scripts.push(...run.names);
      return;
    case "unresolved":
      fail(shell, ["bun", ...args].join(" "));
      return;
    case "none":
      return;
  }
};

type ResolvedCommand = {
  executable: string;
  written: string;
  args: readonly string[];
};

const runResolved = (
  shell: Shell,
  { executable, written, args }: ResolvedCommand,
) => {
  const { context } = shell;
  const name = path.posix.basename(executable);
  if (DYNAMIC.test(executable)) {
    const reviewed = REVIEWED_DYNAMIC_EXECUTABLES.has(
      `${context.origin.file} ${written}`,
    );
    const named = !DYNAMIC.test(name) && EXECUTABLES_WITHOUT_SCRIPTS.has(name);
    if (!reviewed && !named) {
      fail(shell, `the executable ${written}`);
    }
    return;
  }
  if (context.functions.has(executable)) {
    return;
  }
  if (name === "bun") {
    runBun(shell, args);
    return;
  }
  if (runBuiltin(shell, executable, args)) {
    return;
  }
  if (SHELLS.has(name)) {
    const [script, ...rest] = args;
    if (script === undefined || script.startsWith("-")) {
      fail(shell, [executable, ...args].join(" "));
    } else {
      runFile(shell, { written: script, args: rest, interpreter: "shell" });
    }
    return;
  }
  // A relative path names a repository file; an absolute one outside the
  // checkout counts by its name, as a command found on PATH does.
  if (
    executable.includes("/") &&
    (!executable.startsWith("/") ||
      repositoryPath(executable, context) !== undefined)
  ) {
    runFile(shell, { written: executable, args, interpreter: "shebang" });
    return;
  }
  if (!EXECUTABLES_WITHOUT_SCRIPTS.has(name)) {
    fail(shell, `the executable ${executable}`);
  }
};

/** Arguments as the called script receives them, where they are known. */
const expandedArgs = (args: readonly string[], context: ShellContext) =>
  args.map((arg) => {
    const values = expansions(arg, context.variables);
    return values.length === 1 ? (values[0] ?? arg) : arg;
  });

const repositoryPath = (written: string, context: ShellContext) => {
  const targets = expansions(written, context.variables);
  const [target] = targets;
  if (targets.length !== 1 || target === undefined || DYNAMIC.test(target)) {
    return undefined;
  }
  let resolved: string | undefined;
  if (target.startsWith("/")) {
    resolved = path.posix.normalize(target);
  } else if (context.cwd !== undefined) {
    resolved = path.posix.resolve(context.cwd, target);
  }
  return resolved?.startsWith(`${REPOSITORY}/`) === true
    ? resolved.slice(REPOSITORY.length + 1)
    : undefined;
};

type RunFileOptions = {
  written: string;
  args: readonly string[];
  interpreter: "shell" | "shebang";
};

/** Whether a script read for `interpreter` runs as shell, as Bun, or neither. */
const scriptKind = (
  file: string,
  text: string,
  interpreter: RunFileOptions["interpreter"],
) => {
  if (interpreter === "shell") {
    return "shell";
  }
  const shebang = text.startsWith("#!") ? (text.split("\n", 1)[0] ?? "") : "";
  if (BUN_SHEBANG.test(shebang)) {
    return "bun";
  }
  return SHELL_SHEBANG.test(shebang) || (shebang === "" && file.endsWith(".sh"))
    ? "shell"
    : "other";
};

/** Reads a repository script and runs it with `args` as `$@`. */
const runFile = (
  shell: Shell,
  { written, args: input, interpreter }: RunFileOptions,
) => {
  const { walk, context } = shell;
  const file = repositoryPath(written, context);
  if (file === undefined) {
    fail(shell, `the script ${written} outside the repository`);
    return;
  }
  if (REVIEWED_OPAQUE_FILES.has(file)) {
    return;
  }
  if (context.depth >= MAX_DEPTH) {
    fail(shell, `${file} nested deeper than ${String(MAX_DEPTH)}`);
    return;
  }
  const args = expandedArgs(input, context);
  const key = JSON.stringify([file, args]);
  if (walk.visited.has(key)) {
    return;
  }
  walk.visited.add(key);
  const outcome = readFile(walk, file);
  if (outcome.type === "unreadable") {
    fail(shell, outcome.reason);
    return;
  }
  switch (scriptKind(file, outcome.text, interpreter)) {
    case "bun":
      return;
    case "other":
      fail(shell, `${file}, which is not a shell script`);
      return;
    case "shell":
      runShell(
        {
          walk,
          context: {
            origin: { type: "script", file },
            cwd: context.cwd,
            args,
            environment: context.environment,
            variables: environmentVariables(context.environment),
            arrays: new Map(),
            functions: new Set(),
            depth: context.depth + 1,
          },
        },
        outcome.text,
      );
  }
};

type StepOptions = {
  step: unknown;
  file: string;
  defaults: RunDefaults;
  environment: ReadonlyMap<string, string>;
  depth: number;
};

const runStep = (
  walk: Walk,
  { step, file, defaults, environment, depth }: StepOptions,
) => {
  if (!isRecord(step)) {
    return;
  }
  const origin: ShellOrigin = { type: "step", file };
  const { run, uses } = step;
  if (typeof run === "string") {
    const shell: Shell = {
      walk,
      context: {
        origin,
        cwd: directory(
          directory(REPOSITORY, defaults.workingDirectory),
          step["working-directory"],
        ),
        args: undefined,
        environment,
        variables: environmentVariables(environment),
        arrays: new Map(),
        functions: new Set(),
        depth,
      },
    };
    const stepShell = "shell" in step ? step["shell"] : defaults.shell;
    if (stepShellRuns(stepShell)) {
      runShell(shell, run);
    } else {
      fail(shell, `a step with shell ${JSON.stringify(stepShell)}`);
    }
  }
  if (typeof uses === "string") {
    runAction(walk, { uses, origin, depth });
  }
};

type ActionOptions = { uses: string; origin: ShellOrigin; depth: number };

/** Reads a local action's definition; `undefined` after recording why not. */
const localAction = (walk: Walk, { uses, origin, depth }: ActionOptions) => {
  const local = /^[$.]\//u.test(uses)
    ? path.posix.normalize(uses.slice(2))
    : undefined;
  // A remote action runs code from outside the repository.
  if (
    local === undefined ||
    REVIEWED_OPAQUE_FILES.has(local) ||
    walk.visited.has(local)
  ) {
    return undefined;
  }
  walk.visited.add(local);
  const failAction = (detail: string) => {
    walk.unresolved.push(`${origin.file}: the action ${uses}: ${detail}`);
  };
  if (depth >= MAX_DEPTH) {
    failAction(`nested deeper than ${String(MAX_DEPTH)}`);
    return undefined;
  }
  const found = ["action.yml", "action.yaml"].flatMap((name) => {
    const file = path.posix.join(local, name);
    const outcome = readFile(walk, file);
    return outcome.type === "read" ? [{ file, text: outcome.text }] : [];
  })[0];
  if (found === undefined) {
    failAction("no action.yml or action.yaml");
    return undefined;
  }
  const action: unknown = Bun.YAML.parse(found.text);
  const runs = isRecord(action) ? action["runs"] : undefined;
  if (
    !isRecord(runs) ||
    runs["using"] !== "composite" ||
    !Array.isArray(runs["steps"])
  ) {
    failAction("not a composite action");
    return undefined;
  }
  return { local, file: found.file, steps: runs["steps"] };
};

/** Runs a local composite action's steps. */
const runAction = (walk: Walk, options: ActionOptions) => {
  const action = localAction(walk, options);
  if (action === undefined) {
    return;
  }
  const environment = new Map([
    ["GITHUB_ACTION_PATH", path.posix.join(REPOSITORY, action.local)],
  ]);
  for (const step of action.steps) {
    runStep(walk, {
      step,
      file: action.file,
      defaults: { shell: undefined, workingDirectory: undefined },
      environment,
      depth: options.depth + 1,
    });
  }
};

const runScript = (walk: Walk, command: string) => {
  runShell(
    {
      walk,
      context: {
        origin: { type: "step", file: MANIFEST },
        cwd: REPOSITORY,
        args: undefined,
        environment: new Map(),
        variables: new Map(),
        arrays: new Map(),
        functions: new Set(),
        depth: 0,
      },
    },
    command,
  );
};

/**
 * The jobs, the root scripts and repository files they reach, and, when a
 * command could run a script this module cannot name, the whole manifest:
 * then any change to it may change what the jobs run.
 */
type RunDefinition = {
  jobs: Readonly<Record<string, unknown>>;
  scripts: ReadonlyMap<string, string>;
  files: ReadonlyMap<string, string>;
  manifest: string | undefined;
};

const parsedWorkflow = (text: string, revision: string) => {
  const workflow: unknown = Bun.YAML.parse(text);
  if (!isRecord(workflow) || !isRecord(workflow["jobs"])) {
    throw new DesktopRustDefinitionError(
      `${WORKFLOW} at ${revision} has no jobs`,
    );
  }
  return { workflow, jobs: workflow["jobs"] };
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

/** The jobs gated on the desktop Rust scope and everything they run. */
const runDefinition = (
  read: RevisionReader,
  revision: string,
): RunDefinition => {
  const { workflow, jobs } = parsedWorkflow(
    requiredFile(read, revision, WORKFLOW),
    revision,
  );
  const manifest = requiredFile(read, revision, MANIFEST);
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
  const walk: Walk = {
    read,
    revision,
    scripts: [],
    files: new Map(),
    unresolved: [],
    visited: new Set(),
  };
  const workflowDefaults = runDefaults(workflow, {
    shell: undefined,
    workingDirectory: undefined,
  });
  for (const job of Object.values(rustJobs)) {
    const steps = isRecord(job) ? job["steps"] : undefined;
    for (const step of Array.isArray(steps) ? steps : []) {
      runStep(walk, {
        step,
        file: WORKFLOW,
        defaults: runDefaults(job, workflowDefaults),
        environment: new Map(),
        depth: 0,
      });
    }
  }
  const reached = new Map<string, string>();
  for (
    let name = walk.scripts.pop();
    name !== undefined;
    name = walk.scripts.pop()
  ) {
    const command = scripts.get(name);
    if (command === undefined || reached.has(name)) {
      continue;
    }
    reached.set(name, command);
    runScript(walk, command);
  }
  return {
    jobs: rustJobs,
    scripts: reached,
    files: walk.files,
    manifest: walk.unresolved.length > 0 ? manifest : undefined,
  };
};

const sameEntries = (
  base: ReadonlyMap<string, string>,
  head: ReadonlyMap<string, string>,
) =>
  [...base.keys(), ...head.keys()].every(
    (name) => base.get(name) === head.get(name),
  );

const sameDefinition = (base: RunDefinition, head: RunDefinition) =>
  JSON.stringify(base.jobs) === JSON.stringify(head.jobs) &&
  base.manifest === head.manifest &&
  sameEntries(base.scripts, head.scripts) &&
  sameEntries(base.files, head.files);

type DesktopRustDefinitionOptions = {
  base: string;
  head: string;
  root?: string | undefined;
  read?: RevisionReader;
};

/**
 * Whether the desktop Rust jobs' workflow definition, or a root package.json
 * script or repository file their steps run, differs between `base` and
 * `head`. Throws when ci.yml or package.json cannot be read on either side,
 * so the planner fails closed.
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
