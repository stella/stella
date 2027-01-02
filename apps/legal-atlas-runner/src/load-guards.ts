import { Result } from "better-result";

import {
  parseDecimalToken,
  parseIntegerToken,
} from "@stll/agent-input/numeric-token";
import {
  ADAPTER_KEYS,
  type AdapterKey,
} from "@stll/case-law-ingestion-core/ingestion-constants";

/** Non-zero exit code when a guarded load did not run (busy lease, publisher hold, governor yield, or drain). */
export const CASE_LAW_LOAD_NOT_RUN_EXIT_CODE = 75;

/** Non-zero exit code when a guarded load refuses the database login posture. */
export const CASE_LAW_LOAD_LOGIN_REFUSED_EXIT_CODE = 77;
export const CASE_LAW_LOAD_MISSING_SOURCE_EXIT_CODE = 78;

const KNOWN_ADAPTER_KEYS = new Set<string>(Object.values(ADAPTER_KEYS));
const CASE_LAW_LOAD_RUN_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/u;
const EXPECTED_LOGIN_PATTERN = /^[^\s]{1,128}$/u;

/**
 * Sources that must not run by hand without the four load-mode settings:
 * the eleven Austrian RIS sources, Findok and the Italian Constitutional Court.
 */
export const MANUAL_LOAD_SETTINGS_REQUIRED_SOURCES: ReadonlySet<AdapterKey> =
  new Set<AdapterKey>([
    ADAPTER_KEYS.AT_ASYLGH,
    ADAPTER_KEYS.AT_BKS,
    ADAPTER_KEYS.AT_BVWG,
    ADAPTER_KEYS.AT_COURTS,
    ADAPTER_KEYS.AT_FINDOK,
    ADAPTER_KEYS.AT_LVWG,
    ADAPTER_KEYS.AT_UBAS,
    ADAPTER_KEYS.AT_UMSE,
    ADAPTER_KEYS.AT_UVS,
    ADAPTER_KEYS.AT_VERG,
    ADAPTER_KEYS.AT_VFGH,
    ADAPTER_KEYS.AT_VWGH,
    ADAPTER_KEYS.IT_CONSTITUTIONAL,
  ]);

export const missingCaseLawSourceRefusal = (adapterKey: AdapterKey): string =>
  `Refused to start load for ${adapterKey}: source row is missing from case_law_sources`;

export const manualLoadSettingsRequiredRefusal = (
  adapterKey: AdapterKey,
): string =>
  `Refused to run ${adapterKey} by hand without load settings; set CASE_LAW_ONLY_SOURCES, CASE_LAW_INGEST_RUN_ID (--run-id), CASE_LAW_MIN_FREE_STORAGE_GIB (--min-free-storage-gib), CASE_LAW_LOAD_LOGIN, and --max-decisions`;

const isKnownAdapterKey = (value: string): value is AdapterKey =>
  KNOWN_ADAPTER_KEYS.has(value);

/**
 * Parse `CASE_LAW_ONLY_SOURCES` into a non-empty set of unique known adapter keys.
 * Fails closed on empty strings, blank tokens, duplicates, or unknown keys.
 */
export const parseOnlySources = (
  raw: string,
): Result<ReadonlySet<AdapterKey>, string> => {
  if (raw.trim() === "") {
    return Result.err("CASE_LAW_ONLY_SOURCES must not be empty");
  }
  const seen = new Set<AdapterKey>();
  for (const part of raw.split(",")) {
    const key = part.trim();
    if (key === "") {
      return Result.err(
        "CASE_LAW_ONLY_SOURCES contains an empty entry; remove stray commas",
      );
    }
    if (!isKnownAdapterKey(key)) {
      return Result.err(
        `CASE_LAW_ONLY_SOURCES contains unknown source: ${key}`,
      );
    }
    if (seen.has(key)) {
      return Result.err(
        `CASE_LAW_ONLY_SOURCES contains duplicate source: ${key}`,
      );
    }
    seen.add(key);
  }
  return Result.ok(seen);
};

const parseCaseLawLoadRunId = (raw: string): Result<string, string> => {
  if (raw.trim() === "") {
    return Result.err("Load run id must not be empty");
  }
  if (!CASE_LAW_LOAD_RUN_ID_PATTERN.test(raw)) {
    return Result.err(
      "Load run id must be 1 to 64 lowercase ASCII letters, digits, '.', '_' or '-', starting with a letter or digit",
    );
  }
  return Result.ok(raw);
};

const parsePositiveStorageFloorGib = (raw: string): Result<number, string> => {
  if (raw.trim() === "") {
    return Result.err("Free storage floor (GiB) must not be empty");
  }
  const parsed = parseDecimalToken(raw.trim(), { sign: "unsigned" });
  if (parsed.isErr() || !Number.isFinite(parsed.value) || parsed.value <= 0) {
    return Result.err(
      `Invalid free storage floor (GiB): ${raw} (must be a positive number)`,
    );
  }
  return Result.ok(parsed.value);
};

const parseExpectedLogin = (raw: string): Result<string, string> => {
  const trimmed = raw.trim();
  if (trimmed === "") {
    return Result.err("CASE_LAW_LOAD_LOGIN must not be empty");
  }
  if (trimmed.includes("\u0000") || !EXPECTED_LOGIN_PATTERN.test(trimmed)) {
    return Result.err(
      "CASE_LAW_LOAD_LOGIN must be a valid non-empty database login name",
    );
  }
  return Result.ok(trimmed);
};

export const parseMaxDecisions = (raw: string): Result<number, string> =>
  parseIntegerToken(raw, { sign: "unsigned", min: 1 }).mapError(() =>
    raw.trim() === ""
      ? "--max-decisions must not be empty"
      : `Invalid --max-decisions: ${raw} (must be a whole number of 1 or more)`,
  );

export type CaseLawLoadGuardEnv = {
  onlySourcesRaw?: string | undefined;
  ingestRunIdRaw?: string | undefined;
  minFreeStorageGibRaw?: string | undefined;
  expectedLoginRaw?: string | undefined;
};

export type CaseLawLoadModeConfig = {
  readonly allowedSources: ReadonlySet<AdapterKey>;
  readonly runId: string;
  readonly minFreeStorageGib: number;
  readonly expectedLogin: string;
  readonly maxDecisions: number;
};

export type CaseLawLoadModeResolution =
  | { type: "daily" }
  | { type: "load"; config: CaseLawLoadModeConfig }
  | { type: "refused"; reason: string };

const INGEST_OPTIONS_WITH_VALUE = new Set(["--max-pages"]);

type InspectedIngestFlags = {
  sourceKey: string | undefined;
  hasRunIdFlag: boolean;
  cliRunId: string | undefined;
  missingRunIdValue: boolean;
  hasMinFreeStorageFlag: boolean;
  cliMinFreeStorageGib: string | undefined;
  missingMinFreeStorageValue: boolean;
  maxDecisionsTokens: readonly string[];
};

const inspectIngestArgs = (argv: readonly string[]): InspectedIngestFlags => {
  let sourceKey: string | undefined;
  let hasRunIdFlag = false;
  let cliRunId: string | undefined;
  let missingRunIdValue = false;
  let hasMinFreeStorageFlag = false;
  let cliMinFreeStorageGib: string | undefined;
  let missingMinFreeStorageValue = false;
  const maxDecisionsTokens: string[] = [];

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === undefined) {
      continue;
    }
    if (arg === "--run-id") {
      hasRunIdFlag = true;
      const next = argv[i + 1];
      if (next === undefined) {
        missingRunIdValue = true;
      } else {
        cliRunId = next;
        i += 1;
      }
      continue;
    }
    if (arg.startsWith("--run-id=")) {
      hasRunIdFlag = true;
      cliRunId = arg.slice("--run-id=".length);
      continue;
    }
    if (arg === "--min-free-storage-gib") {
      hasMinFreeStorageFlag = true;
      const next = argv[i + 1];
      if (next === undefined) {
        missingMinFreeStorageValue = true;
      } else {
        cliMinFreeStorageGib = next;
        i += 1;
      }
      continue;
    }
    if (arg.startsWith("--min-free-storage-gib=")) {
      hasMinFreeStorageFlag = true;
      cliMinFreeStorageGib = arg.slice("--min-free-storage-gib=".length);
      continue;
    }
    if (arg === "--max-decisions" || arg.startsWith("--max-decisions=")) {
      maxDecisionsTokens.push(
        arg === "--max-decisions"
          ? (argv[++i] ?? "")
          : arg.slice("--max-decisions=".length),
      );
      continue;
    }
    if (INGEST_OPTIONS_WITH_VALUE.has(arg)) {
      i += 1;
      continue;
    }
    if (!arg.startsWith("--") && sourceKey === undefined) {
      sourceKey = arg;
    }
  }
  return {
    sourceKey,
    hasRunIdFlag,
    cliRunId,
    missingRunIdValue,
    hasMinFreeStorageFlag,
    cliMinFreeStorageGib,
    missingMinFreeStorageValue,
    maxDecisionsTokens,
  };
};

const emptySettingRefusal = (
  env: CaseLawLoadGuardEnv,
  flags: InspectedIngestFlags,
): string | null => {
  const emptyChecks: readonly [boolean, string][] = [
    [
      env.onlySourcesRaw?.trim() === "",
      "CASE_LAW_ONLY_SOURCES must not be empty",
    ],
    [
      env.ingestRunIdRaw?.trim() === "",
      "CASE_LAW_INGEST_RUN_ID must not be empty",
    ],
    [
      env.minFreeStorageGibRaw?.trim() === "",
      "CASE_LAW_MIN_FREE_STORAGE_GIB must not be empty",
    ],
    [
      env.expectedLoginRaw?.trim() === "",
      "CASE_LAW_LOAD_LOGIN must not be empty",
    ],
    [flags.missingRunIdValue, "--run-id requires a non-empty load run id"],
    [
      flags.hasRunIdFlag && (flags.cliRunId ?? "").trim() === "",
      "--run-id must not be empty",
    ],
    [
      flags.missingMinFreeStorageValue,
      "--min-free-storage-gib requires a positive number",
    ],
    [
      flags.hasMinFreeStorageFlag &&
        (flags.cliMinFreeStorageGib ?? "").trim() === "",
      "--min-free-storage-gib must not be empty",
    ],
  ];
  return emptyChecks.find(([failed]) => failed)?.[1] ?? null;
};

type RawLoadSettings = {
  onlySourcesRaw: string;
  runIdRaw: string;
  floorRaw: string;
  expectedLoginRaw: string;
  maxDecisionsTokens: readonly string[];
};

const requireAllLoadSettings = (
  env: CaseLawLoadGuardEnv,
  flags: InspectedIngestFlags,
): Result<RawLoadSettings, string> => {
  const effectiveRunIdRaw = flags.hasRunIdFlag
    ? flags.cliRunId
    : env.ingestRunIdRaw;
  const effectiveFloorRaw = flags.hasMinFreeStorageFlag
    ? flags.cliMinFreeStorageGib
    : env.minFreeStorageGibRaw;
  const missing: string[] = [];
  if (env.onlySourcesRaw === undefined) {
    missing.push("CASE_LAW_ONLY_SOURCES");
  }
  if (effectiveRunIdRaw === undefined) {
    missing.push("CASE_LAW_INGEST_RUN_ID (--run-id)");
  }
  if (effectiveFloorRaw === undefined) {
    missing.push("CASE_LAW_MIN_FREE_STORAGE_GIB (--min-free-storage-gib)");
  }
  if (env.expectedLoginRaw === undefined) {
    missing.push("CASE_LAW_LOAD_LOGIN");
  }
  if (flags.maxDecisionsTokens.length === 0) {
    missing.push("--max-decisions");
  }
  if (
    missing.length > 0 ||
    env.onlySourcesRaw === undefined ||
    effectiveRunIdRaw === undefined ||
    effectiveFloorRaw === undefined ||
    env.expectedLoginRaw === undefined
  ) {
    return Result.err(
      `Load mode requires all load settings; missing: ${missing.join(", ")}`,
    );
  }
  return Result.ok({
    onlySourcesRaw: env.onlySourcesRaw,
    runIdRaw: effectiveRunIdRaw,
    floorRaw: effectiveFloorRaw,
    expectedLoginRaw: env.expectedLoginRaw,
    maxDecisionsTokens: flags.maxDecisionsTokens,
  });
};

const parseCompleteLoadSettings = (
  raw: RawLoadSettings,
  sourceKey: string | undefined,
): CaseLawLoadModeResolution => {
  const parsedSources = parseOnlySources(raw.onlySourcesRaw);
  if (parsedSources.isErr()) {
    return { type: "refused", reason: parsedSources.error };
  }
  const parsedRunId = parseCaseLawLoadRunId(raw.runIdRaw);
  if (parsedRunId.isErr()) {
    return { type: "refused", reason: parsedRunId.error };
  }
  const parsedFloor = parsePositiveStorageFloorGib(raw.floorRaw);
  if (parsedFloor.isErr()) {
    return { type: "refused", reason: parsedFloor.error };
  }
  const parsedLogin = parseExpectedLogin(raw.expectedLoginRaw);
  if (parsedLogin.isErr()) {
    return { type: "refused", reason: parsedLogin.error };
  }
  let maxDecisions = 0;
  for (const token of raw.maxDecisionsTokens) {
    const parsedMax = parseMaxDecisions(token);
    if (parsedMax.isErr()) {
      return { type: "refused", reason: parsedMax.error };
    }
    maxDecisions = parsedMax.value;
  }
  if (sourceKey === undefined) {
    return {
      type: "refused",
      reason:
        "Load mode forbids daemon mode; pass a single source key from CASE_LAW_ONLY_SOURCES",
    };
  }
  if (!isKnownAdapterKey(sourceKey) || !parsedSources.value.has(sourceKey)) {
    return {
      type: "refused",
      reason: `Source ${sourceKey} is outside CASE_LAW_ONLY_SOURCES (${[...parsedSources.value].join(", ")})`,
    };
  }
  return {
    type: "load",
    config: {
      allowedSources: parsedSources.value,
      runId: parsedRunId.value,
      minFreeStorageGib: parsedFloor.value,
      expectedLogin: parsedLogin.value,
      maxDecisions,
    },
  };
};

/**
 * Determine whether `case-law-ingest` is running in ordinary daily mode or
 * guarded load mode.
 *
 * Daily mode is selected only when all four load-mode settings (source list,
 * run id, free-storage floor, expected login) are completely absent. If any
 * setting is provided — including as an empty string — load mode is entered
 * and all four must be present, non-empty, and valid, with a single allowed
 * source key.
 */
export const resolveCaseLawLoadMode = (
  argv: readonly string[],
  env: CaseLawLoadGuardEnv,
): CaseLawLoadModeResolution => {
  const flags = inspectIngestArgs(argv);
  const anyLoadSettingPresent =
    env.onlySourcesRaw !== undefined ||
    env.ingestRunIdRaw !== undefined ||
    flags.hasRunIdFlag ||
    env.minFreeStorageGibRaw !== undefined ||
    flags.hasMinFreeStorageFlag ||
    env.expectedLoginRaw !== undefined;

  if (!anyLoadSettingPresent) {
    if (
      flags.sourceKey !== undefined &&
      isKnownAdapterKey(flags.sourceKey) &&
      MANUAL_LOAD_SETTINGS_REQUIRED_SOURCES.has(flags.sourceKey)
    ) {
      return {
        type: "refused",
        reason: manualLoadSettingsRequiredRefusal(flags.sourceKey),
      };
    }
    return { type: "daily" };
  }

  const emptyError = emptySettingRefusal(env, flags);
  if (emptyError !== null) {
    return { type: "refused", reason: emptyError };
  }

  const allSettings = requireAllLoadSettings(env, flags);
  if (allSettings.isErr()) {
    return { type: "refused", reason: allSettings.error };
  }

  return parseCompleteLoadSettings(allSettings.value, flags.sourceKey);
};

/**
 * Pure pre-database startup guard for CLI dispatch.
 *
 * Returns a refusal message when execution must stop before loading worker
 * modules or opening the database, or `null` when admitted.
 */
export const preDatabaseLoadGuardRefusal = (
  argv: readonly string[],
  env: CaseLawLoadGuardEnv,
): string | null => {
  const command = argv.at(0) ?? "--help";
  if (
    command === "--help" ||
    command === "-h" ||
    command === "list" ||
    command === "smoke"
  ) {
    return null;
  }

  const runnerName = command === "run" ? argv.at(1) : undefined;
  const runnerArgs = command === "run" ? argv.slice(2) : [];

  if (command === "run" && runnerName === "case-law-ingest") {
    const resolved = resolveCaseLawLoadMode(runnerArgs, env);
    return resolved.type === "refused" ? resolved.reason : null;
  }

  if (env.onlySourcesRaw !== undefined) {
    const parsed = parseOnlySources(env.onlySourcesRaw);
    if (parsed.isErr()) {
      return parsed.error;
    }
    if (command !== "run") {
      return "CASE_LAW_ONLY_SOURCES only permits `run case-law-ingest`";
    }
    return `Runner ${runnerName ?? "(missing)"} is not permitted when CASE_LAW_ONLY_SOURCES is set`;
  }

  return null;
};
