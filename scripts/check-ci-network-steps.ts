import { panic } from "better-result";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import * as v from "valibot";

import { pushEach } from "@stll/collections";

// Every network fetch in CI either retries or is served by a cache-first
// action, and every step that fetches has its own deadline.
//
// Rules, checked over every workflow and repository composite action:
// - retry: a `run:` command that fetches (curl, wget, cargo fetch/install,
//   any other cargo command that resolves the dependency graph, bun
//   install/ci/add, npm/pnpm/yarn install, npx/bunx of a remote package,
//   docker pull, playwright install, gh release download, or a git network
//   command (clone, fetch, ls-remote, pull) runs
//   through scripts/retry.sh, or scripts/gh-retry.sh for the GitHub API. A
//   curl that carries its own `--retry N --retry-all-errors` budget counts as
//   retried, and a curl or wget that only names a loopback address is a
//   readiness probe, not a fetch. A cargo command that runs `--frozen` or
//   `--offline`, or under `CARGO_NET_OFFLINE=true` (inline, or in the step,
//   job or workflow env), downloads nothing: its crates come from a retried
//   `cargo fetch --locked` before it. Repository shell scripts a step invokes
//   are scanned too; a script invoked through retry.sh is retried as a whole.
// - timeout: a workflow step that fetches, in its own `run:`, in a script it
//   invokes, or through a repository composite action, declares its own
//   `timeout-minutes`. The job deadline does not count: it bounds the whole
//   job, so a hung download would spend every other step's budget first.
//   Composite steps cannot declare a timeout, so the calling step owns it.
// - budget: a step that runs a command retrying within a known worst case
//   (BUDGETED_CALLS: pinned image pulls, run-artifact downloads and the
//   scripts that make them) has a deadline, its own or else its job's, at
//   least that worst case, summed over the calls it and its composite
//   actions make, plus a minute for its own work; otherwise the deadline
//   cancels a retry that would have recovered. A script entry's worst case
//   is read from the calls in its body. A repository script that makes such
//   a call needs its own entry, so a new pull or download cannot hide in a
//   script, and no workflow may override the download settings the budget
//   reads.
//   The shared retrying checkout is budgeted too (CHECKOUT_RETRY_MINUTES). Its
//   job's deadline holds one retry, the deadlines of the steps that run
//   unconditionally, the longest deadline of a conditional step, and a minute
//   for the steps without one. Each of those deadlines is a number on a step
//   outside a parallel group, so the sum can be read.
// - prefetch: a blobless clone fetches each blob a later read lacks on its
//   own, with no retry or deadline. A job whose partial-clone checkout holds
//   the whole tree and history (no sparse-checkout, a fetch-depth other than
//   1) runs
//   scripts/prefetch-comparison-objects.sh as its first step after the
//   checkout, and a step that fetches more commits into a blobless clone
//   runs it too, so reads of comparison commits stay local. A sparse
//   checkout is blobless as well; its reads are not covered yet.
//
// - pull: a `docker run`, `docker create`, or `docker compose up|run|create`
//   command in a workflow, composite action, invoked repository script, or
//   invoked package.json script passes `--pull=never` (or `--pull never`)
//   before the image or service name so container startup never pulls an image
//   implicitly from a registry without retries or mirror fallback. Pull the
//   image first with scripts/ci-service-images.ts.
//
// Actions such as actions/cache, actions/setup-*, oven-sh/setup-bun and
// ./.github/actions/docker-login are cache-first or retry internally and are
// not commands this guard parses. scripts/ci-network-steps-allowlist.json lists
// the steps that cannot comply yet, one reason each. It only shrinks: an
// entry that no longer matches a violation fails, and `--base <ref>` rejects
// entries the base revision does not have.
import { trackedPaths } from "../packages/scripts/src/git-tracked-paths.ts";
import { BASELINE_PATHS } from "./baseline-paths";
import {
  CHECKOUT_RETRY_MINUTES,
  RETRYING_CHECKOUT_ACTION,
} from "./ci-job-classification/checkout-actions";
import { buildBudgetMs, IMAGE_MODE_BUDGET_MS } from "./ci-service-images";
import { addedEntries } from "./ledger-membership";
import { flattenWorkflowSteps } from "./workflow-steps";

const ALLOWLIST_REL = BASELINE_PATHS.ciNetworkSteps;

export type NetworkRule = "retry" | "timeout" | "budget" | "prefetch" | "pull";

/** What the environment of a scanned command already guarantees. */
export type ShellContext = {
  /** CARGO_NET_OFFLINE=true: cargo resolves from its local cache only. */
  cargoOffline?: boolean;
};

export type NetworkFetch = {
  kind: string;
  wrapped: boolean;
  command: string;
  source: string;
};

export type NetworkViolation = {
  id: string;
  rule: NetworkRule;
  message: string;
};

const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const FETCH_PATTERNS: readonly { kind: string; pattern: RegExp }[] = [
  { kind: "curl", pattern: /(?:^|[\s"'(`=])curl(?=\s|$)/u },
  { kind: "wget", pattern: /(?:^|[\s"'(`=])wget(?=\s|$)/u },
  {
    kind: "cargo fetch/install",
    pattern: /\bcargo\s+(?:\+\S+\s+)?(?:fetch|install|binstall)(?=\s|$)/u,
  },
  {
    kind: "bun install",
    pattern: /\bbun\s+(?:--\S+\s+)*(?:install|i|ci|add)(?=\s|$)/u,
  },
  {
    kind: "package manager install",
    pattern:
      /\b(?:npm\s+(?:install|i|ci|add)|pnpm\s+(?:install|i|add)|yarn\s+(?:install|add))(?=\s|$)/u,
  },
  { kind: "docker pull", pattern: /\bdocker\s+(?:image\s+)?pull(?=\s|$)/u },
  { kind: "playwright install", pattern: /\bplaywright\s+install(?=\s|$)/u },
  {
    kind: "gh release download",
    pattern:
      /(?:\bgh|gh-retry\.sh["']?|\$\{?GH_RETRY_SCRIPT\}?["']?)\s+release\s+download(?=\s|$)/u,
  },
  {
    kind: "git clone",
    pattern:
      /\bgit\s+(?:(?:(?:-c|-C)\s+(?:[^\s"']|"[^"]*"|'[^']*')+|--no-pager|--(?:git-dir|work-tree)=(?:[^\s"']|"[^"]*"|'[^']*')+)\s+)*clone(?=\s|$)/u,
  },
  {
    kind: "git fetch",
    pattern:
      /\bgit\s+(?:(?:(?:-c|-C)\s+(?:[^\s"']|"[^"]*"|'[^']*')+|--no-pager|--(?:git-dir|work-tree)=(?:[^\s"']|"[^"]*"|'[^']*')+)\s+)*fetch(?=\s|$)/u,
  },
  {
    kind: "git ls-remote",
    pattern:
      /\bgit\s+(?:(?:(?:-c|-C)\s+(?:[^\s"']|"[^"]*"|'[^']*')+|--no-pager|--(?:git-dir|work-tree)=(?:[^\s"']|"[^"]*"|'[^']*')+)\s+)*ls-remote(?=\s|$)/u,
  },
  {
    kind: "git pull",
    pattern:
      /\bgit\s+(?:(?:(?:-c|-C)\s+(?:[^\s"']|"[^"]*"|'[^']*')+|--no-pager|--(?:git-dir|work-tree)=(?:[^\s"']|"[^"]*"|'[^']*')+)\s+)*pull(?=\s|$)/u,
  },
];

// Cargo downloads every crate missing from its cache whenever a command reads
// the dependency graph, so building, testing and linting fetch just as
// `cargo fetch` does. The Tauri CLI drives the same cargo build.
const CARGO_RESOLVE =
  /\bcargo\s+(?:\+\S+\s+)?(?:build|b|check|c|test|t|clippy|doc|d|run|r|bench|rustc|rustdoc|tree|metadata|deny|nextest|llvm-cov|update|generate-lockfile|vendor|package|publish|tauri)(?=\s|$)|\btauri\s+(?:build|dev|bundle)(?=\s|$)/u;
const CARGO_OFFLINE_FLAG = /(?:^|\s)--(?:frozen|offline)(?=[\s=]|$)/u;
const CARGO_OFFLINE_ASSIGNMENT = /\bCARGO_NET_OFFLINE=["']?true["']?(?=\s)/u;
const CARGO_NO_DEPS = /(?:^|\s)--no-deps(?=\s|$)/u;

type ImplicitDockerPull = {
  kind: string;
  source: string;
};

type HeredocOpener = {
  delimiter: string;
  stripTabs: boolean;
};

/**
 * First heredoc opener (`<<DELIM`, `<<-DELIM`, `<<'DELIM'`, `<<"DELIM"`)
 * outside quotes and comments, ignoring `<<<` here-strings.
 */
const heredocOpener = (line: string): HeredocOpener | undefined => {
  let quote: "'" | '"' | null = null;
  for (let index = 0; index < line.length; index += 1) {
    const ch = line.charAt(index);
    if (ch === "\\" && quote !== "'") {
      index += 1;
      continue;
    }
    if (quote !== null) {
      if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === "#" && (index === 0 || /\s/u.test(line.charAt(index - 1)))) {
      return undefined;
    }
    if (ch !== "<" || line.charAt(index + 1) !== "<") {
      continue;
    }
    if (line.charAt(index + 2) === "<") {
      index += 2;
      continue;
    }
    let cursor = index + 2;
    const stripTabs = line.charAt(cursor) === "-";
    if (stripTabs) {
      cursor += 1;
    }
    while (
      cursor < line.length &&
      (line.charAt(cursor) === " " || line.charAt(cursor) === "\t")
    ) {
      cursor += 1;
    }
    let delimiter = "";
    let delimQuote: "'" | '"' | null = null;
    while (cursor < line.length) {
      const next = line.charAt(cursor);
      if (delimQuote !== null) {
        if (next === delimQuote) {
          delimQuote = null;
        } else {
          delimiter += next;
        }
      } else if (next === "'" || next === '"') {
        delimQuote = next;
      } else if (next === "\\") {
        cursor += 1;
        delimiter += line.charAt(cursor);
      } else if (/[\s;&|<>()]/u.test(next)) {
        break;
      } else {
        delimiter += next;
      }
      cursor += 1;
    }
    if (delimiter !== "") {
      return { delimiter, stripTabs };
    }
  }
  return undefined;
};

/** Replace heredoc body lines with empty lines so data is never parsed as commands. */
const stripHeredocs = (source: string): string => {
  let active: HeredocOpener | undefined;
  return source
    .split("\n")
    .map((line) => {
      if (active !== undefined) {
        const candidate = active.stripTabs ? line.replace(/^\t+/u, "") : line;
        if (candidate === active.delimiter) {
          active = undefined;
        }
        return "";
      }
      active = heredocOpener(line);
      return line;
    })
    .join("\n");
};

const isRedirectionFd = (word: string): boolean =>
  word.length > 0 && [...word].every((ch) => ch >= "0" && ch <= "9");

/**
 * Tokenize one shell command segment into quote-removed words, dropping
 * redirection operators and their targets.
 */
const shellWords = (segment: string): string[] => {
  const words: string[] = [];
  let current = "";
  let inWord = false;
  let quote: "'" | '"' | null = null;
  let skipNextWord = false;
  const flush = () => {
    if (!inWord) {
      return;
    }
    if (skipNextWord) {
      skipNextWord = false;
    } else {
      words.push(current);
    }
    current = "";
    inWord = false;
  };
  for (let index = 0; index < segment.length; index += 1) {
    const ch = segment.charAt(index);
    if (quote === "'") {
      if (ch === "'") {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (quote === '"') {
      if (ch === '"') {
        quote = null;
      } else if (
        ch === "\\" &&
        index + 1 < segment.length &&
        '\\"$`'.includes(segment.charAt(index + 1))
      ) {
        index += 1;
        current += segment.charAt(index);
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === "\\" && index + 1 < segment.length) {
      index += 1;
      current += segment.charAt(index);
      inWord = true;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      inWord = true;
      continue;
    }
    if (/\s/u.test(ch)) {
      flush();
      continue;
    }
    if (ch === ">" || ch === "<") {
      if (inWord && !isRedirectionFd(current)) {
        flush();
      } else {
        current = "";
        inWord = false;
      }
      let next = index + 1;
      if (segment.charAt(next) === ch) {
        next += 1;
      }
      if (segment.charAt(next) === "&") {
        next += 1;
        while (next < segment.length && !/\s/u.test(segment.charAt(next))) {
          next += 1;
        }
        index = next - 1;
      } else {
        index = next - 1;
        skipNextWord = true;
      }
      continue;
    }
    current += ch;
    inWord = true;
  }
  flush();
  return words;
};

const isEnvAssignment = (word: string): boolean => {
  const eq = word.indexOf("=");
  if (eq <= 0) {
    return false;
  }
  const name = word.slice(0, eq);
  return /^[A-Za-z_]\w*$/u.test(name);
};

const LEADING_COMMAND_PREFIXES = new Set([
  "if",
  "while",
  "until",
  "time",
  "!",
  "{",
  "(",
  "exec",
  "command",
  "nohup",
  "sudo",
]);
const ENV_VALUE_FLAGS = new Set([
  "-u",
  "-C",
  "-S",
  "--unset",
  "--chdir",
  "--split-string",
]);
const TIMEOUT_VALUE_FLAGS = new Set(["-k", "-s", "--kill-after", "--signal"]);
const isShellInterpreter = (word: string): boolean =>
  word === "bash" ||
  word === "sh" ||
  word === "$BASH" ||
  (word.startsWith("$") && word.slice(1) === "{BASH}");

const isRetryHelperWord = (word: string): boolean =>
  word.endsWith("retry.sh") ||
  (word.startsWith("$") && word.toUpperCase().includes("RETRY"));

/** Advance past shell keywords, env assignments, timeout, and retry.sh wrappers. */
const commandPosition = (words: readonly string[]): number => {
  let index = 0;
  while (index < words.length) {
    const word = words[index] ?? "";
    if (LEADING_COMMAND_PREFIXES.has(word) || isEnvAssignment(word)) {
      index += 1;
      continue;
    }
    if (word === "env") {
      index += 1;
      while (index < words.length) {
        const next = words[index] ?? "";
        if (ENV_VALUE_FLAGS.has(next)) {
          index += 2;
        } else if (next.startsWith("-") || isEnvAssignment(next)) {
          index += 1;
        } else {
          break;
        }
      }
      continue;
    }
    if (word === "timeout") {
      index += 1;
      while (index < words.length) {
        const next = words[index] ?? "";
        if (TIMEOUT_VALUE_FLAGS.has(next)) {
          index += 2;
        } else if (next.startsWith("-")) {
          index += 1;
        } else {
          break;
        }
      }
      // Skip the duration argument.
      index += 1;
      continue;
    }
    if (isShellInterpreter(word) && isRetryHelperWord(words[index + 1] ?? "")) {
      index += 2;
      continue;
    }
    if (isRetryHelperWord(word)) {
      index += 1;
      continue;
    }
    break;
  }
  return index;
};

const DOCKER_GLOBAL_VALUE_FLAGS = new Set([
  "-H",
  "--host",
  "-c",
  "--context",
  "-l",
  "--log-level",
  "--config",
  "--tlscacert",
  "--tlscert",
  "--tlskey",
]);
const COMPOSE_GLOBAL_VALUE_FLAGS = new Set([
  "-f",
  "--file",
  "-p",
  "--project-name",
  "--profile",
  "--project-directory",
  "--env-file",
  "--ansi",
  "--progress",
  "--parallel",
]);
const DOCKER_CONTAINER_BOOLEAN_FLAGS = new Set([
  "--detach",
  "--rm",
  "--init",
  "--interactive",
  "--tty",
  "--read-only",
  "--privileged",
  "--publish-all",
  "--sig-proxy",
  "--no-healthcheck",
  "--oom-kill-disable",
  "--disable-content-trust",
]);
const DOCKER_CONTAINER_SHORT_VALUE_FLAGS = new Set([
  "a",
  "c",
  "e",
  "h",
  "l",
  "m",
  "p",
  "u",
  "v",
  "w",
]);
const COMPOSE_SUBCOMMAND_BOOLEAN_FLAGS = new Set([
  "--detach",
  "--wait",
  "--build",
  "--no-build",
  "--no-deps",
  "--force-recreate",
  "--no-recreate",
  "--always-recreate-deps",
  "--remove-orphans",
  "--abort-on-container-exit",
  "--abort-on-container-failure",
  "--quiet-pull",
  "--no-color",
  "--no-log-prefix",
  "--timestamps",
  "--no-start",
  "--watch",
  "--renew-anon-volumes",
  "--yes",
  "--menu",
  "--attach-dependencies",
  "--rm",
  "--interactive",
  "--no-TTY",
  "--service-ports",
  "--use-aliases",
  "--publish-all",
]);
const COMPOSE_SUBCOMMAND_SHORT_VALUE_FLAGS = new Set([
  "e",
  "l",
  "p",
  "t",
  "u",
  "v",
  "w",
]);

type DockerPullTarget = {
  kind: string;
  optionsStart: number;
  booleanFlags: ReadonlySet<string>;
  shortValueFlags: ReadonlySet<string>;
};

const isArrayExpansion = (word: string): boolean =>
  word.startsWith("${") && (word.endsWith("[@]}") || word.endsWith("[*]"));

const skipFlagTokens = (
  words: readonly string[],
  start: number,
  valueFlags: ReadonlySet<string>,
): number => {
  let index = start;
  while (index < words.length) {
    const word = words[index] ?? "";
    if (isArrayExpansion(word)) {
      index += 1;
      continue;
    }
    if (!word.startsWith("-") || word === "-") {
      break;
    }
    if (word === "--") {
      return index + 1;
    }
    index += valueFlags.has(word) ? 2 : 1;
  }
  return index;
};

const parseComposePullTarget = (
  words: readonly string[],
  start: number,
): DockerPullTarget | undefined => {
  const subIndex = skipFlagTokens(words, start, COMPOSE_GLOBAL_VALUE_FLAGS);
  const subcommand = words[subIndex];
  if (subcommand !== "up" && subcommand !== "run" && subcommand !== "create") {
    return undefined;
  }
  return {
    kind: `docker compose ${subcommand}`,
    optionsStart: subIndex + 1,
    booleanFlags: COMPOSE_SUBCOMMAND_BOOLEAN_FLAGS,
    shortValueFlags: COMPOSE_SUBCOMMAND_SHORT_VALUE_FLAGS,
  };
};

const parseDockerPullTarget = (
  words: readonly string[],
): DockerPullTarget | undefined => {
  const start = commandPosition(words);
  const command = words[start];
  if (command === "docker-compose") {
    return parseComposePullTarget(words, start + 1);
  }
  if (command !== "docker") {
    return undefined;
  }
  let subIndex = skipFlagTokens(words, start + 1, DOCKER_GLOBAL_VALUE_FLAGS);
  let subcommand = words[subIndex];
  if (subcommand === "compose") {
    return parseComposePullTarget(words, subIndex + 1);
  }
  if (subcommand === "container") {
    subIndex += 1;
    subcommand = words[subIndex];
  }
  if (subcommand !== "run" && subcommand !== "create") {
    return undefined;
  }
  return {
    kind: `docker ${subcommand}`,
    optionsStart: subIndex + 1,
    booleanFlags: DOCKER_CONTAINER_BOOLEAN_FLAGS,
    shortValueFlags: DOCKER_CONTAINER_SHORT_VALUE_FLAGS,
  };
};

/**
 * Inspect only the options before the image/service name (or `--`).
 * The last `--pull` flag wins; anything other than `never` may pull.
 */
const implicitDockerPullKind = (segment: string): string | undefined => {
  const words = shellWords(segment);
  const target = parseDockerPullTarget(words);
  if (target === undefined) {
    return undefined;
  }
  let pullPolicy: string | undefined;
  let index = target.optionsStart;
  while (index < words.length) {
    const word = words[index] ?? "";
    if (word === "--" || !word.startsWith("-") || word === "-") {
      break;
    }
    if (word === "--pull") {
      pullPolicy = words[index + 1];
      index += 2;
      continue;
    }
    if (word.startsWith("--pull=")) {
      pullPolicy = word.slice("--pull=".length);
      index += 1;
      continue;
    }
    if (word.startsWith("--")) {
      index += word.includes("=") || target.booleanFlags.has(word) ? 1 : 2;
      continue;
    }
    const shortFlag = word.charAt(1);
    index += word.length === 2 && target.shortValueFlags.has(shortFlag) ? 2 : 1;
  }
  return pullPolicy === "never" ? undefined : target.kind;
};

/** Container-starting commands in one shell body that lack `--pull=never`. */
const scanImplicitDockerPulls = (
  source: string,
  label: string,
): ImplicitDockerPull[] =>
  logicalLines(stripHeredocs(source)).flatMap((line) =>
    segments(line).flatMap((segment) => {
      const kind = implicitDockerPullKind(segment);
      return kind === undefined ? [] : [{ kind, source: label }];
    }),
  );

/** Whether a cargo command that reads the dependency graph may download. */
const cargoResolveFetches = (
  segment: string,
  context: ShellContext,
): boolean => {
  const match = CARGO_RESOLVE.exec(segment);
  if (match === null || context.cargoOffline === true) {
    return false;
  }
  // Arguments after `--` belong to the program cargo runs, not to cargo.
  const own = segment.slice(match.index).split(/\s--(?=\s|$)/u)[0] ?? "";
  const metadataOnly = /^cargo\s+(?:\+\S+\s+)?metadata\b/u.test(own);
  return !(
    CARGO_OFFLINE_FLAG.test(own) ||
    CARGO_OFFLINE_ASSIGNMENT.test(segment.slice(0, match.index)) ||
    // Package metadata without the dependency graph reads only manifests.
    (metadataOnly && CARGO_NO_DEPS.test(own))
  );
};

// Shell syntax that may precede a command without changing what it runs.
const CONTROL_PREFIX =
  /^(?:(?:if|while|until|time|!|\{|\(|\$\(|`|exec|command|env|[A-Za-z_]\w*=(?:\$\(|`|"[^"]*"|'[^']*'|[^\s$`(]*))(?:\s+|(?<=[(`])))+/u;
// A command retries only when the retry helper is the command it runs.
const RETRY_START =
  /^(?:(?:bash|sh|"?\$\{?BASH\}?"?)\s+)?(?:["']?[^\s"']*(?:gh-)?retry\.sh["']?|"?\$\{?\w*(?:retry|RETRY)\w*\}?"?)(?:\s|$)/u;

/** Whether a command segment runs through the retry helper. */
const startsWithRetry = (segment: string): boolean =>
  RETRY_START.test(
    segment
      .replace(CONTROL_PREFIX, "")
      .replace(/^timeout\s+(?:[1-9]\d*[smhd]?|"\$[A-Za-z_]\w*")\s+/u, ""),
  );
const NATIVE_CURL_RETRY = /--retry[\s=]+[1-9]/u;
// A loopback host ends the hostname: `localhost.example.com` is remote.
const LOOPBACK = /\b(?:localhost|127\.0\.0\.1|0\.0\.0\.0)(?![\w.-])|\[::1\]/u;
const REMOTE_URL =
  /\bhttps?:\/\/(?!(?:localhost|127\.0\.0\.1|0\.0\.0\.0)(?![\w.-])|\[::1\])/u;
const PROSE = /^\s*(?:echo|printf|:)(?:\s|$)/u;

// A `case` arm's pattern list (`a|b|scripts/x.sh)`) names paths, not commands.
const CASE_PATTERN = /^\s*[^\s"'`$()=|]+(?:\|[^\s"'`$()=|]+)*\)/u;

/** The end of a `$(...)` body starting at `start`, honoring nesting and quotes. */
const substitutionEnd = (line: string, start: number): number => {
  let depth = 1;
  let quote: "'" | '"' | null = null;
  for (let index = start; index < line.length; index += 1) {
    const character = line[index];
    if (character === "\\" && quote !== "'") {
      index += 1;
    } else if (quote !== null) {
      if (character === quote) {
        quote = null;
      }
    } else if (character === "'" || character === '"') {
      quote = character;
    } else if (character === "(") {
      depth += 1;
    } else if (character === ")") {
      depth -= 1;
      if (depth === 0) {
        return index;
      }
    }
  }
  return line.length;
};

/**
 * Lift command substitutions out of a line. The shell runs them before the
 * enclosing command starts, so an enclosing retry.sh never retries them: each
 * body becomes its own command line and the enclosing line keeps a
 * placeholder.
 */
export const liftSubstitutions = (line: string): string[] => {
  const lifted: string[] = [];
  let outer = "";
  let single = false;
  // Inside double quotes an apostrophe is literal text, not a quote.
  let double = false;
  for (let index = 0; index < line.length; index += 1) {
    const character = line[index] ?? "";
    if (character === "\\" && !single) {
      outer += line.slice(index, index + 2);
      index += 1;
      continue;
    }
    if (character === '"' && !single) {
      double = !double;
      outer += character;
      continue;
    }
    if (character === "'" && !double) {
      single = !single;
      outer += character;
      continue;
    }
    if (single) {
      outer += character;
      continue;
    }
    if (
      character === "$" &&
      line[index + 1] === "(" &&
      line[index + 2] !== "("
    ) {
      const end = substitutionEnd(line, index + 2);
      pushEach(lifted, liftSubstitutions(line.slice(index + 2, end)));
      outer += "SUBSTITUTION";
      index = end;
      continue;
    }
    if (character === "`") {
      const close = line.indexOf("`", index + 1);
      const end = close === -1 ? line.length : close;
      pushEach(lifted, liftSubstitutions(line.slice(index + 1, end)));
      outer += "SUBSTITUTION";
      index = end;
      continue;
    }
    outer += character;
  }
  return [outer, ...lifted];
};

/** Drop comments and join continuation lines, keeping one logical line each. */
const logicalLines = (source: string): string[] =>
  source
    .replaceAll(/\\\r?\n/gu, " ")
    .split("\n")
    .map((line) => line.replace(CASE_PATTERN, ""))
    .map((line) => {
      let quote: "'" | '"' | null = null;
      for (let index = 0; index < line.length; index += 1) {
        const character = line[index];
        if (character === "\\" && quote !== "'") {
          index += 1;
        } else if (quote !== null) {
          if (character === quote) {
            quote = null;
          }
        } else if (character === "'" || character === '"') {
          quote = character;
        } else if (
          character === "#" &&
          (index === 0 || /\s/u.test(line[index - 1] ?? ""))
        ) {
          return line.slice(0, index);
        }
      }
      return line;
    })
    .flatMap(liftSubstitutions);

/** Split a logical line on command separators outside quotes. */
const segments = (line: string): string[] => {
  const parts: string[] = [];
  let quote: "'" | '"' | null = null;
  let start = 0;
  for (let index = 0; index < line.length; index += 1) {
    const character = line[index];
    if (character === "\\" && quote !== "'") {
      index += 1;
      continue;
    }
    if (quote !== null) {
      if (character === quote) {
        quote = null;
      }
      continue;
    }
    if (character === "'" || character === '"') {
      quote = character;
      continue;
    }
    if (character === ";" || character === "|" || character === "&") {
      parts.push(line.slice(start, index));
      if (line[index + 1] === character) {
        index += 1;
      }
      start = index + 1;
    }
  }
  parts.push(line.slice(start));
  return parts
    .flatMap((part) => part.split(/(?:^|\s)(?:then|do|else|elif)(?=\s|$)/u))
    .map((part) => part.trim())
    .filter((part) => part !== "");
};

const PACKAGE_RUNNER =
  /\b(?:(?<dlx>pnpm\s+dlx|yarn\s+dlx)|npx|bunx|bun\s+x)\s(?<rest>.*)$/u;
const RUNNER_INSTALL_FLAGS = new Set(["--yes", "-y", "--package", "-p"]);

/**
 * Whether a package runner downloads. dlx always installs into a temporary
 * directory; npx and bunx run a local binary when the package is a declared
 * dependency, and download it otherwise, or when a version or an install flag
 * is given. Binary aliases are matched by package name only.
 */
const runnerFetches = (
  segment: string,
  declared: ReadonlySet<string>,
): boolean => {
  const match = PACKAGE_RUNNER.exec(segment);
  if (match === null) {
    return false;
  }
  if (match.groups?.["dlx"] !== undefined) {
    return true;
  }
  for (const token of (match.groups?.["rest"] ?? "").split(/\s+/u)) {
    const flag = token.split("=")[0] ?? token;
    if (RUNNER_INSTALL_FLAGS.has(flag)) {
      return true;
    }
    if (token.startsWith("-") || token === "") {
      continue;
    }
    const name = token.replaceAll(/["']/gu, "");
    // `@scope/name@1` and `name@1` carry a version; `@scope/name` does not.
    if (name.lastIndexOf("@") > 0) {
      return true;
    }
    return !declared.has(name);
  }
  return false;
};

/** The fetches one shell source runs, and whether each one retries. */
export const scanShell = (
  source: string,
  label: string,
  declared: ReadonlySet<string> = new Set(),
  context: ShellContext = {},
): NetworkFetch[] =>
  logicalLines(source).flatMap((line) =>
    segments(line).flatMap((segment): NetworkFetch[] => {
      if (PROSE.test(segment)) {
        return [];
      }
      const wrapped = startsWithRetry(segment);
      const runner: NetworkFetch[] = runnerFetches(segment, declared)
        ? [
            {
              kind: "remote package runner",
              wrapped,
              command: segment,
              source: label,
            },
          ]
        : [];
      const cargo: NetworkFetch[] = cargoResolveFetches(segment, context)
        ? [
            {
              kind: "cargo dependency resolution",
              wrapped,
              command: segment,
              source: label,
            },
          ]
        : [];
      return [
        ...runner,
        ...cargo,
        ...FETCH_PATTERNS.flatMap(({ kind, pattern }) => {
          const match = pattern.exec(segment);
          if (match === null) {
            return [];
          }
          if (
            (kind === "curl" || kind === "wget") &&
            LOOPBACK.test(segment) &&
            !REMOTE_URL.test(segment)
          ) {
            return [];
          }
          return [
            {
              kind,
              wrapped:
                wrapped ||
                (kind === "curl" &&
                  NATIVE_CURL_RETRY.test(segment) &&
                  segment.includes("--retry-all-errors")),
              command: segment,
              source: label,
            },
          ];
        }),
      ];
    }),
  );

type ScriptReference = {
  file: string;
  wrapped: boolean;
  /** Whether the segment runs the script, not merely names it. */
  invoked: boolean;
};

// Any mention of a repository script counts as running it: over-reporting
// is cheaper than missing an invocation behind `if !`, `$(...)`, `source` or a
// pipeline, and an over-report can be allowlisted with a reason.
const SCRIPT_REFERENCE =
  /(?:(?:\$\{?GITHUB_WORKSPACE\}?|\$\{\{\s*github\.workspace\s*\}\})\/(?<workspace>[\w./-]+\.sh)|(?:\$\{?GITHUB_ACTION_PATH\}?|\$\{\{\s*github\.action_path\s*\}\})\/(?<action>[\w./-]+\.sh)|(?<![\w./-])\.\/(?<dot>[\w./-]+\.sh)|(?<=^|[^\w./-]|\.[\w-]+\/)(?<rooted>(?:scripts|\.github|apps|packages)\/[\w./-]+\.sh))/gu;
const RETRY_SCRIPTS = new Set(["scripts/retry.sh", "scripts/gh-retry.sh"]);
// Jobs stage copies of scripts/*.sh in $RUNNER_TEMP, or run them from a tooling
// checkout, so a later checkout cannot replace them. The steps that stage a
// copy name it too, so only an invocation counts as running it.
const STAGED_SCRIPT_REFERENCE =
  /(?:\$\{?RUNNER_TEMP\}?|\$\{\{\s*runner\.temp\s*\}\})\/(?:[\w.-]+\/)*(?<copy>[\w.-]+\.sh)|(?:\$\{?GITHUB_WORKSPACE\}?|\$\{\{\s*github\.workspace\s*\}\})\/\.(?!github\/)[\w-]+\/scripts\/(?<tooling>[\w./-]+\.sh)/gu;
const INTERPRETER_END =
  /(?<=^|[\s(`"'])(?:bash|sh|source|\.|"?\$\{?BASH\}?"?)\s+(?:-\w+\s+)*$/u;

// The quoted word a shell runs as a command of its own.
const COMMAND_STRING = /(?:^|\s)(?:-\w*c|eval)\s+$/u;

/**
 * Whether `text` ends inside a quoted argument, which a command takes as data.
 * `$(` starts a fresh context, and a command string is no argument.
 */
const endsInArgument = (text: string): boolean => {
  const open: { mark: "'" | '"' | "("; at: number }[] = [];
  for (let index = 0; index < text.length; index += 1) {
    const character = text.charAt(index);
    const context = open.at(-1)?.mark;
    if (character === "\\" && context !== "'") {
      index += 1;
    } else if (context === "'" || (context === '"' && character === '"')) {
      if (character === context) {
        open.pop();
      }
    } else if (character === "$" && text.charAt(index + 1) === "(") {
      open.push({ mark: "(", at: index });
      index += 1;
    } else if (character === '"' || (character === "'" && context !== '"')) {
      open.push({ mark: character, at: index });
    } else if (character === ")" && context === "(") {
      open.pop();
    }
  }
  const last = open.at(-1);
  return (
    last !== undefined &&
    last.mark !== "(" &&
    !COMMAND_STRING.test(text.slice(0, last.at))
  );
};

/** Whether the path starting at `at` is the command its segment runs. */
const invokedAt = (segment: string, at: number): boolean => {
  if (PROSE.test(segment)) {
    return false;
  }
  // The rest of the path and its quote precede a match inside a longer path.
  let end = at;
  while (end > 0 && !/[\s"'(`]/u.test(segment.charAt(end - 1))) {
    end -= 1;
  }
  if (/["']/u.test(segment.charAt(end - 1))) {
    end -= 1;
  }
  const before = segment.slice(0, end);
  const interpreter = INTERPRETER_END.exec(before);
  return (
    (interpreter !== null &&
      !endsInArgument(before.slice(0, interpreter.index))) ||
    before.replace(CONTROL_PREFIX, "").trim() === ""
  );
};

const joined = (dir: string, file: string): string =>
  path.posix.normalize(path.posix.join(dir, file));

/**
 * Repository files a reference may name. The working directory (the
 * repository root unless a `working-directory:` says otherwise) resolves
 * `./x.sh` and bare `scripts/x.sh`; the action directory resolves
 * `$GITHUB_ACTION_PATH/x.sh`; `$GITHUB_WORKSPACE/` is the repository root.
 */
const referencedFiles = (
  groups: Record<string, string | undefined>,
  actionDir: string | null,
  cwd: string,
): string[] => {
  const { workspace, action, dot, rooted } = groups;
  if (workspace !== undefined) {
    return [joined(".", workspace)];
  }
  if (action !== undefined) {
    return actionDir === null ? [] : [joined(actionDir, action)];
  }
  if (dot !== undefined) {
    return [
      joined(cwd, dot),
      ...(actionDir === null ? [] : [joined(actionDir, dot)]),
    ];
  }
  return rooted === undefined ? [] : [joined(cwd, rooted), rooted];
};

const ASSIGNMENT = /^\s*(?:(?:local|readonly|declare)\s+)?([A-Za-z_]\w*)=/u;

/**
 * Variables a script sets to its own directory, as in
 * `here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"` or `$(dirname "$0")`.
 */
const scriptDirectoryVariables = (source: string): string[] =>
  // Raw lines: logicalLines() replaces the `$(dirname ...)` body.
  source.split("\n").flatMap((line) => {
    const name = ASSIGNMENT.exec(line)?.[1];
    return name !== undefined &&
      line.includes("dirname") &&
      (line.includes("BASH_SOURCE") || line.includes("$0"))
      ? [name]
      : [];
  });

const isPathCharacter = (character: string): boolean =>
  /[\w./-]/u.test(character);

/** `$here/x.sh` and `${here}/x.sh` for each script-directory variable. */
const scriptDirectoryReferences = (
  segment: string,
  names: readonly string[],
  dir: string,
): { file: string; at: number }[] =>
  names.flatMap((name) =>
    [`$${name}/`, `\${${name}}/`].flatMap((prefix) => {
      const files: { file: string; at: number }[] = [];
      for (
        let at = segment.indexOf(prefix);
        at >= 0;
        at = segment.indexOf(prefix, at + 1)
      ) {
        let end = at + prefix.length;
        while (end < segment.length && isPathCharacter(segment[end] ?? "")) {
          end += 1;
        }
        const file = segment.slice(at + prefix.length, end);
        if (file.endsWith(".sh")) {
          files.push({ file: joined(dir, file), at });
        }
      }
      return files;
    }),
  );

/** Repository shell scripts a source invokes, resolved from the repo root. */
const scriptReferences = (
  source: string,
  actionDir: string | null,
  cwd: string,
): ScriptReference[] => {
  const directoryVariables =
    actionDir === null ? [] : scriptDirectoryVariables(source);
  return logicalLines(source).flatMap((line) =>
    segments(line).flatMap((segment) => {
      const wrapped = startsWithRetry(segment);
      const found = [
        ...[...segment.matchAll(SCRIPT_REFERENCE)].flatMap((match) =>
          referencedFiles(match.groups ?? {}, actionDir, cwd).map((file) => ({
            file,
            at: match.index,
          })),
        ),
        ...[...segment.matchAll(STAGED_SCRIPT_REFERENCE)].flatMap((match) => {
          const name = match.groups?.["copy"] ?? match.groups?.["tooling"];
          return name !== undefined && invokedAt(segment, match.index)
            ? [{ file: joined("scripts", name), at: match.index }]
            : [];
        }),
        ...(actionDir === null
          ? []
          : scriptDirectoryReferences(segment, directoryVariables, actionDir)),
      ];
      const invoked = new Map<string, boolean>();
      for (const { file, at } of found) {
        invoked.set(file, invoked.get(file) === true || invokedAt(segment, at));
      }
      // Test scripts stub the network commands they exercise.
      return [...invoked]
        .filter(
          ([file]) => !RETRY_SCRIPTS.has(file) && !file.endsWith(".test.sh"),
        )
        .map(([file, runs]) => ({ file, wrapped, invoked: runs }));
    }),
  );
};

type Repository = {
  read: (file: string) => string | null;
  glob: (pattern: string) => string[];
};

const DEPENDENCY_FIELDS = [
  "dependencies",
  "devDependencies",
  "optionalDependencies",
] as const;

/** Dependency names declared by the root and every workspace manifest. */
export const declaredDependencies = (repo: Repository): Set<string> => {
  const names = new Set<string>();
  const manifest = (file: string): Record<string, unknown> | null => {
    const text = repo.read(file);
    if (text === null) {
      return null;
    }
    const parsed: unknown = JSON.parse(text);
    return record(parsed) ? parsed : null;
  };
  const root = manifest("package.json");
  const workspaces = Array.isArray(root?.["workspaces"])
    ? root["workspaces"].filter((entry) => typeof entry === "string")
    : [];
  const files = [
    "package.json",
    ...workspaces.flatMap((pattern) => repo.glob(`${pattern}/package.json`)),
  ];
  for (const file of files) {
    const parsed = manifest(file);
    for (const field of DEPENDENCY_FIELDS) {
      const deps = parsed?.[field];
      if (record(deps)) {
        for (const name of Object.keys(deps)) {
          names.add(name);
        }
      }
    }
  }
  return names;
};

const MAX_SCRIPT_DEPTH = 4;

/** Fetches in a run step, including the repository scripts it invokes. */
type RunContext = {
  /** Packages a runner resolves locally instead of downloading. */
  declared: ReadonlySet<string>;
  /** Directory of the composite action that owns the step, if any. */
  actionDir: string | null;
  /** File reported as the source of fetches written in the step. */
  label: string;
  /** Working directory relative to the repository root. */
  cwd?: string;
  /** Guarantees of the step environment, inherited by invoked scripts. */
  shell?: ShellContext;
};

// `bun run <name>` runs a script from the working directory's package.json.
const PACKAGE_SCRIPT_RUN = /\bbun\s+(?:--\S+\s+)*run\s+(?<name>[\w:.-]+)/u;

/**
 * Fetches in the package.json scripts a step runs with `bun run`, retried
 * when the step runs them through retry.sh. Without this, a step that runs
 * an install script by name escapes both the retry and the timeout rule.
 */
const packageScriptFetches = (
  repo: Repository,
  run: string,
  { cwd = ".", declared, shell = {} }: RunContext,
): NetworkFetch[] => {
  const file = path.posix.join(cwd, "package.json");
  const text = repo.read(file);
  if (text === null) {
    return [];
  }
  const parsed: unknown = JSON.parse(text);
  const scripts =
    record(parsed) && record(parsed["scripts"]) ? parsed["scripts"] : {};
  return logicalLines(run).flatMap((line) =>
    segments(line).flatMap((segment) => {
      const name = PACKAGE_SCRIPT_RUN.exec(segment)?.groups?.["name"];
      if (name === undefined) {
        return [];
      }
      const command = scripts[name];
      if (typeof command !== "string") {
        return [];
      }
      const wrapped = startsWithRetry(segment);
      return scanShell(command, `${file}#${name}`, declared, shell).map(
        (fetch) => ({ ...fetch, wrapped: fetch.wrapped || wrapped }),
      );
    }),
  );
};

export const runFetches = (
  repo: Repository,
  run: string,
  context: RunContext,
): NetworkFetch[] => {
  const { actionDir, label, cwd = ".", declared, shell = {} } = context;
  const fetches = [
    ...scanShell(run, label, declared, shell),
    ...packageScriptFetches(repo, run, context),
  ];
  const visited = new Set<string>();
  const follow = (
    source: string,
    dir: string | null,
    wrapped: boolean,
    depth: number,
  ) => {
    if (depth > MAX_SCRIPT_DEPTH) {
      return;
    }
    for (const reference of scriptReferences(source, dir, cwd)) {
      const inherited = wrapped || reference.wrapped;
      // A script reached once through retry.sh and once bare is scanned in
      // both contexts, so the bare invocation still reports its fetches.
      const visit = `${reference.file}\0${String(inherited)}`;
      if (visited.has(visit)) {
        continue;
      }
      visited.add(visit);
      const script = repo.read(reference.file);
      if (script === null) {
        continue;
      }
      for (const fetch of scanShell(script, reference.file, declared, shell)) {
        fetches.push({ ...fetch, wrapped: fetch.wrapped || inherited });
      }
      follow(script, path.posix.dirname(reference.file), inherited, depth + 1);
    }
  };
  follow(run, actionDir, false, 1);
  return fetches;
};

/** Container-starting commands in package.json scripts invoked via `bun run`. */
const packageScriptImplicitDockerPulls = (
  repo: Repository,
  run: string,
  { cwd = "." }: RunContext,
): ImplicitDockerPull[] => {
  const file = path.posix.join(cwd, "package.json");
  const text = repo.read(file);
  if (text === null) {
    return [];
  }
  const parsed: unknown = JSON.parse(text);
  const scripts =
    record(parsed) && record(parsed["scripts"]) ? parsed["scripts"] : {};
  return logicalLines(stripHeredocs(run)).flatMap((line) =>
    segments(line).flatMap((segment) => {
      const name = PACKAGE_SCRIPT_RUN.exec(segment)?.groups?.["name"];
      if (name === undefined) {
        return [];
      }
      const command = scripts[name];
      return typeof command === "string"
        ? scanImplicitDockerPulls(command, `${file}#${name}`)
        : [];
    }),
  );
};

/** Container starts in a run step, package.json script, or invoked .sh lacking `--pull=never`. */
const runImplicitDockerPulls = (
  repo: Repository,
  run: string,
  context: RunContext,
): ImplicitDockerPull[] => {
  const { actionDir, label, cwd = "." } = context;
  const pulls = [
    ...scanImplicitDockerPulls(run, label),
    ...packageScriptImplicitDockerPulls(repo, run, context),
  ];
  const visited = new Set<string>();
  const follow = (source: string, dir: string | null, depth: number) => {
    if (depth > MAX_SCRIPT_DEPTH) {
      return;
    }
    for (const reference of scriptReferences(source, dir, cwd)) {
      if (visited.has(reference.file)) {
        continue;
      }
      visited.add(reference.file);
      const script = repo.read(reference.file);
      if (script === null) {
        continue;
      }
      pushEach(pulls, scanImplicitDockerPulls(script, reference.file));
      follow(script, path.posix.dirname(reference.file), depth + 1);
    }
  };
  follow(run, actionDir, 1);
  return pulls;
};

type ScriptSearch = {
  target: string;
  actionDir: string | null;
  cwd: string;
  depth?: number;
};

/** Whether a source runs a repository script, itself or through another one. */
const runsScript = (
  repo: Repository,
  source: string,
  { target, actionDir, cwd, depth = 1 }: ScriptSearch,
): boolean =>
  scriptReferences(source, actionDir, cwd).some(({ file, invoked }) => {
    if (!invoked) {
      return false;
    }
    if (file === target) {
      return true;
    }
    const script = depth < MAX_SCRIPT_DEPTH ? repo.read(file) : null;
    return (
      script !== null &&
      runsScript(repo, script, {
        target,
        actionDir: path.posix.dirname(file),
        cwd,
        depth: depth + 1,
      })
    );
  });

const LOCAL_ACTION =
  /^(?:\.\/|\$\/)(?:\.[\w-]+\/)?(\.github\/actions\/[\w./-]+?)\/?$/u;

/** The repository action a `uses:` names, or null for a remote action. */
export const localAction = (uses: string): string | null => {
  const match = LOCAL_ACTION.exec(uses);
  return match?.[1] ?? null;
};

const stepName = (step: Record<string, unknown>, index: number): string => {
  for (const key of ["name", "id", "uses"] as const) {
    const value = step[key];
    if (typeof value === "string" && value.trim() !== "") {
      return value.trim();
    }
  }
  const run = step["run"];
  if (typeof run === "string") {
    const first = run.trim().split("\n")[0] ?? "";
    if (first !== "") {
      return first.slice(0, 80);
    }
  }
  return `step ${index + 1}`;
};

/** The innermost of the given `env:` scopes that sets the variable. */
const envValue = (
  scopes: readonly Record<string, unknown>[],
  name: string,
): unknown => {
  for (const scope of scopes) {
    const env = scope["env"];
    if (record(env) && env[name] !== undefined) {
      return env[name];
    }
  }
  return undefined;
};

/** What the step's env, then its job's, then its workflow's guarantee. */
const shellContext = (
  ...scopes: readonly Record<string, unknown>[]
): ShellContext => {
  const offline = envValue(scopes, "CARGO_NET_OFFLINE");
  return { cargoOffline: offline === true || offline === "true" };
};

const defaultWorkingDirectory = (scope: Record<string, unknown>): unknown => {
  const defaults = scope["defaults"];
  const run = record(defaults) ? defaults["run"] : undefined;
  return record(run) ? run["working-directory"] : undefined;
};

/** The step's working directory relative to the repository root. */
const workingDirectory = (
  workflow: Record<string, unknown>,
  job: Record<string, unknown>,
  step: Record<string, unknown>,
): string => {
  const configured = [
    step["working-directory"],
    defaultWorkingDirectory(job),
    defaultWorkingDirectory(workflow),
  ].find((value) => typeof value === "string");
  // An expression cannot be resolved statically; the root is the default.
  if (typeof configured !== "string" || configured.includes("${{")) {
    return ".";
  }
  return joined(".", configured);
};

export const violationId = (
  file: string,
  job: string,
  step: string,
  rule: NetworkRule,
): string => `${file}#${job}#${step}#${rule}`;

const hasTimeout = (step: Record<string, unknown>): boolean => {
  const timeout = step["timeout-minutes"];
  return (
    (typeof timeout === "number" && timeout > 0) ||
    (typeof timeout === "string" && timeout.trim() !== "")
  );
};

/**
 * Why a step's deadlines cut its budgeted retries short, or undefined when
 * they do not. The step's own deadline, else its job's, must cover them; a
 * job deadline beside the step's must too, since a longer step deadline never
 * extends the job's. An expression cannot be read statically, so a budgeted
 * step needs numbers.
 */
const budgetMessage = (
  budgeted: readonly BudgetedUse[],
  step: Record<string, unknown>,
  job: Record<string, unknown>,
): string | undefined => {
  const budget = budgeted.reduce((total, use) => total + use.budgetMs, 0);
  if (budget === 0) {
    return undefined;
  }
  const needed = budget + STEP_HEADROOM_MS;
  const short = (deadline: unknown) =>
    typeof deadline !== "number" || deadline * MINUTE_MS < needed;
  const stepOwn = hasTimeout(step);
  const stepShort = short(
    stepOwn ? step["timeout-minutes"] : job["timeout-minutes"],
  );
  const jobShort = stepOwn && hasTimeout(job) && short(job["timeout-minutes"]);
  if (!stepShort && !jobShort) {
    return undefined;
  }
  const minutes = String(Math.ceil(needed / MINUTE_MS));
  const retries = `${[...new Set(budgeted.map(({ kind, source }) => `${kind} (${source})`))].join(", ")} retries for up to ${String(Math.round(budget / 1000))} s`;
  return stepShort
    ? `${retries}; declare a numeric timeout-minutes of at least ${minutes} (the retries plus a minute of its own work) so a retry is never cut short`
    : `${retries}; its job needs a numeric timeout-minutes of at least ${minutes} too, since a step deadline never extends the job's`;
};

const stepMinutes = (step: Record<string, unknown>): number => {
  const timeout = step["timeout-minutes"];
  return typeof timeout === "number" ? timeout : 0;
};

/**
 * Why a deadline cuts the shared checkout's retry short, on the first checkout
 * of the job, or undefined when none does. Conditional steps may exclude each
 * other, so only the longest counts. A job without a deadline has GitHub's
 * six hours; under one, a step whose time cannot be read here fails the job
 * instead of counting as none.
 */
const checkoutRetryShortfall = (
  job: Record<string, unknown>,
): { step: string; message: string } | undefined => {
  const steps = (Array.isArray(job["steps"]) ? job["steps"] : []).filter(
    record,
  );
  const isCheckout = ({ uses }: Record<string, unknown>) =>
    typeof uses === "string" && uses.startsWith(RETRYING_CHECKOUT_ACTION);
  const first = steps.findIndex((step) =>
    flattenWorkflowSteps([step]).some(isCheckout),
  );
  const firstStep = steps[first];
  if (firstStep === undefined) {
    return undefined;
  }
  const short = (deadline: unknown, minutes: number) =>
    deadline !== undefined &&
    (typeof deadline !== "number" || deadline < minutes);

  const shortStep = steps.findIndex((step) =>
    flattenWorkflowSteps([step]).some(
      (leaf) =>
        isCheckout(leaf) &&
        short(leaf["timeout-minutes"], CHECKOUT_RETRY_MINUTES),
    ),
  );
  const cutStep = steps[shortStep];
  if (cutStep !== undefined) {
    return {
      step: stepName(cutStep, shortStep),
      message: `one checkout retry takes up to ${String(CHECKOUT_RETRY_MINUTES)} min; drop the step's timeout-minutes or make it a number of at least ${String(CHECKOUT_RETRY_MINUTES)}`,
    };
  }

  const unmeasured = steps.findIndex(
    (step) =>
      "parallel" in step ||
      !["undefined", "number"].includes(typeof step["timeout-minutes"]),
  );
  const unmeasuredStep = steps[unmeasured];
  if (job["timeout-minutes"] !== undefined && unmeasuredStep !== undefined) {
    return {
      step: stepName(unmeasuredStep, unmeasured),
      message:
        "the job's deadline must hold one checkout retry beside this step, whose time cannot be read here; give it a numeric timeout-minutes, and list the steps of a parallel group one by one",
    };
  }

  const others = steps.filter((step) => !isCheckout(step));
  const always = others
    .filter((step) => step["if"] === undefined)
    .reduce((total, step) => total + stepMinutes(step), 0);
  let conditional = 0;
  for (const step of others) {
    if (step["if"] !== undefined) {
      conditional = Math.max(conditional, stepMinutes(step));
    }
  }
  const needed =
    CHECKOUT_RETRY_MINUTES +
    always +
    conditional +
    STEP_HEADROOM_MS / MINUTE_MS;
  return short(job["timeout-minutes"], needed)
    ? {
        step: stepName(firstStep, first),
        message: `the job needs a numeric timeout-minutes of at least ${String(needed)}: ${String(CHECKOUT_RETRY_MINUTES)} for one checkout retry, ${String(always + conditional)} for its other steps' deadlines and a minute for the rest`,
      }
    : undefined;
};

/** Jobs whose deadlines leave no room for one retry of the shared checkout. */
const checkoutRetryViolations = (
  repo: Repository,
  workflows: readonly string[],
): NetworkViolation[] =>
  workflows.flatMap((file) => {
    const parsed: unknown = Bun.YAML.parse(repo.read(file) ?? "");
    const jobs = record(parsed) && record(parsed["jobs"]) ? parsed["jobs"] : {};
    return Object.entries(jobs).flatMap(([job, rawJob]) => {
      const shortfall = record(rawJob)
        ? checkoutRetryShortfall(rawJob)
        : undefined;
      return shortfall === undefined
        ? []
        : [
            {
              id: violationId(file, job, shortfall.step, "budget"),
              rule: "budget" as const,
              message: `${file}: ${job}: ${shortfall.step}: ${shortfall.message}`,
            },
          ];
    });
  });

const describe = (fetches: readonly NetworkFetch[]): string =>
  [...new Set(fetches.map((fetch) => `${fetch.kind} (${fetch.source})`))].join(
    ", ",
  );

/**
 * A command that retries its own network work within a known worst case.
 * The step that runs it must outlast that worst case, or a step deadline
 * cuts a retry short and a transient registry or artifact-service failure
 * fails the job after all.
 */
type BudgetedCall = {
  kind: string;
  pattern: RegExp;
  /** Repository script this entry stands for, if the call runs one. */
  script?: string;
} & (
  | {
      /** A command with its own worst case. */
      budgetMs: (repo: Repository, segment: string) => number;
    }
  | {
      /**
       * A script whose worst case is the sum of the budgeted calls in its
       * own body, read from the script so the two cannot drift apart.
       */
      derived: true;
    }
  | {
      /** A script whose calls do not run in CI, with the reason. */
      ciBudgetMs: 0;
      reason: string;
    }
);

const ARTIFACT_SCRIPT = "scripts/download-run-artifact.sh";

/** Settings that would stretch a download past the budget read below. */
const ARTIFACT_SETTINGS =
  /\bARTIFACT_DOWNLOAD_(?:ATTEMPT_SECONDS|RETRY_PAUSES_SECONDS)\b/u;

/**
 * The worst case of one run-artifact download with the script's defaults:
 * the artifact listing (only for --pattern) and every attempt run to their
 * bound plus `timeout`'s kill grace, with the pauses between attempts.
 */
export const artifactDownloadBudgetMs = (
  script: string,
  segment: string,
): number => {
  const attempt =
    /\battempt_seconds=\$\{ARTIFACT_DOWNLOAD_ATTEMPT_SECONDS:-(\d+)\}/u.exec(
      script,
    )?.[1];
  const pauses =
    /\bpauses_setting=\$\{ARTIFACT_DOWNLOAD_RETRY_PAUSES_SECONDS-([\d ]*)\}/u.exec(
      script,
    )?.[1];
  const grace = /\btimeout --kill-after=(\d+)\s/u.exec(script)?.[1];
  if (attempt === undefined || pauses === undefined || grace === undefined) {
    return panic(
      `${ARTIFACT_SCRIPT}: its attempt bound, retry pauses or kill grace changed shape; update artifactDownloadBudgetMs to read them`,
    );
  }
  const waits = pauses.trim().split(/\s+/u).filter(Boolean).map(Number);
  const listing = /(?:^|\s)--pattern(?=[\s=]|$)/u.test(segment) ? 1 : 0;
  const calls = listing + waits.length + 1;
  const waited = waits.reduce((total, seconds) => total + seconds, 0);
  return (calls * (Number(attempt) + Number(grace)) + waited) * 1000;
};

const escaped = (text: string): string =>
  text.replaceAll(/[.*+?^${}()|[\]\\]/gu, (character) => `\\${character}`);

// The image script by name, or through a variable that holds its path as the
// script `bun` runs (not any variable before a flag: `--tag "$IMAGE" --pull`).
const imageModeCall = (mode: string, budgetMs: number): BudgetedCall => ({
  kind: `pinned image work (${mode})`,
  pattern: new RegExp(
    String.raw`(?:ci-service-images\.ts|\bbun(?:\s+--[\w-]+)*\s+["']?\$\{?\w+\}?)["']?\s+${escaped(mode)}(?![\w=-])`,
    "u",
  ),
  budgetMs: (_repo, segment) =>
    mode === "--build" || mode === "--build-contexts"
      ? buildBudgetMs(dockerfileArgument(segment, mode))
      : budgetMs,
});

/**
 * The repository-relative Dockerfile a build call names, or undefined when
 * only a variable names it (the budget then assumes the most stages).
 */
const dockerfileArgument = (
  segment: string,
  mode: string,
): string | undefined => {
  const argument = new RegExp(
    String.raw`${escaped(mode)}\s+["']?(?:\$\{?(?:repo_root|GITHUB_WORKSPACE)\}?/)?([\w./-]+)`,
    "u",
  ).exec(segment)?.[1];
  return argument === undefined || argument.startsWith("$")
    ? undefined
    : path.posix.normalize(argument);
};

/** An explicit browser image pull, budgeted wherever it runs. */
const BROWSER_PREPARE_KIND = "run-in-image.sh --prepare";
/** Any other browser image call, which pulls the image if no call did yet. */
const BROWSER_IMAGE_KIND = "run-in-image.sh";

const isBrowserImageUse = ({ kind }: { kind: string }): boolean =>
  kind === BROWSER_IMAGE_KIND || kind === BROWSER_PREPARE_KIND;

/**
 * The budgeted calls a step pays for. An explicit prepare always pays, since
 * a call before it may have been skipped. Any other browser image call pays
 * when it is the job's first: later ones, in the same step or after it, find
 * the image in the local store.
 */
const payableUses = <Use extends { kind: string }>(
  budgeted: readonly Use[],
  browserImagePulled: boolean,
): readonly Use[] => {
  const first = browserImagePulled ? -1 : budgeted.findIndex(isBrowserImageUse);
  return budgeted.filter(
    (use, index) => use.kind !== BROWSER_IMAGE_KIND || index === first,
  );
};

const scriptCall = (script: string): RegExp =>
  new RegExp(
    String.raw`${escaped(path.posix.basename(script))}(?=["'\s]|$)`,
    "u",
  );

/**
 * Every command that retries pulls, lookups or downloads within a budget.
 * Scripts that run one of these calls are entries too; a repository script
 * that runs one and is missing here is a violation, so a new pull or
 * download cannot escape the rule by moving into a script.
 */
export const BUDGETED_CALLS: readonly BudgetedCall[] = [
  ...Object.entries(IMAGE_MODE_BUDGET_MS).map(([mode, budgetMs]) =>
    imageModeCall(mode, budgetMs),
  ),
  {
    kind: "run artifact download",
    pattern: scriptCall(ARTIFACT_SCRIPT),
    script: ARTIFACT_SCRIPT,
    budgetMs: (repo, segment) =>
      artifactDownloadBudgetMs(repo.read(ARTIFACT_SCRIPT) ?? "", segment),
  },
  ...[
    "scripts/ci/start-service-containers.sh",
    "scripts/ci/pull-api-smoke-images.sh",
    "scripts/ci/build-sandbox-image.sh",
    "scripts/rehearse-migration-upgrade.sh",
  ].map((script): BudgetedCall => ({
    kind: path.posix.basename(script),
    pattern: scriptCall(script),
    script,
    derived: true,
  })),
  {
    kind: "smoke-api-image.sh",
    pattern: scriptCall("scripts/smoke-api-image.sh"),
    script: "scripts/smoke-api-image.sh",
    ciBudgetMs: 0,
    reason: "its pull runs only outside CI; CI steps prepare the images first",
  },
  {
    kind: BROWSER_PREPARE_KIND,
    pattern: /run-in-image\.sh["']?\s+--prepare(?![\w-])/u,
    script: ".github/actions/setup-playwright/run-in-image.sh",
    derived: true,
  },
  {
    // Every call pulls the browser image (`--offline` only cuts the network
    // after the pull), but only the job's first pays for it: later calls
    // find the image in the local store (`payableUses`).
    kind: BROWSER_IMAGE_KIND,
    pattern: /run-in-image\.sh(?=["'\s]|$)/u,
    script: ".github/actions/setup-playwright/run-in-image.sh",
    derived: true,
  },
];

type BudgetedUse = { kind: string; budgetMs: number; source: string };

const MAX_BUDGET_DEPTH = 4;

/** The budgeted calls one shell source makes, one per command segment. */
export const budgetedUses = (
  repo: Repository,
  source: string,
  label: string,
  depth = 0,
): BudgetedUse[] =>
  logicalLines(source).flatMap((line) =>
    segments(line).flatMap((segment) => {
      if (PROSE.test(segment)) {
        return [];
      }
      const call = BUDGETED_CALLS.find(({ pattern }) => pattern.test(segment));
      if (call === undefined) {
        return [];
      }
      return [
        {
          kind: call.kind,
          budgetMs: callBudgetMs(repo, call, segment, depth),
          source: label,
        },
      ];
    }),
  );

const callBudgetMs = (
  repo: Repository,
  call: BudgetedCall,
  segment: string,
  depth: number,
): number => {
  if ("budgetMs" in call) {
    return call.budgetMs(repo, segment);
  }
  if ("ciBudgetMs" in call) {
    return call.ciBudgetMs;
  }
  const script =
    call.script ?? panic(`${call.kind}: a derived entry names its script`);
  if (depth >= MAX_BUDGET_DEPTH) {
    return panic(`${script}: budgeted scripts call each other too deeply`);
  }
  const body =
    repo.read(script) ??
    panic(`${script}: listed in BUDGETED_CALLS but missing`);
  const uses = budgetedUses(repo, body, script, depth + 1);
  if (uses.length === 0) {
    return panic(
      `${script}: makes no budgeted call; remove its BUDGETED_CALLS entry`,
    );
  }
  return uses.reduce((total, use) => total + use.budgetMs, 0);
};

/** Repository scripts that make a budgeted call without an entry of their own. */
export const unbudgetedScripts = (
  repo: Repository,
  scripts: readonly string[],
): NetworkViolation[] => {
  const owned = new Set(BUDGETED_CALLS.flatMap(({ script }) => script ?? []));
  return scripts
    .filter((file) => !owned.has(file) && !file.endsWith(".test.sh"))
    .flatMap((file) => {
      const uses = budgetedUses(repo, repo.read(file) ?? "", file);
      return uses.length === 0
        ? []
        : [
            {
              id: violationId(file, "script", "budgeted calls", "budget"),
              rule: "budget" as const,
              message: `${file}: runs ${[...new Set(uses.map(({ kind }) => kind))].join(", ")}; add the script to BUDGETED_CALLS in scripts/check-ci-network-steps.ts`,
            },
          ];
    });
};

/** Workflow or action files that override a budgeted download's settings. */
const budgetOverrides = (
  repo: Repository,
  files: readonly string[],
): NetworkViolation[] =>
  files.flatMap((file) =>
    ARTIFACT_SETTINGS.test(repo.read(file) ?? "")
      ? [
          {
            id: violationId(
              file,
              "env",
              "artifact download settings",
              "budget",
            ),
            rule: "budget" as const,
            message: `${file}: sets an artifact download attempt or pause; change the defaults in ${ARTIFACT_SCRIPT} instead, so the step budgets read them`,
          },
        ]
      : [],
  );

const MINUTE_MS = 60_000;

/** Time a budgeted step keeps for its own work beside the retries. */
export const STEP_HEADROOM_MS = MINUTE_MS;

type ActionSummary = {
  fetches: NetworkFetch[];
  budgeted: BudgetedUse[];
  /** Whether one of its steps runs the prefetch. */
  prefetched: boolean;
};

export const PREFETCH_SCRIPT = "scripts/prefetch-comparison-objects.sh";
const BASE_RESOLVER_SCRIPT = "scripts/merge-target-base.sh";
const COMPARISON_BASE_VARIABLE = "CI_COMPARISON_BASE";
const PLANNED_BASE_OUTPUT = /\bneeds\.[\w-]+\.outputs\.target_base_sha\b/u;
const GIT_HISTORY_FETCHES = new Set(["git fetch", "git pull"]);

/** Whether a checkout leaves a whole blobless tree, and whether with history. */
const bloblessCheckout = (
  step: Record<string, unknown>,
): "none" | "blobless" | "blobless-history" => {
  const uses = step["uses"];
  const inputs = record(step["with"]) ? step["with"] : {};
  const sparse = inputs["sparse-checkout"];
  if (
    typeof uses !== "string" ||
    !uses.startsWith(RETRYING_CHECKOUT_ACTION) ||
    (typeof sparse === "string" && sparse.trim() !== "")
  ) {
    return "none";
  }
  const depth = inputs["fetch-depth"];
  return depth === undefined || depth === 1 || depth === "1"
    ? "blobless"
    : "blobless-history";
};

/** Fetches of more commits, other than the prefetch's own object fetch. */
const historyFetches = (fetches: readonly NetworkFetch[]): NetworkFetch[] =>
  fetches.filter(
    (fetch) =>
      GIT_HISTORY_FETCHES.has(fetch.kind) && fetch.source !== PREFETCH_SCRIPT,
  );

/** Whether a step's commands prefetch, and fetch no history after that. */
const endsPrefetched = (
  repo: Repository,
  run: string,
  context: RunContext,
): boolean => {
  const { actionDir, cwd = "." } = context;
  const search = { target: PREFETCH_SCRIPT, actionDir, cwd };
  let prefetched = false;
  for (const command of logicalLines(run).flatMap(segments)) {
    prefetched =
      runsScript(repo, command, search) ||
      (prefetched &&
        historyFetches(runFetches(repo, command, context)).length === 0);
  }
  return prefetched;
};

/**
 * Whether a job compares with the base its run planned: it reads the plan's
 * base, or a base an earlier step of its own resolved.
 */
const readsPlannedBase = (
  job: Record<string, unknown>,
  earlierStepIds: readonly string[],
): boolean => {
  const text = JSON.stringify(job);
  return (
    text.includes(`"${COMPARISON_BASE_VARIABLE}"`) ||
    PLANNED_BASE_OUTPUT.test(text) ||
    earlierStepIds.some((id) => text.includes(`steps.${id}.outputs.base_sha`))
  );
};

type PrefetchRuleOptions = {
  file: string;
  job: string;
  definition: Record<string, unknown>;
  workflow: Record<string, unknown>;
};

type PrefetchCommand = {
  name: string;
  step: Record<string, unknown>;
  runsCommands: boolean;
  /** The step's working directory, where its git commands run. */
  directory: string;
  fetches: readonly NetworkFetch[];
  /** The step prefetches, after any history it fetches itself. */
  prefetched: boolean;
  /** The step runs the base resolver, which reads commits and no blobs. */
  resolvesBase: boolean;
};

/** The prefetch rule over one job's steps, in order. */
const createPrefetchRule = ({
  file,
  job,
  definition,
  workflow,
}: PrefetchRuleOptions) => {
  // Checkout directories holding a blobless clone.
  const bloblessClones = new Set<string>();
  const earlierStepIds: string[] = [];
  // Clone directory to the step whose commits still lack their blobs.
  const awaitingPrefetch = new Map<string, string>();
  return {
    /** Records a checkout step; false when the step is not a blobless checkout. */
    checkout: (step: Record<string, unknown>, name: string): boolean => {
      const checkout = bloblessCheckout(step);
      if (checkout === "none") {
        return false;
      }
      const inputs = record(step["with"]) ? step["with"] : {};
      const location = inputs["path"];
      const directory =
        typeof location === "string" ? joined(".", location) : ".";
      bloblessClones.add(directory);
      if (checkout === "blobless-history") {
        awaitingPrefetch.set(directory, name);
      }
      return true;
    },
    command: ({
      name,
      step,
      runsCommands,
      directory,
      fetches,
      prefetched,
      resolvesBase,
    }: PrefetchCommand): NetworkViolation[] => {
      const violations: NetworkViolation[] = [];
      const report = (stepLabel: string, message: string) => {
        violations.push({
          id: violationId(file, job, stepLabel, "prefetch"),
          rule: "prefetch",
          message: `${file}: ${job}: ${stepLabel}: ${message}`,
        });
      };
      const bases = [...earlierStepIds];
      if (typeof step["id"] === "string") {
        earlierStepIds.push(step["id"]);
      }
      if (resolvesBase && !prefetched) {
        // The prefetch takes the base this step resolves, so it comes next.
        if (bloblessClones.has(directory) && !awaitingPrefetch.has(directory)) {
          awaitingPrefetch.set(directory, name);
        }
        return violations;
      }
      if (prefetched && awaitingPrefetch.delete(directory)) {
        if (
          readsPlannedBase(definition, bases) &&
          envValue([step, definition, workflow], COMPARISON_BASE_VARIABLE) ===
            undefined
        ) {
          report(
            name,
            `the job compares with the planned base, so set ${COMPARISON_BASE_VARIABLE} to it in this step's env; the prefetch covers that commit only when named`,
          );
        }
      } else if (runsCommands) {
        for (const label of awaitingPrefetch.values()) {
          report(
            label,
            `the first step after a blobless checkout with history, or after ${BASE_RESOLVER_SCRIPT}, runs ${PREFETCH_SCRIPT} through scripts/retry.sh, so reads of comparison commits never fetch blobs one at a time`,
          );
        }
        awaitingPrefetch.clear();
      }
      const fetchesHistory = historyFetches(fetches);
      if (
        fetchesHistory.some((fetch) =>
          fetch.command.includes("--filter=blob:none"),
        )
      ) {
        bloblessClones.add(directory);
      }
      if (
        bloblessClones.has(directory) &&
        fetchesHistory.length > 0 &&
        !prefetched
      ) {
        report(
          name,
          `${describe(fetchesHistory)} brings commits into a blobless clone without their blobs; run ${PREFETCH_SCRIPT} after it in the same step, naming those commits`,
        );
      }
      return violations;
    },
  };
};

/** A partial clone through actions/checkout, which does not retry it. */
const isUnretriedPartialClone = (step: Record<string, unknown>): boolean => {
  const { uses, with: inputs } = step;
  return (
    typeof uses === "string" &&
    uses.startsWith("actions/checkout@") &&
    record(inputs) &&
    inputs["filter"] === "blob:none"
  );
};

const byId = (left: NetworkViolation, right: NetworkViolation): number => {
  if (left.id === right.id) {
    return 0;
  }
  return left.id < right.id ? -1 : 1;
};

type ImplicitPullViolationOptions = {
  repo: Repository;
  run: string;
  context: RunContext;
  file: string;
  job: string;
  step: string;
};

const implicitDockerPullViolation = ({
  repo,
  run,
  context,
  file,
  job,
  step,
}: ImplicitPullViolationOptions): NetworkViolation | undefined => {
  const implicitPulls = runImplicitDockerPulls(repo, run, context);
  if (implicitPulls.length === 0) {
    return undefined;
  }
  const prefix =
    job === "runs" ? `${file}: ${step}` : `${file}: ${job}: ${step}`;
  const described = [
    ...new Set(implicitPulls.map(({ kind, source }) => `${kind} (${source})`)),
  ].join(", ");
  return {
    id: violationId(file, job, step, "pull"),
    rule: "pull",
    message: `${prefix}: ${described} must pass --pull=never; pull the image first with scripts/ci-service-images.ts`,
  };
};

type ActionSummaryContext = {
  repo: Repository;
  declared: ReadonlySet<string>;
  actionCache: Map<string, ActionSummary>;
  add: (violation: NetworkViolation | undefined) => void;
};

const summarizeAction = (
  dir: string,
  stack: Set<string>,
  { repo, declared, actionCache, add }: ActionSummaryContext,
): ActionSummary => {
  const cached = actionCache.get(dir);
  if (cached !== undefined) {
    return cached;
  }
  const summary: ActionSummary = {
    fetches: [],
    budgeted: [],
    prefetched: false,
  };
  if (stack.has(dir)) {
    return summary;
  }
  const file = [`${dir}/action.yml`, `${dir}/action.yaml`].find(
    (candidate) => repo.read(candidate) !== null,
  );
  if (file === undefined) {
    return summary;
  }
  stack.add(dir);
  const parsed: unknown = Bun.YAML.parse(repo.read(file) ?? "");
  const runs = record(parsed) && record(parsed["runs"]) ? parsed["runs"] : {};
  const steps = Array.isArray(runs["steps"]) ? runs["steps"] : [];
  for (const [index, rawStep] of steps.entries()) {
    if (!record(rawStep)) {
      continue;
    }
    const name = stepName(rawStep, index);
    const run = rawStep["run"];
    if (typeof run === "string") {
      // Composite actions have no defaults; only the step can set it.
      const cwd = workingDirectory({}, {}, rawStep);
      const context = {
        actionDir: dir,
        label: file,
        cwd,
        declared,
        shell: shellContext(rawStep),
      };
      const fetches = runFetches(repo, run, context);
      // A later fetch brings commits an earlier prefetch did not cover.
      summary.prefetched =
        endsPrefetched(repo, run, context) ||
        (summary.prefetched && historyFetches(fetches).length === 0);
      pushEach(summary.fetches, fetches);
      pushEach(summary.budgeted, budgetedUses(repo, run, file));
      const unwrapped = fetches.filter((fetch) => !fetch.wrapped);
      if (unwrapped.length > 0) {
        add({
          id: violationId(file, "runs", name, "retry"),
          rule: "retry",
          message: `${file}: ${name}: route ${describe(unwrapped)} through scripts/retry.sh`,
        });
      }
      add(
        implicitDockerPullViolation({
          repo,
          run,
          context,
          file,
          job: "runs",
          step: name,
        }),
      );
    }
    const uses = rawStep["uses"];
    const nested = typeof uses === "string" ? localAction(uses) : null;
    if (nested !== null) {
      const inner = summarizeAction(nested, stack, {
        repo,
        declared,
        actionCache,
        add,
      });
      pushEach(summary.fetches, inner.fetches);
      pushEach(summary.budgeted, inner.budgeted);
      summary.prefetched =
        inner.prefetched ||
        (summary.prefetched && historyFetches(inner.fetches).length === 0);
    }
  }
  stack.delete(dir);
  actionCache.set(dir, summary);
  return summary;
};

/** Violations across the given workflow and composite action sources. */
export const networkViolations = (
  repo: Repository,
  workflows: readonly string[],
  actions: readonly string[],
  scripts: readonly string[] = [],
): NetworkViolation[] => {
  const violations = new Map<string, NetworkViolation>();
  const add = (violation: NetworkViolation | undefined) => {
    if (violation !== undefined && !violations.has(violation.id)) {
      violations.set(violation.id, violation);
    }
  };
  const actionCache = new Map<string, ActionSummary>();
  const declared = declaredDependencies(repo);
  const actionContext = { repo, declared, actionCache, add };

  for (const action of actions) {
    summarizeAction(path.posix.dirname(action), new Set(), actionContext);
  }

  for (const file of workflows) {
    const parsed: unknown = Bun.YAML.parse(repo.read(file) ?? "");
    if (!record(parsed)) {
      return panic(`Expected a YAML mapping in ${file}`);
    }
    const jobs = record(parsed["jobs"]) ? parsed["jobs"] : {};
    for (const [job, rawJob] of Object.entries(jobs)) {
      if (!record(rawJob) || rawJob["steps"] === undefined) {
        continue;
      }
      let browserImagePulled = false;
      const prefetchRule = createPrefetchRule({
        file,
        job,
        definition: rawJob,
        workflow: parsed,
      });
      for (const [index, step] of flattenWorkflowSteps(
        rawJob["steps"],
      ).entries()) {
        const name = stepName(step, index);
        const uses = step["uses"];
        if (prefetchRule.checkout(step, name)) {
          continue;
        }
        if (isUnretriedPartialClone(step)) {
          add({
            id: violationId(file, job, name, "retry"),
            rule: "retry",
            message: `${file}: ${job}: ${name}: partial-clone actions/checkout must use stella/.github/actions/partial-clone-checkout`,
          });
        }
        const fetches: NetworkFetch[] = [];
        const budgeted: BudgetedUse[] = [];
        const run = step["run"];
        const directory = workingDirectory(parsed, rawJob, step);
        let prefetched = false;
        let resolvesBase = false;
        if (typeof run === "string") {
          pushEach(budgeted, budgetedUses(repo, run, file));
          const context = {
            declared,
            actionDir: null,
            label: file,
            cwd: directory,
            shell: shellContext(step, rawJob, parsed),
          };
          const own = runFetches(repo, run, context);
          prefetched = endsPrefetched(repo, run, context);
          resolvesBase = runsScript(repo, run, {
            target: BASE_RESOLVER_SCRIPT,
            actionDir: null,
            cwd: directory,
          });
          // A download inside an invoked script hangs the step exactly like
          // an inline one, so script fetches count for the timeout rule too.
          pushEach(fetches, own);
          const unwrapped = own.filter((fetch) => !fetch.wrapped);
          if (unwrapped.length > 0) {
            add({
              id: violationId(file, job, name, "retry"),
              rule: "retry",
              message: `${file}: ${job}: ${name}: route ${describe(unwrapped)} through scripts/retry.sh`,
            });
          }
          add(
            implicitDockerPullViolation({
              repo,
              run,
              context,
              file,
              job,
              step: name,
            }),
          );
        }
        const action = typeof uses === "string" ? localAction(uses) : null;
        if (action !== null) {
          const summary = summarizeAction(action, new Set(), actionContext);
          pushEach(fetches, summary.fetches);
          pushEach(budgeted, summary.budgeted);
          prefetched ||= summary.prefetched;
        }
        for (const violation of prefetchRule.command({
          name,
          step,
          runsCommands: typeof run === "string" || action !== null,
          directory,
          fetches,
          prefetched,
          resolvesBase,
        })) {
          add(violation);
        }
        const counted = payableUses(budgeted, browserImagePulled);
        browserImagePulled ||= budgeted.some(isBrowserImageUse);
        const message = budgetMessage(counted, step, rawJob);
        if (message !== undefined) {
          add({
            id: violationId(file, job, name, "budget"),
            rule: "budget",
            message: `${file}: ${job}: ${name}: ${message}`,
          });
        }
        if (fetches.length > 0 && !hasTimeout(step)) {
          add({
            id: violationId(file, job, name, "timeout"),
            rule: "timeout",
            message: `${file}: ${job}: ${name}: ${describe(fetches)} needs a step timeout-minutes`,
          });
        }
      }
    }
  }
  for (const violation of [
    ...unbudgetedScripts(repo, scripts),
    ...budgetOverrides(repo, [...workflows, ...actions]),
    ...checkoutRetryViolations(repo, workflows),
  ]) {
    add(violation);
  }
  return [...violations.values()].toSorted(byId);
};

const AllowlistSchema = v.array(
  v.strictObject({
    id: v.pipe(
      v.string(),
      v.regex(
        /^[^#]+#[^#]+#[^#]+#(?:retry|timeout|budget|prefetch|pull)$/u,
        "id is file#job#step#rule",
      ),
    ),
    reason: v.pipe(v.string(), v.trim(), v.minLength(1, "reason is required")),
  }),
);

/** The allowlisted violation ids; duplicates and blank reasons fail. */
export const parseAllowlist = (text: string, label: string): string[] => {
  const parsed = v.safeParse(AllowlistSchema, JSON.parse(text));
  if (!parsed.success) {
    return panic(
      `${label}: ${parsed.issues.map((issue) => issue.message).join("; ")}`,
    );
  }
  const ids = parsed.output.map((entry) => entry.id);
  const duplicate = ids.find((id, index) => ids.indexOf(id) !== index);
  if (duplicate !== undefined) {
    return panic(`${label}: duplicate entry ${duplicate}`);
  }
  return ids;
};

export type NetworkStepReport = {
  errors: string[];
  allowlisted: number;
};

/** Violations the allowlist does not cover, and allowlist entries now stale. */
export const evaluate = (
  violations: readonly NetworkViolation[],
  allowlist: readonly string[],
): NetworkStepReport => {
  const allowed = new Set(allowlist);
  const found = new Set(violations.map((violation) => violation.id));
  return {
    errors: [
      ...violations
        .filter((violation) => !allowed.has(violation.id))
        .map((violation) => violation.message),
      ...allowlist
        .filter((id) => !found.has(id))
        .map(
          (id) =>
            `${ALLOWLIST_REL}: stale entry ${id}; the step complies or is gone, so delete the entry`,
        ),
    ],
    allowlisted: allowlist.filter((id) => found.has(id)).length,
  };
};

export const repositoryFiles = (root: string) => ({
  workflows: [
    ...new Bun.Glob(".github/workflows/*.{yml,yaml}").scanSync({ cwd: root }),
  ].toSorted(),
  actions: [
    ...new Bun.Glob(".github/actions/**/action.{yml,yaml}").scanSync({
      cwd: root,
    }),
  ].toSorted(),
  // Every tracked shell script, wherever it lives.
  scripts: trackedPaths(root, { pathspecs: ["*.sh"] }).toSorted(),
});

export const diskRepository = (root: string): Repository => ({
  read: (file) => {
    const absolute = path.join(root, file);
    return existsSync(absolute) ? readFileSync(absolute, "utf-8") : null;
  },
  glob: (pattern) => [...new Bun.Glob(pattern).scanSync({ cwd: root })],
});

const baseAllowlist = (root: string, ref: string): string[] | null => {
  const shown = Bun.spawnSync(["git", "show", `${ref}:${ALLOWLIST_REL}`], {
    cwd: root,
    stderr: "pipe",
  });
  if (shown.exitCode !== 0) {
    const stderr = shown.stderr.toString();
    if (/exists on disk, but not in|does not exist in/u.test(stderr)) {
      return null;
    }
    return panic(`git show ${ref}:${ALLOWLIST_REL} failed: ${stderr}`);
  }
  return parseAllowlist(shown.stdout.toString(), `${ref}:${ALLOWLIST_REL}`);
};

if (import.meta.main) {
  const root = path.resolve(import.meta.dir, "..");
  const args = process.argv.slice(2);
  const baseIndex = args.indexOf("--base");
  const base = baseIndex === -1 ? undefined : args[baseIndex + 1];
  if (baseIndex !== -1 && (base === undefined || base === "")) {
    process.stderr.write("--base requires a ref\n");
    process.exit(2);
  }
  const repo = diskRepository(root);
  const { workflows, actions, scripts } = repositoryFiles(root);
  const allowlist = parseAllowlist(
    repo.read(ALLOWLIST_REL) ?? "[]",
    ALLOWLIST_REL,
  );
  const report = evaluate(
    networkViolations(repo, workflows, actions, scripts),
    allowlist,
  );
  const added =
    base === undefined
      ? []
      : addedEntries(allowlist, baseAllowlist(root, base)).map(
          (id) =>
            `${ALLOWLIST_REL}: ${id} is not in ${base}; the allowlist only shrinks, so retry the fetch and give the step a timeout instead`,
        );
  const errors = [...report.errors, ...added];
  for (const error of errors) {
    process.stderr.write(`${error}\n`);
  }
  if (errors.length > 0) {
    process.exit(1);
  }
  process.stdout.write(
    `CI network steps: OK. ${report.allowlisted} allowlisted ${report.allowlisted === 1 ? "entry" : "entries"}.\n`,
  );
}
