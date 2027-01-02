import { expect, test } from "bun:test";
import path from "node:path";

import { ADAPTER_KEYS } from "@stll/case-law-ingestion-core/ingestion-constants";

import {
  type CaseLawLoadGuardEnv,
  MANUAL_LOAD_SETTINGS_REQUIRED_SOURCES,
  manualLoadSettingsRequiredRefusal,
  parseOnlySources,
  preDatabaseLoadGuardRefusal,
  resolveCaseLawLoadMode,
} from "./load-guards";
import { storedRawReaderRefusal } from "./runners/case-law-runner-sources";

const INDEX_ENTRY = path.resolve(import.meta.dir, "index.ts");

const COMPLETE_ENV: CaseLawLoadGuardEnv = {
  onlySourcesRaw: ADAPTER_KEYS.CZ_NSS,
  ingestRunIdRaw: "run-2027-01-02-a",
  minFreeStorageGibRaw: "90",
  expectedLoginRaw: "stella_load_worker",
};

const spawnCli = async (
  argv: readonly string[],
  envOverrides: Record<string, string | undefined>,
) => {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (
      value !== undefined &&
      key !== "DATABASE_URL" &&
      key !== "CASE_LAW_ONLY_SOURCES" &&
      key !== "CASE_LAW_INGEST_RUN_ID" &&
      key !== "CASE_LAW_MIN_FREE_STORAGE_GIB" &&
      key !== "CASE_LAW_LOAD_LOGIN" &&
      key !== "DATABASE_RUNTIME_LOGIN"
    ) {
      env[key] = value;
    }
  }
  for (const [key, value] of Object.entries(envOverrides)) {
    if (value !== undefined) {
      env[key] = value;
    }
  }
  const child = Bun.spawn(
    [process.execPath, "--no-env-file", INDEX_ENTRY, ...argv],
    {
      env,
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const [exitCode, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { exitCode, stdout, stderr };
};

test("parses valid CASE_LAW_ONLY_SOURCES lists and rejects empty, blank, duplicate, or unknown entries", () => {
  const parsed = parseOnlySources(
    `${ADAPTER_KEYS.CZ_NSS}, ${ADAPTER_KEYS.CZ_US}`,
  );
  expect(parsed.isOk()).toBe(true);
  expect([...parsed.unwrap()]).toEqual([
    ADAPTER_KEYS.CZ_NSS,
    ADAPTER_KEYS.CZ_US,
  ]);

  for (const invalid of [
    "",
    "   ",
    `${ADAPTER_KEYS.CZ_NSS},`,
    `,${ADAPTER_KEYS.CZ_NSS}`,
    `${ADAPTER_KEYS.CZ_NSS},${ADAPTER_KEYS.CZ_NSS}`,
    "unknown-adapter-key",
  ]) {
    expect(parseOnlySources(invalid).isErr()).toBe(true);
  }
});

test("enforces complete-or-refuse across all 16 subsets of the four load-mode settings", () => {
  for (const hasSources of [false, true]) {
    for (const hasRunId of [false, true]) {
      for (const hasFloor of [false, true]) {
        for (const hasLogin of [false, true]) {
          const env: CaseLawLoadGuardEnv = {
            ...(hasSources
              ? { onlySourcesRaw: COMPLETE_ENV.onlySourcesRaw }
              : {}),
            ...(hasRunId
              ? { ingestRunIdRaw: COMPLETE_ENV.ingestRunIdRaw }
              : {}),
            ...(hasFloor
              ? { minFreeStorageGibRaw: COMPLETE_ENV.minFreeStorageGibRaw }
              : {}),
            ...(hasLogin
              ? { expectedLoginRaw: COMPLETE_ENV.expectedLoginRaw }
              : {}),
          };
          const resolved = resolveCaseLawLoadMode(
            [ADAPTER_KEYS.CZ_NSS, "--max-decisions", "200"],
            env,
          );
          const startupRefusal = preDatabaseLoadGuardRefusal(
            [
              "run",
              "case-law-ingest",
              ADAPTER_KEYS.CZ_NSS,
              "--max-decisions",
              "200",
            ],
            env,
          );
          const allUnset = !hasSources && !hasRunId && !hasFloor && !hasLogin;
          const allSet = hasSources && hasRunId && hasFloor && hasLogin;
          if (allUnset) {
            expect(resolved.type).toBe("daily");
            expect(startupRefusal).toBeNull();
          } else if (allSet) {
            expect(resolved.type).toBe("load");
            expect(startupRefusal).toBeNull();
          } else {
            expect(resolved.type).toBe("refused");
            expect(startupRefusal).not.toBeNull();
          }
        }
      }
    }
  }
});

test("rejects every empty or whitespace value across env vars and CLI flags", () => {
  // Empty env var alone triggers an error instead of falling back to daily mode.
  for (const partial of [
    { onlySourcesRaw: "" },
    { onlySourcesRaw: "   " },
    { ingestRunIdRaw: "" },
    { ingestRunIdRaw: "   " },
    { minFreeStorageGibRaw: "" },
    { minFreeStorageGibRaw: "   " },
    { expectedLoginRaw: "" },
    { expectedLoginRaw: "   " },
  ] satisfies readonly CaseLawLoadGuardEnv[]) {
    expect(resolveCaseLawLoadMode([ADAPTER_KEYS.CZ_NSS], partial).type).toBe(
      "refused",
    );
    expect(
      preDatabaseLoadGuardRefusal(
        ["run", "case-law-ingest", ADAPTER_KEYS.CZ_NSS],
        partial,
      ),
    ).not.toBeNull();
  }

  // Empty value alongside the other three valid settings is also an error.
  for (const key of [
    "onlySourcesRaw",
    "ingestRunIdRaw",
    "minFreeStorageGibRaw",
    "expectedLoginRaw",
  ] as const) {
    expect(
      resolveCaseLawLoadMode([ADAPTER_KEYS.CZ_NSS], {
        ...COMPLETE_ENV,
        [key]: "",
      }).type,
    ).toBe("refused");
    expect(
      resolveCaseLawLoadMode([ADAPTER_KEYS.CZ_NSS], {
        ...COMPLETE_ENV,
        [key]: "   ",
      }).type,
    ).toBe("refused");
  }

  // Empty CLI flags are errors even when env vars carry valid values.
  for (const argv of [
    [ADAPTER_KEYS.CZ_NSS, "--run-id", ""],
    [ADAPTER_KEYS.CZ_NSS, "--run-id", "   "],
    [ADAPTER_KEYS.CZ_NSS, "--run-id="],
    [ADAPTER_KEYS.CZ_NSS, "--run-id"],
    [ADAPTER_KEYS.CZ_NSS, "--min-free-storage-gib", ""],
    [ADAPTER_KEYS.CZ_NSS, "--min-free-storage-gib", "   "],
    [ADAPTER_KEYS.CZ_NSS, "--min-free-storage-gib="],
    [ADAPTER_KEYS.CZ_NSS, "--min-free-storage-gib"],
  ]) {
    expect(resolveCaseLawLoadMode(argv, COMPLETE_ENV).type).toBe("refused");
  }
});

test("accepts CLI flags for run id, storage floor, and max-decisions when paired with allowlist and expected login", () => {
  const resolved = resolveCaseLawLoadMode(
    [
      ADAPTER_KEYS.CZ_NSS,
      "--run-id",
      "run-cli-1",
      "--min-free-storage-gib",
      "90.5",
      "--max-decisions",
      "200",
    ],
    {
      onlySourcesRaw: ADAPTER_KEYS.CZ_NSS,
      expectedLoginRaw: "stella_load_worker",
    },
  );
  expect(resolved).toEqual({
    type: "load",
    config: {
      allowedSources: new Set([ADAPTER_KEYS.CZ_NSS]),
      runId: "run-cli-1",
      minFreeStorageGib: 90.5,
      expectedLogin: "stella_load_worker",
      maxDecisions: 200,
    },
  });
});

test("requires --max-decisions as a whole number of 1 or more in load mode while leaving daily and sample runs unchanged", async () => {
  const missing = resolveCaseLawLoadMode([ADAPTER_KEYS.CZ_NSS], COMPLETE_ENV);
  expect(missing.type).toBe("refused");
  if (missing.type === "refused") {
    expect(missing.reason).toContain("--max-decisions");
  }
  const missingStartup = preDatabaseLoadGuardRefusal(
    ["run", "case-law-ingest", ADAPTER_KEYS.CZ_NSS],
    COMPLETE_ENV,
  );
  expect(missingStartup).not.toBeNull();
  expect(missingStartup ?? "").toContain("--max-decisions");

  const source = ADAPTER_KEYS.CZ_NSS;
  for (const argv of [
    [source, "--max-decisions"],
    [source, "--max-decisions", ""],
    [source, "--max-decisions", "   "],
    [source, "--max-decisions="],
    [source, "--max-decisions", "0"],
    [source, "--max-decisions=0"],
    [source, "--max-decisions", "-1"],
    [source, "--max-decisions", "1.5"],
    [source, "--max-decisions=2.5"],
    [source, "--max-decisions", "1e2"],
    [source, "--max-decisions", "abc"],
    [source, "--max-decisions", "0", "--max-decisions", "10"],
    [source, "--max-decisions", "", "--max-decisions", "10"],
  ]) {
    const res = resolveCaseLawLoadMode(argv, COMPLETE_ENV);
    expect(res.type).toBe("refused");
    if (res.type === "refused") {
      expect(res.reason).toContain("--max-decisions");
    }
  }

  for (const [argv, expectedMax] of [
    [[source, "--max-decisions", "1"], 1],
    [[source, "--max-decisions", "200"], 200],
    [[source, "--max-decisions=200"], 200],
  ] as const) {
    const res = resolveCaseLawLoadMode(argv, COMPLETE_ENV);
    expect(res).toEqual({
      type: "load",
      config: {
        allowedSources: new Set([source]),
        runId: COMPLETE_ENV.ingestRunIdRaw!,
        minFreeStorageGib: 90,
        expectedLogin: COMPLETE_ENV.expectedLoginRaw!,
        maxDecisions: expectedMax,
      },
    });
    expect(
      preDatabaseLoadGuardRefusal(
        ["run", "case-law-ingest", ...argv],
        COMPLETE_ENV,
      ),
    ).toBeNull();
  }

  // Daily and sample runs without load settings remain unchanged.
  expect(resolveCaseLawLoadMode([], {}).type).toBe("daily");
  expect(resolveCaseLawLoadMode([source], {}).type).toBe("daily");
  expect(resolveCaseLawLoadMode([source, "--max-pages", "2"], {}).type).toBe(
    "daily",
  );
  expect(
    resolveCaseLawLoadMode([source, "--max-decisions", "5"], {}).type,
  ).toBe("daily");
  expect(resolveCaseLawLoadMode([source, "--max-decisions=5"], {}).type).toBe(
    "daily",
  );

  // Real CLI refuses load mode without --max-decisions before opening DB.
  const cliMissing = await spawnCli(
    ["run", "case-law-ingest", ADAPTER_KEYS.CZ_NSS],
    {
      CASE_LAW_ONLY_SOURCES: ADAPTER_KEYS.CZ_NSS,
      CASE_LAW_INGEST_RUN_ID: "run-1",
      CASE_LAW_MIN_FREE_STORAGE_GIB: "90",
      CASE_LAW_LOAD_LOGIN: "stella_load_worker",
    },
  );
  expect(cliMissing.exitCode).toBe(64);
  expect(cliMissing.stderr).toContain("--max-decisions");

  const cliZero = await spawnCli(
    ["run", "case-law-ingest", ADAPTER_KEYS.CZ_NSS, "--max-decisions", "0"],
    {
      CASE_LAW_ONLY_SOURCES: ADAPTER_KEYS.CZ_NSS,
      CASE_LAW_INGEST_RUN_ID: "run-1",
      CASE_LAW_MIN_FREE_STORAGE_GIB: "90",
      CASE_LAW_LOAD_LOGIN: "stella_load_worker",
    },
  );
  expect(cliZero.exitCode).toBe(64);
  expect(cliZero.stderr).toContain("--max-decisions");
});

test("refuses daemon mode, unlisted sources, and other runners when load-mode settings are set", () => {
  expect(resolveCaseLawLoadMode([], COMPLETE_ENV).type).toBe("refused");
  expect(resolveCaseLawLoadMode([ADAPTER_KEYS.CZ_US], COMPLETE_ENV).type).toBe(
    "refused",
  );
  expect(
    preDatabaseLoadGuardRefusal(["run", "eu-ecj-refetch"], {
      onlySourcesRaw: ADAPTER_KEYS.CZ_NSS,
    }),
  ).not.toBeNull();
  expect(preDatabaseLoadGuardRefusal(["smoke"], COMPLETE_ENV)).toBeNull();
  expect(preDatabaseLoadGuardRefusal(["list"], COMPLETE_ENV)).toBeNull();
});

test("ordinary daily mode without load settings is unchanged", () => {
  expect(resolveCaseLawLoadMode([], {}).type).toBe("daily");
  expect(resolveCaseLawLoadMode([ADAPTER_KEYS.CZ_NSS], {}).type).toBe("daily");
  expect(
    resolveCaseLawLoadMode([ADAPTER_KEYS.CZ_NSS, "--max-pages", "2"], {}).type,
  ).toBe("daily");
  expect(
    preDatabaseLoadGuardRefusal(["run", "case-law-ingest"], {}),
  ).toBeNull();
  expect(
    preDatabaseLoadGuardRefusal(
      ["run", "case-law-ingest", ADAPTER_KEYS.CZ_NSS],
      {},
    ),
  ).toBeNull();
});

test("CLI refuses partial or empty load config before opening DB, and orders source list ahead of stored-raw reader refusal", async () => {
  // Missing expected login -> exit 64 before DB open.
  const missingLogin = await spawnCli(
    ["run", "case-law-ingest", ADAPTER_KEYS.CZ_NSS],
    {
      CASE_LAW_ONLY_SOURCES: ADAPTER_KEYS.CZ_NSS,
      CASE_LAW_INGEST_RUN_ID: "run-1",
      CASE_LAW_MIN_FREE_STORAGE_GIB: "90",
    },
  );
  expect(missingLogin.exitCode).toBe(64);
  expect(missingLogin.stderr).toContain("CASE_LAW_LOAD_LOGIN");

  // Ambient DATABASE_RUNTIME_LOGIN does not trigger load mode or collide with daily CLI runs.
  const ambientRuntimeLogin = await spawnCli(
    ["run", "case-law-ingest", ADAPTER_KEYS.CZ_NSS],
    {
      CASE_LAW_ONLY_SOURCES: ADAPTER_KEYS.CZ_NSS,
      CASE_LAW_INGEST_RUN_ID: "run-1",
      CASE_LAW_MIN_FREE_STORAGE_GIB: "90",
      DATABASE_RUNTIME_LOGIN: "stella_api_runtime",
    },
  );
  expect(ambientRuntimeLogin.exitCode).toBe(64);
  expect(ambientRuntimeLogin.stderr).toContain("CASE_LAW_LOAD_LOGIN");

  // Empty run id -> exit 64 before DB open.
  const emptyRunId = await spawnCli(
    ["run", "case-law-ingest", ADAPTER_KEYS.CZ_NSS],
    {
      CASE_LAW_ONLY_SOURCES: ADAPTER_KEYS.CZ_NSS,
      CASE_LAW_INGEST_RUN_ID: "",
      CASE_LAW_MIN_FREE_STORAGE_GIB: "90",
      CASE_LAW_LOAD_LOGIN: "stella_load_worker",
    },
  );
  expect(emptyRunId.exitCode).toBe(64);
  expect(emptyRunId.stderr).toContain("CASE_LAW_INGEST_RUN_ID");

  // Source without stored-raw reader outside allowlist -> list refusal wins first (exit 64).
  const unlistedWithoutReader = await spawnCli(
    ["run", "case-law-ingest", ADAPTER_KEYS.AT_FINDOK, "--max-decisions", "10"],
    {
      CASE_LAW_ONLY_SOURCES: ADAPTER_KEYS.AT_COURTS,
      CASE_LAW_INGEST_RUN_ID: "run-1",
      CASE_LAW_MIN_FREE_STORAGE_GIB: "90",
      CASE_LAW_LOAD_LOGIN: "stella_load_worker",
    },
  );
  expect(unlistedWithoutReader.exitCode).toBe(64);
  expect(unlistedWithoutReader.stderr).toContain("CASE_LAW_ONLY_SOURCES");

  // Source without stored-raw reader inside allowlist with complete load config ->
  // passes list check, then stops at stored-raw reader refusal (exit 1) before DB open.
  const listedWithoutReader = await spawnCli(
    ["run", "case-law-ingest", ADAPTER_KEYS.AT_FINDOK, "--max-decisions", "10"],
    {
      CASE_LAW_ONLY_SOURCES: ADAPTER_KEYS.AT_FINDOK,
      CASE_LAW_INGEST_RUN_ID: "run-1",
      CASE_LAW_MIN_FREE_STORAGE_GIB: "90",
      CASE_LAW_LOAD_LOGIN: "stella_load_worker",
    },
  );
  expect(listedWithoutReader.exitCode).toBe(1);
  expect(listedWithoutReader.stderr.trim()).toBe(
    storedRawReaderRefusal(ADAPTER_KEYS.AT_FINDOK),
  );
});

test("refuses the Austrian sources and the Italian Constitutional Court by name when run by hand without load settings", async () => {
  const guardedSources = [
    ADAPTER_KEYS.AT_ASYLGH,
    ADAPTER_KEYS.AT_BKS,
    ADAPTER_KEYS.AT_BVWG,
    ADAPTER_KEYS.AT_COURTS,
    ADAPTER_KEYS.AT_LVWG,
    ADAPTER_KEYS.AT_UBAS,
    ADAPTER_KEYS.AT_UMSE,
    ADAPTER_KEYS.AT_UVS,
    ADAPTER_KEYS.AT_VERG,
    ADAPTER_KEYS.AT_VFGH,
    ADAPTER_KEYS.AT_VWGH,
    ADAPTER_KEYS.AT_FINDOK,
    ADAPTER_KEYS.IT_CONSTITUTIONAL,
  ] as const;
  expect(MANUAL_LOAD_SETTINGS_REQUIRED_SOURCES).toEqual(
    new Set(guardedSources),
  );

  for (const key of guardedSources) {
    const expected = manualLoadSettingsRequiredRefusal(key);
    expect(expected).toContain(key);
    expect(expected).toContain("CASE_LAW_LOAD_LOGIN");
    expect(resolveCaseLawLoadMode([key], {})).toEqual({
      type: "refused",
      reason: expected,
    });
    expect(resolveCaseLawLoadMode([key, "--max-decisions", "200"], {})).toEqual(
      {
        type: "refused",
        reason: expected,
      },
    );
    expect(
      preDatabaseLoadGuardRefusal(["run", "case-law-ingest", key], {}),
    ).toBe(expected);

    // With complete load settings and --max-decisions, each source enters load mode.
    const admitted = resolveCaseLawLoadMode([key, "--max-decisions", "200"], {
      ...COMPLETE_ENV,
      onlySourcesRaw: key,
    });
    expect(admitted.type).toBe("load");
  }

  // Ambient DATABASE_RUNTIME_LOGIN is ignored by LEGAL_ATLAS_RUNNER_ENV.caseLawLoadLogin.
  const envCheck = Bun.spawnSync({
    cmd: [
      process.execPath,
      "--no-env-file",
      "-e",
      `const { LEGAL_ATLAS_RUNNER_ENV } = await import(${JSON.stringify(path.resolve(import.meta.dir, "env.ts"))});
       process.stdout.write(String(LEGAL_ATLAS_RUNNER_ENV.caseLawLoadLogin));`,
    ],
    env: {
      PATH: process.env["PATH"] ?? "",
      DATABASE_RUNTIME_LOGIN: "stella_api_runtime",
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  expect(envCheck.exitCode).toBe(0);
  expect(envCheck.stdout.toString()).toBe("undefined");

  // Real CLI stops before opening DB for both RIS sources and Findok when load settings are absent.
  for (const key of [ADAPTER_KEYS.AT_COURTS, ADAPTER_KEYS.AT_FINDOK]) {
    const res = await spawnCli(
      ["run", "case-law-ingest", key, "--max-decisions", "200"],
      { DATABASE_RUNTIME_LOGIN: "stella_api_runtime" },
    );
    expect(res.exitCode).toBe(64);
    expect(res.stderr.trim()).toBe(manualLoadSettingsRequiredRefusal(key));
  }
});
