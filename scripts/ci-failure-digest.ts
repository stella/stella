/**
 * Compact CI failure digest.
 *
 * A failing CI log is mostly noise: thousands of passing test lines, setup
 * output, and deliberate negative-test output that prints `##[error]` from
 * steps that pass. This script reduces a run to one record per failed step:
 * job, step, kind, and the first few actionable lines with `file:line`.
 *
 * Which steps failed comes from the jobs API (step conclusions), never from
 * `##[error]` text, so a step that prints errors on purpose and exits 0 is
 * never reported.
 *
 * Commands:
 *   digest --jobs <jobs.json> --logs <dir> --json <out.json> [--summary <file>] [--gate <job>]
 *     Reads the run's jobs (as `gh api --paginate --slurp` returns them) and
 *     one `<job id>.log` per failed job. Prints `::error` annotations, writes
 *     the JSON digest and appends a short Markdown summary. Cancelled jobs
 *     without a failed step are listed apart: they are never a cause.
 *   log-ids --jobs <jobs.json>
 *     Lists failed jobs first, then a bounded sample of cancelled API shards.
 *   tail <test-output.log> [--summary <file>]
 *     Prints the failing tests of a test run (with their error lines) so a
 *     failing step's log ends with its failures, and appends them to the
 *     job's summary so the job names them even when its run is cancelled.
 *   show <run id or URL> [--repo <owner/repo>]
 *     Prints a run's digest: its `ci-failures` artifact, or, when the run has
 *     none (still running, or the gate passed), one built from the jobs API
 *     and the failed jobs' logs through `gh`.
 *
 * Needs no dependency install: node builtins and one import-free leaf, which
 * every sparse checkout of this script lists beside it.
 */

import {
  appendFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { TRUNCATED_BATCH_OUTPUT } from "../packages/scripts/src/test-batch-output-markers";

// The digest is read instead of the job logs, so a record carries enough of
// the cause to act on; an annotation shows only its first lines.
export const MAX_LINES_PER_STEP = 15;
export const MAX_ANNOTATION_LINES = 5;
export const MAX_LINE_WIDTH = 200;
// GitHub keeps at most 10 error annotations per step.
export const MAX_ANNOTATIONS = 10;
const MAX_TAIL_TESTS = 30;
const MAX_TAIL_DETAIL = 12;
const TAIL_WINDOW = 40;

const FAILURE_KINDS = [
  "infra",
  "test",
  "typecheck",
  "lint",
  "ratchet",
  "policy",
  "build",
  "other",
] as const;

export type FailureKind = (typeof FAILURE_KINDS)[number];

export type FailureLine = {
  readonly signal?: Signal;
  readonly message: string;
  readonly file?: string;
  readonly line?: number;
};

/**
 * A failing Bun test as its run printed it: the Turbo scope (package name, or
 * empty), the file header relative to that package, and the full test name.
 * The flaky-test history resolves it to a repository path.
 */
export type FailedTest = {
  readonly scope: string;
  readonly file: string;
  readonly name: string;
};

export const testFileCandidates = (test: FailedTest): string[] => {
  const file = path.posix.normalize(test.file);
  if (path.posix.isAbsolute(file) || file.startsWith("../")) {
    return [];
  }
  const directory = /^@stll\/([\w.-]+)$/u.exec(test.scope)?.at(1);
  let candidates: string[] = [];
  if (test.scope === "") {
    candidates = [file];
  } else if (directory !== undefined) {
    candidates = [`apps/${directory}/${file}`, `packages/${directory}/${file}`];
  }
  return candidates;
};

type UnfinishedApiBatch = {
  readonly label: string;
  readonly lane: number;
  readonly files: readonly string[];
};

type BatchContext = {
  readonly unfinishedApiBatches?: readonly UnfinishedApiBatch[];
};

export type FailureRecord = BatchContext & {
  readonly job: string;
  readonly step: string;
  readonly kind: FailureKind;
  readonly url: string;
  readonly lines: readonly FailureLine[];
  readonly tests: readonly FailedTest[];
};

// Evidence can coexist. An elapsed deadline alone cannot establish flakiness.
export const BUN_TIMEOUT = /^\^ this test timed out after [\d.]+ms\.$/u;
const DEADLINE_EXIT =
  /^(?:TimeoutError:|(?:error: )?over budget: still running after )/u;
const REGISTRY_FAILURE =
  /^(?:Registry authentication failed for \S+|Error response from daemon: (?:Head|Get) "https:\/\/[^"]+\/manifests\/[^"]+": (?:unauthorized:|toomanyrequests:))/u;
const SIGNALS = {
  infrastructure: "Check the runner, service and registry diagnostics",
  deadline: "Inspect phase timings and the last completed operation",
  assertion: "Compare the observed result with the expected contract",
  compiler: "Trace the diagnostic to the producing type",
} as const;
type Signal = keyof typeof SIGNALS;

const diagnosticSignal = (text: string): Signal | undefined => {
  if (isInfraFailure(text)) {
    return "infrastructure";
  }
  if (
    BUN_TIMEOUT.test(text) ||
    DEADLINE_EXIT.test(text) ||
    text.includes(EVENT_LOOP_BLOCKED_MARKER)
  ) {
    return "deadline";
  }
  if (/^(?:(?:error|Error): expect\(received\)|AssertionError:)/u.test(text)) {
    return "assertion";
  }
  if (/(?:\berror|:\d+) TS\d{4,5}:/u.test(text)) {
    return "compiler";
  }
  return undefined;
};

const failureSignals = ({ kind, lines }: FailureRecord) => {
  const signals = new Set<Signal>();
  if (kind === "infra") {
    signals.add("infrastructure");
  }
  for (const { message, signal } of lines) {
    const text = withoutErrorCommand(message)
      .trim()
      .replace(
        /^(?:@[\w.-]+\/[\w.-]+|[\w.-]+): (?=\(fail\) |error: |TimeoutError:|AssertionError:|over budget: )/u,
        "",
      );
    // A formatted test name can contain arbitrary diagnostic-looking text.
    const evidence =
      signal ??
      (text.startsWith("(fail) ") ? undefined : diagnosticSignal(text));
    if (evidence) {
      signals.add(evidence);
    }
  }
  return [...signals];
};

export const DIGEST_VERSION = 1;
/** The run artifact holding the digest, and the job that writes it. */
export const DIGEST_ARTIFACT = "ci-failures";
export const RESULT_GATE = "ci-result";

// The `ci-failures.json` artifact. The flaky-test history reads it back, so
// both sides go through this envelope.
export type DigestFile = {
  readonly version: typeof DIGEST_VERSION;
  readonly run_id: string | null;
  readonly run_attempt: string | null;
  readonly failures: readonly (FailureRecord & {
    readonly signals: readonly Signal[];
  })[];
  /** Jobs that were cancelled without a failed step: never a cause. */
  readonly cancelled: readonly CancelledJob[];
};

export const digestFile = (
  failures: readonly FailureRecord[],
  env: Readonly<Record<string, string | undefined>> = process.env,
  cancelled: readonly CancelledJob[] = [],
): DigestFile => ({
  version: DIGEST_VERSION,
  run_id: env["GITHUB_RUN_ID"] ?? null,
  run_attempt: env["GITHUB_RUN_ATTEMPT"] ?? null,
  failures: failures.map((failure) => ({
    ...failure,
    signals: failureSignals(failure),
  })),
  cancelled,
});

// ---------------------------------------------------------------------------
// Line normalization

const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z ?/u;
// Turbo prefixes task output with `<package>:<task>: `.
// Turbo prefixes task output with `<package>:<task>: `; a scoped package can
// also be followed by a space (`@scope/pkg task: `).
const TURBO_PREFIX =
  /^(?:(@[\w.-]+\/[\w.-]+)[: ]|([\w.-]+):)([a-z][\w:-]*): ?/u;
const EXIT_MARKER = /^##\[error\]Process completed with exit code \d+\.?$/u;
const GROUP_RUN = "##[group]Run ";
const BACKGROUND_WAIT = "Waiting for all background step(s)";
const POST_JOB = "Post job cleanup.";

export const truncate = (value: string, width = MAX_LINE_WIDTH): string => {
  const flat = value.replaceAll(/\s+/gu, " ").trim();
  return flat.length <= width ? flat : `${flat.slice(0, width - 3)}...`;
};

// Runner work directories repeat the repository name: `.../work/<r>/<r>/`.
const WORKSPACE_PREFIX =
  /^(?:[A-Za-z]:)?[\\/](?:.*?[\\/])?_?work[\\/]([^\\/]+)[\\/]\1[\\/]/u;
const REPOSITORY_ROOTS =
  /^(?:apps|packages|scripts|docs|types|patches|tools|\.github|\.oxlint-plugins|\.claude)\//u;

/** A repository-relative path, or undefined when the path is not one. */
export const repositoryPath = (value: string): string | undefined => {
  let candidate = value.replaceAll("\\", "/");
  const workspace = process.env["GITHUB_WORKSPACE"]?.replaceAll("\\", "/");
  if (workspace && candidate.startsWith(`${workspace}/`)) {
    candidate = candidate.slice(workspace.length + 1);
  } else {
    candidate = candidate.replace(WORKSPACE_PREFIX, "");
  }
  candidate = candidate.replace(/^\.\//u, "");
  if (
    candidate.includes("node_modules/") ||
    !REPOSITORY_ROOTS.test(candidate)
  ) {
    return undefined;
  }
  return candidate;
};

export const shortPath = (value: string): string =>
  repositoryPath(value) ??
  value.replaceAll("\\", "/").replace(WORKSPACE_PREFIX, "");

type LogLine = {
  readonly text: string;
  readonly scope: string;
  /** The Turbo task (`test`, `typecheck`) of a scoped line; empty otherwise. */
  readonly task: string;
  readonly annotation?: "error" | "continuation";
};

/**
 * Every pattern sees at most this many characters of a line, so one
 * oversized log line costs a bounded amount of work.
 */
export const MAX_SCAN_WIDTH = 2000;

const scanned = (raw: string): string =>
  raw.length > MAX_SCAN_WIDTH ? raw.slice(0, MAX_SCAN_WIDTH) : raw;

const logLine = (raw: string): LogLine => {
  const text = Bun.stripANSI(scanned(raw).replace(TIMESTAMP, "")).replace(
    /\r$/u,
    "",
  );
  const turbo = TURBO_PREFIX.exec(text);
  return turbo
    ? {
        text: text.slice(turbo[0].length),
        scope: turbo[1] ?? turbo[2] ?? "",
        task: turbo[3] ?? "",
      }
    : { text, scope: "", task: "" };
};

const logLines = (rawLines: readonly string[]): LogLine[] =>
  rawLines.flatMap((raw) => {
    const line = logLine(raw);
    if (!line.text.startsWith("::error")) {
      return [line];
    }
    const end = line.text.indexOf("::", 2);
    if (end === -1) {
      return [line];
    }
    // Decode only command data, after its header and before line parsing.
    const message = line.text
      .slice(end + 2)
      .replaceAll("%0A", "\n")
      .replaceAll("%0D", "\r")
      .replaceAll("%25", "%");
    return message.split("\n").map((text, index) => ({
      text,
      scope: line.scope,
      task: line.task,
      annotation: index === 0 ? ("error" as const) : ("continuation" as const),
    }));
  });

// The pool's plain record of a failed check (FAILED_CHECK_RECORD in
// ci-check-pool.ts; a test binds the two). Runner-rendered logs keep it, while
// they reduce the pool's `::error` annotation to its message. The pool prints
// each check's own output inside a log group, so only lines outside a group
// are records.
export const POOLED_FAILURE_PREFIX = "FAILED check: ";
const POOLED_FAILURE_SEPARATOR = " -- ";

// The pool's cause for a check that printed no failed test or error line
// (exitCodeDetail in ci-check-pool.ts; a test binds the two). It says nothing
// about why, so the check's own log group supplies the lines.
export const BARE_EXIT_CAUSE = /^exit code -?\d+$/u;

// The pool opens each check's log group with `<name>: <outcome> in <n> s`.
const POOLED_GROUP_HEADER =
  /^##\[group\](.*): (?:passed|FAILED(?: \(continue-on-error\))?) in [\d.]+ s$/u;

type PooledFailureRecord = {
  readonly name: string;
  readonly cause: string;
  /** The raw lines of the check's own log group, for its failed tests. */
  readonly groupLines: readonly string[];
};

const pooledFailureRecords = (
  rawLines: readonly string[],
): PooledFailureRecord[] => {
  const records: PooledFailureRecord[] = [];
  const groups = new Map<string, string[]>();
  let group: string[] | undefined;
  for (const raw of rawLines) {
    const { text } = logLine(raw);
    if (text.startsWith("##[group]")) {
      group = [];
      const name = POOLED_GROUP_HEADER.exec(text)?.[1];
      if (name !== undefined) {
        groups.set(name, group);
      }
      continue;
    }
    if (text.startsWith("##[endgroup]")) {
      group = undefined;
      continue;
    }
    if (group !== undefined) {
      group.push(raw);
      continue;
    }
    if (!text.startsWith(POOLED_FAILURE_PREFIX)) {
      continue;
    }
    const record = text.slice(POOLED_FAILURE_PREFIX.length);
    const separator = record.indexOf(POOLED_FAILURE_SEPARATOR);
    if (separator === -1) {
      continue;
    }
    // `%25` decodes last, so an escaped `%` never starts another escape.
    const name = record
      .slice(0, separator)
      .replaceAll("%2D", "-")
      .replaceAll("%0A", "\n")
      .replaceAll("%0D", "\r")
      .replaceAll("%25", "%");
    records.push({
      name,
      cause: record.slice(separator + POOLED_FAILURE_SEPARATOR.length),
      groupLines: groups.get(name) ?? [],
    });
  }
  return records;
};

// ---------------------------------------------------------------------------
// Failure extraction

// Patterns stay linear: locations are matched per token and anchored, and
// stack frames, Playwright titles and oxlint headers are split in code.
const TOKEN_SEPARATORS = /[\s"'`<>[\]{};]+/u;
const LOCATION_TOKEN =
  /^((?:[A-Za-z]:)?[^\s:()]+\.(?:[cm]?[jt]sx?|rs|py|sh|ya?ml|json|toml|css|md|sql|go))(?::(\d+)|\((\d+),\d+\))/u;
const DIGITS = /^\d+$/u;
const TSC = /^(.+?)(?:\((\d+),\d+\)|:(\d+):\d+)(?::| -) error (TS\d+): (.*)$/u;
export const BUN_RESULT =
  /^\((pass|fail|skip|todo)\) (.*?)(?: \[[\d.]+m?s\])?$/u;
// On GitHub Actions Bun opens a log group per file; behind Turbo's prefix the
// runner leaves the `::group::` command as text.
const BUN_FILE_HEADER =
  /^(?:::group::|##\[group\])?(\S+\.(?:test|spec)\.[cm]?[jt]sx?):$/u;
// Bun's closing list of a run's failures, after its last file: each name
// listed under it repeats a failure the run already printed.
export const BUN_FAILED_SUMMARY = /^[1-9]\d* tests? failed:$/u;
const BUN_GROUP_OPEN = /^(?:::group::|##\[group\])/u;
const BUN_FILE_END =
  /^(?:::endgroup::|##\[endgroup\]|Ran \d+ tests? across \d+ files?\.)/u;

/**
 * A line that starts a Bun run's output: its banner, or the API runner's
 * marker for a batch output cut at the head, which can drop the banner and
 * the first file header.
 */
export const isBunRunStart = (trimmed: string): boolean =>
  trimmed.startsWith("bun test v") || trimmed === TRUNCATED_BATCH_OUTPUT;

/**
 * The file a line opens, `null` when it closes one, else `undefined`. A
 * file's group end or a Bun run's start or end closes its header, so results
 * printed without their own header belong to no file, never the one before.
 */
const bunFileChange = (text: string): string | null | undefined => {
  const trimmed = text.trim();
  const header = BUN_FILE_HEADER.exec(trimmed);
  if (header?.[1] !== undefined) {
    return header[1];
  }
  return BUN_FILE_END.test(trimmed) ||
    BUN_FAILED_SUMMARY.test(trimmed) ||
    isBunRunStart(trimmed)
    ? null
    : undefined;
};
const ERROR_HEADLINE =
  /^\s*(?:error:|(?:\w*Error|AssertionError)(?:\s*\[\w+\])?:|Expected|Received|expect\()/u;
const PLAYWRIGHT_HEAD = /^\s*(?:\d+\)|[✘x]\s+\d+) \[([^\]]+)\] › /u;
const PLAYWRIGHT_DURATION = /^[\d.]+m?s$/u;
const OXLINT_LOCATION = /^\s*[,╭]─?-?\[(.+?):(\d+):\d+\]/u;
// oxlint and ESLint rule ids: `typescript(no-base-to-string)`.
const LINT_RULE =
  /\b(?:eslint|typescript|unicorn|oxc|react|react-hooks|import|jsx-a11y|jest|promise|node|regexp|vitest)\([\w-]+\)/u;
const ERRORISH = /\b(?:error|errors|failed|failure|fail)\b/iu;
const ANCHOR =
  /\b(?:error|errors|fail|failed|failure|invalid|violat\w*|regress\w*|mismatch\w*|missing|not allowed|forbidden|must|expected)\b/iu;

/** One failing test with the lines that explain it. */
export type TestFailure = {
  readonly scope: string;
  readonly name: string;
  readonly file?: string;
  readonly line?: number;
  /** The Bun file header the result was printed under. */
  readonly source?: string;
  readonly detail: readonly string[];
};

const located = (
  file: string | undefined,
  line: string | undefined,
): { file?: string; line?: number } => {
  const repoPath = file === undefined ? undefined : repositoryPath(file);
  if (repoPath === undefined) {
    return {};
  }
  const number = line === undefined ? Number.NaN : Number(line);
  if (!Number.isInteger(number) || number <= 0) {
    return { file: repoPath };
  }
  return { file: repoPath, line: number };
};

type SourceLocation = { readonly path: string; readonly line: string };

/** The first `path:line` (or tsc's `path(line,col)`) in a line. */
export const findLocation = (text: string): SourceLocation | undefined => {
  for (const token of scanned(text).split(TOKEN_SEPARATORS)) {
    let start = 0;
    while (token[start] === "(") {
      start += 1;
    }
    const match = LOCATION_TOKEN.exec(token.slice(start));
    const line = match?.[2] ?? match?.[3];
    if (match?.[1] !== undefined && line !== undefined) {
      return { path: match[1], line };
    }
  }
  return undefined;
};

/** `path:line:column`, split from the right so a drive colon survives. */
const pathLineColumn = (value: string): SourceLocation | undefined => {
  const parts = value.split(":");
  const line = parts.at(-2);
  const column = parts.at(-1);
  const file = parts.slice(0, -2).join(":");
  if (
    line === undefined ||
    column === undefined ||
    !DIGITS.test(line) ||
    !DIGITS.test(column) ||
    file === "" ||
    file.includes(" ")
  ) {
    return undefined;
  }
  return { path: file, line };
};

const isStackFrame = (text: string): boolean =>
  text.trimStart().startsWith("at ");

/** The location of a stack frame: `at fn (path:1:2)` or `at path:1:2`. */
export const frameLocation = (text: string): SourceLocation | undefined => {
  const trimmed = text.trim();
  if (!trimmed.startsWith("at ")) {
    return undefined;
  }
  let inner = trimmed.slice(3);
  if (inner.endsWith(")")) {
    const open = inner.lastIndexOf("(");
    if (open === -1) {
      return undefined;
    }
    inner = inner.slice(open + 1, -1);
  }
  return pathLineColumn(inner);
};

export const firstFrame = (
  lines: readonly string[],
): SourceLocation | undefined => {
  for (const text of lines) {
    const frame = frameLocation(text);
    if (
      frame !== undefined &&
      !frame.path.includes("node_modules") &&
      !frame.path.startsWith("bun:") &&
      !frame.path.startsWith("node:")
    ) {
      return frame;
    }
  }
  return undefined;
};

type PlaywrightEntry = {
  readonly project: string;
  readonly path: string;
  readonly line: string;
  readonly title: string;
};

/** A list-reporter failure: `1) [project] › file:1:2 › title ───`. */
export const playwrightEntry = (text: string): PlaywrightEntry | undefined => {
  const head = PLAYWRIGHT_HEAD.exec(text);
  if (!head) {
    return undefined;
  }
  const [where = "", ...titleParts] = text.slice(head[0].length).split(" › ");
  const location = pathLineColumn(where);
  let title = titleParts.join(" › ").trimEnd();
  while (title.endsWith("─")) {
    title = title.slice(0, -1);
  }
  title = title.trimEnd();
  const open = title.lastIndexOf(" (");
  if (
    title.endsWith(")") &&
    open !== -1 &&
    PLAYWRIGHT_DURATION.test(title.slice(open + 2, -1))
  ) {
    title = title.slice(0, open);
  }
  if (location === undefined || title === "") {
    return undefined;
  }
  return { project: head[1] ?? "", ...location, title };
};

/** An oxlint error header: `x rule: message` or `× rule: message`. */
const oxlintMessage = (text: string): string | undefined => {
  const trimmed = text.trimStart();
  if (!trimmed.startsWith("x ") && !trimmed.startsWith("× ")) {
    return undefined;
  }
  const message = trimmed.slice(2).trim();
  return message === "" ? undefined : message;
};

const cleanDetail = (lines: readonly string[]): string[] =>
  lines
    .map((text) => text.trimEnd())
    .filter(
      (text) =>
        text.trim() !== "" &&
        !text.startsWith("##[") &&
        !/^\s*\^\s*$/u.test(text),
    );

/** Failing bun and Playwright tests, in log order and deduplicated. */
export const testFailures = (rawLines: readonly string[]): TestFailure[] => {
  const lines = logLines(rawLines);
  const failures: PrintedFailure[] = [];
  // Turbo interleaves packages, so each scope keeps its own pending block.
  const pending = new Map<string, string[]>();
  const precedingFailure = new Map<string, string[]>();
  const currentFile = new Map<string, string>();
  const runs = new Map<string, number>();
  // Scopes whose current run is printing Bun's closing failure list.
  const summarizing = new Set<string>();
  // Scopes whose open file came from a GitHub group. Bun prints its closing
  // list after the last group ends, so a matching line inside one is output.
  const grouped = new Set<string>();
  const push = (failure: TestFailure) =>
    failures.push({
      failure,
      run: runs.get(failure.scope) ?? 0,
      repeat: summarizing.has(failure.scope),
    });
  /** Applies a line that opens or closes a file; false for any other. */
  const readFileChange = (scope: string, text: string): boolean => {
    const change = bunFileChange(text);
    const trimmed = text.trim();
    const summary = BUN_FAILED_SUMMARY.test(trimmed);
    if (change === undefined || (summary && grouped.has(scope))) {
      return false;
    }
    if (change === null) {
      currentFile.delete(scope);
      grouped.delete(scope);
    } else {
      currentFile.set(scope, change);
      if (BUN_GROUP_OPEN.test(trimmed)) {
        grouped.add(scope);
      } else {
        grouped.delete(scope);
      }
    }
    if (summary) {
      summarizing.add(scope);
    } else {
      // A file header, a group end or a run's start or end ends the list,
      // so a matching line a test prints marks no later result a repeat.
      summarizing.delete(scope);
    }
    if (isBunRunStart(trimmed)) {
      runs.set(scope, (runs.get(scope) ?? 0) + 1);
    }
    pending.set(scope, []);
    return true;
  };
  for (const [index, { text, scope }] of lines.entries()) {
    // Bun prints the timeout immediately after the failure in the same scope.
    const previous = precedingFailure.get(scope);
    precedingFailure.delete(scope);
    if (previous && BUN_TIMEOUT.test(text.trim())) {
      previous.unshift(text.trim());
      continue;
    }
    if (readFileChange(scope, text)) {
      continue;
    }
    const result = BUN_RESULT.exec(text);
    if (result) {
      if (result[1] === "fail") {
        const block = cleanDetail(pending.get(scope) ?? []);
        const detail = block.filter((item) => !isStackFrame(item));
        precedingFailure.set(scope, detail);
        const frame = firstFrame(block);
        const source = currentFile.get(scope);
        const file = frame?.path ?? source;
        push({
          scope,
          name: result[2] ?? "",
          ...(source === undefined ? {} : { source }),
          ...(file === undefined ? {} : { file: shortPath(file) }),
          ...(frame === undefined ? {} : { line: Number(frame.line) }),
          detail,
        });
      }
      pending.set(scope, []);
      continue;
    }
    if (text.startsWith("# Unhandled error")) {
      const block = cleanDetail(
        lines.slice(index + 1, index + 1 + MAX_TAIL_DETAIL).map((l) => l.text),
      );
      const frame = firstFrame(block);
      push({
        scope,
        name: text.replace(/^#\s*/u, ""),
        ...(frame === undefined
          ? {}
          : { file: shortPath(frame.path), line: Number(frame.line) }),
        detail: block.filter((detail) => !isStackFrame(detail)),
      });
      continue;
    }
    const playwright = playwrightEntry(text);
    if (playwright) {
      const following = lines
        .slice(index + 1, index + 1 + MAX_TAIL_DETAIL * 2)
        .map((l) => l.text);
      const end = following.findIndex(
        (next) => playwrightEntry(next) !== undefined,
      );
      push({
        scope,
        name: `[${playwright.project}] ${playwright.title}`,
        file: shortPath(playwright.path),
        line: Number(playwright.line),
        detail: cleanDetail(end === -1 ? following : following.slice(0, end)),
      });
      continue;
    }
    const block = pending.get(scope);
    if (block === undefined) {
      pending.set(scope, [text]);
    } else {
      block.push(text);
      // Bound memory on huge logs; the error sits close to its result line.
      if (block.length > 200) {
        block.splice(0, block.length - 100);
      }
    }
  }
  return mergeRepeats(failures);
};

/** A failure as its line was read: the Bun run it belongs to, and whether
 * it was listed in that run's closing failure list. */
type PrintedFailure = {
  readonly failure: TestFailure;
  readonly run: number;
  readonly repeat: boolean;
};

/**
 * One entry per failing test. A record printed under a file header is keyed
 * by its scope, run, file and name, so same-named tests of two files stay two
 * entries. A repeat from the closing list merges into the one record of its
 * name in its run; with several it is already counted and adds nothing, and
 * with none it stands without a file. Other unheaded records merge only with
 * each other, so none takes a file it was not printed under.
 */
const mergeRepeats = (failures: readonly PrintedFailure[]): TestFailure[] => {
  const merged: TestFailure[] = [];
  const slots = new Map<string, number>();
  const grouped = new Map<string, number[]>();
  const absorb = (slot: number, failure: TestFailure) => {
    const known = merged[slot];
    merged[slot] =
      known === undefined ? failure : betterFailure(known, failure);
  };
  for (const { failure, run, repeat } of failures) {
    const named = `${failure.scope}\u0000${run}\u0000${failure.name}`;
    if (failure.source !== undefined) {
      const key = `${named}\u0000${failure.source}`;
      const slot = slots.get(key);
      if (slot === undefined) {
        const added = merged.push(failure) - 1;
        slots.set(key, added);
        grouped.set(named, [...(grouped.get(named) ?? []), added]);
      } else {
        absorb(slot, failure);
      }
      continue;
    }
    const candidates = repeat ? (grouped.get(named) ?? []) : [];
    const [only] = candidates;
    if (candidates.length === 1 && only !== undefined) {
      absorb(only, failure);
      continue;
    }
    if (candidates.length > 1) {
      continue;
    }
    const slot = slots.get(named);
    if (slot === undefined) {
      slots.set(named, merged.push(failure) - 1);
    } else {
      absorb(slot, failure);
    }
  }
  return merged;
};

/**
 * The record with the error, else the longer detail. Only a grouped record
 * lends its file, to the closing-summary repeat that follows it.
 */
const betterFailure = (
  known: TestFailure,
  failure: TestFailure,
): TestFailure => {
  const hasError = failure.detail.some((text) => ERROR_HEADLINE.test(text));
  const knownHasError = known.detail.some((text) => ERROR_HEADLINE.test(text));
  const [kept, other] =
    (hasError && !knownHasError) ||
    (hasError === knownHasError && known.detail.length < failure.detail.length)
      ? [failure, known]
      : [known, failure];
  if (kept.source !== undefined || other.source === undefined) {
    return kept;
  }
  // A repeat outside the file's group keeps the file its result named.
  return {
    ...kept,
    source: other.source,
    ...(kept.file === undefined && other.file !== undefined
      ? {
          file: other.file,
          ...(other.line === undefined ? {} : { line: other.line }),
        }
      : {}),
  };
};

// The kill line of the Bun test event-loop watchdog
// (EVENT_LOOP_BLOCKED_MARKER in packages/scripts/src/test-event-loop-watchdog-policy.ts;
// a test binds the two). Bun's own timeout cannot end such a test.
export const EVENT_LOOP_BLOCKED_MARKER = "Test event loop blocked:";
const TURBO_TASK_START =
  /^cache (?:miss, executing|bypass, force executing|hit, replaying logs) \S+$/u;
const TURBO_TASK_FAILED =
  /^(@[\w.-]+\/[\w.-]+|[\w.-]+)#(test[\w:-]*): +ERROR /u;
// A test task's closing line: Bun's run summary, a Cargo test result or the
// package runner's own exit. Any later output reopens the task.
const TEST_TASK_CLOSED =
  /^(?:Ran \d+ tests? across \d+ files?\.|test result: |error: script ".*" (?:exited with code|was terminated by signal) )/u;

const isTestTask = (task: string): boolean =>
  task === "test" || task.startsWith("test:");

/** Watchdog kills, named by the file header their task printed last. */
const eventLoopBlockLines = (lines: readonly LogLine[]): FailureLine[] => {
  const currentFile = new Map<string, string>();
  return lines.flatMap(({ text, scope }) => {
    const trimmed = text.trim();
    const change = bunFileChange(trimmed);
    if (change === null) {
      currentFile.delete(scope);
      return [];
    }
    if (change !== undefined) {
      currentFile.set(scope, change);
      return [];
    }
    if (!trimmed.startsWith(EVENT_LOOP_BLOCKED_MARKER)) {
      return [];
    }
    const file = currentFile.get(scope);
    const prefix = scope === "" ? "" : `${scope}: `;
    return [
      {
        message: truncate(
          `${prefix}${file === undefined ? "" : `${file}: `}${trimmed}`,
        ),
      },
    ];
  });
};

// Starts stream immediately. A lane replays buffered Bun output before its
// finish marker, so the last file header cannot identify a blocked test.
const API_BATCH_START =
  /^API batch start: ([\w-]+ batch \d+\/\d+); lane (\d+); PID \d+; files: (.+)$/u;
const API_BATCH_END =
  /^([\w-]+ batch \d+\/\d+) (?:finished in [\d.]+s with exit code -?\d+$|could not run: )/u;

const batchContext = (rawLines: readonly string[]): BatchContext => {
  const lanes = new Map<number, UnfinishedApiBatch>();
  let replay = false;
  for (const raw of rawLines) {
    const { text, scope, task } = logLine(raw);
    if (scope !== "" && (scope !== "@stll/api" || task !== "test")) {
      continue;
    }
    if (scope === "@stll/api" && TURBO_TASK_START.test(text)) {
      lanes.clear();
      replay = text.startsWith("cache hit,");
      continue;
    }
    if (replay) {
      continue;
    }
    if (/^(?:Running \d+|Ran \d+ of \d+) API test batches in /u.test(text)) {
      lanes.clear();
      continue;
    }
    const start = API_BATCH_START.exec(text.replace(TIMESTAMP, ""));
    if (start?.[1] && start[2] && start[3]) {
      const lane = Number(start[2]);
      if (Number.isSafeInteger(lane) && lane > 0) {
        const files = start[3].split(", ");
        // Never present a path cut by the scan budget as a complete file.
        if (raw.length > MAX_SCAN_WIDTH) {
          files.pop();
          files.push("…");
        }
        lanes.set(lane, { label: start[1], lane, files });
      }
      continue;
    }
    const finished = API_BATCH_END.exec(text)?.[1];
    if (finished !== undefined) {
      for (const [lane, batch] of lanes) {
        if (batch.label === finished) {
          lanes.delete(lane);
        }
      }
    }
  }
  return lanes.size === 0
    ? {}
    : {
        unfinishedApiBatches: [...lanes.values()]
          .toSorted((a, b) => a.lane - b.lane)
          .slice(0, MAX_LINES_PER_STEP),
      };
};

type InterruptedTask = {
  readonly scope: string;
  readonly task: string;
  /** The last Bun file header the task printed. */
  readonly file?: string;
};

/**
 * Turbo test tasks that started and had not closed when the log ended: a
 * failing task stops the run and Turbo kills the others mid-file, so a task
 * that hung beside the failure is named here instead of staying invisible.
 */
const interruptedTasks = (lines: readonly LogLine[]): InterruptedTask[] => {
  const tasks = new Map<
    string,
    { task: string; file: string | undefined; open: boolean }
  >();
  for (const { text, scope, task } of lines) {
    const trimmed = text.trim();
    if (scope === "") {
      const failed = TURBO_TASK_FAILED.exec(trimmed);
      const known =
        failed?.[1] === undefined ? undefined : tasks.get(failed[1]);
      if (known !== undefined) {
        known.open = false;
      }
      continue;
    }
    if (!isTestTask(task)) {
      continue;
    }
    if (TURBO_TASK_START.test(trimmed)) {
      tasks.set(scope, { task, file: undefined, open: true });
      continue;
    }
    const known = tasks.get(scope);
    if (known === undefined || trimmed === "") {
      continue;
    }
    const change = bunFileChange(trimmed);
    if (change !== undefined) {
      known.file = change ?? undefined;
    }
    known.open =
      !TEST_TASK_CLOSED.test(trimmed) &&
      !trimmed.startsWith(EVENT_LOOP_BLOCKED_MARKER);
  }
  return [...tasks]
    .filter(([, { open }]) => open)
    .map(([scope, { task, file }]) => ({
      scope,
      task,
      ...(file === undefined ? {} : { file }),
    }));
};

const interruptedTaskLine = ({ scope, task, file }: InterruptedTask) =>
  `${scope}#${task} was still running when the run stopped${file === undefined ? "" : `, in ${file}`}`;

/** Failing Bun tests with the file header they were printed under. */
export const failedTests = (rawLines: readonly string[]): FailedTest[] =>
  testFailures(rawLines).flatMap(({ scope, source, name }) =>
    source === undefined ? [] : [{ scope, file: source, name }],
  );

const where = (failure: TestFailure): string => {
  if (failure.file === undefined) {
    return "";
  }
  const line = failure.line === undefined ? "" : `:${failure.line}`;
  return ` (${failure.file}${line})`;
};

// The first added line of an expectation diff (`+   "value",`).
const DIFF_ADDED = /^\+ {2,}\S/u;

const headline = (failure: TestFailure): string => {
  const error =
    failure.detail.find((text) => ERROR_HEADLINE.test(text))?.trim() ??
    failure.detail.at(0)?.trim() ??
    "";
  const index = failure.detail.findIndex((text) => text.trim() === error);
  const continuation = failure.detail.at(index + 1)?.trim();
  const reason =
    error.endsWith(":") && continuation ? `${error} ${continuation}` : error;
  const added = failure.detail.find((text) => DIFF_ADDED.test(text));
  return added === undefined ? reason : `${reason} | ${added.slice(1).trim()}`;
};

const testFailureLine = (failure: TestFailure): FailureLine => {
  const prefix = failure.scope === "" ? "" : `${failure.scope}: `;
  const reason = headline(failure);
  const signal = diagnosticSignal(reason);
  const title = `${prefix}(fail) ${failure.name}${where(failure)}`;
  const message = `${title}${reason === "" ? "" : ` -- ${reason}`}`;
  return {
    ...(signal && { signal }),
    message: truncate(
      message.length > MAX_LINE_WIDTH && reason !== ""
        ? `${prefix}(fail) ${reason} -- ${failure.name}${where(failure)}`
        : message,
    ),
    ...located(failure.file, failure.line?.toString()),
  };
};

const tscLines = (lines: readonly LogLine[]): FailureLine[] =>
  lines.flatMap(({ text, scope }) => {
    const match = TSC.exec(withoutErrorCommand(text));
    if (!match) {
      return [];
    }
    const file = match[1] ?? "";
    const line = match[2] ?? match[3];
    const prefix = scope === "" ? "" : `${scope}: `;
    return [
      {
        message: truncate(
          `${prefix}${shortPath(file)}:${line ?? "?"} ${match[4] ?? ""}: ${match[5] ?? ""}`,
        ),
        ...located(file, line),
      },
    ];
  });

const oxlintLines = (lines: readonly LogLine[]): FailureLine[] =>
  lines.flatMap(({ text, scope }, index) => {
    const diagnostic = oxlintMessage(text);
    if (diagnostic === undefined) {
      return [];
    }
    for (const next of lines.slice(index + 1, index + 4)) {
      const location = OXLINT_LOCATION.exec(next.text);
      if (location) {
        const prefix = scope === "" ? "" : `${scope}: `;
        return [
          {
            message: truncate(
              `${prefix}${shortPath(location[1] ?? "")}:${location[2] ?? "?"} ${diagnostic}`,
            ),
            ...located(location[1], location[2]),
          },
        ];
      }
    }
    return [];
  });

/** A compiler-style diagnostic: the line opens with `path:line: `. */
const opensWithLocation = (text: string, location: SourceLocation): boolean =>
  text.startsWith(`${location.path}:${location.line}: `);

const genericLines = (lines: readonly LogLine[]): FailureLine[] =>
  lines.flatMap(({ text, scope }) => {
    if (BUN_RESULT.test(text) || text.startsWith("##[")) {
      return [];
    }
    const location = findLocation(text);
    if (
      location === undefined ||
      !(ERRORISH.test(text) || opensWithLocation(text, location))
    ) {
      return [];
    }
    const prefix = scope === "" ? "" : `${scope}: `;
    return [
      {
        message: truncate(`${prefix}${text}`),
        ...located(location.path, location.line),
      },
    ];
  });

const ERROR_COMMAND = "##[error]";
// Typed infrastructure annotations: detector crashes, installer stalls and
// signals, and an E2E stack whose image pulls were rate limited.
const INSTALL_INFRA_FAILURE =
  /^kind=infra\s+class=(?:scope-detector|install-(?:stall|signal|transport)|registry-pull|e2e-stack-rate-limited)\b/u;
const isInfraFailure = (message: string) =>
  INSTALL_INFRA_FAILURE.test(message) || REGISTRY_FAILURE.test(message);
const GENERIC_PROCESS_EXIT =
  /^(?:Error:\s*)?Process completed with exit code \d+\.?$/u;
// The installer prints this status after its typed signal/stall annotation.
const INSTALL_SIGNAL_EXIT =
  /^Install finished; exit [1-9]\d*; signal SIG(?:KILL|TERM|INT)(?:;.*)?$/u;

// scripts/retry.sh: per-attempt lines and the final summary command. The
// summary restates the wrapped command; the cause is the output above it.
const RETRY_ATTEMPT_PREFIX = "retry.sh: attempt ";
const RETRY_SUMMARY = /^ failed after \d+ attempts \(exit \d+\)$/u;

const isRetrySummary = (text: string): boolean => {
  const marker = text.lastIndexOf(" failed after ");
  return marker !== -1 && RETRY_SUMMARY.test(text.slice(marker));
};

const isNoise = (text: string): boolean =>
  text.trim() === "" ||
  text.startsWith(RETRY_ATTEMPT_PREFIX) ||
  // Shell test harnesses report passing cases as `  PASS  name`.
  text.trimStart().startsWith("PASS ") ||
  (text.startsWith("##[") && !text.startsWith(ERROR_COMMAND)) ||
  BUN_RESULT.test(text) ||
  /^[-=─_*#\s]+$/u.test(text);

/**
 * The step's closing lines: a guard prints its verdict last, so the cause
 * sits just above the exit. They start at the step's first error command in
 * that window, else at the first line that names a problem. Error commands
 * earlier in the step (negative-test fixtures) are never reached.
 */
const closingLines = (lines: readonly LogLine[]): FailureLine[] => {
  const window = lines
    .filter(({ text }) => !isNoise(text))
    .slice(-TAIL_WINDOW)
    .map(({ text, scope, annotation }) => {
      if (!text.startsWith(ERROR_COMMAND) && annotation !== "error") {
        return { text, scope, command: false };
      }
      // An error command anchors only with its own message: an empty one
      // (a runtime echoing a stack) or a retry summary does not.
      const message = withoutErrorCommand(text);
      const anchors =
        message.trim() !== "" &&
        !isStackFrame(message) &&
        !isRetrySummary(message);
      return { text: message, scope, command: anchors };
    });
  const command = window.findIndex((line) => line.command);
  const anchor =
    command === -1
      ? window.findIndex(({ text }) => ANCHOR.test(text))
      : command;
  return window
    .slice(anchor === -1 ? -MAX_LINES_PER_STEP : anchor)
    .map(({ text, scope }) => {
      const location = findLocation(text);
      const prefix = scope === "" ? "" : `${scope}: `;
      return {
        message: truncate(`${prefix}${text.trim()}`),
        ...(location === undefined
          ? {}
          : located(location.path, location.line)),
      };
    });
};

/**
 * A line's text without a leading error command: tools often print a
 * diagnostic plainly and again as `##[error]…` or `::error …::…`.
 */
export const withoutErrorCommand = (text: string): string => {
  const trimmed = text.trim();
  if (trimmed.startsWith("##[error]")) {
    return trimmed.slice("##[error]".length).trim();
  }
  if (trimmed.startsWith("::error")) {
    const end = trimmed.indexOf("::", 2);
    return end === -1 ? trimmed : trimmed.slice(end + 2).trim();
  }
  return trimmed;
};

/**
 * One line per distinct message, compared without error-command prefixes
 * and surrounding whitespace. A copy with a source location wins.
 */
export const dedupe = (lines: readonly FailureLine[]): FailureLine[] => {
  const kept = new Map<string, FailureLine>();
  for (const line of lines) {
    const message = withoutErrorCommand(line.message);
    const known = kept.get(message);
    if (
      known === undefined ||
      (known.file === undefined && line.file !== undefined)
    ) {
      kept.set(message, { ...line, message });
    }
  }
  return [...kept.values()];
};

// `bun run` reporting that a script or binary exited non-zero: it restates
// the exit and never names the cause.
const RUNNER_EXIT = /^error: (?:script )?".*" exited with code \d+$/u;
// Source excerpts (`12 |  code`) and caret rows restate the test file; bare
// punctuation rows of an expectation diff carry nothing.
const SOURCE_EXCERPT = /^\s*\d+ \|/u;
const BARE_DIFF_ROW = /^[-+]?[\s{}[\](),^]*$/u;
// Playwright's closing counts (`1 failed`), printed after the last failure.
const PLAYWRIGHT_COUNT =
  /^\s*\d+ (?:failed|passed|flaky|skipped|did not run|interrupted)\b/u;
// At most this many lines explain one failing test, so several tests fit.
const MAX_TEST_DETAIL = 6;

/** The lines after a failing test's headline: further errors and the diff. */
const testDetail = (failure: TestFailure): string[] => {
  const index = failure.detail.findIndex((text) => ERROR_HEADLINE.test(text));
  if (index === -1) {
    return [];
  }
  // A headline ending in `:` already carries its continuation line.
  const skip = failure.detail.at(index)?.trimEnd().endsWith(":") ? 2 : 1;
  const timeout = failure.detail.at(0);
  const extra = timeout && BUN_TIMEOUT.test(timeout) ? [timeout] : [];
  return [...extra, ...failure.detail.slice(index + skip)]
    .filter(
      (text) =>
        !SOURCE_EXCERPT.test(text) &&
        !BARE_DIFF_ROW.test(text) &&
        !PLAYWRIGHT_COUNT.test(text),
    )
    .slice(0, MAX_TEST_DETAIL);
};

/** Extractors for formats that name their own cause: tests, tsc, oxlint. */
const specificExtractors = (
  rawLines: readonly string[],
  lines: readonly LogLine[],
): (() => FailureLine[])[] => [
  () => [
    ...lines.flatMap(({ text }) =>
      /^API batch timeout: [\w-]+ batch \d+\/\d+; files: /u.test(text)
        ? [{ message: truncate(text) }]
        : [],
    ),
    ...testFailures(rawLines).flatMap((failure) => [
      testFailureLine(failure),
      ...testDetail(failure).map((message) => ({
        message: truncate(message),
        ...located(failure.file, failure.line?.toString()),
      })),
    ]),
  ],
  () => tscLines(lines),
  () => oxlintLines(lines),
];

// Bun's banner, totals and per-file headers inside a check's own output.
const TEST_RUNNER_CHATTER =
  /^(?:bun test v|\d+ (?:pass|fail|skip|todo|snapshots?|expect\(\) calls)\b|Ran \d+ tests? )/u;
// Structured informational records the checked code logs while it runs, and
// Node's process warnings with their advice lines.
const INFO_RECORD = /^\{"(?:severity|level)":"(?:INFO|DEBUG|info|debug)"/u;
const NODE_WARNING =
  /^(?:\(node:\d+\) (?:\[\w+\] )?\w*Warning: |Reparsing as ES module because |To eliminate this warning, |\(Use `node --trace-warnings)/u;

const isChatter = (message: string): boolean => {
  const trimmed = message.trim();
  return (
    trimmed === "" ||
    TEST_RUNNER_CHATTER.test(trimmed) ||
    BUN_FILE_HEADER.test(trimmed) ||
    INFO_RECORD.test(trimmed) ||
    NODE_WARNING.test(trimmed) ||
    RUNNER_EXIT.test(trimmed) ||
    BARE_EXIT_CAUSE.test(trimmed) ||
    isRetrySummary(trimmed) ||
    isStackFrame(trimmed)
  );
};

/**
 * The lines explaining one failed pooled check, read from its own log group.
 * A test, compiler or lint diagnostic wins; otherwise the group is the
 * check's output alone, so its closing lines are the cause: passing tests,
 * runner banners and bare exit statuses are dropped and the last `limit`
 * distinct lines kept.
 */
export const checkOutputLines = (
  rawLines: readonly string[],
  limit = MAX_LINES_PER_STEP,
): { readonly specific: boolean; readonly lines: FailureLine[] } => {
  const lines = logLines(rawLines).filter(
    ({ text }) => !EXIT_MARKER.test(text),
  );
  for (const extract of specificExtractors(rawLines, lines)) {
    const found = dedupe(extract());
    if (found.length > 0) {
      return { specific: true, lines: found.slice(0, limit) };
    }
  }
  const closing = lines.flatMap(({ text, scope }): FailureLine[] => {
    const message = withoutErrorCommand(text);
    if (isNoise(text) || isChatter(message)) {
      return [];
    }
    const location = findLocation(message);
    return [
      {
        message: truncate(`${scope === "" ? "" : `${scope}: `}${message}`),
        ...(location === undefined
          ? {}
          : located(location.path, location.line)),
      },
    ];
  });
  return { specific: false, lines: dedupe(closing).slice(-limit) };
};

/**
 * The first actionable lines of one failed step. A test that blocked its
 * event loop leads; the most specific other format found follows, so a test
 * failure is never crowded out by fixture output; test tasks the run stopped
 * mid-file close the list, since one of them may have starved the failure.
 */
export const failureLines = (
  rawLines: readonly string[],
  limit = MAX_LINES_PER_STEP,
  context: BatchContext = {},
): FailureLine[] => {
  const logged = logLines(rawLines);
  const blocked = eventLoopBlockLines(logged);
  const interrupted = interruptedTasks(logged)
    .filter(
      ({ scope, task }) =>
        !context.unfinishedApiBatches ||
        scope !== "@stll/api" ||
        task !== "test",
    )
    .map((task) => ({
      message: truncate(interruptedTaskLine(task)),
    }));
  const causes = causeLines({ rawLines, logged, limit });
  if (blocked.length === 0 && interrupted.length === 0) {
    return causes;
  }
  // Watchdog reports lead, but leave one line for an independent cause.
  const leading = blocked.slice(
    0,
    Math.max(1, causes.length > 0 ? limit - 1 : limit),
  );
  const causeRoom = Math.max(
    causes.length > 0 ? 1 : 0,
    limit - leading.length - interrupted.length,
  );
  return dedupe([
    ...leading,
    ...causes.slice(0, causeRoom),
    ...interrupted,
  ]).slice(0, limit);
};

const causeLines = ({
  rawLines,
  logged,
  limit,
}: {
  readonly rawLines: readonly string[];
  readonly logged: readonly LogLine[];
  readonly limit: number;
}): FailureLine[] => {
  const lines = logged
    .filter(({ text }) => !EXIT_MARKER.test(text))
    .map((line) => {
      const message = withoutErrorCommand(line.text);
      // Keep the registry classification even when a long manifest URL
      // would push the response status beyond the digest width.
      if (
        REGISTRY_FAILURE.test(message) &&
        !REGISTRY_FAILURE.test(truncate(message))
      ) {
        return { ...line, text: `kind=infra class=registry-pull ${message}` };
      }
      return line;
    });
  const infraFailures = dedupe(
    lines.flatMap(({ text }) => {
      const message = withoutErrorCommand(text);
      return isInfraFailure(message) ? [{ message: truncate(message) }] : [];
    }),
  );
  const extractors = [
    ...specificExtractors(rawLines, lines),
    () => {
      const markers = lines.flatMap(({ text, scope, annotation }, index) => {
        const trimmed = text.trimStart();
        if (
          annotation === "continuation" ||
          (annotation !== "error" &&
            !/^(?:error:|::error(?: |::)|##\[error\])/iu.test(trimmed)) ||
          isRetrySummary(trimmed)
        ) {
          return [];
        }
        const message = withoutErrorCommand(trimmed);
        if (
          (message === "" && annotation !== "error") ||
          isStackFrame(message) ||
          RUNNER_EXIT.test(message)
        ) {
          return [];
        }
        const block = [{ text: message, scope }];
        if (annotation === "error") {
          for (const next of lines.slice(
            index + 1,
            index + MAX_LINES_PER_STEP,
          )) {
            if (next.annotation !== "continuation") {
              break;
            }
            block.push(next);
          }
        }
        return block.flatMap(({ text: detail, scope: detailScope }) => {
          if (detail.trim() === "" || isStackFrame(detail)) {
            return [];
          }
          const location = findLocation(detail);
          return [
            {
              message: truncate(
                `${detailScope === "" ? "" : `${detailScope}: `}${detail}`,
              ),
              ...(location === undefined
                ? {}
                : located(location.path, location.line)),
            },
          ];
        });
      });
      const generic = genericLines(lines);
      const window = lines.slice(-TAIL_WINDOW);
      const terminal = window.findLastIndex(({ text, annotation }) => {
        const message = withoutErrorCommand(text);
        return (
          annotation !== "continuation" &&
          !isRetrySummary(message) &&
          !RUNNER_EXIT.test(message) &&
          !isStackFrame(message) &&
          (annotation === "error" || ANCHOR.test(message))
        );
      });
      if (terminal !== -1 && (markers.length > 0 || generic.length === 0)) {
        return [
          ...closingLines(window.slice(terminal)),
          ...generic,
          ...markers,
        ];
      }
      if (generic.length > 0) {
        return [...generic, ...markers];
      }
      return markers.length === 0 ? [] : [...markers, ...closingLines(lines)];
    },
    () => closingLines(lines),
  ];
  for (const extract of extractors) {
    const found = dedupe(extract());
    if (found.length > 0) {
      if (infraFailures.length === 0) {
        return found.slice(0, limit);
      }
      // Specific compiler/test extraction must retain infrastructure evidence too.
      // Reserve room for both, keeping code evidence first if the limit is small.
      const independent = found.filter(
        ({ message }) =>
          !isInfraFailure(message) &&
          !GENERIC_PROCESS_EXIT.test(message) &&
          !INSTALL_SIGNAL_EXIT.test(message),
      );
      return dedupe([
        ...independent.slice(0, Math.max(1, limit - infraFailures.length)),
        ...infraFailures,
      ]).slice(0, limit);
    }
  }
  return [];
};

export const classify = (
  step: string,
  lines: readonly FailureLine[],
): FailureKind => {
  const name = step.toLowerCase();
  const text = lines.map(({ message }) => message).join("\n");
  const substantive = lines
    .flatMap(({ message }) => message.split(/\r?\n/u))
    .map((message) => withoutErrorCommand(message).trim())
    .filter(
      (message) =>
        message !== "" &&
        !GENERIC_PROCESS_EXIT.test(message) &&
        !INSTALL_SIGNAL_EXIT.test(message),
    );
  if (substantive.length > 0 && substantive.every(isInfraFailure)) {
    return "infra";
  }
  if (/ratchet/u.test(name) || /\bratchet\b/iu.test(text)) {
    return "ratchet";
  }
  if (
    /typecheck|tsc|tsgo|\btypes?\b/u.test(name) ||
    /\bTS\d{4,5}\b/u.test(text)
  ) {
    return "typecheck";
  }
  if (
    /\(fail\)|^\[[\w-]+\] /mu.test(text) ||
    /\btests?\b|\bspecs?\b|e2e|playwright|smoke/u.test(name)
  ) {
    return "test";
  }
  if (
    /lint|format|fmt|oxlint|biome|prettier|stylelint/u.test(name) ||
    LINT_RULE.test(text)
  ) {
    return "lint";
  }
  if (/build|bundle|image|docker|compile|package/u.test(name)) {
    return "build";
  }
  if (
    /check|guard|policy|verify|validate|drift|audit|ensure|require|enforce/u.test(
      name,
    )
  ) {
    return "policy";
  }
  return "other";
};

// ---------------------------------------------------------------------------
// Job logs

export type LogSegment = {
  /** Epoch milliseconds of the step's first line, when timestamped. */
  readonly startedAt: number | undefined;
  readonly lines: readonly string[];
  /** The runner recorded a non-zero exit for this step. */
  readonly failed: boolean;
};

const timestampOf = (raw: string): number | undefined => {
  const match = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d+))?Z/u.exec(
    raw,
  );
  if (!match) {
    return undefined;
  }
  const millis = (match[2] ?? "").padEnd(3, "0").slice(0, 3);
  const parsed = Date.parse(`${match[1] ?? ""}.${millis}Z`);
  return Number.isNaN(parsed) ? undefined : parsed;
};

/**
 * Splits a job log into steps. Each step opens with a `##[group]Run` block
 * (its command and environment), which is dropped from the step's lines.
 */
export const splitSteps = (log: string): LogSegment[] => {
  const segments: { startedAt: number | undefined; lines: string[] }[] = [];
  let current: { startedAt: number | undefined; lines: string[] } = {
    startedAt: undefined,
    lines: [],
  };
  let inHeader = false;
  for (const raw of log.split("\n")) {
    const text = Bun.stripANSI(scanned(raw).replace(TIMESTAMP, ""));
    if (text.startsWith(GROUP_RUN)) {
      segments.push(current);
      current = { startedAt: timestampOf(raw), lines: [] };
      inHeader = true;
      continue;
    }
    if (inHeader) {
      if (text.startsWith("##[endgroup]")) {
        inHeader = false;
      }
      continue;
    }
    if (text.startsWith(BACKGROUND_WAIT)) {
      // The runner's wait for background steps is a step of its own.
      segments.push(current);
      current = { startedAt: timestampOf(raw), lines: [] };
    } else if (text.startsWith(POST_JOB)) {
      // Post-job cleanup belongs to no step.
      segments.push(current);
      current = { startedAt: undefined, lines: [] };
    }
    current.lines.push(raw);
    if (EXIT_MARKER.test(text)) {
      // The runner's exit line closes the step: later lines (post-job
      // cleanup) belong to no failed step.
      segments.push(current);
      current = { startedAt: undefined, lines: [] };
    }
  }
  segments.push(current);
  return segments
    .filter(({ lines }) => lines.length > 0)
    .map((segment) => ({
      ...segment,
      failed: segment.lines.some((raw) => {
        const text = Bun.stripANSI(scanned(raw).replace(TIMESTAMP, ""));
        // A background step reported as failed fails the wait step.
        return EXIT_MARKER.test(text) || text.trimEnd().endsWith(": Failed");
      }),
    }));
};

export type ApiStep = {
  readonly name: string;
  readonly number: number;
  readonly conclusion: string | null;
  readonly started_at?: string | null;
  readonly completed_at?: string | null;
};

export type ApiJob = {
  readonly id: number;
  readonly name: string;
  readonly conclusion: string | null;
  readonly html_url?: string | null;
  readonly steps?: readonly ApiStep[] | null;
};

const SLACK_MS = 1000;

/** The log segment of one failed step: by time, then by failure order. */
export const segmentForStep = (
  step: ApiStep,
  unused: readonly LogSegment[],
): LogSegment | undefined => {
  const started = Date.parse(step.started_at ?? "");
  const completed = Date.parse(step.completed_at ?? "");
  if (!Number.isNaN(started) && !Number.isNaN(completed)) {
    // Only unused segments: one log segment explains one failed step.
    const candidates = unused.filter(
      ({ startedAt }) =>
        startedAt !== undefined &&
        startedAt >= started - SLACK_MS &&
        startedAt <= completed + SLACK_MS,
    );
    // A failed segment wins; among equals, the one starting closest to the
    // step's own start (an adjacent short step can share the window).
    const failed = candidates.filter((segment) => segment.failed);
    const pool = failed.length > 0 ? failed : candidates;
    let chosen: LogSegment | undefined;
    for (const segment of pool) {
      const distance = Math.abs((segment.startedAt ?? 0) - started);
      if (
        chosen === undefined ||
        distance < Math.abs((chosen.startedAt ?? 0) - started)
      ) {
        chosen = segment;
      }
    }
    if (chosen !== undefined) {
      return chosen;
    }
  }
  return unused.find(({ failed }) => failed);
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const parseStep = (value: unknown): ApiStep | undefined => {
  if (!isRecord(value) || typeof value["name"] !== "string") {
    return undefined;
  }
  const text = (key: string): string | null => {
    const field = value[key];
    return typeof field === "string" ? field : null;
  };
  return {
    name: value["name"],
    number: typeof value["number"] === "number" ? value["number"] : 0,
    conclusion: text("conclusion"),
    started_at: text("started_at"),
    completed_at: text("completed_at"),
  };
};

/** Jobs from a single response, a page list, or `--slurp` output. */
export const parseJobs = (value: unknown): ApiJob[] => {
  const pages = Array.isArray(value) ? value : [value];
  return pages.flatMap((page): ApiJob[] => {
    const jobs = isRecord(page) ? page["jobs"] : undefined;
    if (!Array.isArray(jobs)) {
      return [];
    }
    return jobs.flatMap((job): ApiJob[] => {
      if (
        !isRecord(job) ||
        typeof job["id"] !== "number" ||
        typeof job["name"] !== "string"
      ) {
        return [];
      }
      const steps = Array.isArray(job["steps"])
        ? job["steps"].flatMap((step) => parseStep(step) ?? [])
        : [];
      return [
        {
          id: job["id"],
          name: job["name"],
          conclusion:
            typeof job["conclusion"] === "string" ? job["conclusion"] : null,
          html_url:
            typeof job["html_url"] === "string" ? job["html_url"] : null,
          steps,
        },
      ];
    });
  });
};

type DigestOptions = {
  readonly jobs: readonly ApiJob[];
  /** The job's log, or undefined when it could not be fetched. */
  readonly logFor: (job: ApiJob) => string | undefined;
  /** The name of the result gate job, whose failure restates the others'. */
  readonly gate?: string;
};

/**
 * Jobs the result gate fails on: failed or timed-out jobs, cancelled jobs
 * that contain a failed step (a cancellation can mask a failure), and the
 * still-running job with a failed step: the gate running this digest, so a
 * gate that fails before it evaluates any job still names its own step.
 */
export const isFailedJob = (job: ApiJob): boolean =>
  job.conclusion === "failure" ||
  job.conclusion === "timed_out" ||
  ((job.conclusion === "cancelled" || job.conclusion === null) &&
    (job.steps ?? []).some(({ conclusion }) => conclusion === "failure"));

/** The lines of one failed pooled check: its own output, then its cause. */
const pooledLines = (
  cause: string,
  groupLines: readonly string[],
): FailureLine[] => {
  const generic = BARE_EXIT_CAUSE.test(cause) || RUNNER_EXIT.test(cause);
  const own = checkOutputLines(
    groupLines,
    generic ? MAX_LINES_PER_STEP : MAX_LINES_PER_STEP - 1,
  );
  if (own.specific || generic) {
    return own.lines.length > 0 ? own.lines : [{ message: cause }];
  }
  // A named cause leads; a copy of it in the output is listed once.
  return dedupe([{ message: truncate(cause) }, ...own.lines]);
};

const jobFailures = (job: ApiJob, log: string | undefined): FailureRecord[] => {
  const segments = log === undefined ? [] : splitSteps(log);
  const unused = [...segments];
  const failedSteps = (job.steps ?? []).filter(
    ({ conclusion }) => conclusion === "failure",
  );
  const steps =
    failedSteps.length > 0
      ? failedSteps
      : [{ name: "(job)", number: 0, conclusion: "failure" }];
  return steps.flatMap((step): FailureRecord[] => {
    const segment =
      step.name === "(job)"
        ? (segments.findLast(({ failed }) => failed) ?? segments.at(-1))
        : segmentForStep(step, unused);
    const position = segment === undefined ? -1 : unused.indexOf(segment);
    if (position !== -1) {
      unused.splice(position, 1);
    }
    const pooled =
      segment === undefined ? [] : pooledFailureRecords(segment.lines);
    if (pooled.length > 0) {
      return pooled.map(({ name, cause, groupLines }) => {
        const lines = pooledLines(cause, groupLines);
        return {
          job: job.name,
          step: name,
          kind: classify(name, lines),
          url: job.html_url ?? "",
          lines,
          tests: failedTests(groupLines),
        };
      });
    }
    const context =
      segment !== undefined &&
      (job.conclusion === "timed_out" || job.conclusion === "cancelled")
        ? batchContext(segment.lines)
        : {};
    const found =
      segment === undefined
        ? []
        : failureLines(segment.lines, MAX_LINES_PER_STEP, context);
    if (context.unfinishedApiBatches && job.conclusion === "timed_out") {
      found.unshift({
        message: "Job timed out before all API batch finishes were logged.",
        signal: "deadline",
      });
      found.splice(MAX_LINES_PER_STEP);
    }
    const link = job.html_url ? ` See ${job.html_url}` : "";
    const missing =
      log === undefined
        ? `Log of job "${job.name}" was unavailable to the digest.${link}`
        : `No log output found for this step.${link}`;
    const lines = found.length > 0 ? found : [{ message: missing }];
    return [
      {
        job: job.name,
        step: step.name,
        ...context,
        kind: classify(step.name, lines),
        url: job.html_url ?? "",
        lines,
        tests: segment === undefined ? [] : failedTests(segment.lines),
      },
    ];
  });
};

/**
 * One record per failed step. The result gate (the job named `gate`, or the
 * still-running job when the gate digests its own run) fails its outcome
 * step because other jobs failed, so its record is kept only when no other
 * job explains the failure.
 */
export const buildDigest = ({
  jobs,
  logFor,
  gate,
}: DigestOptions): FailureRecord[] => {
  const failed = jobs.filter(isFailedJob);
  const isGate = (job: ApiJob) => job.conclusion === null || job.name === gate;
  const explained = failed
    .filter((job) => !isGate(job))
    .flatMap((job) => jobFailures(job, logFor(job)));
  return explained.length > 0
    ? explained
    : failed.flatMap((job) => jobFailures(job, logFor(job)));
};

export type CancelledJob = BatchContext & {
  readonly job: string;
  readonly url: string;
  /**
   * A failure elsewhere does not establish why this job stopped.
   */
  readonly reason: "after-failure" | "no-failure";
};

/**
 * Cancelled jobs without a failed step of their own. Checks list them as
 * failing, yet no step of theirs failed: they are never a cause.
 */
export const cancelledJobs = (
  jobs: readonly ApiJob[],
  logFor?: DigestOptions["logFor"],
): CancelledJob[] => {
  const reason = jobs.some((job) => job.conclusion !== null && isFailedJob(job))
    ? "after-failure"
    : "no-failure";
  return jobs
    .filter((job) => job.conclusion === "cancelled" && !isFailedJob(job))
    .map((job) => {
      const log = isCancelledApiShard(job) ? logFor?.(job) : undefined;
      return {
        job: job.name,
        url: job.html_url ?? "",
        reason,
        ...(log === undefined ? {} : batchContext(log.split("\n"))),
      };
    });
};

// ---------------------------------------------------------------------------
// Output

const escapeData = (value: string): string =>
  value.replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll("\n", "%0A");

const escapeProperty = (value: string): string =>
  escapeData(value).replaceAll(":", "%3A").replaceAll(",", "%2C");

/** `::error` workflow commands, capped at GitHub's per-step limit. */
export const annotations = (
  records: readonly FailureRecord[],
  max = MAX_ANNOTATIONS,
): string[] => {
  const shown = records.length > max ? records.slice(0, max - 1) : records;
  const commands = shown.map((record) => {
    const anchor = record.lines.find(({ file }) => file !== undefined);
    const properties = [
      ...(anchor?.file === undefined
        ? []
        : [`file=${escapeProperty(anchor.file)}`]),
      ...(anchor?.line === undefined ? [] : [`line=${anchor.line}`]),
      `title=${escapeProperty(`${record.job} / ${record.step} [${record.kind}]`)}`,
    ];
    const text = record.lines
      .slice(0, MAX_ANNOTATION_LINES)
      .map(({ message }) => message)
      .join("\n");
    return `::error ${properties.join(",")}::${escapeData(text)}`;
  });
  if (records.length > max) {
    const rest = records.slice(max - 1);
    commands.push(
      `::error title=${escapeProperty(`${rest.length} more failed steps`)}::${escapeData(
        rest
          .map((record) => `${record.job} / ${record.step} [${record.kind}]`)
          .join("\n"),
      )}`,
    );
  }
  return commands;
};

const fence = (value: string): string => value.replaceAll("```", "'''");

const MARKDOWN_SPECIAL = /[\\`*_[\]<>|#]/gu;

/** Job and step names render literally, never as Markdown. */
export const escapeMarkdown = (value: string): string =>
  value.replaceAll(MARKDOWN_SPECIAL, "\\$&");

const CANCELLED_REASON: Readonly<Record<CancelledJob["reason"], string>> = {
  "after-failure": "Another job failed in this attempt",
  "no-failure": "No job failed in this attempt",
};

const batchSummary = ({ unfinishedApiBatches }: BatchContext) => {
  if (!unfinishedApiBatches?.length) {
    return "";
  }
  const lines = unfinishedApiBatches.map(({ label, lane, files }) =>
    fence(`Lane ${lane} · ${label} · ${files.join(", ")}`),
  );
  return `\nAPI batches without a finish marker when logging stopped. The log does not establish a cause.\n\n\`\`\`text\n${lines.join("\n")}\n\`\`\`\n`;
};

export const summaryMarkdown = (
  records: readonly FailureRecord[],
  cancelled: readonly CancelledJob[] = [],
): string => {
  const sections = records.map((record) => {
    const lines = record.lines.map(({ message }) => fence(message)).join("\n");
    const link = record.url === "" ? "" : ` ([log](${record.url}))`;
    const guidance = failureSignals(record)
      .map((signal) => `- ${SIGNALS[signal]}`)
      .join("\n");
    return `**${escapeMarkdown(record.job)} / ${escapeMarkdown(record.step)}** \`${record.kind}\`${link}${guidance ? `\n\n${guidance}` : ""}\n\n\`\`\`text\n${lines}\n\`\`\`\n${batchSummary(record)}`;
  });
  if (records.length === 0) {
    sections.push("No failed step in this run's jobs.\n");
  }
  const reason = cancelled.at(0)?.reason;
  if (reason !== undefined) {
    const names = cancelled.map(({ job }) => escapeMarkdown(job)).join(", ");
    sections.push(
      `**Cancelled, not failed** (${cancelled.length}): ${names}. ${CANCELLED_REASON[reason]}.\n`,
    );
    for (const job of cancelled) {
      if (job.unfinishedApiBatches) {
        sections.push(`**${escapeMarkdown(job.job)}**\n${batchSummary(job)}`);
      }
    }
  }
  return `### Failure digest\n\n${sections.join("\n")}`;
};

/**
 * The runner reads a workflow command from any output line that starts with
 * `::` after leading whitespace, so echoed log text is prefixed to stay inert.
 */
export const inert = (line: string): string => {
  const trimmed = line.trimStart();
  return trimmed.startsWith("::") || trimmed.startsWith("##[")
    ? `| ${line}`
    : line;
};

/** GitHub rejects a step summary over 1 MiB whole, so the tail's section
 *  stays well inside it; the job log keeps the full tail. */
export const TAIL_SUMMARY_MAX_BYTES = 256 * 1024;

/** A test run's tail as a job summary section, fenced longer than any
 *  backtick run inside it so no test output can close the fence, and cut at
 *  a line to at most `maxBytes` of UTF-8 with a note pointing to the log. */
export const tailSummaryMarkdown = (
  tail: string,
  maxBytes: number = TAIL_SUMMARY_MAX_BYTES,
): string => {
  const encoder = new TextEncoder();
  const bytes = (text: string): number => encoder.encode(text).length;
  const fenceFor = (body: string): string => {
    let longest = 0;
    for (const [run] of body.matchAll(/`+/gu)) {
      longest = Math.max(longest, run.length);
    }
    return "`".repeat(Math.max(3, 1 + longest));
  };
  const render = (body: string, marker: string, note: string): string =>
    `### Failing tests\n\n${marker}text\n${body}\n${marker}\n${note}`;
  const marker = fenceFor(tail);
  const whole = render(tail, marker, "");
  if (bytes(whole) <= maxBytes) {
    return whole;
  }
  const lines = tail.split("\n");
  const note = (kept: number): string =>
    `\nThe summary shows ${kept} of ${lines.length} lines; the job log has the full list.\n`;
  // A kept part's fence is never longer than the whole tail's.
  let used = bytes(render("", marker, note(lines.length)));
  const kept: string[] = [];
  for (const line of lines) {
    const cost = bytes(line) + 1;
    if (used + cost > maxBytes) {
      break;
    }
    kept.push(line);
    used += cost;
  }
  const body = kept.join("\n");
  return render(body, fenceFor(body), note(kept.length));
};

/**
 * The failures of a test run, printed last so the log ends with them: test
 * files that blocked their event loop and test tasks the run stopped mid-file
 * first, since either can starve the tests that then fail beside them.
 */
export const renderTail = (rawLines: readonly string[]): string => {
  const logged = logLines(rawLines);
  const blocked = eventLoopBlockLines(logged);
  const interrupted = interruptedTasks(logged);
  const stopped = [
    ...(blocked.length === 0
      ? []
      : [
          `---- test files that blocked their event loop (${blocked.length}) ----`,
          ...blocked.map(({ message }) => inert(message)),
        ]),
    ...(interrupted.length === 0
      ? []
      : [
          `---- test tasks still running when the run stopped (${interrupted.length}) ----`,
          ...interrupted.map((task) =>
            inert(truncate(interruptedTaskLine(task))),
          ),
        ]),
  ];
  const failures = testFailureTail(rawLines, logged);
  if (stopped.length === 0) {
    return failures;
  }
  return [...stopped, failures === "" ? "----" : failures].join("\n");
};

const testFailureTail = (
  rawLines: readonly string[],
  logged: readonly LogLine[],
): string => {
  const failures = testFailures(rawLines);
  if (failures.length === 0) {
    const lines = causeLines({
      rawLines,
      logged,
      limit: MAX_LINES_PER_STEP,
    }).filter(({ message }) => ANCHOR.test(message));
    if (lines.length === 0) {
      return "";
    }
    return [
      "---- failure digest ----",
      ...lines.map(({ message }) => inert(message)),
      "----",
    ].join("\n");
  }
  const grouped = new Map<string, Map<string, TestFailure[]>>();
  for (const failure of failures) {
    const scope = failure.scope === "" ? "(unscoped)" : failure.scope;
    const file = failure.source ?? failure.file ?? "(unknown file)";
    let files = grouped.get(scope);
    if (files === undefined) {
      files = new Map();
      grouped.set(scope, files);
    }
    const fileFailures = files.get(file);
    if (fileFailures === undefined) {
      files.set(file, [failure]);
    } else {
      fileFailures.push(failure);
    }
  }
  const names = [...grouped].flatMap(([scope, files]) => {
    const count = [...files.values()].reduce(
      (total, fileFailures) => total + fileFailures.length,
      0,
    );
    return [
      inert(
        truncate(`${scope} (${count} ${count === 1 ? "failure" : "failures"})`),
      ),
      ...[...files].flatMap(([file, fileFailures]) => [
        inert(`  ${truncate(file)}`),
        ...fileFailures.map(({ name }) =>
          inert(`    (fail) ${truncate(name)}`),
        ),
      ]),
    ];
  });
  const shown = failures.slice(0, MAX_TAIL_TESTS);
  const blocks = shown.flatMap((failure) => {
    const prefix = failure.scope === "" ? "" : `${failure.scope}: `;
    return [
      inert(`${prefix}(fail) ${failure.name}${where(failure)}`),
      ...failure.detail
        .slice(0, MAX_TAIL_DETAIL)
        .map((text) => inert(`    ${truncate(text, MAX_LINE_WIDTH * 2)}`)),
    ];
  });
  return [
    `---- failing test names (${failures.length}) ----`,
    ...names,
    `---- failure details (${shown.length} of ${failures.length}) ----`,
    ...blocks,
    "----",
  ].join("\n");
};

// ---------------------------------------------------------------------------
// Reading a run's digest

const isString = (value: unknown): value is string => typeof value === "string";

const isSignal = (value: unknown): value is Signal =>
  typeof value === "string" && Object.hasOwn(SIGNALS, value);

const parseLine = (value: unknown): FailureLine[] => {
  if (!isRecord(value) || !isString(value["message"])) {
    return [];
  }
  const file = value["file"];
  const line = value["line"];
  const signal = value["signal"];
  return [
    {
      message: value["message"],
      ...(isSignal(signal) && { signal }),
      ...(isString(file) ? { file } : {}),
      ...(typeof line === "number" ? { line } : {}),
    },
  ];
};

const isFailureKind = (value: unknown): value is FailureKind =>
  FAILURE_KINDS.some((kind) => kind === value);

const parseBatchContext = (value: unknown): BatchContext => {
  if (!Array.isArray(value)) {
    return {};
  }
  const unfinishedApiBatches = value
    .slice(0, MAX_LINES_PER_STEP)
    .flatMap((batch): UnfinishedApiBatch[] => {
      if (
        !isRecord(batch) ||
        !isString(batch["label"]) ||
        typeof batch["lane"] !== "number" ||
        !Array.isArray(batch["files"]) ||
        !batch["files"].every(isString)
      ) {
        return [];
      }
      return [
        { label: batch["label"], lane: batch["lane"], files: batch["files"] },
      ];
    });
  return unfinishedApiBatches.length > 0 ? { unfinishedApiBatches } : {};
};

/** The records and cancelled jobs of a `ci-failures.json` artifact. */
export const parseDigestFile = (
  value: unknown,
):
  | {
      readonly failures: FailureRecord[];
      readonly cancelled: CancelledJob[];
    }
  | undefined => {
  if (
    !isRecord(value) ||
    value["version"] !== DIGEST_VERSION ||
    !Array.isArray(value["failures"])
  ) {
    return undefined;
  }
  const failures = value["failures"].flatMap((record): FailureRecord[] => {
    if (
      !isRecord(record) ||
      !isString(record["job"]) ||
      !isString(record["step"]) ||
      !Array.isArray(record["lines"])
    ) {
      return [];
    }
    const kind = record["kind"];
    return [
      {
        job: record["job"],
        step: record["step"],
        kind: isFailureKind(kind) ? kind : "other",
        url: isString(record["url"]) ? record["url"] : "",
        ...parseBatchContext(record["unfinishedApiBatches"]),
        lines: record["lines"].flatMap(parseLine),
        tests: [],
      },
    ];
  });
  const cancelledValue = value["cancelled"];
  const cancelled = (
    Array.isArray(cancelledValue) ? cancelledValue : []
  ).flatMap((job): CancelledJob[] =>
    isRecord(job) &&
    isString(job["job"]) &&
    (job["reason"] === "after-failure" || job["reason"] === "no-failure")
      ? [
          {
            job: job["job"],
            url: isString(job["url"]) ? job["url"] : "",
            ...parseBatchContext(job["unfinishedApiBatches"]),
            reason: job["reason"],
          },
        ]
      : [],
  );
  return { failures, cancelled };
};

/** A run id from an id or an Actions run, job or attempt URL. */
export const runIdOf = (value: string): string | undefined => {
  if (/^\d+$/u.test(value)) {
    return value;
  }
  return /\/actions\/runs\/(\d+)(?:[/?#]|$)/u.exec(value)?.[1];
};

// The digest reads at most this many job logs, as the gate does.
const MAX_FETCHED_LOGS = 20;
const MAX_CANCELLED_API_LOGS = 3;

const isCancelledApiShard = (job: ApiJob) =>
  job.conclusion === "cancelled" &&
  !isFailedJob(job) &&
  /^ci-tests \(api-\d+\)$/u.test(job.name);

// Keep the failure budget first. Cancelled API shards get spare slots only.
const logJobs = (jobs: readonly ApiJob[]) =>
  [
    ...jobs.filter(isFailedJob),
    ...jobs.filter(isCancelledApiShard).slice(0, MAX_CANCELLED_API_LOGS),
  ].slice(0, MAX_FETCHED_LOGS);

type Gh = (args: readonly string[]) => string | undefined;

const ghCommand: Gh = (args) => {
  const result = Bun.spawnSync(
    ["bash", path.join(import.meta.dir, "gh-retry.sh"), ...args],
    { stdout: "pipe", stderr: "pipe" },
  );
  if (result.exitCode === 0) {
    return result.stdout.toString();
  }
  if (args.includes("--allow-escape-sequences")) {
    // The retry owner emits safe status metadata; raw HTTP traces stay private.
    process.stderr.write(result.stderr);
  }
  return undefined;
};

/**
 * The digest of one run as Markdown: the gate's `ci-failures` artifact when
 * the run has one, else built here from the jobs API and the failed jobs'
 * logs (a run still in progress, or one whose gate did not fail).
 */
export const showRun = (
  runId: string,
  repo: string,
  workDirectory: string,
  gh: Gh = ghCommand,
):
  | { readonly markdown: string; readonly source: "artifact" | "logs" }
  | { readonly error: string } => {
  const downloaded = gh([
    "run",
    "download",
    runId,
    "--repo",
    repo,
    "--name",
    DIGEST_ARTIFACT,
    "--dir",
    workDirectory,
  ]);
  const artifact = path.join(workDirectory, `${DIGEST_ARTIFACT}.json`);
  if (downloaded !== undefined && existsSync(artifact)) {
    const raw: unknown = JSON.parse(readFileSync(artifact, "utf-8"));
    const digest = parseDigestFile(raw);
    const notices = isRecord(raw) ? raw["notices"] : undefined;
    if (digest !== undefined) {
      return {
        markdown:
          (Array.isArray(notices)
            ? recurrenceMarkdown(notices.filter(isString))
            : "") + summaryMarkdown(digest.failures, digest.cancelled),
        source: "artifact",
      };
    }
  }
  const jobsJson = gh([
    "api",
    "--paginate",
    "--slurp",
    `repos/${repo}/actions/runs/${runId}/jobs?per_page=100`,
  ]);
  if (jobsJson === undefined) {
    return {
      error: `Could not list the jobs of run ${runId} in ${repo}; check \`gh auth status\`, the run id and --repo.`,
    };
  }
  const jobs = parseJobs(JSON.parse(jobsJson));
  const fetched = new Set(logJobs(jobs).map(({ id }) => id));
  const logFor = ({ id }: ApiJob) =>
    fetched.has(id)
      ? gh([
          "api",
          "--allow-escape-sequences",
          `repos/${repo}/actions/jobs/${id}/logs`,
        ])
      : undefined;
  const records = buildDigest({ jobs, logFor, gate: RESULT_GATE });
  return {
    markdown: summaryMarkdown(records, cancelledJobs(jobs, logFor)),
    source: "logs",
  };
};

// ---------------------------------------------------------------------------
// CLI

const flagValue = (
  args: readonly string[],
  flag: string,
): string | undefined => {
  const index = args.indexOf(flag);
  return index === -1 ? undefined : args[index + 1];
};

const USAGE =
  "Usage: bun scripts/ci-failure-digest.ts digest --jobs <jobs.json> --logs <dir> --json <out.json> [--summary <file>] [--gate <job>]\n" +
  "       bun scripts/ci-failure-digest.ts log-ids --jobs <jobs.json>\n" +
  "       bun scripts/ci-failure-digest.ts tail <test-output.log> [--summary <file>]\n" +
  "       bun scripts/ci-failure-digest.ts show <run id or URL> [--repo <owner/repo>]";

const recurrenceMarkdown = (notices: readonly string[]) =>
  notices.map((notice) => `**${escapeMarkdown(notice)}**\n\n`).join("");

const strings = (value: unknown): value is string[] =>
  Array.isArray(value) && value.length > 0 && value.every(isString);

const observation = (value: unknown) => {
  if (!isRecord(value) || value["version"] !== DIGEST_VERSION) {
    return undefined;
  }
  const change = value["change"];
  const run = value["run_id"];
  const failures = value["failures"];
  if (
    !isRecord(change) ||
    !isString(run) ||
    !/^\d+$/u.test(run) ||
    !Array.isArray(failures)
  ) {
    return undefined;
  }
  const { prs, files, commits } = change;
  if (
    !Array.isArray(prs) ||
    prs.length === 0 ||
    !prs.every((pr): pr is number => Number.isSafeInteger(pr) && pr > 0) ||
    !strings(files) ||
    !strings(commits)
  ) {
    return undefined;
  }
  const tests = new Map<string, string>();
  for (const failure of failures) {
    if (!isRecord(failure) || !Array.isArray(failure["tests"])) {
      continue;
    }
    for (const test of failure["tests"]) {
      if (!isRecord(test)) {
        continue;
      }
      const { scope, file, name } = test;
      if (
        !isString(scope) ||
        !isString(file) ||
        !isString(name) ||
        !file ||
        !name
      ) {
        continue;
      }
      const paths = testFileCandidates({ scope, file, name });
      if (
        !paths.length ||
        paths.some((candidate) =>
          files.some(
            (changed) =>
              changed === candidate || changed.endsWith(`/${candidate}`),
          ),
        )
      ) {
        continue;
      }
      tests.set(
        JSON.stringify([scope, paths, name]),
        `${scope} ${file} — ${name}`.trim(),
      );
    }
  }
  return { prs, files, commits, run, tests };
};

// Oldest first. A shared commit catches stacks even after a later revert.
// Disjoint files also exclude rebased stacks and separately copied changes.
export const recurringTests = (current: unknown, prior: readonly unknown[]) => {
  const latest = observation(current);
  const notices: string[] = [];
  if (!latest) {
    return notices;
  }
  for (const raw of prior) {
    const earlier = observation(raw);
    if (
      !earlier ||
      earlier.prs.some((pr) => latest.prs.includes(pr)) ||
      earlier.run === latest.run ||
      earlier.commits.some((sha) => latest.commits.includes(sha)) ||
      earlier.files.some((file) => latest.files.includes(file))
    ) {
      continue;
    }
    for (const [id, label] of latest.tests) {
      if (!earlier.tests.has(id)) {
        continue;
      }
      latest.tests.delete(id);
      notices.push(
        `${label.replaceAll(/[\r\n]/gu, " ")} failed on #${earlier.prs.join(", #")} and #${latest.prs.join(", #")} in the last 6 hours. Probably unrelated to this change. First observed run: ${earlier.run}.`,
      );
    }
  }
  return notices;
};

const reportRecurrence = (file: string, prior: string[]) => {
  const read = (name: string): unknown =>
    JSON.parse(readFileSync(name, "utf-8"));
  const current = read(file);
  const notices = recurringTests(current, prior.map(read));
  if (isRecord(current) && notices.length > 0) {
    const summary = process.env["GITHUB_STEP_SUMMARY"];
    if (summary !== undefined) {
      appendFileSync(summary, recurrenceMarkdown(notices));
    }
    for (const notice of notices) {
      process.stdout.write(`::warning::${escapeData(notice)}\n`);
    }
    const temporary = `${file}.tmp`;
    writeFileSync(temporary, JSON.stringify({ ...current, notices }));
    renameSync(temporary, file);
  }
};

const printRun = (run: string, rest: readonly string[]): number => {
  const repo =
    flagValue(rest, "--repo") ??
    process.env["GH_REPO"] ??
    ghCommand([
      "repo",
      "view",
      "--json",
      "nameWithOwner",
      "--jq",
      ".nameWithOwner",
    ])?.trim();
  if (repo === undefined || repo === "") {
    process.stderr.write("No repository: pass --repo <owner/repo>.\n");
    return 2;
  }
  const directory = mkdtempSync(path.join(tmpdir(), "ci-digest-"));
  try {
    const shown = showRun(run, repo, directory);
    if ("error" in shown) {
      process.stderr.write(`${shown.error}\n`);
      return 1;
    }
    if (shown.source === "logs") {
      process.stderr.write(
        `Run ${run} has no ${DIGEST_ARTIFACT} artifact; digested from its job logs.\n`,
      );
    }
    process.stdout.write(shown.markdown);
    return 0;
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
};

const main = (args: readonly string[]): number => {
  const [command, ...rest] = args;
  if (command === "recurrence" && rest[0] !== undefined) {
    reportRecurrence(rest[0], rest.slice(1));
    return 0;
  }
  if (
    command === "tail" &&
    (rest.length === 1 || (rest.length === 3 && rest[1] === "--summary")) &&
    rest[0] !== undefined
  ) {
    if (!existsSync(rest[0])) {
      return 0;
    }
    const tail = renderTail(readFileSync(rest[0], "utf-8").split("\n"));
    if (tail !== "") {
      process.stdout.write(`\n${tail}\n`);
      const summary = flagValue(rest, "--summary");
      if (summary !== undefined) {
        appendFileSync(summary, tailSummaryMarkdown(tail));
      }
    }
    return 0;
  }
  const run = command === "show" ? runIdOf(rest[0] ?? "") : undefined;
  if (run !== undefined) {
    return printRun(run, rest);
  }
  const jobsFile = flagValue(rest, "--jobs");
  if (command === "log-ids" && jobsFile !== undefined) {
    // The running gate has no downloadable log until it finishes.
    const jobs = parseJobs(JSON.parse(readFileSync(jobsFile, "utf-8")));
    for (const job of logJobs(
      jobs.filter((candidate) => candidate.conclusion !== null),
    )) {
      process.stdout.write(
        `${job.id} ${isFailedJob(job) ? "failure" : "optional"}\n`,
      );
    }
    return 0;
  }
  const logsDirectory = flagValue(rest, "--logs");
  const jsonFile = flagValue(rest, "--json");
  if (
    command !== "digest" ||
    jobsFile === undefined ||
    logsDirectory === undefined ||
    jsonFile === undefined
  ) {
    process.stderr.write(`${USAGE}\n`);
    return 2;
  }
  const jobs = parseJobs(JSON.parse(readFileSync(jobsFile, "utf-8")));
  const logFor = ({ id }: ApiJob) => {
    const file = path.join(logsDirectory, `${id}.log`);
    return existsSync(file) ? readFileSync(file, "utf-8") : undefined;
  };
  const records = buildDigest({
    jobs,
    logFor,
    gate: flagValue(rest, "--gate") ?? RESULT_GATE,
  });
  const cancelled = cancelledJobs(jobs, logFor);
  writeFileSync(
    jsonFile,
    `${JSON.stringify(digestFile(records, process.env, cancelled), null, 2)}\n`,
  );
  const summary = flagValue(rest, "--summary");
  if (summary !== undefined) {
    appendFileSync(summary, summaryMarkdown(records, cancelled));
  }
  for (const annotation of annotations(records)) {
    process.stdout.write(`${annotation}\n`);
  }
  return 0;
};

if (import.meta.main) {
  process.exit(main(process.argv.slice(2)));
}
