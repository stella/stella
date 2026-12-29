/**
 * The command line every case-law repair takes.
 *
 * A repair reports by default and writes only under `--apply`, and it is
 * bounded by `--limit`. That contract is the same for every one of them, so it
 * is read once here rather than re-implemented per script: two scripts that
 * disagree about whether `--dry-run --apply` is an error, or about what a
 * non-numeric `--limit` does, would be two different tools wearing the same
 * flags.
 *
 * Every option is single-use, including across inline and separate spellings.
 */

import { panic, Result } from "better-result";
import { parseArgs } from "node:util";

import { printError } from "@stll/errors";

const DECIMAL_INTEGER = /^\d+$/u;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

const rejectRepeatedFlags = (args: readonly string[]) => {
  const seen = new Set<string>();
  for (const arg of args) {
    const flag = /^--[^=]+/u.exec(arg)?.[0];
    if (!flag) {
      continue;
    }
    if (seen.has(flag)) {
      panic(`Pass ${flag} only once`);
    }
    seen.add(flag);
  }
};

/** Whether `--<name>` was passed. */
export const hasFlag = (name: string): boolean => {
  rejectRepeatedFlags(process.argv);
  return process.argv.includes(`--${name}`);
};

type FlagIntegerOptions = {
  /** Value when the flag is absent. */
  fallback: number;
  /** Flag name without the leading dashes. */
  name: string;
  /** Printed when the value is not a positive integer. */
  usage: string;
};

/**
 * The value an operator wrote for `--<name>`, in either spelling: the
 * separate argument the usage texts document, and the `--<name>=<value>` form
 * a shell user reaches for anyway. Both are read, because the alternative is
 * the dangerous one — an unrecognised `--limit=10` leaves the flag absent, and
 * a repair that was asked to change ten rows would change its default of
 * thousands.
 */
export const readRepairArguments = (args: readonly string[]) => {
  rejectRepeatedFlags(args);
  const value = (name: string): string | undefined => {
    const inline = args.find((argument) => argument.startsWith(`--${name}=`));
    if (inline !== undefined) {
      return inline.slice(`--${name}=`.length);
    }
    const index = args.indexOf(`--${name}`);
    return index === -1 ? undefined : args.at(index + 1);
  };
  const integer = (name: string, fallback: number) => {
    const raw = value(name);
    if (raw === undefined && !args.includes(`--${name}`)) {
      return fallback;
    }
    const result =
      raw !== undefined && DECIMAL_INTEGER.test(raw) ? Number(raw) : Number.NaN;
    if (!Number.isSafeInteger(result) || result <= 0) {
      panic(`--${name} requires a positive integer`);
    }
    return result;
  };
  const uuid = (name: string) => {
    const raw = value(name);
    if (raw === undefined && !args.includes(`--${name}`)) {
      return undefined;
    }
    if (raw === undefined || !UUID.test(raw)) {
      return panic(`--${name} requires a UUID`);
    }
    return raw;
  };
  const requiredValue = (name: string) => {
    const raw = value(name);
    if (
      (raw === undefined && args.includes(`--${name}`)) ||
      raw === "" ||
      raw?.startsWith("--")
    ) {
      panic(`--${name} requires a value`);
    }
    return raw;
  };
  return { value: requiredValue, integer, uuid, rawValue: value };
};

const flagValue = (name: string): string | undefined =>
  readRepairArguments(process.argv).rawValue(name);

/** A positive integer flag, or its fallback. */
export const flagInteger = ({
  fallback,
  name,
  usage,
}: FlagIntegerOptions): number => {
  const raw = flagValue(name);
  if (raw === undefined && !hasFlag(name)) {
    return fallback;
  }
  const parsed =
    raw !== undefined && DECIMAL_INTEGER.test(raw)
      ? Number.parseInt(raw, 10)
      : Number.NaN;
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    console.error(
      `--${name} must be a positive integer, got: ${raw ?? "(none)"}`,
    );
    console.error(usage);
    process.exit(1);
  }
  return parsed;
};

type RequiredFlagOptions = {
  /** Flag name without the leading dashes. */
  name: string;
  /** Printed when the flag or its value is missing. */
  usage: string;
};

/** The value of a required `--<name>`; a missing one stops the run. */
export const requiredFlagValue = ({
  name,
  usage,
}: RequiredFlagOptions): string => {
  const raw = flagValue(name);
  if (raw === undefined || raw.length === 0 || raw.startsWith("--")) {
    console.error(`--${name} needs a value.`);
    console.error(usage);
    process.exit(1);
  }
  return raw;
};

/**
 * The value of an optional `--<name>`, in either spelling, or `fallback` only
 * when the flag is absent altogether. A stated flag with no value stops the
 * run instead of quietly taking the fallback.
 */
export const optionalFlagValue = ({
  fallback,
  name,
  usage,
}: RequiredFlagOptions & { fallback: string }): string =>
  hasFlag(name) ||
  process.argv.some((argument) => argument.startsWith(`--${name}=`))
    ? requiredFlagValue({ name, usage })
    : fallback;

/** Flags every repair takes, so a caller lists only its own. */
const SHARED_FLAGS = ["apply", "dry-run"] as const;

/**
 * Refuse a flag this repair does not have.
 *
 * Silence is the dangerous reading: an operator repeating a command a script
 * used to document — a flag that scoped a run to one source, or resumed it
 * from a cursor — would otherwise be told nothing and get a run over a wider
 * population than they asked for. What a repair does not understand it must
 * not accept, so an unrecognised `--flag` stops the run before it takes a lane
 * or writes anything.
 *
 * Values are not flags: only arguments opening with `--` are inspected, in
 * both the separate and the `--flag=value` spelling.
 */
export const rejectUnknownFlags = ({
  known,
  usage,
  positionals,
}: {
  known: readonly string[];
  usage: string;
  /** Opt in when all flags listed in `known` take a value. */
  positionals?: "reject";
}): void => {
  rejectRepeatedFlags(process.argv);
  if (positionals === "reject") {
    const parsed = Result.try(() =>
      parseArgs({
        args: process.argv.slice(2),
        options: {
          ...Object.fromEntries(
            known.map((name) => [name, { type: "string" as const }]),
          ),
          apply: { type: "boolean" },
          "dry-run": { type: "boolean" },
        },
        allowPositionals: false,
        strict: true,
      }),
    );
    if (parsed.isErr()) {
      printError(parsed.error.cause);
      console.error(usage);
      process.exit(1);
    }
    return;
  }
  const recognised = new Set<string>([...SHARED_FLAGS, ...known]);
  const unknown = process.argv
    .filter((argument) => argument.startsWith("--"))
    .map((argument) => argument.slice(2).split("=")[0] ?? "")
    .filter((name) => !recognised.has(name));
  if (unknown.length === 0) {
    return;
  }
  console.error(
    `This repair has no ${unknown.map((name) => `--${name}`).join(", ")}.`,
  );
  console.error(usage);
  process.exit(1);
};

/**
 * A UUID named by `--<name>`, or undefined when the flag is absent. Anything
 * else passed there exits with the usage: a mistyped id must not widen a
 * run to everything.
 */
export const flagUuid = ({
  name,
  usage,
}: {
  name: string;
  usage: string;
}): string | undefined => {
  const raw = flagValue(name);
  if (raw === undefined && !hasFlag(name)) {
    return undefined;
  }
  if (raw === undefined || !UUID.test(raw)) {
    console.error(`--${name} takes a UUID.`);
    console.error(usage);
    process.exit(1);
  }
  return raw;
};

/**
 * A flag that is a statement rather than a setting: present or absent, never
 * assigned.
 *
 * `--apply=true` is refused rather than read, and the reason is the direction
 * a misreading fails in. The name alone is recognised, so the value would be
 * dropped and the run would report instead of write — the opposite of what an
 * operator who spelled out `true` asked for, and silently. What the reader
 * cannot represent it does not accept.
 */
export const readStatedFlag = (name: string, usage: string): boolean => {
  if (process.argv.some((argument) => argument.startsWith(`--${name}=`))) {
    console.error(
      `--${name} takes no value; pass it on its own or leave it out.`,
    );
    console.error(usage);
    process.exit(1);
  }
  return hasFlag(name);
};

/**
 * Whether this run writes. `--dry-run` is the default and is accepted so it
 * cannot be mistaken for a flag the script ignores; stating both is an error
 * rather than a silent preference for one of them.
 */
export const readApplyFlag = (usage: string): boolean => {
  // Both read before either is judged: short-circuiting past `--dry-run`
  // would let an assigned value through on the flag nobody passes with
  // `--apply`, which is the one an operator states on its own.
  const apply = readStatedFlag("apply", usage);
  const dryRun = readStatedFlag("dry-run", usage);
  if (apply && dryRun) {
    console.error("--apply and --dry-run contradict each other; pass one.");
    console.error(usage);
    process.exit(1);
  }
  return apply;
};
