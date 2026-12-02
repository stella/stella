import { Result } from "better-result";
import { eq } from "drizzle-orm";
import { open } from "node:fs/promises";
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
import {
  type CaseLawSourceIngestionLease,
  withCaseLawSourceIngestionLease,
} from "@/api/lib/legal-search/case-law-source-ingestion-lease";
import { refreshCorpusS3, refreshS3 } from "@/api/lib/s3";
import {
  isClosedTipWindow,
  runTipWindow,
  type TipPlan,
  tipPlanSchema,
  type TipWriteOutcome,
} from "@/api/scripts/eu-ecj-maintenance/tip";
import { readReplayGate } from "@/api/scripts/replay-tick-command";

const USAGE = `Usage: legal-atlas run eu-ecj-refetch --maintenance <mode> [options]
  tip-plan --from YYYY-MM-DD --through YYYY-MM-DD
  tip-apply --plan <tip-plan results file> --apply
Both require --max-variants <1..500> --max-requests <2..3600>
--deadline-seconds <1..3600> --results-out <new file>.
Date windows are inclusive, within one UTC calendar month, and exclude today.
The apply command rechecks both the publisher proof and held identities.`;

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

export const parseTipOptions = (
  args: readonly string[],
): Options | undefined => {
  const [mode, ...rest] = args;
  const parsed = Result.try(() =>
    parseArgs({
      args: rest,
      options: {
        apply: { type: "boolean" },
        from: { type: "string" },
        through: { type: "string" },
        plan: { type: "string" },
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
  const maxVariants = cap(values["max-variants"], 1, 500);
  const maxRequests = cap(values["max-requests"], 2, 3600);
  const deadlineSeconds = cap(values["deadline-seconds"], 1, 3600);
  const resultsOut = values["results-out"];
  if (
    maxVariants === undefined ||
    maxRequests === undefined ||
    deadlineSeconds === undefined ||
    !resultsOut
  ) {
    return undefined;
  }
  const budgets = {
    maxVariants,
    maxRequests,
    deadlineMs: deadlineSeconds * 1000,
    resultsOut,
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

const loadPlan = async (path: string): Promise<Result<TipPlan, string>> => {
  const file = Bun.file(path);
  if (!(await file.exists()) || file.size > MAX_PLAN_BYTES) {
    return Result.err("Plan file is missing or exceeds the size limit.");
  }
  const decoded = await Result.tryPromise({
    try: async (): Promise<unknown> => await file.json(),
    catch: () => "Could not read the plan file as JSON.",
  });
  return decoded.andThen((value) => {
    const parsed = v.safeParse(planRecordSchema, value);
    return parsed.success
      ? Result.ok(parsed.output.plan)
      : Result.err("Expected a valid tip plan.");
  });
};

type TipRunCommand =
  | { mode: "plan"; window: TipPlan["window"] }
  | { mode: "apply"; window: TipPlan["window"]; plan: TipPlan };

type Stop =
  | { type: "cancelled" }
  | { type: "deadline" }
  | { type: "held"; reason: "load" | "maintenance-lane" | "source-lease" }
  | { type: "publisher-refusal"; retryAt: number }
  | { type: "request-budget" };

export const createMaintenanceBudget = (
  signal: AbortSignal,
  maxRequests: number,
) => {
  let stop: Stop | undefined;
  let requests = 0;
  const stopped = (): Stop | undefined => {
    if (stop !== undefined) {
      return stop;
    }
    if (signal.aborted) {
      return signal.reason instanceof DOMException &&
        signal.reason.name === "TimeoutError"
        ? { type: "deadline" }
        : { type: "cancelled" };
    }
    return undefined;
  };
  const check = () => {
    const reason = stopped();
    return reason === undefined ? Result.ok() : Result.err(reason);
  };
  return {
    stopped,
    assertOpen: () => {
      const reason = stopped();
      if (reason !== undefined) {
        throw reason;
      }
    },
    requests: () => requests,
    hold: () => {
      stop = { type: "held", reason: "load" };
    },
    controls: {
      retry: "durable" as const,
      check: async () => check(),
      checkBeforeSend: check,
      chargeRequest: async () => {
        if (requests >= maxRequests) {
          stop = { type: "request-budget" };
          return Result.err(stop);
        }
        requests++;
        return Result.ok();
      },
      onRefusal: (retryAt: number) => {
        stop = { type: "publisher-refusal", retryAt };
      },
      raiseFailure: (failure: unknown): never => {
        throw failure;
      },
    },
  };
};

type Journal = (record: unknown) => Promise<void>;
type RunOptions = {
  command: TipRunCommand;
  signal: AbortSignal;
  maxVariants: number;
  budget: ReturnType<typeof createMaintenanceBudget>;
  journal: Journal;
};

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
  const source = (
    await ingestionDb((tx) =>
      tx
        .select({ id: caseLawSources.id })
        .from(caseLawSources)
        .where(eq(caseLawSources.adapterKey, ADAPTER_KEYS.EU_ECJ))
        .limit(1),
    )
  ).at(0);
  if (source === undefined) {
    return { type: "source-missing" } as const;
  }
  const sourceId = source.id;
  const shared = {
    window: command.window,
    maxVariants,
    signal,
    list: async (window: TipPlan["window"]) => {
      const variants = await listEcjWindowVariants({ ...window, signal });
      budget.assertOpen();
      return variants;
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
  ): Promise<TipWriteOutcome> => {
    if (!(await healthy())) {
      signal.throwIfAborted();
      return { type: "rejected", reason: "load" };
    }
    await journal({ type: "started", variant });
    const decisions = await lease.beforeRemoteEffect(
      async () =>
        await fetchDecisionsByCelex({
          celexNumbers: [variant.celex],
          languages: [variant.language],
          signal,
        }),
    );
    budget.assertOpen();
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
    const written = await processDecision(
      {
        input: decision,
        sourceId,
        scopedDb: ingestionDb,
        observationOrder,
        signal,
        observedAt: new Date(),
      },
      resolveSource,
    );
    return written.isOk() &&
      written.value.status === PROCESS_DECISION_STATUS.COMPLETE
      ? { type: "processed" }
      : { type: "rejected", reason: "ingestion-pipeline" };
  };
  const report = await withCaseLawSourceIngestionLease(
    { scopedDb: ingestionDb, releaseDb: cleanup.ingestionDb, sourceId },
    async (lease) => {
      await refreshS3();
      await refreshCorpusS3();
      return await runTipWindow({
        ...shared,
        mode: "apply",
        plan: command.plan,
        ingest: async (variant) => await ingest(variant, lease),
        record: async (variant, outcome) => {
          await journal({ type: "variant", variant, outcome });
          budget.assertOpen();
        },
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
      if (command.mode === "plan") {
        const handles = await openCaseLawReadOnlySession({
          boundedRead: {
            signal,
            laneWaitMs: QUERY_TIMEOUT_MS,
            statementTimeoutMs: QUERY_TIMEOUT_MS,
            transactionTimeoutMs: QUERY_TIMEOUT_MS,
            idleInTransactionTimeoutMs: QUERY_TIMEOUT_MS,
            lockTimeoutMs: QUERY_TIMEOUT_MS,
          },
        });
        return await runWithHandles(options, handles);
      }
      const entered = await enterCaseLawMaintenanceLane({
        mode: "periodic",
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
  process.once("SIGINT", interrupt);
  process.once("SIGTERM", interrupt);
  try {
    let command: TipRunCommand;
    if (options.command.mode === "plan") {
      command = options.command;
    } else {
      const loaded = await loadPlan(options.command.path);
      if (loaded.isErr()) {
        console.error("Expected a valid bounded tip plan file.");
        return 2;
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
    const file = await open(options.resultsOut, "wx", 0o600);
    try {
      const journal: Journal = async (record) => {
        await file.writeFile(`${JSON.stringify(record)}\n`);
      };
      const budget = createMaintenanceBudget(signal, options.maxRequests);
      const result = await Result.tryPromise(
        async () =>
          await runMaintenance({
            command,
            signal,
            maxVariants: options.maxVariants,
            budget,
            journal,
          }),
      );
      const summary =
        budget.stopped() ??
        (result.isOk() ? result.value : { type: "failed" as const });
      const report = { ...summary, requests: budget.requests() };
      await journal(report);
      console.log(JSON.stringify(report));
      if (result.isErr() && summary.type === "failed") {
        throw result.error;
      }
      return summary.type === "planned" ||
        summary.type === "complete" ||
        summary.type === "variant-budget"
        ? 0
        : 1;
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
