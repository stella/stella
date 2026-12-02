import { Result } from "better-result";
import { eq } from "drizzle-orm";
import { parseArgs } from "node:util";
import * as v from "valibot";

import { withPublisherRequestRateLimit } from "@stll/case-law-adapters/publisher-policy";
import { ADAPTER_KEYS } from "@stll/case-law-ingestion-core/case-law-consts";
import { runScriptWithErrorOutput } from "@stll/errors/script-error";
import { Temporal } from "@stll/time";

import { createScriptBackfillHealthReader } from "@/api/db/backfill-runtime";
import { caseLawSources } from "@/api/db/schema";
import {
  type EcjCelexVariant,
  ecjListingIdentity,
  ecjSourceDocumentId,
  fetchDecisionsByCelex,
  listEcjWindowVariants,
} from "@/api/handlers/case-law/ingestion/adapters/eu-ecj";
import { processDecision } from "@/api/handlers/case-law/ingestion/pipeline/decision";
import { PROCESS_DECISION_STATUS } from "@/api/handlers/case-law/ingestion/pipeline/outcomes";
import { createSourceContractResolver } from "@/api/handlers/case-law/ingestion/pipeline/source-contract";
import { allocateSourceObservationOrder } from "@/api/handlers/case-law/ingestion/pipeline/source-observation";
import { selectHeldIdentityKeys } from "@/api/handlers/case-law/ingestion/reconciliation-engine";
import {
  type CaseLawScriptHandles,
  createCaseLawMaintenanceCleanupHandles,
  enterCaseLawMaintenanceLane,
  openCaseLawReadOnlySession,
} from "@/api/lib/case-law/maintenance-lane";
import { ConcurrentModificationError } from "@/api/lib/errors/tagged-errors";
import { errorTag } from "@/api/lib/errors/utils";
import {
  type CaseLawSourceIngestionLease,
  withCaseLawSourceIngestionLease,
} from "@/api/lib/legal-search/case-law-source-ingestion-lease";
import { refreshCorpusS3, refreshS3 } from "@/api/lib/s3";
import {
  createMaintenanceBudget,
  fetchTipAttempt,
  publisherStartHold,
} from "@/api/scripts/eu-ecj-maintenance/budget";
import {
  fenceCaseLawSourceTransactions,
  recoverJournal,
  type TipRawEvidence,
  withTipAttemptJournal,
  writtenForTipSettlement,
} from "@/api/scripts/eu-ecj-maintenance/journal";
import {
  appendJournal,
  createJournal,
  type Journal,
  journalOwner,
  MaintenanceJournalError,
  readJournalRecords,
} from "@/api/scripts/eu-ecj-maintenance/journal-file";
import {
  isClosedTipWindow,
  MAX_TIP_VARIANTS,
  runTipWindow,
  type TipPlan,
  tipPlanSchema,
  type TipWriteOutcome,
} from "@/api/scripts/eu-ecj-maintenance/tip";
import { readReplayGate } from "@/api/scripts/replay-tick-command";

const USAGE = `Usage: legal-atlas run eu-ecj-refetch --maintenance <mode> [options]
  tip-plan --from YYYY-MM-DD --through YYYY-MM-DD
  tip-apply --plan <tip-plan results file> --apply
Tip commands require --max-variants <1..500> --max-requests <2..3600>
--deadline-seconds <1..3600> --results-out <new file>.
  journal-recover --journal <inactive tip-apply results file> --max-variants <1..500>
    --max-requests 0 --deadline-seconds <1..3600>
Date windows are inclusive, within one UTC calendar month, and exclude today.
The apply command rechecks both the publisher proof and held identities.
After an interrupted apply, confirm the writer has stopped, then recover the
same results file before a new apply. Keep journals on persistent local disk.
Use a disk that survives the run. Network and temporary filesystems are unsuitable.
The file lock is advisory among this tool's own processes.
Recovery appends held-state evidence using read-only database access.
A held-at-recovery outcome establishes present state, with the writer unknown.
An unverified outcome requires operator review before retrying that identity.
--override-cooldown permits starting during a recorded cooldown; shared publisher pacing still applies.`;

const QUERY_TIMEOUT_MS = 5000;
const MAX_PLAN_BYTES = 256 * 1024;
const now = () => Temporal.Now.instant().epochMilliseconds;

type TipCommand =
  { mode: "plan"; window: TipPlan["window"] } | { mode: "apply"; path: string };

type Options = {
  command: TipCommand;
  maxVariants: number;
  maxRequests: number;
  deadlineMs: number;
  resultsOut: string;
  overrideCooldown: boolean;
};

const cap = (input: string | undefined, min: number, max: number) => {
  const value = Number(input);
  return input !== undefined &&
    /^[0-9]+$/u.test(input) &&
    Number.isSafeInteger(value) &&
    value >= min &&
    value <= max
    ? value
    : undefined;
};

type RecoveryOptions = {
  command: { mode: "recover"; path: string };
  maxVariants: number;
  deadlineMs: number;
};

export const parseTipOptions = (
  args: readonly string[],
): Options | RecoveryOptions | undefined => {
  const [mode, ...rest] = args;
  const parsed = Result.try(() =>
    parseArgs({
      args: rest,
      options: {
        apply: { type: "boolean" },
        "override-cooldown": { type: "boolean" },
        from: { type: "string" },
        through: { type: "string" },
        plan: { type: "string" },
        journal: { type: "string" },
        "max-variants": { type: "string" },
        "max-requests": { type: "string" },
        "deadline-seconds": { type: "string" },
        "results-out": { type: "string" },
      },
    }),
  );
  if (parsed.isErr()) {
    return undefined;
  }
  const { values } = parsed.value;
  const maxVariants = cap(values["max-variants"], 1, MAX_TIP_VARIANTS);
  const deadlineSeconds = cap(values["deadline-seconds"], 1, 3600);
  if (maxVariants === undefined || deadlineSeconds === undefined) {
    return undefined;
  }
  if (mode === "journal-recover") {
    return values.journal &&
      values["max-requests"] === "0" &&
      values.apply !== true &&
      values["override-cooldown"] !== true &&
      values.from === undefined &&
      values.through === undefined &&
      values.plan === undefined &&
      values["results-out"] === undefined
      ? {
          command: { mode: "recover", path: values.journal },
          maxVariants,
          deadlineMs: deadlineSeconds * 1000,
        }
      : undefined;
  }
  const maxRequests = cap(values["max-requests"], 2, 3600);
  const resultsOut = values["results-out"];
  if (
    maxRequests === undefined ||
    values.journal !== undefined ||
    !resultsOut
  ) {
    return undefined;
  }
  const budgets = {
    maxVariants,
    maxRequests,
    deadlineMs: deadlineSeconds * 1000,
    resultsOut,
    overrideCooldown: values["override-cooldown"] === true,
  };
  if (
    mode === "tip-plan" &&
    values.apply !== true &&
    values.plan === undefined &&
    values.from !== undefined &&
    values.through !== undefined
  ) {
    return {
      ...budgets,
      command: {
        mode: "plan",
        window: { dateFrom: values.from, dateTo: values.through },
      },
    };
  }
  if (
    mode === "tip-apply" &&
    values.apply === true &&
    values.plan &&
    values.from === undefined &&
    values.through === undefined
  ) {
    return { ...budgets, command: { mode: "apply", path: values.plan } };
  }
  return undefined;
};

const planRecordSchema = v.object({
  type: v.literal("planned"),
  plan: tipPlanSchema,
});

const loadPlan = async (
  path: string,
): Promise<Result<TipPlan, MaintenanceJournalError>> => {
  const file = Bun.file(path);
  if (!(await file.exists()) || file.size > MAX_PLAN_BYTES) {
    return Result.err(
      new MaintenanceJournalError({
        message: "Plan file is missing or exceeds the size limit",
      }),
    );
  }
  const decoded = await Result.tryPromise({
    try: async () => {
      const { records, damage } = readJournalRecords(await file.text());
      if (damage.length !== 0 || records.at(0)?.record.type !== "plan-scope") {
        throw new MaintenanceJournalError({
          message: "Expected an intact tip-plan journal",
        });
      }
      return records.at(-1)?.record;
    },
    catch: (error) =>
      MaintenanceJournalError.is(error)
        ? error
        : new MaintenanceJournalError({
            message: "Could not read the tip-plan journal",
          }),
  });
  return decoded.andThen((record) => {
    const parsed = v.safeParse(planRecordSchema, record);
    return parsed.success
      ? Result.ok(parsed.output.plan)
      : Result.err(
          new MaintenanceJournalError({ message: "Expected a valid tip plan" }),
        );
  });
};

type TipRunCommand =
  | { mode: "plan"; window: TipPlan["window"] }
  | { mode: "apply"; window: TipPlan["window"]; plan: TipPlan };

type RunOptions = {
  command: TipRunCommand;
  signal: AbortSignal;
  deadlineMs: number;
  overrideCooldown: boolean;
  maxVariants: number;
  budget: ReturnType<typeof createMaintenanceBudget>;
  journal: Journal;
  onSettlementFailure: (error: MaintenanceJournalError) => void;
};

const readEuSource = async (ingestionDb: CaseLawScriptHandles["ingestionDb"]) =>
  (
    await ingestionDb((tx) =>
      tx
        .select({ id: caseLawSources.id })
        .from(caseLawSources)
        .where(eq(caseLawSources.adapterKey, ADAPTER_KEYS.EU_ECJ))
        .limit(1),
    )
  ).at(0);

const openReadOnlyHandles = async (signal: AbortSignal) =>
  await openCaseLawReadOnlySession({
    boundedRead: {
      signal,
      laneWaitMs: QUERY_TIMEOUT_MS,
      statementTimeoutMs: QUERY_TIMEOUT_MS,
      transactionTimeoutMs: QUERY_TIMEOUT_MS,
      idleInTransactionTimeoutMs: QUERY_TIMEOUT_MS,
      lockTimeoutMs: QUERY_TIMEOUT_MS,
    },
  });

const runWithHandles = async (
  options: RunOptions,
  { rootDb, ingestionDb }: CaseLawScriptHandles,
) => {
  const { command, signal, maxVariants, budget, journal } = options;
  const health = createScriptBackfillHealthReader({
    db: rootDb,
    tableName: "case_law_decisions",
    clock: now,
  });
  const healthy = async () => {
    signal.throwIfAborted();
    const verdict = await readReplayGate(health);
    signal.throwIfAborted();
    if (verdict.kind === "normal") {
      return true;
    }
    budget.hold();
    return false;
  };
  if (!(await healthy())) {
    return { type: "held", reason: "load" } as const;
  }
  const source = await readEuSource(ingestionDb);
  if (source === undefined) {
    return { type: "source-missing" } as const;
  }
  const sourceId = source.id;
  const shared = {
    window: command.window,
    maxVariants,
    signal,
    list: async (window: TipPlan["window"]) => {
      const listed = await Result.tryPromise(
        async () => await listEcjWindowVariants({ ...window, signal }),
      );
      if (listed.isErr()) {
        budget.assertOpen();
        throw listed.error;
      }
      budget.assertOpen();
      return listed.value;
    },
    held: async (variants: readonly EcjCelexVariant[]) =>
      await selectHeldIdentityKeys(ingestionDb, {
        identities: variants.map(ecjListingIdentity),
        sourceId,
        requireDetail: true,
      }),
  };
  if (command.mode === "plan") {
    return await runTipWindow({ ...shared, mode: "plan" });
  }
  const cleanup = await createCaseLawMaintenanceCleanupHandles({
    timeoutMs: 30_000,
    queryTimeoutMs: QUERY_TIMEOUT_MS,
  });
  const resolveSource = createSourceContractResolver(ingestionDb);
  const ingest = async (
    variant: EcjCelexVariant,
    lease: CaseLawSourceIngestionLease,
    identifyWrite: (order: bigint) => void,
    rawEvidence: TipRawEvidence,
  ): Promise<TipWriteOutcome> => {
    if (!(await healthy())) {
      signal.throwIfAborted();
      return { type: "rejected", reason: "load" };
    }
    const fetched = await fetchTipAttempt(
      lease,
      budget,
      async () =>
        await fetchDecisionsByCelex({
          celexNumbers: [variant.celex],
          languages: [variant.language],
          signal,
        }),
    );
    if (fetched.type === "publisher-server-error") {
      return fetched;
    }
    const decisions = fetched.value;
    const [decision] = decisions;
    if (decision === undefined) {
      return { type: "unavailable" };
    }
    const identity = ecjSourceDocumentId(
      variant.celex,
      variant.language.toLowerCase(),
    );
    if (
      decisions.length !== 1 ||
      identity === undefined ||
      decision.sourceDocumentId !== identity ||
      decision.isListingOnly === true ||
      decision.plainTextOutcome.type !== "accepted" ||
      decision.decisionDate === undefined ||
      decision.decisionDate < command.window.dateFrom ||
      decision.decisionDate > command.window.dateTo
    ) {
      return { type: "rejected", reason: "document-or-identity" };
    }
    if (!(await healthy())) {
      return { type: "rejected", reason: "load" };
    }
    await lease.beforeDatabaseMark();
    signal.throwIfAborted();
    const observationOrder = await allocateSourceObservationOrder({
      leaseToken: lease.leaseToken,
      scopedDb: ingestionDb,
      sourceId,
    });
    identifyWrite(observationOrder);
    return await runTipDecisionStep(
      signal,
      async () =>
        await processDecision(
          {
            input: decision,
            sourceId,
            scopedDb: fenceCaseLawSourceTransactions(
              ingestionDb,
              lease,
              rawEvidence.recordLeaseRefusal,
            ),
            rawUploadAdmission: {
              beforeUpload: async (key) => {
                await rawEvidence.recordIntent(key);
                const admitted = await Result.tryPromise({
                  try: async () => await lease.beforeDatabaseMark(),
                  catch: (error) => error,
                });
                if (admitted.isErr()) {
                  if (ConcurrentModificationError.is(admitted.error)) {
                    rawEvidence.recordLeaseRefusal();
                  }
                  throw admitted.error;
                }
              },
              onCreated: rawEvidence.recordCreated,
              onAttached: rawEvidence.recordAttached,
            },
            observationOrder,
            signal,
            s3Policy: { mode: "maintenance-strict", signal },
            observedAt: new Date(),
          },
          resolveSource,
        ),
    );
  };
  const report = await withCaseLawSourceIngestionLease(
    { scopedDb: ingestionDb, releaseDb: cleanup.ingestionDb, sourceId },
    async (lease) => {
      await refreshTipCredentials(signal);
      return await withTipAttemptJournal({
        journal,
        onSettlementFailure: options.onSettlementFailure,
        readWritten: writtenForTipSettlement(cleanup.ingestionDb, lease),
        ingest: async (variant, identifyWrite, rawEvidence) =>
          await ingest(variant, lease, identifyWrite, rawEvidence),
        work: async (attempt) =>
          await runTipWindow({
            ...shared,
            mode: "apply",
            plan: command.plan,
            ingest: async (variant) => {
              const outcome = await attempt(variant);
              if (outcome.type !== "pipeline-failed") {
                budget.assertOpen();
              }
              return outcome;
            },
            recordProof: async (reading, digest, listed) => {
              await journal({ type: "proof-reading", reading, digest, listed });
            },
            recordHeld: async (variants) => {
              await journal({ type: "skipped-held", variants });
            },
          }),
      });
    },
  );
  return report ?? ({ type: "held", reason: "source-lease" } as const);
};

const runMaintenance = async (options: RunOptions) => {
  const { command, signal, budget } = options;
  return await withPublisherRequestRateLimit({
    gateId: "cellar-eu",
    requestsPerSecond: 1,
    controls: budget.controls,
    operation: async () => {
      const cooldown = await publisherStartHold(options.overrideCooldown, now);
      if (cooldown !== null) {
        return cooldown;
      }
      if (command.mode === "plan") {
        const handles = await openReadOnlyHandles(signal);
        return await runWithHandles(options, handles);
      }
      const entered = await enterCaseLawMaintenanceLane({
        mode: "bounded",
        laneWaitMs: Math.min(options.deadlineMs, QUERY_TIMEOUT_MS),
        workTimeoutMs: options.deadlineMs,
        signal,
        statementTimeout: QUERY_TIMEOUT_MS,
        lockTimeout: QUERY_TIMEOUT_MS,
        work: async (handles) => await runWithHandles(options, handles),
      });
      return entered.status === "ran"
        ? entered.value
        : ({ type: "held", reason: "maintenance-lane" } as const);
    },
  });
};

export const runTipDecisionStep = async (
  signal: AbortSignal,
  process: () => ReturnType<typeof processDecision>,
): Promise<TipWriteOutcome> => {
  const attempted = await Result.tryPromise({
    try: process,
    catch: (error) => error,
  });
  if (attempted.isErr()) {
    signal.throwIfAborted();
    return { type: "pipeline-failed", reason: errorTag(attempted.error) };
  }
  const written = attempted.value;
  if (written.isErr()) {
    return { type: "pipeline-failed", reason: errorTag(written.error) };
  }
  return written.value.status === PROCESS_DECISION_STATUS.COMPLETE
    ? { type: "processed" }
    : { type: "pipeline-failed", reason: written.value.reason };
};

export const refreshTipCredentials = async (
  signal: AbortSignal,
  refreshSource = refreshS3,
  refreshCorpus = refreshCorpusS3,
) => {
  signal.throwIfAborted();
  await refreshSource({ mode: "maintenance-strict", signal });
  signal.throwIfAborted();
  await refreshCorpus({ mode: "maintenance-strict", signal });
  signal.throwIfAborted();
};

export const summarizeMaintenance = <T extends { type: string }>(
  result: Result<T, unknown>,
  stop: ReturnType<ReturnType<typeof createMaintenanceBudget>["stopped"]>,
  settlementFailure?: MaintenanceJournalError,
) => {
  const failure =
    settlementFailure ??
    (result.isErr() &&
    MaintenanceJournalError.is(result.error) &&
    result.error.reason === "settlement-write-failed"
      ? result.error
      : undefined);
  if (failure !== undefined) {
    return {
      type: "failed",
      step: "journal-settlement",
      reason: "journal-settlement-failed",
      attemptId: failure.attemptId,
      previousStop: stop,
      ...(failure.pipelineFailure === undefined
        ? {}
        : { pipelineFailure: failure.pipelineFailure }),
    } as const;
  }
  if (result.isOk() && result.value.type === "failed") {
    return result.value;
  }
  return stop ?? (result.isOk() ? result.value : ({ type: "failed" } as const));
};

export const maintenanceExitCode = (type: string): number =>
  type === "planned" || type === "complete" || type === "variant-budget"
    ? 0
    : 1;

export const reportMaintenance = async (
  report: { type: string; reason?: string; requests: number },
  result: Result<unknown, unknown>,
  journal: Journal,
  apply: boolean,
) => {
  const line = JSON.stringify(report);
  const settlementFailed = report.reason === "journal-settlement-failed";
  if (settlementFailed) {
    console.error(line);
  }
  try {
    await journal(report);
    if (apply) {
      await journal({ type: "journal-stop" });
    }
  } catch (error) {
    if (!settlementFailed) {
      throw error;
    }
  } finally {
    console.log(line);
  }
  if (!settlementFailed && result.isErr() && report.type === "failed") {
    throw result.error;
  }
  return maintenanceExitCode(report.type);
};

const runJournalRecovery = async (
  options: RecoveryOptions,
  signal: AbortSignal,
) => {
  const openSource = async () => {
    const { ingestionDb } = await openReadOnlyHandles(signal);
    const source = await readEuSource(ingestionDb);
    if (source === undefined) {
      throw new MaintenanceJournalError({
        message: "EU maintenance source is unavailable",
      });
    }
    return { ingestionDb, sourceId: source.id };
  };
  let database: ReturnType<typeof openSource> | undefined;
  const report = await recoverJournal({
    path: options.command.path,
    maxVariants: options.maxVariants,
    signal,
    readHeld: async (variants) => {
      const { ingestionDb, sourceId } = await (database ??= openSource());
      return await selectHeldIdentityKeys(ingestionDb, {
        identities: variants.map(ecjListingIdentity),
        sourceId,
        requireDetail: true,
      });
    },
  });
  console.log(JSON.stringify(report));
  return report.type === "damaged-header" ? 1 : 0;
};

export const runEuEcjMaintenance = async (args: readonly string[]) => {
  if (args.length === 1 && (args[0] === "--help" || args[0] === "-h")) {
    console.log(USAGE);
    return 0;
  }
  const options = parseTipOptions(args);
  if (options === undefined) {
    console.error(USAGE);
    return 2;
  }
  const interrupted = new AbortController();
  const interrupt = () => interrupted.abort();
  const signal = AbortSignal.any([
    interrupted.signal,
    AbortSignal.timeout(options.deadlineMs),
  ]);
  process.on("SIGINT", interrupt);
  process.on("SIGTERM", interrupt);
  try {
    if (!("resultsOut" in options)) {
      return await runJournalRecovery(options, signal);
    }
    let command: TipRunCommand;
    if (options.command.mode === "plan") {
      command = options.command;
    } else {
      const loaded = await loadPlan(options.command.path);
      if (loaded.isErr()) {
        throw loaded.error;
      }
      const plan = loaded.value;
      command = { mode: "apply", window: plan.window, plan };
    }
    if (
      !isClosedTipWindow(
        command.window,
        Temporal.Now.plainDateISO("UTC").toString(),
      )
    ) {
      console.error("Expected a closed range inside one UTC calendar month.");
      return 2;
    }
    const file = await createJournal(options.resultsOut);
    try {
      const journal = appendJournal(file);
      await journal({
        type: command.mode === "apply" ? "apply-scope" : "plan-scope",
        window: command.window,
        overrideCooldown: options.overrideCooldown,
        ...(command.mode === "apply"
          ? {
              plannedDigest: command.plan.identityDigest,
              candidates: command.plan.candidates,
              owner: journalOwner(),
            }
          : {}),
      });
      const budget = createMaintenanceBudget(signal, options.maxRequests, now);
      let settlementFailure: MaintenanceJournalError | undefined;
      const result = await Result.tryPromise({
        try: async () =>
          await runMaintenance({
            command,
            signal,
            deadlineMs: options.deadlineMs,
            maxVariants: options.maxVariants,
            overrideCooldown: options.overrideCooldown,
            budget,
            journal,
            onSettlementFailure: (error) => {
              settlementFailure = error;
            },
          }),
        catch: (error) => error,
      });
      const summary = summarizeMaintenance(
        result,
        budget.stopped(),
        settlementFailure,
      );
      return await reportMaintenance(
        { ...summary, requests: budget.requests() },
        result,
        journal,
        command.mode === "apply",
      );
    } finally {
      await file.close();
    }
  } finally {
    process.off("SIGINT", interrupt);
    process.off("SIGTERM", interrupt);
  }
};

if (import.meta.main) {
  await runScriptWithErrorOutput(async () =>
    process.exit(await runEuEcjMaintenance(process.argv.slice(2))),
  );
}
