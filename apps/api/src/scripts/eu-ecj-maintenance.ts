import { Result } from "better-result";
import { eq } from "drizzle-orm";
import { parseArgs } from "node:util";
import * as v from "valibot";

import { withPublisherRequestRateLimit } from "@stll/case-law-adapters/publisher-policy";
import { ADAPTER_KEYS } from "@stll/case-law-ingestion-core/case-law-consts";
import type { RegisteredPublisherGate } from "@stll/case-law-ingestion-core/publisher-request-gate-hook";
import { runScriptWithErrorOutput } from "@stll/errors/script-error";
import { Temporal } from "@stll/time";

import { createScriptBackfillHealthReader } from "@/api/db/backfill-runtime";
import { caseLawSources } from "@/api/db/schema";
import {
  ECJ_LANGUAGES,
  type EcjCelexVariant,
  ecjListingIdentity,
  ecjSourceDocumentId,
  isValidCelex,
  listEcjWindowVariants,
  readDecisionsByCelex,
} from "@/api/handlers/case-law/ingestion/adapters/eu-ecj";
import { processDecision } from "@/api/handlers/case-law/ingestion/pipeline/decision";
import { withPublisherPartSource } from "@/api/handlers/case-law/ingestion/pipeline/held-publisher-part";
import { createSourceContractResolver } from "@/api/handlers/case-law/ingestion/pipeline/source-contract";
import { allocateSourceObservationOrder } from "@/api/handlers/case-law/ingestion/pipeline/source-observation";
import { selectHeldIdentityKeys } from "@/api/handlers/case-law/ingestion/reconciliation-engine";
import type { SafeId } from "@/api/lib/branded-types";
import {
  type CaseLawScriptHandles,
  createCaseLawMaintenanceCleanupHandles,
  enterCaseLawMaintenanceLane,
  failOverranMaintenancePass,
  openCaseLawReadOnlySession,
} from "@/api/lib/case-law/maintenance-lane";
import {
  type CaseLawSourceIngestionLease,
  withCaseLawSourceIngestionLease,
} from "@/api/lib/legal-search/case-law-source-ingestion-lease";
import { registerSharedPublisherGate } from "@/api/lib/rate-limit/publisher-request-gate";
import { refreshCorpusS3, refreshS3 } from "@/api/lib/s3";
import {
  createMaintenanceBudget,
  fetchTipAttempt,
  publisherStartHold,
} from "@/api/scripts/eu-ecj-maintenance/budget";
import {
  fenceCaseLawSourceTransactions,
  maintenanceRawUploadAdmission,
  recoverJournal,
  runTipDecisionStep,
  type TipRawEvidence,
  validateQuarantineResume,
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
  type QuarantineMirrorReport,
  type QuarantinePlan,
  quarantinePlanDigest,
  quarantinePlanSchema,
  runQuarantineReplay,
} from "@/api/scripts/eu-ecj-maintenance/quarantine";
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
  quarantine-replay --celex <id> [--plan <quarantine results file> --apply]
    --max-variants <1..24> --max-requests 0 --deadline-seconds <1..3600>
    --results-out <new file>
    Use --resume-journal <prior apply results file> to resume the same plan.
    Already-at-target means readable with the same content hash. Only writes
    settled in this run count toward promotedThisRun.
    promotedThisRun + alreadyAtTarget + planChanged + failed = planned.
    postCommitFailures counts confirmed promotions with a later pipeline failure.
    remaining is a separate final count of all quarantined versions of the
    document. It can include failed and unplanned versions.
    Plans list thrown reparses under notApplicable. Those rows are skipped.
    pendingMirrors counts this run's writes still pending at the final read.
    pendingMirrorsUnknown counts attempted writes whose mirror state could not be read.
  journal-recover --journal <inactive apply results file> --max-variants <1..500>
    --max-requests 0 --deadline-seconds <1..3600>
Date windows are inclusive, within one UTC calendar month, and exclude today.
The apply command rechecks both the publisher proof and held identities.
After an interrupted apply, confirm the writer has stopped, then recover the
same results file before a new apply. Recovery appends evidence for a torn
final frame. Quarantine resume accepts a torn tail or a torn frame immediately
followed by matching recovery evidence. Keep journals on persistent local disk.
Use a disk that survives the run. Network and temporary filesystems are unsuitable.
The file lock is advisory among this tool's own processes.
Recovery appends held-state evidence using read-only database access.
A held-at-recovery outcome establishes present state, with the writer unknown.
An unverified outcome requires operator review before retrying that identity.
--override-cooldown permits starting during a recorded cooldown; shared publisher pacing still applies.`;

const QUERY_TIMEOUT_MS = 5000;
const MAX_PLAN_BYTES = 256 * 1024;
const now = () => Temporal.Now.instant().epochMilliseconds;

export { runTipDecisionStep };

type QuarantineCommand =
  | { mode: "plan"; celex: string }
  | { mode: "apply"; celex: string; path: string; resumeJournal?: string };

type MaintenanceCommand =
  | { mode: "plan"; window: TipPlan["window"] }
  | { mode: "apply"; path: string }
  | QuarantineCommand;

type Options = {
  command: MaintenanceCommand;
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

const parseQuarantineCommand = (
  values: {
    celex?: string | undefined;
    apply?: boolean | undefined;
    from?: string | undefined;
    through?: string | undefined;
    plan?: string | undefined;
    "resume-journal"?: string | undefined;
    "override-cooldown"?: boolean | undefined;
  },
  maxVariants: number,
  maxRequests: number,
): QuarantineCommand | undefined => {
  const { celex } = values;
  if (
    celex === undefined ||
    !isValidCelex(celex) ||
    maxVariants > ECJ_LANGUAGES.length ||
    maxRequests !== 0 ||
    values.from !== undefined ||
    values.through !== undefined ||
    values["override-cooldown"] === true
  ) {
    return undefined;
  }
  const resumeJournal = values["resume-journal"];
  if (values.apply === true) {
    return values.plan
      ? {
          mode: "apply",
          celex,
          path: values.plan,
          ...(resumeJournal === undefined ? {} : { resumeJournal }),
        }
      : undefined;
  }
  return values.plan === undefined && resumeJournal === undefined
    ? { mode: "plan", celex }
    : undefined;
};

const parseTipCommand = (
  mode: string | undefined,
  values: {
    apply?: boolean | undefined;
    from?: string | undefined;
    through?: string | undefined;
    plan?: string | undefined;
  },
): Exclude<MaintenanceCommand, QuarantineCommand> | undefined => {
  if (
    mode === "tip-plan" &&
    values.apply !== true &&
    values.plan === undefined &&
    values.from !== undefined &&
    values.through !== undefined
  ) {
    return {
      mode: "plan",
      window: { dateFrom: values.from, dateTo: values.through },
    };
  }
  if (
    mode === "tip-apply" &&
    values.apply === true &&
    values.plan &&
    values.from === undefined &&
    values.through === undefined
  ) {
    return { mode: "apply", path: values.plan };
  }
  return undefined;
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
        celex: { type: "string" },
        through: { type: "string" },
        plan: { type: "string" },
        journal: { type: "string" },
        "resume-journal": { type: "string" },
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
      values.celex === undefined &&
      values.from === undefined &&
      values.through === undefined &&
      values.plan === undefined &&
      values["resume-journal"] === undefined &&
      values["results-out"] === undefined
      ? {
          command: { mode: "recover", path: values.journal },
          maxVariants,
          deadlineMs: deadlineSeconds * 1000,
        }
      : undefined;
  }
  const maxRequests = cap(values["max-requests"], 0, 3600);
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
  if (mode === "quarantine-replay") {
    const command = parseQuarantineCommand(values, maxVariants, maxRequests);
    return command === undefined ? undefined : { ...budgets, command };
  }
  if (
    values.celex !== undefined ||
    values["resume-journal"] !== undefined ||
    maxRequests < 2
  ) {
    return undefined;
  }
  const command = parseTipCommand(mode, values);
  return command === undefined ? undefined : { ...budgets, command };
};

const planRecordSchema = v.variant("type", [
  v.object({ type: v.literal("planned"), plan: tipPlanSchema }),
  v.object({
    type: v.literal("quarantine-planned"),
    plan: quarantinePlanSchema,
  }),
]);

const loadPlan = async (
  command: Extract<MaintenanceCommand, { mode: "apply" }>,
): Promise<
  Result<v.InferOutput<typeof planRecordSchema>, MaintenanceJournalError>
> => {
  const { path } = command;
  const expectedScope =
    "celex" in command ? "quarantine-plan-scope" : "plan-scope";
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
      const scope = records.at(0)?.record;
      if (
        damage.length !== 0 ||
        scope?.type !== expectedScope ||
        ("celex" in command && scope["celex"] !== command.celex)
      ) {
        throw new MaintenanceJournalError({
          message:
            "Expected an intact plan journal matching the requested scope",
        });
      }
      return records.at(-1)?.record;
    },
    catch: (error) =>
      MaintenanceJournalError.is(error)
        ? error
        : new MaintenanceJournalError({
            message: "Could not read the plan journal",
          }),
  });
  return decoded.andThen((record) => {
    const parsed = v.safeParse(planRecordSchema, record);
    return parsed.success
      ? Result.ok(parsed.output)
      : Result.err(
          new MaintenanceJournalError({
            message: "Expected a valid maintenance plan",
          }),
        );
  });
};

type RunCommand =
  | { mode: "plan"; window: TipPlan["window"] }
  | { mode: "apply"; window: TipPlan["window"]; plan: TipPlan }
  | { mode: "plan"; celex: string }
  | {
      mode: "apply";
      celex: string;
      plan: QuarantinePlan;
      resumeJournal?: string;
    };

type RunOptions = {
  publisherGate: RegisteredPublisherGate;
  command: RunCommand;
  signal: AbortSignal;
  deadlineMs: number;
  overrideCooldown: boolean;
  maxVariants: number;
  budget: ReturnType<typeof createMaintenanceBudget>;
  journal: Journal;
  onSettlementFailure: (error: MaintenanceJournalError) => void;
  onQuarantineMirrorReport: (report: QuarantineMirrorReport) => void;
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
    reads: { listedFor: "src/scripts/eu-ecj-maintenance.ts" },
    boundedRead: {
      signal,
      laneWaitMs: QUERY_TIMEOUT_MS,
      statementTimeoutMs: QUERY_TIMEOUT_MS,
      transactionTimeoutMs: QUERY_TIMEOUT_MS,
      idleInTransactionTimeoutMs: QUERY_TIMEOUT_MS,
      lockTimeoutMs: QUERY_TIMEOUT_MS,
    },
  });

const runQuarantineWithHandles = async (
  options: RunOptions & { command: Extract<RunCommand, { celex: string }> },
  ingestionDb: CaseLawScriptHandles["ingestionDb"],
  sourceId: SafeId<"caseLawSource">,
  healthy: () => Promise<boolean>,
) => {
  const { command, maxVariants, signal, journal, onSettlementFailure } =
    options;
  const inputs = {
    celex: command.celex,
    sourceId,
    ingestionDb,
    maxVariants,
    signal,
    healthy,
    journal,
  };
  if (command.mode === "plan") {
    return await runQuarantineReplay({ ...inputs, mode: "plan" });
  }
  if (maxVariants !== command.plan.maxVariants) {
    return {
      type: "quarantine-plan-cap-changed",
      plannedCap: command.plan.maxVariants,
      maxVariants,
    } as const;
  }
  signal.throwIfAborted();
  const cleanup = await createCaseLawMaintenanceCleanupHandles({
    timeoutMs: 30_000,
    queryTimeoutMs: QUERY_TIMEOUT_MS,
  });
  const report = await withCaseLawSourceIngestionLease(
    {
      scopedDb: ingestionDb,
      releaseDb: cleanup.ingestionDb,
      sourceId: inputs.sourceId,
    },
    async (lease) =>
      await runQuarantineReplay({
        ...inputs,
        mode: "apply",
        plan: command.plan,
        lease,
        cleanupDb: cleanup.ingestionDb,
        onSettlementFailure,
        resume: command.resumeJournal !== undefined,
        onMirrorReport: options.onQuarantineMirrorReport,
      }),
  );
  return report ?? ({ type: "held", reason: "source-lease" } as const);
};

const runWithHandles = async (
  options: RunOptions,
  { rootDb, ingestionDb }: CaseLawScriptHandles,
) => {
  const { command, publisherGate, signal, maxVariants, budget, journal } =
    options;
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
  if ("celex" in command) {
    return await runQuarantineWithHandles(
      { ...options, command },
      ingestionDb,
      source.id,
      healthy,
    );
  }
  const sourceId = source.id;
  const shared = {
    window: command.window,
    maxVariants,
    signal,
    list: async (window: TipPlan["window"]) => {
      const listed = await Result.tryPromise(
        async () =>
          await listEcjWindowVariants({ ...window, publisherGate, signal }),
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
        await withPublisherPartSource(
          ingestionDb,
          sourceId,
          async () =>
            await readDecisionsByCelex({
              publisherGate,
              celexNumbers: [variant.celex],
              languages: [variant.language],
              signal,
            }),
        ),
    );
    if (fetched.type === "publisher-part-held") {
      return { type: "rejected", reason: "publisher-part-held" };
    }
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
            rawUploadAdmission: maintenanceRawUploadAdmission(
              lease,
              rawEvidence,
            ),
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
      if (!("celex" in command)) {
        const cooldown = await publisherStartHold(
          options.overrideCooldown,
          now,
        );
        if (cooldown !== null) {
          return cooldown;
        }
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
      if (entered.status === "overran") {
        return failOverranMaintenancePass(entered);
      }
      return entered.status === "ran"
        ? entered.value
        : ({ type: "held", reason: "maintenance-lane" } as const);
    },
  });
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
  if (
    stop?.type === "held" &&
    result.isOk() &&
    result.value.type === "held" &&
    "alreadyAtTarget" in result.value
  ) {
    return result.value;
  }
  return stop ?? (result.isOk() ? result.value : ({ type: "failed" } as const));
};

export const maintenanceExitCode = (type: string): number =>
  type === "planned" ||
  type === "complete" ||
  type === "variant-budget" ||
  type === "quarantine-planned" ||
  type === "quarantine-complete"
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

const resolveRunCommand = async (
  command: MaintenanceCommand,
): Promise<RunCommand> => {
  if (command.mode === "plan") {
    return command;
  }
  const loaded = await loadPlan(command);
  if (loaded.isErr()) {
    throw loaded.error;
  }
  const { value } = loaded;
  if ("celex" in command) {
    if (
      value.type === "quarantine-planned" &&
      value.plan.celex === command.celex
    ) {
      return {
        mode: "apply",
        celex: command.celex,
        plan: value.plan,
        ...(command.resumeJournal === undefined
          ? {}
          : { resumeJournal: command.resumeJournal }),
      };
    }
    throw new MaintenanceJournalError({
      message: "Expected a quarantine plan for the requested CELEX",
    });
  }
  if (value.type === "planned") {
    return { mode: "apply", window: value.plan.window, plan: value.plan };
  }
  throw new MaintenanceJournalError({ message: "Expected a tip plan" });
};

const journalScope = (command: RunCommand, overrideCooldown: boolean) => {
  if ("celex" in command) {
    return {
      type:
        command.mode === "apply"
          ? "quarantine-apply-scope"
          : "quarantine-plan-scope",
      celex: command.celex,
      ...(command.mode === "apply"
        ? {
            candidates: command.plan.candidates,
            owner: journalOwner(),
            planDigest: quarantinePlanDigest(command.plan),
          }
        : {}),
    };
  }
  return {
    type: command.mode === "apply" ? "apply-scope" : "plan-scope",
    window: command.window,
    overrideCooldown,
    ...(command.mode === "apply"
      ? {
          plannedDigest: command.plan.identityDigest,
          candidates: command.plan.candidates,
          owner: journalOwner(),
        }
      : {}),
  };
};

export const runEuEcjMaintenance = async (
  args: readonly string[],
  publisherGate: RegisteredPublisherGate,
) => {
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
    const command = await resolveRunCommand(options.command);
    if (
      command.mode === "apply" &&
      "celex" in command &&
      command.resumeJournal !== undefined
    ) {
      await validateQuarantineResume(command.resumeJournal, {
        celex: command.celex,
        planDigest: quarantinePlanDigest(command.plan),
      });
      signal.throwIfAborted();
    }
    if (
      "window" in command &&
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
      await journal(journalScope(command, options.overrideCooldown));
      const budget = createMaintenanceBudget(signal, options.maxRequests, now);
      let settlementFailure: MaintenanceJournalError | undefined;
      let quarantineMirror: QuarantineMirrorReport | undefined;
      const result = await Result.tryPromise({
        try: async () =>
          await runMaintenance({
            publisherGate,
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
            onQuarantineMirrorReport: (report) => {
              quarantineMirror = report;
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
        { ...summary, ...quarantineMirror, requests: budget.requests() },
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
  const publisherGate = registerSharedPublisherGate();
  await runScriptWithErrorOutput(async () =>
    process.exit(
      await runEuEcjMaintenance(process.argv.slice(2), publisherGate),
    ),
  );
}
