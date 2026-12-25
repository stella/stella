// Says for each line of a module whether a test would notice it being wrong.
import { panic } from "better-result";

/**
 * What one fault showed. Two kinds were not planted: no test runs a `not-run`
 * one, and a sample left a `not-tried` one out.
 */
export type FaultOutcome =
  | "noticed"
  | "missed"
  | "not-run"
  | "not-tried"
  | "not-loaded"
  | "timeout"
  | "broken";

export type MappedFault = {
  readonly start: number;
  readonly end: number;
  readonly line: number;
  readonly original: string;
  readonly replacement: string;
  readonly outcome: FaultOutcome;
};

export type ModuleMap = {
  /** Of the source the numbers belong to. */
  readonly sha256: string;
  /** How often each line with code ran; empty when no test loads the module. */
  readonly hits: Readonly<Record<string, number>>;
  readonly faults: readonly MappedFault[];
};

/**
 * - `never-run`: no test runs the line.
 * - `unchecked`: a fault on the line went unnoticed.
 * - `unknown`: a fault on the line gave no answer: it timed out, or was not
 *   tried.
 * - `checked`: every fault on the line was noticed.
 * - `plain`: the line runs and has nothing to plant a fault in.
 */
export type LineStatus =
  "never-run" | "unchecked" | "unknown" | "checked" | "plain";

/** Line hits of an LCOV report by file, each named as `nameOf` gives it. */
export const parseLcov = (text: string, nameOf: (file: string) => string) => {
  const files = new Map<string, Map<number, number>>();
  let lines: Map<number, number> | undefined;
  for (const row of text.split("\n")) {
    if (row.startsWith("SF:")) {
      const file = nameOf(row.slice(3).trim());
      lines = files.get(file) ?? new Map();
      files.set(file, lines);
    } else if (row.startsWith("DA:")) {
      const [line, hits] = row.slice(3).split(",").map(Number);
      if (!lines || line === undefined || hits === undefined) {
        return panic(`LCOV: cannot read ${row}`);
      }
      lines.set(line, (lines.get(line) ?? 0) + hits);
    }
  }
  return files;
};

/** The better answer first: one run that notices a fault settles it. */
const RANK: readonly FaultOutcome[] = [
  "noticed",
  "timeout",
  "broken",
  "missed",
  "not-tried",
  "not-loaded",
  "not-run",
];

/** Joins runs of different tests over the same module. */
export const mergeModuleMaps = (
  left: ModuleMap,
  right: ModuleMap,
): ModuleMap => {
  if (left.sha256 !== right.sha256) {
    return panic("the module changed between the runs; measure it again");
  }
  const hits = new Map(Object.entries(left.hits));
  for (const [line, count] of Object.entries(right.hits)) {
    hits.set(line, (hits.get(line) ?? 0) + count);
  }
  const faults = new Map<string, MappedFault>();
  for (const fault of [...left.faults, ...right.faults]) {
    const key = `${String(fault.start)}:${String(fault.end)}:${fault.replacement}`;
    const known = faults.get(key);
    if (!known || RANK.indexOf(fault.outcome) < RANK.indexOf(known.outcome)) {
      faults.set(key, fault);
    }
  }
  return {
    sha256: left.sha256,
    hits: Object.fromEntries(hits),
    faults: [...faults.values()],
  };
};

const statusOf = (
  outcomes: readonly FaultOutcome[],
  hits: number | undefined,
): LineStatus => {
  if (hits === 0) {
    return "never-run";
  }
  if (outcomes.includes("missed")) {
    return "unchecked";
  }
  if (outcomes.length === 0) {
    return "plain";
  }
  if (outcomes.every((outcome) => outcome === "noticed")) {
    return "checked";
  }
  return outcomes.every(
    (outcome) => outcome === "not-run" || outcome === "not-loaded",
  )
    ? "never-run"
    : "unknown";
};

export const lineStatuses = ({ faults, hits }: ModuleMap) => {
  const outcomes = new Map<number, FaultOutcome[]>();
  for (const line of Object.keys(hits)) {
    outcomes.set(Number(line), []);
  }
  for (const { line, outcome } of faults) {
    outcomes.set(line, [...(outcomes.get(line) ?? []), outcome]);
  }
  return new Map(
    [...outcomes]
      .toSorted(([left], [right]) => left - right)
      .map(([line, found]) => [line, statusOf(found, hits[line])]),
  );
};
