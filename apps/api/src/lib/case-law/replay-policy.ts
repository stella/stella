// parser-output-unchanged: The new ITA entry leaves existing jurisdictions and their outputs unchanged.
// parser-output-unchanged: the cz-ns-sbirka adapter entry is new; existing adapters read only their own keys, so their parsed output is unchanged.
// parser-output-unchanged: the br-tjdft adapter entry is new; existing adapters read only their own keys, so their parsed output is unchanged.
// parser-output-unchanged: the TST adapter entry is new; existing adapters read only their own keys, so their parsed output is unchanged.
// parser-output-unchanged: replay enrolment chooses which stored rows are re-parsed, never how a row is parsed.
import { panic } from "better-result";

import { isOwnKey } from "@stll/api-contract/own-key";
import {
  ADAPTER_KEYS,
  type AdapterKey,
  IMPORT_SOURCE_KEYS,
  type ImportSourceKey,
} from "@stll/case-law-ingestion-core/ingestion-constants";
import type { HealthConfig } from "@stll/db-load-gate/health";

import { loadGateHealthConfig } from "@/api/env-online-index";
import { readReplayTickEnvironment } from "@/api/env-replay";

import { MAX_REPLAY_ROW_READMISSIONS } from "./replay-limits";

// A load hold resumes only once the ordinary admission floor is recovered.
export const replayHealthConfig = (
  health: HealthConfig = loadGateHealthConfig(),
) =>
  ({
    ...health,
    resumeFloor: health.startFloor,
  }) satisfies HealthConfig;

export type ReplayEnrolment =
  | { mode: "off" }
  | { mode: "dry-run"; dailyBudget: number }
  | {
      mode: "enrolled";
      dailyBudget: number;
      reviewedDryRun: string;
      retainedEvidence?: "enrolled";
    };

export type ReplaySourceKey = AdapterKey | ImportSourceKey;
export type ReplayEnrolmentBySource = Readonly<
  Record<AdapterKey, ReplayEnrolment> &
    Partial<Record<ImportSourceKey, ReplayEnrolment>>
>;

export const isReplayCrawlerKey = (key: ReplaySourceKey): key is AdapterKey =>
  Object.values(ADAPTER_KEYS).some((candidate) => candidate === key);

// Enrolment is a reviewed code change, never an environment override.
// Writing mode requires its own reviewed change to this type.
export const REPLAY_ENROLMENT = {
  [IMPORT_SOURCE_KEYS.COURTLISTENER]: { mode: "off" },
  [IMPORT_SOURCE_KEYS.SK_NSS_INDEX]: { mode: "off" },
  [IMPORT_SOURCE_KEYS.SK_NSS_SENTENCES]: { mode: "off" },
  [ADAPTER_KEYS.COE_ECHR]: { mode: "off" },
  [ADAPTER_KEYS.CZ_REGIONAL]: { mode: "off" },
  [ADAPTER_KEYS.CZ_NS]: { mode: "off" },
  [ADAPTER_KEYS.CZ_NSS]: { mode: "dry-run", dailyBudget: 30_000 },
  [ADAPTER_KEYS.CZ_US]: { mode: "dry-run", dailyBudget: 30_000 },
  [ADAPTER_KEYS.SK_COURTS]: { mode: "off" },
  [ADAPTER_KEYS.SK_US]: { mode: "off" },
  [ADAPTER_KEYS.PL_COURTS]: { mode: "off" },
  [ADAPTER_KEYS.PL_SN]: { mode: "off" },
  [ADAPTER_KEYS.PL_KIO]: { mode: "off" },
  [ADAPTER_KEYS.ES_TC_BOE]: { mode: "off" },
  [ADAPTER_KEYS.PL_TK]: { mode: "off" },
  [ADAPTER_KEYS.PL_NSA]: { mode: "off" },
  [ADAPTER_KEYS.PL_NCOURT]: { mode: "off" },
  [ADAPTER_KEYS.AT_COURTS]: { mode: "off" },
  [ADAPTER_KEYS.IT_CONSTITUTIONAL]: { mode: "dry-run", dailyBudget: 10_000 },
  [ADAPTER_KEYS.AT_VFGH]: { mode: "off" },
  [ADAPTER_KEYS.AT_VWGH]: { mode: "off" },
  [ADAPTER_KEYS.AT_BVWG]: { mode: "off" },
  [ADAPTER_KEYS.AT_LVWG]: { mode: "off" },
  [ADAPTER_KEYS.AT_ASYLGH]: { mode: "off" },
  [ADAPTER_KEYS.AT_UBAS]: { mode: "off" },
  [ADAPTER_KEYS.AT_UVS]: { mode: "off" },
  [ADAPTER_KEYS.AT_VERG]: { mode: "off" },
  [ADAPTER_KEYS.AT_UMSE]: { mode: "off" },
  [ADAPTER_KEYS.AT_BKS]: { mode: "off" },
  [ADAPTER_KEYS.AT_FINDOK]: { mode: "off" },
  [ADAPTER_KEYS.EU_ECJ]: { mode: "off" },
  [ADAPTER_KEYS.HU_BHGY]: { mode: "off" },
  [ADAPTER_KEYS.UK_FCL]: { mode: "off" },
  [ADAPTER_KEYS.PL_KIS]: { mode: "off" },
  [ADAPTER_KEYS.PL_UODO]: { mode: "off" },
  [ADAPTER_KEYS.PL_UOKIK]: { mode: "off" },
  [ADAPTER_KEYS.BR_TJDFT]: { mode: "off" },
  [ADAPTER_KEYS.CZ_NS_SBIRKA]: { mode: "off" },
  [ADAPTER_KEYS.CZ_ISIR]: { mode: "off" },
  [ADAPTER_KEYS.CZ_UOHS]: { mode: "dry-run", dailyBudget: 10_000 },
  [ADAPTER_KEYS.BR_TST]: { mode: "off" },
} as const satisfies Record<
  ReplaySourceKey,
  Exclude<ReplayEnrolment, { mode: "enrolled" }>
>;

export const replayDisabledFor = (key: string) =>
  isOwnKey(REPLAY_ENROLMENT, key) && REPLAY_ENROLMENT[key].mode === "off";

export const BACKGROUND_REPLAY_LIMITS = {
  // A tick still stops at maxDurationMs and on a load hold; the row cap only
  // bounds one source's share of a tick.
  maxRows: 500,
  maxDurationMs: 4 * 60_000,
  hardDurationMs: 5 * 60_000,
  maxDailyBudget: 50_000,
  storedRawReadTimeoutMs: 30_000,
  maxRowAttempts: 5,
  maxRowReadmissions: MAX_REPLAY_ROW_READMISSIONS,
  rowReadmissionDelayMs: 7 * 24 * 60 * 60_000,
  rowRetryBaseMs: 60_000,
  rowRetryMaxMs: 60 * 60_000,
  receiptRetentionDays: 90,
  maxCompactRows: 600,
} as const;

/**
 * Sources whose re-parse reads anything but the stored row and the objects it
 * names, each with what it reads. Only such a row can fail one inspection and
 * pass the next, so only it keeps the retries after an adapter failure.
 */
const REPARSE_READS_BEYOND_ROW = [
  {
    key: IMPORT_SOURCE_KEYS.COURTLISTENER,
    reads: "the clock: a filing date counts as one up to the coming days",
  },
  {
    key: ADAPTER_KEYS.PL_COURTS,
    reads: "the clock: a judgment date counts as one up to the coming year",
  },
] as const satisfies readonly { key: ReplaySourceKey; reads: string }[];

export const reparseReadsBeyondRow = (key: ReplaySourceKey): boolean =>
  REPARSE_READS_BEYOND_ROW.some((source) => source.key === key);

export const validateReplayEnrolment = (policy: ReplayEnrolment): void => {
  if (policy.mode === "off") {
    return;
  }
  if (
    !Number.isSafeInteger(policy.dailyBudget) ||
    policy.dailyBudget <= 0 ||
    policy.dailyBudget > BACKGROUND_REPLAY_LIMITS.maxDailyBudget
  ) {
    panic("Replay daily budget must be a positive bounded integer");
  }
  if (policy.mode === "enrolled" && policy.reviewedDryRun.trim().length === 0) {
    panic("Replay enrolment requires a reviewed dry run");
  }
};

// Default stopped. Operators must explicitly enable the scheduled task.
export const replayKillRequested = (adapterKey: ReplaySourceKey) => {
  const environment = readReplayTickEnvironment();
  return (
    !environment.CASE_LAW_REPLAY_ENABLED ||
    environment.CASE_LAW_REPLAY_KILL_SWITCH ||
    environment.CASE_LAW_REPLAY_DISABLED_SOURCES.split(",").some(
      (key) => key.trim() === adapterKey,
    )
  );
};
