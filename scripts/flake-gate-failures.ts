import {
  BUN_FAILED_SUMMARY,
  BUN_RESULT,
  BUN_TIMEOUT,
  firstFrame,
  isBunRunStart,
  MAX_SCAN_WIDTH,
  shortPath,
} from "./ci-failure-digest";

/** What the report says of a failed test whose output held no error. */
export const NO_ERROR_BLOCK = "no error block printed";

const BLOCK_LINES = 60;
const BLOCK_CHARACTERS = 1200;
export const RECORDED_TESTS = 50;

const HEADLINE = /^(?:error|\w*Error(?: \[\w+\])?):/u;

const isFrame = (line: string): boolean => /^\s+at /u.test(line);

type ErrorBlocks = {
  /** The block being read. */
  open?: string[];
  first?: string[];
  last?: string[];
  /** The first block of a failed `expect`. */
  assertion?: string[];
};

/** A block's message and values, then the first line of ours it came from. */
const blockText = (lines: readonly string[]): string => {
  const message = lines
    .filter((line) => line.trim() !== "" && !isFrame(line))
    .join("\n")
    .slice(0, BLOCK_CHARACTERS);
  const frame = firstFrame(lines);
  return frame === undefined
    ? message
    : `${message}\nat ${shortPath(frame.path)}:${frame.line}`;
};

/**
 * A test may log errors of its own before it fails. A failed `expect` names
 * itself; any other failure is the last error before the result, but an
 * `afterEach` can print a later one, so the first is kept with it.
 */
const blocksText = ({ assertion, first, last }: ErrorBlocks): string => {
  if (assertion !== undefined) {
    return blockText(assertion);
  }
  if (first === undefined || last === undefined) {
    return "";
  }
  return first === last
    ? blockText(first)
    : `${blockText(first)}\n${blockText(last)}`;
};

type FailureRecorder = {
  /** Each failed test's error, by the test's name. */
  readonly failures: ReadonlyMap<string, string>;
  /** Whether more tests failed than are recorded. */
  hasMoreFailures: () => boolean;
  acceptText: (text: string) => void;
};

/**
 * Keeps the error of every failed test while a Bun run's output passes by, so
 * that nothing a later test prints can push it out. Each block and the number
 * of tests are bounded; a name whose output held no error maps to "".
 */
export const createFailureRecorder = (): FailureRecorder => {
  const failures = new Map<string, string>();
  let partial = "";
  let blocks: ErrorBlocks = {};
  let failedJustNow: string | undefined;
  // Bun's closing list repeats results without their errors.
  let summarizing = false;
  let moreFailed = false;

  const acceptResult = (outcome: string | undefined, name: string) => {
    const recorded = failures.get(name);
    if (outcome === "fail" && recorded === undefined) {
      // A name the closing list alone holds counts as well: a test may have
      // printed that list's first line.
      if (failures.size < RECORDED_TESTS) {
        failures.set(name, blocksText(blocks));
        failedJustNow = name;
      } else {
        moreFailed = true;
      }
    } else if (outcome === "fail" && recorded === "" && !summarizing) {
      failures.set(name, blocksText(blocks));
      failedJustNow = name;
    }
    blocks = {};
  };

  const acceptLine = (raw: string) => {
    const line = Bun.stripANSI(raw.slice(0, MAX_SCAN_WIDTH)).trimEnd();
    const failed = failedJustNow;
    failedJustNow = undefined;
    // Bun prints a test's timeout right after its result.
    if (failed !== undefined && BUN_TIMEOUT.test(line.trim())) {
      const recorded = failures.get(failed);
      failures.set(
        failed,
        recorded ? `${line.trim()}\n${recorded}` : line.trim(),
      );
      return;
    }
    const result = BUN_RESULT.exec(line);
    if (result) {
      acceptResult(result[1], result[2] ?? "");
      return;
    }
    if (BUN_FAILED_SUMMARY.test(line) || isBunRunStart(line)) {
      summarizing = BUN_FAILED_SUMMARY.test(line);
      blocks = {};
      return;
    }
    if (HEADLINE.test(line)) {
      const open = [line];
      blocks.open = open;
      blocks.first ??= open;
      blocks.last = open;
      if (line.includes("expect(")) {
        blocks.assertion ??= open;
      }
      return;
    }
    const { open } = blocks;
    if (open === undefined) {
      return;
    }
    // The stack ends an error; what follows is other output.
    if (isFrame(open.at(-1) ?? "") && !isFrame(line)) {
      delete blocks.open;
      return;
    }
    // A long message leaves room for its stack.
    if (open.length < (isFrame(line) ? 2 : 1) * BLOCK_LINES) {
      open.push(line);
    }
  };

  return {
    failures,
    hasMoreFailures: () => moreFailed,
    acceptText: (text: string) => {
      const lines = `${partial}${text}`.split("\n");
      partial = (lines.pop() ?? "").slice(0, MAX_SCAN_WIDTH);
      for (const line of lines) {
        acceptLine(line);
      }
    },
  };
};
