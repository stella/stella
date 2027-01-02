/**
 * Scans a Git patch for secrets with the pinned scanner.
 *
 * The caller makes the patch, so the scanner never runs Git. It gets the patch
 * on stdin with an explicit config and explicit flags: credential validation
 * and analysis, which call the providers, stay off whatever the environment
 * says. The report is read from a pipe and holds unredacted matches (redaction
 * also rewrites paths that contain a matched word), so only the path, line and
 * rule of a finding ever leave this module.
 *
 * As a script it reads the patch on stdin and exits 0 when it is clean, 1 when
 * it has findings or when the scan cannot be trusted.
 */
import { Result, TaggedError } from "better-result";
import { fileURLToPath } from "node:url";
import * as v from "valibot";

import { resolveBetterleaks } from "./betterleaks";
import { BETTERLEAKS_SKIPPED_PATHS } from "./betterleaks-pins";

const CONFIG = fileURLToPath(new URL("../.betterleaks.toml", import.meta.url));
/** Exit status asked of the scanner for findings; anything else but 0 is an error. */
const FINDINGS_EXIT = 42;
const REPORT_MAX_BYTES = 268_435_456;

/** Patch options every caller uses, whatever the user's Git config says. */
export const PATCH_OPTIONS = [
  "-U0",
  "--inter-hunk-context=0",
  "--no-ext-diff",
  "--no-textconv",
  "--no-color",
  "--src-prefix=a/",
  "--dst-prefix=b/",
] as const;

/** The environment for those patches: GIT_DIFF_OPTS would override `-U0`. */
export const patchEnv = () =>
  Object.fromEntries(
    Object.entries(process.env).filter(([key]) => key !== "GIT_DIFF_OPTS"),
  );

/**
 * The scanner's built-in configuration skips this lockfile, where a registry or
 * Git URL can carry a credential, so its headers name another path in the scan.
 */
const PATH_HEADER =
  /^(?:diff --git|---|\+\+\+|rename (?:from|to)|copy (?:from|to)) /u;
const READ_LOCKFILE = /bun\.lock(?="?(?:\t?$| "?b\/))/gu;
const READ_SUFFIX = ".scanned";

class SecretScanError extends TaggedError("SecretScanError")<{
  message: string;
  cause?: unknown;
}> {}

const LineSchema = v.pipe(v.number(), v.integer(), v.minValue(1));
const ReportSchema = v.object({
  findings: v.nullable(
    v.array(
      v.pipe(
        v.object({
          rule_id: v.string(),
          location: v.object({
            path: v.pipe(v.string(), v.minLength(1)),
            start_line: LineSchema,
            end_line: LineSchema,
          }),
        }),
        v.check(
          ({ location }) => location.end_line >= location.start_line,
          "a finding ends before it starts",
        ),
      ),
    ),
  ),
  scan: v.object({ state: v.string(), bytes_scanned: v.number() }),
});

export type Finding = {
  file: string;
  rule: string;
  startLine: number;
  endLine: number;
};

/** The new path a `+++` header names: unquoted, without the tab Git adds after a space. */
const newPath = (header: string): string =>
  header
    .replace(/^\+\+\+ /u, "")
    .replace(/\t$/u, "")
    .replaceAll(/^"|"$/gu, "")
    .replace(/^b\//u, "");

type ReadablePatch = {
  /** The patch to scan. */
  text: Uint8Array;
  /** Bytes it adds in files the scanner reads, line ends included. */
  addedBytes: number;
};

export const readablePatch = (patch: Uint8Array): ReadablePatch => {
  const text: string[] = [];
  let total = 0;
  let removed = 0;
  let added = 0;
  let skipped = false;
  let afterAdded = false;
  // One character per byte, so lengths are byte counts.
  for (const line of Buffer.from(patch).toString("latin1").split("\n")) {
    const read =
      added === 0 && removed === 0 && PATH_HEADER.test(line)
        ? line.replace(READ_LOCKFILE, (name) => name + READ_SUFFIX)
        : line;
    text.push(read);
    if (line.startsWith("\\ ")) {
      // "No newline at end of file": the line before it has no line end.
      total -= afterAdded ? 1 : 0;
      continue;
    }
    const inAdded = added > 0 && line.startsWith("+");
    afterAdded = inAdded && !skipped;
    if (inAdded) {
      added -= 1;
      total += skipped ? 0 : line.length;
      continue;
    }
    if (removed > 0 && line.startsWith("-")) {
      removed -= 1;
      continue;
    }
    if (added > 0 && removed > 0 && line.startsWith(" ")) {
      added -= 1;
      removed -= 1;
      continue;
    }
    if (line.startsWith("+++ ")) {
      const file = newPath(read);
      skipped = BETTERLEAKS_SKIPPED_PATHS.some((skip) => skip.test(file));
    }
    const hunk = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/u.exec(line);
    removed = hunk === null ? 0 : Number(hunk[1] ?? 1);
    added = hunk === null ? 0 : Number(hunk[2] ?? 1);
  }
  return {
    text: Buffer.from(text.join("\n"), "latin1"),
    addedBytes: total,
  };
};

type ScanPatchOptions = { patch: Uint8Array; scanner: string };

export const scanPatch = ({
  patch,
  scanner,
}: ScanPatchOptions): Result<Finding[], SecretScanError> => {
  const { text, addedBytes: expected } = readablePatch(patch);
  const result = Bun.spawnSync(
    [
      scanner,
      "stdin",
      "--git-diff",
      `--config=${CONFIG}`,
      "--validate=false",
      "--analyze=false",
      "--silent",
      "--no-color",
      "--output=-",
      `--exit-code=${FINDINGS_EXIT}`,
    ],
    {
      env: Object.fromEntries(
        Object.entries(process.env).filter(
          ([key]) => !key.startsWith("BETTERLEAKS_"),
        ),
      ),
      stdin: text,
      stdout: "pipe",
      stderr: "pipe",
      maxBuffer: REPORT_MAX_BYTES,
    },
  );
  if (result.exitCode !== 0 && result.exitCode !== FINDINGS_EXIT) {
    return Result.err(
      new SecretScanError({
        message: `the scanner exited with status ${String(result.exitCode)}: ${result.stderr.toString().trim()}`,
      }),
    );
  }
  const json = Result.try({
    try: (): unknown => JSON.parse(result.stdout.toString()),
    catch: (cause) =>
      new SecretScanError({
        message: "cannot read the scanner's report",
        cause,
      }),
  });
  if (json.isErr()) {
    return Result.err(json.error);
  }
  const report = v.safeParse(ReportSchema, json.value);
  if (!report.success) {
    return Result.err(
      new SecretScanError({ message: "the scanner's report is malformed" }),
    );
  }
  const { scan } = report.output;
  if (scan.state !== "complete" || scan.bytes_scanned < expected) {
    return Result.err(
      new SecretScanError({
        message: `the scanner read ${String(scan.bytes_scanned)} of ${String(expected)} added bytes (${scan.state})`,
      }),
    );
  }
  const findings = (report.output.findings ?? []).map(
    ({ rule_id: rule, location }) => ({
      file: location.path.endsWith(`bun.lock${READ_SUFFIX}`)
        ? location.path.slice(0, -READ_SUFFIX.length)
        : location.path,
      rule,
      startLine: location.start_line,
      endLine: location.end_line,
    }),
  );
  if ((result.exitCode === FINDINGS_EXIT) !== findings.length > 0) {
    return Result.err(
      new SecretScanError({
        message: "the scanner's exit status disagrees with its report",
      }),
    );
  }
  return Result.ok(findings);
};

export const describeFinding = ({ file, rule, startLine }: Finding): string =>
  `  ${file}:${String(startLine)} ${rule}`;

const main = async (): Promise<number> => {
  const patch = await Bun.stdin.bytes();
  const scanner = await resolveBetterleaks();
  if (scanner.isErr()) {
    console.error(`error: ${scanner.error.message}; secret scanning refused.`);
    return 1;
  }
  const findings = scanPatch({ patch, scanner: scanner.value });
  if (findings.isErr()) {
    console.error(`error: ${findings.error.message}; secret scanning refused.`);
    return 1;
  }
  if (findings.value.length === 0) {
    return 0;
  }
  console.error(`secrets: ${String(findings.value.length)} finding(s):`);
  for (const finding of findings.value) {
    console.error(describeFinding(finding));
  }
  return 1;
};

if (import.meta.main) {
  process.exit(await main());
}
