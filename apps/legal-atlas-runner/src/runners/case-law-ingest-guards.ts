import { panic } from "better-result";

import type { AdapterKey } from "@stll/case-law-ingestion-core/ingestion-constants";
import {
  CYCLE_OUTCOME,
  INGESTION_PAUSE_REASON,
  PUBLISHER_HELD_OUTCOME,
} from "@stll/legal-atlas/ingestion-cycle";

import {
  CASE_LAW_LOAD_LOGIN_REFUSED_EXIT_CODE,
  CASE_LAW_LOAD_NOT_RUN_EXIT_CODE,
  type CaseLawLoadModeConfig,
  MANUAL_LOAD_SETTINGS_REQUIRED_SOURCES,
  manualLoadSettingsRequiredRefusal,
} from "../load-guards";
import { storedRawReaderRefusal } from "./case-law-runner-sources";

export type ManualWorkOutcome =
  | { type: "drained" }
  | { type: "lease_busy" }
  | { type: typeof PUBLISHER_HELD_OUTCOME; heldUntilMs: number }
  | {
      type: "ran";
      outcome:
        | typeof CYCLE_OUTCOME.COMPLETED
        | typeof CYCLE_OUTCOME.FAILED
        | typeof CYCLE_OUTCOME.TIMEOUT;
    }
  | {
      type: "ran";
      outcome: typeof CYCLE_OUTCOME.PAUSED;
      pauseReason:
        | typeof INGESTION_PAUSE_REASON.DECISION_ALLOWANCE_EXHAUSTED
        | typeof INGESTION_PAUSE_REASON.LOAD_GOVERNOR_YIELD;
    };

export type ManualLoginCheckResult =
  { ok: true } | { ok: false; message: string };

type RunManualSelectionWithGuardsOptions = {
  adapterKey: AdapterKey;
  loadMode: CaseLawLoadModeConfig | undefined;
  hasStoredRawReader: () => boolean;
  checkLogin: (expectedLogin: string) => Promise<ManualLoginCheckResult>;
  runWork: () => Promise<ManualWorkOutcome>;
  writeErr?: ((text: string) => Promise<number>) | undefined;
};

const emitStderr = async (
  writeErr: ((text: string) => Promise<number>) | undefined,
  text: string,
): Promise<void> => {
  if (writeErr !== undefined) {
    await writeErr(text);
    return;
  }
  process.stderr.write(`${text}\n`);
};

/**
 * Execute a manual single-source selection in the required guard order:
 * 1. source allowlist (load mode)
 * 2. stored-raw reader capability
 * 3. database login posture (load mode)
 * 4. storage/ingestion work and exit-code mapping
 */
export const runManualSelectionWithGuards = async ({
  adapterKey,
  loadMode,
  hasStoredRawReader,
  checkLogin,
  runWork,
  writeErr,
}: RunManualSelectionWithGuardsOptions): Promise<number> => {
  // 1. Source list guard.
  if (loadMode !== undefined && !loadMode.allowedSources.has(adapterKey)) {
    await emitStderr(
      writeErr,
      `Source ${adapterKey} is outside CASE_LAW_ONLY_SOURCES (${[...loadMode.allowedSources].join(", ")})`,
    );
    return 64;
  }

  // 2. Stored-raw reader refusal.
  if (!hasStoredRawReader()) {
    return panic(storedRawReaderRefusal(adapterKey));
  }

  // 2b. Manual Austrian RIS and Findok runs require explicit load settings.
  if (
    loadMode === undefined &&
    MANUAL_LOAD_SETTINGS_REQUIRED_SOURCES.has(adapterKey)
  ) {
    await emitStderr(writeErr, manualLoadSettingsRequiredRefusal(adapterKey));
    return 64;
  }

  // 3. Database login posture guard (load mode only).
  if (loadMode !== undefined) {
    const login = await checkLogin(loadMode.expectedLogin);
    if (!login.ok) {
      await emitStderr(
        writeErr,
        `[load-safety] Refusing database login posture: ${login.message}`,
      );
      return CASE_LAW_LOAD_LOGIN_REFUSED_EXIT_CODE;
    }
  }

  // 4. Work and mode-specific exit codes.
  const outcome = await runWork();
  if (outcome.type !== "ran") {
    if (loadMode === undefined) {
      return 0;
    }
    if (outcome.type === "lease_busy") {
      await emitStderr(
        writeErr,
        `[load-safety] Load did not run for ${adapterKey}: source ingestion lease is held by another worker`,
      );
    } else if (outcome.type === PUBLISHER_HELD_OUTCOME) {
      await emitStderr(
        writeErr,
        `[load-safety] Load did not run for ${adapterKey}: publisher is held until ${new Date(outcome.heldUntilMs).toISOString()}`,
      );
    } else {
      await emitStderr(
        writeErr,
        `[load-safety] Load did not run for ${adapterKey}: worker is draining`,
      );
    }
    return CASE_LAW_LOAD_NOT_RUN_EXIT_CODE;
  }

  if (outcome.outcome === CYCLE_OUTCOME.COMPLETED) {
    return 0;
  }
  if (outcome.outcome === CYCLE_OUTCOME.PAUSED) {
    if (
      loadMode !== undefined &&
      outcome.pauseReason === INGESTION_PAUSE_REASON.LOAD_GOVERNOR_YIELD
    ) {
      await emitStderr(
        writeErr,
        `[load-safety] Load paused for ${adapterKey}: held by database load governor`,
      );
      return CASE_LAW_LOAD_NOT_RUN_EXIT_CODE;
    }
    return 0;
  }
  return 1;
};
