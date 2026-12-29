import { panic, Result } from "better-result";
import * as fc from "fast-check";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { isPathInside, repoRelativePath } from "@stll/portable-path";
import {
  NUM_RUNS_FACTOR_ENV,
  PROPERTY_TEST_SEED_ENV,
  readNumRunsFactor,
  readReplayPath,
  replayForSeed,
  seedForRun,
} from "@stll/test-policy";

import { failureFingerprint } from "./failure-fingerprint";
import { PROPERTY_SEEDS_FILE, readPinnedSeeds } from "./pinned-seeds";
import type { PinnedSeed } from "./pinned-seeds";
import { PROPERTY_SCRIPT, propertyRunnerOf } from "./property-runner";
import type { PropertyRunner } from "./property-runner";
import { PropertyTestConfigError } from "./property-test-config-error";

const REPO_ROOT = path.resolve(import.meta.dir, "../../..");

// A generator with a stated maximum draws up to it. By default fast-check
// stops near ten items whatever `maxLength` says, so a limit a test names is
// never reached. Generators read this when they are built, so it is set as
// this module loads, before a test file's own code runs.
fc.configureGlobal({
  ...fc.readConfigureGlobal(),
  defaultSizeToMaxWhenMaxSpecified: true,
});

export { PropertyTestConfigError } from "./property-test-config-error";

export { failureFingerprint } from "./failure-fingerprint";
export type { PropertyFailureRecord } from "./failure-fingerprint";

/**
 * Shared fast-check configuration for the repo's property tests.
 *
 * Three CI concerns are centralized here so individual tests do not have to
 * repeat them (issue #83):
 *
 *  1. Longer nightly runtime. A dedicated nightly job runs the property
 *     tests in isolation with `PROPERTY_TEST_NUM_RUNS_FACTOR` set, scaling
 *     every test's `numRuns` by that factor. PR CI leaves it unset (factor 1),
 *     so day-to-day runs keep their fast, per-test budgets.
 *
 *  2. Reproducible failures. Under CI, fast-check runs in verbose mode so the
 *     run log carries the full list of shrunk failing values (not only the
 *     final counterexample). The seed + counterexample fast-check already
 *     prints on failure are enough to replay a failure locally with
 *     `assertProperty("normalization is idempotent", prop, { seed, path })`.
 *
 *  3. Deterministic PR inputs. Unless the caller supplies a seed, the tier
 *     policy supplies the fixed seed for PRs and explores during nightly runs.
 */

export const PROPERTY_TEST_TIMEOUT_BASE_MS_ENV =
  "PROPERTY_TEST_TIMEOUT_BASE_MS";

/** fast-check's own default when a property does not specify `numRuns`. */
const FAST_CHECK_DEFAULT_NUM_RUNS = 100;
const DEFAULT_PROPERTY_TEST_TIMEOUT_MS = 5000;

/**
 * A budget on a whole property run, its shrinking included, for properties
 * whose runs are slow (a real database per run). Reaching it fails the
 * property, reporting the smallest counterexample found so far, so a slow
 * shrink still ends with a replayable failure instead of a test timeout.
 * Scale the budget with `propertyTestTimeout` so the nightly sweep's larger
 * run count fits it.
 */
export const failAfterTimeLimit = <Ts>(timeLimit: number): fc.Plugin<Ts> =>
  fc.interruptAfterTimeLimit(timeLimit, { failOnInterrupt: true });

// Treat the common CI values as enabled, but honor an explicit opt-out
// (`CI=false`/`0`) so verbose reporting can be silenced locally.
const isCi = (): boolean => {
  const raw = process.env["CI"];
  return raw !== undefined && raw !== "" && raw !== "false" && raw !== "0";
};

/** The values a property draws, one per arbitrary: a tuple, never a plain array. */
export type Drawn = [unknown, ...unknown[]];

type PropertyParameters<Ts> = Omit<fc.Parameters<Ts>, "seed"> & {
  seed?: number | undefined;
};

/**
 * Build low-level `runDetails` parameters: pass the per-test
 * tuning you want in PR CI (typically just `numRuns`) and this scales it for
 * the nightly sweep and enables verbose reporting under CI. An omitted seed
 * defaults to propertySeed(): fixed in PR CI, exploratory in the nightly sweep.
 * An explicit seed is preserved. `assertProperty` applies this internally;
 * callers of that runner pass raw parameters instead.
 *
 * ```ts
 * await runDetails(fc.property(arb, predicate), propertyConfig({ numRuns: 200 }));
 * ```
 */
export const propertyConfig = <Ts extends Drawn>(
  options: PropertyParameters<Ts> = {},
): fc.Parameters<Ts> => {
  const { seed: requestedSeed, ...params } = options;
  const seed = "seed" in options ? requestedSeed : propertySeed();
  const factor = readNumRunsFactor(process.env[NUM_RUNS_FACTOR_ENV]);
  const baseNumRuns = params.numRuns ?? FAST_CHECK_DEFAULT_NUM_RUNS;
  const replay = replayForSeed(process.env, seed);
  if (replay.type === "invalid") {
    throw new PropertyTestConfigError(replay.message);
  }
  const replayPath = replay.path ?? params.path;
  const rawLimit = process.env["PROPERTY_TEST_TIME_LIMIT_MS"];
  const timeLimit = rawLimit === undefined ? undefined : Number(rawLimit);
  if (
    timeLimit !== undefined &&
    (!Number.isSafeInteger(timeLimit) || timeLimit <= 0)
  ) {
    throw new PropertyTestConfigError(
      "PROPERTY_TEST_TIME_LIMIT_MS must be a positive integer",
    );
  }
  return {
    verbose: isCi(),
    ...params,
    // `propertySeed()` yields undefined under the nightly sweep; fast-check
    // treats an explicit undefined seed as an unset one, but the exact
    // optional-property check does not, so the key is omitted instead.
    ...(seed === undefined ? {} : { seed }),
    ...(replayPath === undefined ? {} : { path: replayPath }),
    ...(factor > 1 && timeLimit !== undefined
      ? {
          plugins: [
            ...(params.plugins ?? []),
            fc.interruptAfterTimeLimit(timeLimit),
          ],
        }
      : {}),
    numRuns: Math.ceil(baseNumRuns * factor),
  };
};

export { PROPERTY_TEST_SEED_ENV };

/**
 * The seed a property should run with: fixed in PR CI, absent (so
 * fast-check draws a fresh one) during the nightly sweep.
 *
 * ```ts
 * assertProperty("normalization is idempotent", prop, { numRuns: 300 });
 * ```
 *
 * The two runs answer different questions. PR CI is a regression gate: it
 * must fail the same way for everyone, and a counterexample nobody can
 * reproduce from the log is a flake, not a finding. The nightly sweep is
 * the search: it already runs each property ten times longer, and reusing
 * one seed every night would re-walk the same inputs forever, so it draws
 * a new one and explores.
 *
 * Nightly is detected from `PROPERTY_TEST_NUM_RUNS_FACTOR`, the variable
 * the nightly sweep already exports to widen the run budget — one signal
 * for "this is the sweep", rather than a second flag that could be set
 * inconsistently with the first.
 *
 * Set `PROPERTY_TEST_SEED` to pin a specific seed in any environment.
 * That is how a nightly failure is replayed: the run log prints the seed
 * fast-check drew, and exporting it here reproduces the run without
 * editing the test.
 */
export const propertySeed = (): number | undefined => {
  const run = seedForRun(process.env);
  if (run.type === "invalid") {
    throw new PropertyTestConfigError(run.message);
  }
  return run.seed;
};

type PropertySample<T> = {
  value: T;
  /** Replay coordinates and the drawn value, for an `expect` message. */
  label: string;
};

/** fast-check seeds are 32-bit integers. */
const MAX_GENERATED_SEED = 0x80_00_00_00;

type DrawPropertySamplesOptions = {
  numRuns: number;
  seed?: number | undefined;
};

/**
 * Draw the inputs `fc.assert` would run under `propertyConfig`, for tests
 * that evaluate samples as one batch instead of one predicate call each.
 * The seed is always explicit (a random one when the tier policy leaves it
 * unset), so every label replays its batch:
 * `PROPERTY_TEST_SEED=<seed>` redraws the same samples in the same order.
 */
export const drawPropertySamples = async <T>(
  arbitrary: fc.Arbitrary<T>,
  { numRuns, seed: requestedSeed }: DrawPropertySamplesOptions,
): Promise<PropertySample<T>[]> => {
  const seed =
    requestedSeed ??
    propertySeed() ??
    Math.floor(Math.random() * MAX_GENERATED_SEED);
  // Only the count: PROPERTY_TEST_PATH walks one counterexample's shrink tree,
  // and a time limit cuts a batch short; both would renumber it.
  const { numRuns: count = numRuns } = propertyConfig({ numRuns, seed });
  const factor = readNumRunsFactor(process.env[NUM_RUNS_FACTOR_ENV]);
  const factorEnv = factor === 1 ? "" : ` ${NUM_RUNS_FACTOR_ENV}=${factor}`;
  const values = await fc.sample(arbitrary, { seed, numRuns: count });
  return values.map((value, index) => ({
    value,
    label: `${PROPERTY_TEST_SEED_ENV}=${seed}${factorEnv} sample ${index}: ${fc.stringify(value)}`,
  }));
};

/**
 * Scale a per-test Bun timeout (ms) by the same nightly factor that scales
 * `numRuns`, so an expensive property whose run count grows ×N also gets ×N
 * wall-clock before it is killed. In PR CI (factor 1) the timeout is unchanged.
 *
 * ```ts
 * test("round-trip", () => { ... }, propertyTestTimeout(15_000));
 * ```
 */
export const propertyTestTimeout = (baseMs: number): number =>
  Math.ceil(baseMs * readNumRunsFactor(process.env[NUM_RUNS_FACTOR_ENV]));

/** Resolve the owning test runner's baseline before applying nightly scaling. */
export const propertyTestDefaultTimeout = (): number => {
  const rawBaseMs = process.env[PROPERTY_TEST_TIMEOUT_BASE_MS_ENV];
  const baseMs =
    rawBaseMs === undefined
      ? DEFAULT_PROPERTY_TEST_TIMEOUT_MS
      : Number(rawBaseMs);
  if (!Number.isSafeInteger(baseMs) || baseMs <= 0) {
    throw new PropertyTestConfigError(
      `${PROPERTY_TEST_TIMEOUT_BASE_MS_ENV} must be a positive integer`,
    );
  }
  return propertyTestTimeout(baseMs);
};

const SELF = import.meta.filename;
// One stack frame, "at fn (/abs/x.test.ts:1:2)" or "at /abs/x.test.ts:1:2".
// Anchored at both ends so matching stays linear in the line length.
const FRAME =
  /^\s*at (?:[^()]* \()?((?:file:\/\/)?(?:\/|[A-Za-z]:[\\/])[^()]*):\d+:\d+\)?\s*$/u;

const callerFile = (): string => {
  const stack = new PropertyTestConfigError("property call site").stack ?? "";
  for (const line of stack.split("\n").slice(1)) {
    const raw = FRAME.exec(line)?.[1];
    if (raw === undefined) {
      continue;
    }
    const absolute = raw.startsWith("file://") ? fileURLToPath(raw) : raw;
    if (absolute === SELF || !/\.test\.tsx?$/u.test(absolute)) {
      continue;
    }
    if (!isPathInside(REPO_ROOT, absolute)) {
      break;
    }
    return repoRelativePath(REPO_ROOT, absolute);
  }
  throw new PropertyTestConfigError(
    "assertProperty must be called from a repository test file",
  );
};

const shellQuote = (value: string): string =>
  `'${value.replaceAll("'", "'\\''")}'`;
const regexEscape = (value: string): string =>
  value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
/**
 * The `-t` pattern of a property's test. A `test.each` title holds the
 * table's placeholders (`%s`, `%d`, ..., `$key`) where each case's title
 * holds its values, so each placeholder matches anything; `%%` is a `%`.
 */
const testTitlePattern = (id: string): string =>
  regexEscape(id).replace(
    /%([sdifjop#%])|\\\$[\w#.]+/gu,
    (_placeholder: string, format?: string) => (format === "%" ? "%" : ".*"),
  );

/** The command, run at the repository root, that starts a file's runner. */
const runnerCommand = (runner: PropertyRunner): string => {
  switch (runner.type) {
    case "root":
      return "bun test --preload @stll/property-testing/preload";
    case "property-script":
      return `bun run --cwd ${shellQuote(runner.workspace)} ${PROPERTY_SCRIPT}`;
    case "test-script":
      return `bun run --cwd ${shellQuote(runner.workspace)} test --preload @stll/property-testing/preload`;
    default:
      runner satisfies never;
      return panic("Unhandled property runner");
  }
};

export class PropertyAssertionError extends Error {
  readonly _tag = "PropertyAssertionError";

  constructor(message: string, options: ErrorOptions) {
    super(message, options);
    this.name = "PropertyAssertionError";
  }
}

/** Run `property` and return how it went, failed or not. */
export const runDetails = async <Ts extends Drawn>(
  property: fc.Property<Ts>,
  params: fc.Parameters<NoInfer<Ts>> = {},
): Promise<fc.RunDetails<Ts>> => {
  let details: fc.RunDetails<Ts> | undefined;
  const collect: fc.Plugin<Ts> = () => ({
    onAllRunsComplete: (result) => {
      details = result;
    },
  });
  await fc.assert(property, {
    ...params,
    noDefaultPlugins: true,
    plugins: [...(params.plugins ?? []), collect],
  });
  return details ?? panic("fast-check completed a run without its details");
};

/** The failure text fast-check's own reporter gives for `details`. */
const failureReport = async <Ts extends Drawn>(
  details: fc.RunDetails<Ts>,
): Promise<string> => {
  const reported = await Result.tryPromise(
    async () =>
      await fc.assert(
        fc.property(fc.constant(null), () => true),
        {
          numRuns: 1,
          noDefaultPlugins: true,
          noGlobalPlugins: true,
          plugins: [
            (index, store) => ({
              onAllRunsComplete: async () => {
                await fc
                  .defaultReporter()<Ts>(index, store)
                  .onAllRunsComplete?.(details);
              },
            }),
          ],
        },
      ),
  );
  return reported.isErr() && reported.error.cause instanceof Error
    ? reported.error.cause.message
    : "Property failed";
};

/**
 * fast-check follows a shrunk path (`3:0:1`) to its value and then runs every
 * remaining shrink beside it, without a limit. This ends the replay after
 * `limit` tested values, the count a seed alone gets; the recorded value comes
 * first. A value its precondition skips (`fc.pre`) is not tested, and a
 * failure lifts the limit so that shrinking runs what it needs.
 */
const endReplayAfter =
  <Ts>(limit: number): fc.Plugin<Ts> =>
  () => {
    let tested = 0;
    let failed = false;
    return {
      decorateRun: (run) => async (value, context) => {
        if (!failed && tested >= limit) {
          return new fc.PreconditionFailure(true);
        }
        const outcome = await run(value, context);
        if (!fc.PreconditionFailure.isFailure(outcome)) {
          tested += 1;
          failed ||= outcome !== null;
        }
        return outcome;
      },
    };
  };

/** Below Bun's default test timeout, which would end a test without its report. */
const SHRINK_TIME_LIMIT_MS = 2000;

/**
 * Shrinking a long value can outlast any test, so it ends `limitMs` after the
 * first failure and reports the smallest value found by then. The reported
 * path replays that value and shrinks on from it.
 */
const endShrinkingAfter =
  <Ts>(limitMs: number, now: () => number): fc.Plugin<Ts> =>
  () => {
    let failedAt: number | undefined;
    return {
      decorateRun: (run) => async (value, context) => {
        if (failedAt !== undefined && now() - failedAt >= limitMs) {
          return new fc.PreconditionFailure(true);
        }
        const outcome = await run(value, context);
        if (outcome !== null && !fc.PreconditionFailure.isFailure(outcome)) {
          failedAt ??= now();
        }
        return outcome;
      },
    };
  };

const LISTED_FAILURES_MAX_CHARS = 10_000;

/** The smallest of the failing values, as many as a run log can show. */
const listedFailures = <Ts>(failures: readonly Ts[]): Ts[] => {
  let chars = 0;
  const cut = failures.findLastIndex((value) => {
    chars += fc.stringify(value).length;
    return chars > LISTED_FAILURES_MAX_CHARS;
  });
  return failures.slice(cut + 1);
};

type FailedInput =
  /** One of the test's own examples, counted from one. */
  | { type: "example"; position: number }
  /** A drawn value, or no value at all when the run was cut short. */
  | { type: "drawn"; path: string };

/**
 * fast-check numbers a property's examples before the values it draws. A
 * reported path counts the drawn values only, and a replay runs without the
 * examples, so a path stays true when the test's examples change.
 */
const failedInputOf = <Ts>({
  counterexamplePath,
  runConfiguration: { examples = [] },
}: fc.RunDetails<Ts>): FailedInput => {
  if (counterexamplePath === null || counterexamplePath === "") {
    return { type: "drawn", path: "" };
  }
  const [index = panic("A replay path is never empty"), ...shrinks] =
    readReplayPath(counterexamplePath);
  return index < examples.length
    ? { type: "example", position: index + 1 }
    : { type: "drawn", path: [index - examples.length, ...shrinks].join(":") };
};

type PropertyRunOptions<Ts extends Drawn> = {
  file: string;
  id: string;
  property: fc.Property<Ts>;
  params: PropertyParameters<Ts>;
  pinned: readonly PinnedSeed[];
  now?: () => number;
};

/** Internal seam: identity and pins are supplied by the public boundary. */
export const runProperty = async <Ts extends Drawn>({
  file,
  id,
  property,
  params,
  pinned,
  now = () => performance.now(),
}: PropertyRunOptions<Ts>): Promise<void> => {
  const report = async (details: fc.RunDetails<Ts>): Promise<void> => {
    // A time limit that ends a run before its first case has checked nothing.
    const untested = details.interrupted && details.numRuns === 0;
    if (!details.failed && !untested) {
      return;
    }
    const factor = readNumRunsFactor(
      process.env["PROPERTY_TEST_NUM_RUNS_FACTOR"],
    );
    const factorEnv =
      factor === 1 ? "" : ` PROPERTY_TEST_NUM_RUNS_FACTOR=${factor}`;
    const runner = propertyRunnerOf(file);
    const input = failedInputOf(details);
    // Every run without a path starts with the examples.
    const replayPath = input.type === "drawn" ? input.path : "";
    const replay = `PROPERTY_TEST_SEED=${details.seed} PROPERTY_TEST_PATH=${shellQuote(replayPath)}${factorEnv} ${runnerCommand(runner)} ${shellQuote(runner.testFile)} -t ${shellQuote(testTitlePattern(id))}`;
    const failure = untested
      ? new PropertyTestConfigError(
          "The property's time limit ended it before its first case",
        )
      : details.errorInstance;
    const error =
      failure instanceof Error ? failure.message : fc.stringify(failure);
    const ci = process.env["CI"];
    if (ci !== undefined && ci !== "" && ci !== "false" && ci !== "0") {
      console.error(
        `STELLA_PROPERTY_FAILURE ${JSON.stringify({
          file,
          id,
          seed: details.seed,
          path: replayPath === "" ? null : replayPath,
          factor,
          fingerprint: failureFingerprint({ id, error }),
          replay,
          ...(process.env["PROPERTY_TEST_REDACT"] === undefined
            ? { counterexample: fc.stringify(details.counterexample) }
            : {}),
        })}`,
      );
    }
    const hint = {
      [`${file}::${id}`]: [
        {
          seed: details.seed,
          ...(replayPath === "" ? {} : { path: replayPath }),
          note: "Regression coverage",
          date: "YYYY-MM-DD",
        },
      ],
    };
    const message = untested
      ? error
      : await failureReport(
          details.counterexamplePath === null
            ? details
            : {
                ...details,
                counterexamplePath: replayPath,
                failures: listedFailures(details.failures),
              },
        );
    const lasting =
      input.type === "example"
        ? `Example ${input.position} of the test's own fails: every run starts with it, so there is nothing to pin`
        : `Pin: ${JSON.stringify(hint)} in ${PROPERTY_SEEDS_FILE}`;
    const cutShort =
      details.interrupted && details.counterexample !== null
        ? " (shrinking ran out of time, so this value may not be the smallest)"
        : "";
    throw new PropertyAssertionError(
      `${message}\n\n${lasting}\nReplay${cutShort}: ${replay}`,
      { cause: failure },
    );
  };
  // fast-check runs completion hooks inside the check and rethrows the first
  // error, so the report replaces fast-check's own failure.
  const reportPlugin: fc.Plugin<Ts> = () => ({ onAllRunsComplete: report });
  const plugins = [
    // Outermost, so that it also sees the failures of the caller's hooks.
    endShrinkingAfter<Ts>(propertyTestTimeout(SHRINK_TIME_LIMIT_MS), now),
    ...(params.plugins ?? []),
    reportPlugin,
  ];
  const config = propertyConfig<Ts>({
    ...params,
    noDefaultPlugins: true,
    plugins,
  });
  const followsPath = config.path !== undefined && config.path !== "";
  const generated = followsPath ? { ...config, examples: [] } : config;
  const replayRuns = generated.numRuns ?? FAST_CHECK_DEFAULT_NUM_RUNS;
  // Pinned runs preserve their recorded path and cannot be truncated by a nightly time box.
  const replays = pinned.map(({ seed, path: replayPath }) => {
    const { path: _path, plugins: _plugins, ...base } = generated;
    return {
      ...base,
      plugins: [endReplayAfter<Ts>(replayRuns), ...plugins],
      seed,
      ...(replayPath === undefined ? {} : { path: replayPath }),
      examples: [],
    };
  });
  // A failing pin would hide the value a replay command asks for.
  const runs = followsPath ? [generated, ...replays] : [...replays, generated];
  for (const run of runs) {
    await fc.assert(property, run);
  }
};

export const assertProperty = async <Ts extends Drawn>(
  id: string,
  property: fc.Property<Ts>,
  params: PropertyParameters<Ts> = {},
): Promise<void> => {
  if (id.trim() === "") {
    throw new PropertyTestConfigError(
      "assertProperty requires a non-empty explicit id",
    );
  }
  // Read before the first await, while the test is still on the stack.
  const file = callerFile();
  await runProperty({
    file,
    id,
    property,
    params,
    pinned:
      readPinnedSeeds().unwrap("Pinned property seed registry must be valid")[
        `${file}::${id}`
      ] ?? [],
  });
};
