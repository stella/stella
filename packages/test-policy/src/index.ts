import * as v from "valibot";

const seedSchema = v.pipe(v.string(), v.toNumber(), v.safeInteger());
const factorSchema = v.pipe(
  v.string(),
  v.toNumber(),
  v.finite(),
  v.minValue(1),
);

/** Shared by the property runner and the model runner. */
export const DEFAULT_TEST_SEED = 20_260_901;
export const PROPERTY_TEST_SEED_ENV = "PROPERTY_TEST_SEED";
export const NUM_RUNS_FACTOR_ENV = "PROPERTY_TEST_NUM_RUNS_FACTOR";
export const PROPERTY_TEST_MARKERS = ["fc.assert", "assertProperty"] as const;
export const REPLAY_PATH_PATTERN = /^\d+(:\d+)*$/u;

const replayPathSchema = v.pipe(
  v.string(),
  v.regex(REPLAY_PATH_PATTERN),
  v.transform((path) => path.split(":")),
  v.array(seedSchema),
);

/** The value a path starts from, then its steps through that value's shrinks. */
export const readReplayPath = (path: string) => v.parse(replayPathSchema, path);

export const readNumRunsFactor = (raw: string | undefined): number => {
  if (raw === undefined) {
    return 1;
  }
  const parsed = v.safeParse(factorSchema, raw);
  // A factor below 1 (or non-numeric) would silently weaken nightly coverage;
  // fall back to the neutral factor instead.
  return parsed.success ? parsed.output : 1;
};

type Environment = Readonly<Record<string, string | undefined>>;

/** Explicit seeds, including zero, take precedence over exploration. */
export const seedForRun = (env: Environment) => {
  const pinned = env[PROPERTY_TEST_SEED_ENV];
  if (pinned !== undefined && pinned !== "") {
    const parsed = v.safeParse(seedSchema, pinned);
    if (!parsed.success) {
      return {
        type: "invalid",
        message: `${PROPERTY_TEST_SEED_ENV} must be an integer seed, got ${pinned}`,
      } as const;
    }
    return { type: "pinned", seed: parsed.output } as const;
  }
  const exploring = readNumRunsFactor(env[NUM_RUNS_FACTOR_ENV]) > 1;
  return {
    type: "default",
    seed: exploring ? undefined : DEFAULT_TEST_SEED,
  } as const;
};

/** A path belongs to the seed that produced it, including during pinned replays. */
export const replayForSeed = (env: Environment, seed: number | undefined) => {
  const path = env["PROPERTY_TEST_PATH"];
  const run = seedForRun(env);
  if (!path || run.type !== "pinned" || seed !== run.seed) {
    return { type: "none", path: undefined } as const;
  }
  if (!REPLAY_PATH_PATTERN.test(path)) {
    return {
      type: "invalid",
      message:
        "PROPERTY_TEST_PATH must be colon-separated non-negative integers",
    } as const;
  }
  return { type: "replay", path } as const;
};

export const tearTestArgs = (targets: readonly string[]) => [
  "--bun",
  "tear",
  "test",
  ...targets,
  "--seed",
  String(DEFAULT_TEST_SEED),
  "--runs",
  "100",
];

/**
 * Tear waits this long for each answer of a test's host process. The first
 * answer includes loading the modules under test, several hosts at a time, so
 * its default of 10 s measures the machine. A host that hangs still fails.
 */
export const TEAR_TEST_ENV = { TEAR_CALL_TIMEOUT_MS: "120000" } as const;
