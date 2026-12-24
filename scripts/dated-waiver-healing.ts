import {
  Panic,
  panic,
  Result,
  TaggedError,
  UnhandledException,
} from "better-result";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import * as v from "valibot";

import { attachTestProcessShutdown } from "../packages/scripts/src/process-shutdown";
import { borrowDependencies } from "./borrowed-dependencies";
import { waiverKey } from "./dated-waiver-core";
import {
  createPrivateTaskSink,
  type FixEvidence,
  probeSourceFingerprint,
  type RemovalAssessment,
} from "./dated-waiver-fix-task";
import {
  AUTOMATIC_REMOVAL_ALLOWED,
  createDocumentationPhase,
  createProbeBudget,
  type CutOffProbe,
  PROBE_TIMEOUT_MS,
  ProbeInterruptedError,
  type ProbeResult,
  removeWaiver,
  runWaiverProbe,
  timedOutSample,
} from "./dated-waiver-probes";
import {
  githubRequest,
  listRemovalProposals,
  orphanRemovalProposals,
  type PublishedRemoval,
  publishRemoval,
  type RemovalProposal,
  RENEWAL_BRANCH,
  renewalProposalOpen,
  retireRemoval,
  validateRemovalModules,
  WaiverPublishError,
  WaiverPublishFailures,
} from "./dated-waiver-publish";
import {
  planDocRenewal,
  renderRenewalEvidence,
  type RenewalPlan,
  type RenewalRecord,
} from "./dated-waiver-renewal";
import { trackedPolicyFiles } from "./dated-waiver-tracked-files";
import {
  type DatedWaiver,
  DAY_MS,
  DOC_SOURCE_FILE,
  dueWaivers,
  expiryInstant,
  loadWaivers,
} from "./dated-waivers";

const OUTPUT_LIMIT = 24_000;
const root = path.resolve(import.meta.dir, "..");

export class HealingError extends TaggedError("HealingError")<{
  message: string;
}> {}

export type HealingEntry = {
  entry: DatedWaiver;
  outcome:
    | { status: "expired" | "unavailable" }
    | {
        // absent: a documentation waiver whose every sample confirmed that
        // its llms.txt is still missing, so the waiver can be renewed.
        status: "green" | "red" | "absent";
        evidence: FixEvidence;
        files: Record<string, string>;
        baseFiles: Record<string, string>;
      };
};
type HealingReport = {
  sha: string;
  observedAt: string;
  entries: HealingEntry[];
  failures: HealingFailureSummary[];
};
export type HealingActions = {
  openRemoval: (
    record: HealingEntry & {
      outcome: Extract<HealingEntry["outcome"], { evidence: FixEvidence }>;
    },
  ) => Promise<PublishedRemoval | undefined>;
  armRemoval: (removal: PublishedRemoval) => Promise<void>;
  retireRemoval: (entry: DatedWaiver) => Promise<void>;
  assessRemoval: (
    entry: DatedWaiver,
    evidence: FixEvidence,
  ) => Promise<RemovalAssessment>;
  resolveFixTask: (entry: DatedWaiver, evidence: FixEvidence) => Promise<void>;
  openFixTask: (
    entry: DatedWaiver,
    evidence: FixEvidence,
  ) => Promise<{ number: number; state: "open" | "closed" }>;
  findTask: (
    entry: DatedWaiver,
  ) => Promise<{ number: number; state: "open" | "closed" } | undefined>;
  alertExpiry: (task: {
    number: number;
    state: "open" | "closed";
  }) => Promise<void>;
};
const FAILURE_STAGES = {
  probe: "probe",
  evidence: "evidence",
  openFixTask: "openFixTask",
  findTask: "findTask",
  alertExpiry: "alertExpiry",
  retireRemoval: "retireRemoval",
  assessRemoval: "assessRemoval",
  openRemoval: "openRemoval",
  resolveFixTask: "resolveFixTask",
  armRemoval: "armRemoval",
  renewal: "renewal",
  settleTasks: "settleTasks",
} as const satisfies Record<
  keyof HealingActions | "probe" | "evidence" | "renewal" | "settleTasks",
  string
>;
// Renewal is one proposal per run, so its failures carry one fixed key.
export const RENEWAL_FAILURE_KEY = "evidence-renewal";
// Closing settled tasks is one pass per run.
export const SETTLE_FAILURE_KEY = "evidence-tasks";
export type HealingFailure = {
  key: string;
  stage: keyof typeof FAILURE_STAGES;
  cause: unknown;
};
type HealingFailureSummary = Pick<HealingFailure, "key" | "stage">;
/** A probe whose command never ran or was cut off by the time it shares. */
export class ProbeUnansweredError extends TaggedError("ProbeUnansweredError")<{
  message: string;
  /** The longest turn one of its attempts was given. */
  turnMs: number;
}> {}

export class HealingRunError extends TaggedError("HealingRunError")<{
  message: string;
  failures: HealingFailure[];
}> {}

type HealEntryOptions = {
  record: HealingEntry;
  actions: HealingActions;
  now: Date;
  failures: HealingFailure[];
};
const healEntry = async ({
  record: { entry, outcome },
  actions,
  now,
  failures,
}: HealEntryOptions): Promise<void> => {
  const attempt = async <T>(
    stage: HealingFailure["stage"],
    action: () => T | Promise<T>,
  ) => {
    const result = await Result.tryPromise({
      try: async () => await action(),
      catch: (cause) => cause,
    });
    if (Result.isError(result)) {
      failures.push({ key: waiverKey(entry), stage, cause: result.error });
    }
    return result;
  };
  // A side effect whose failure `attempt` has already recorded; healing goes on,
  // so callers may ignore whether it succeeded.
  const effect = async (
    stage: HealingFailure["stage"],
    action: () => unknown,
  ): Promise<boolean> => Result.isOk(await attempt(stage, action));
  const checked = await attempt("evidence", () => {
    const at = Date.parse(expiryInstant(entry.expiresAt));
    if (now.getTime() < at && outcome.status === "expired") {
      panic("Expired waiver evidence precedes its owner deadline");
    }
    if (
      outcome.status === "green" &&
      (outcome.evidence.passed !== entry.probe.attempts ||
        outcome.evidence.attempts !== entry.probe.attempts)
    ) {
      panic("Removal requires all declared probes to pass");
    }
    if (
      outcome.status === "absent" &&
      (entry.kind !== "no-llms-txt" ||
        outcome.evidence.passed !== 0 ||
        outcome.evidence.attempts !== entry.probe.attempts)
    ) {
      panic("Renewal requires every declared probe to confirm absence");
    }
    return at;
  });
  if (Result.isError(checked)) {
    await effect("retireRemoval", async () => actions.retireRemoval(entry));
    return;
  }
  const at = checked.value;
  const alert = async (
    task: { number: number; state: "open" | "closed" } | undefined,
  ) => {
    if (task?.state === "open" && now.getTime() >= at - DAY_MS) {
      await effect("alertExpiry", async () => actions.alertExpiry(task));
    }
  };
  const findAndAlert = async () => {
    const task = await attempt("findTask", async () => actions.findTask(entry));
    if (Result.isOk(task)) {
      await alert(task.value);
    }
  };
  const lapsed = now.getTime() >= at;
  // A lapsed entry outside this run's probes may only use an existing task. A
  // removal an earlier run opened from green evidence stays open: no new
  // evidence contradicts it.
  if (lapsed && outcome.status === "expired") {
    await findAndAlert();
    return;
  }
  if (lapsed && outcome.status === "unavailable") {
    await findAndAlert();
    await effect("retireRemoval", async () => actions.retireRemoval(entry));
    return;
  }
  const openFixTask = async (evidence: FixEvidence) => {
    const task = await attempt("openFixTask", async () =>
      actions.openFixTask(entry, evidence),
    );
    await effect("retireRemoval", async () => actions.retireRemoval(entry));
    if (Result.isOk(task)) {
      await alert(task.value);
    } else {
      await findAndAlert();
    }
  };
  switch (outcome.status) {
    case "red": {
      await openFixTask(outcome.evidence);
      return;
    }
    case "green": {
      const assessment = await attempt("assessRemoval", async () =>
        actions.assessRemoval(entry, outcome.evidence),
      );
      if (Result.isError(assessment)) {
        await findAndAlert();
        await effect("retireRemoval", async () => actions.retireRemoval(entry));
        return;
      }
      if (assessment.value.status === "blocked") {
        await alert(assessment.value.task);
        await effect("retireRemoval", async () => actions.retireRemoval(entry));
        return;
      }
      const proposal = await attempt("openRemoval", async () =>
        actions.openRemoval({ entry, outcome }),
      );
      if (Result.isError(proposal)) {
        await effect("retireRemoval", async () => actions.retireRemoval(entry));
        return;
      }
      const resolved = await attempt("resolveFixTask", async () =>
        actions.resolveFixTask(entry, outcome.evidence),
      );
      if (Result.isError(resolved)) {
        await effect("retireRemoval", async () => actions.retireRemoval(entry));
        return;
      }
      const removal = proposal.value;
      if (removal !== undefined) {
        const armed = await attempt("armRemoval", async () =>
          actions.armRemoval(removal),
        );
        if (Result.isError(armed)) {
          await effect("retireRemoval", async () =>
            actions.retireRemoval(entry),
          );
        }
      }
      return;
    }
    case "unavailable":
      await findAndAlert();
      await effect("retireRemoval", async () => actions.retireRemoval(entry));
      return;
    // The run's single renewal proposal carries this entry; see applyHealing.
    // The renewal may be held, so a task still open keeps its expiry alert.
    case "absent":
      await findAndAlert();
      await effect("retireRemoval", async () => actions.retireRemoval(entry));
      return;
    case "expired":
      return;
    default:
      outcome satisfies never;
      return panic("Unhandled healing result");
  }
};

type ApplyHealingOptions = {
  report: HealingReport;
  actions: HealingActions;
  now: Date;
  reconciliation?: {
    discover: () => Promise<readonly RemovalProposal[]>;
    retire: (proposal: RemovalProposal) => Promise<void>;
  };
  renewal?: {
    publish: (
      records: readonly RenewalRecord[],
      now: Date,
    ) => Promise<PublishedRemoval | undefined>;
    retire: () => Promise<void>;
  };
  /** Closes the tasks of entries that no longer need work. */
  settleTasks?: () => Promise<void>;
};

// Entries the run may renew: confirmed absent on every sample, with valid
// evidence. A lapsed entry renews too: the recheck its date asked for is done.
export const renewalRecords = (
  entries: readonly HealingEntry[],
): RenewalRecord[] =>
  entries.flatMap(({ entry, outcome }) =>
    outcome.status === "absent" &&
    entry.kind === "no-llms-txt" &&
    outcome.evidence.passed === 0 &&
    outcome.evidence.attempts === entry.probe.attempts
      ? [{ entry, evidence: outcome.evidence }]
      : [],
  );

// Documentation waivers and their dependencies are public owner data, so the
// signal names them; it never carries captured probe output.
export const renewalSignal = ({
  dates,
  renewed,
  held,
}: Pick<RenewalPlan, "dates" | "renewed" | "held">) => ({
  signal: "dated-waiver-renewal",
  expiresAt: dates.expiresAt,
  renew: renewed.map(({ id }) => id),
  held: held.map(({ id }) => id),
});

// What publication would renew, printed by the read-only probe phase so a
// dispatched dry run shows the planned change without a write token.
const renewalPreview = (entries: readonly HealingEntry[], now: Date) => {
  const records = renewalRecords(entries);
  if (records.length === 0) {
    return { renew: [], held: [] };
  }
  const plan = Result.try(() =>
    planDocRenewal({
      source: readFileSync(path.join(root, DOC_SOURCE_FILE), "utf-8"),
      absent: records.map(({ entry }) => entry),
      now,
    }),
  );
  return Result.isOk(plan) ? renewalSignal(plan.value) : "unavailable";
};
export const applyHealing = async ({
  report,
  actions,
  now,
  reconciliation,
  renewal,
  settleTasks,
}: ApplyHealingOptions): Promise<void> => {
  const failures: HealingFailure[] = report.failures.map((failure) => ({
    ...failure,
    cause: new HealingError({
      message: "Recorded waiver operation failed; diagnostic output withheld.",
    }),
  }));
  // Preserve every red entry's evidence before considering green publication.
  const pending: HealingEntry[] = [];
  const green: HealingEntry[] = [];
  for (const record of report.entries) {
    const { outcome } = record;
    switch (outcome.status) {
      case "expired":
      case "unavailable":
      case "red":
      case "absent":
        pending.push(record);
        break;
      case "green":
        green.push(record);
        break;
      default:
        outcome satisfies never;
        panic("Unhandled healing result");
    }
  }
  const records = [...pending, ...green];
  for (const record of records) {
    const completed = await Result.tryPromise(async () =>
      healEntry({ record, actions, now, failures }),
    );
    if (Result.isError(completed)) {
      failures.push({
        key: waiverKey(record.entry),
        stage: "evidence",
        cause: completed.error,
      });
    }
  }
  if (renewal) {
    const renewable = renewalRecords(report.entries);
    // With nothing to renew, an earlier renewal proposal is superseded.
    const published = await Result.tryPromise(async () => {
      if (renewable.length > 0) {
        return renewal.publish(renewable, now);
      }
      await renewal.retire();
      return undefined;
    });
    if (Result.isError(published)) {
      failures.push({
        key: RENEWAL_FAILURE_KEY,
        stage: "renewal",
        cause: published.error,
      });
    } else if (published.value !== undefined) {
      const proposal = published.value;
      const armed = await Result.tryPromise(async () =>
        actions.armRemoval(proposal),
      );
      if (Result.isError(armed)) {
        failures.push({
          key: RENEWAL_FAILURE_KEY,
          stage: "armRemoval",
          cause: armed.error,
        });
        const retired = await Result.tryPromise(renewal.retire);
        if (Result.isError(retired)) {
          failures.push({
            key: RENEWAL_FAILURE_KEY,
            stage: "renewal",
            cause: retired.error,
          });
        }
      }
    }
  }
  if (settleTasks) {
    const settled = await Result.tryPromise(settleTasks);
    if (Result.isError(settled)) {
      failures.push({
        key: SETTLE_FAILURE_KEY,
        stage: "settleTasks",
        cause: settled.error,
      });
    }
  }
  if (reconciliation) {
    const discovered = await Result.tryPromise(reconciliation.discover);
    if (Result.isError(discovered)) {
      failures.push({
        key: "evidence-0",
        stage: "evidence",
        cause: discovered.error,
      });
    } else {
      for (const proposal of discovered.value) {
        const retired = await Result.tryPromise(async () =>
          reconciliation.retire(proposal),
        );
        if (Result.isError(retired)) {
          failures.push({
            key: proposal.key,
            stage: "retireRemoval",
            cause: retired.error,
          });
        }
      }
    }
  }
  if (failures.length > 0) {
    throw new HealingRunError({
      message: "Dated waiver operations failed; diagnostic output withheld.",
      failures,
    });
  }
};

export const renderRemovalEvidence = (evidence: FixEvidence): string =>
  [
    "Remove a dated maintenance entry after its declared probe passed.",
    "",
    `Passed: ${evidence.passed}/${evidence.attempts}.`,
    `Command: ${JSON.stringify(evidence.command)}.`,
    `Runner: ${evidence.runner}.`,
    `Commit: ${evidence.sha}.`,
    `Evidence: ${evidence.run}.`,
  ].join("\n");

export const redactProbeOutput = (
  output: string,
  secrets: readonly string[],
): string => {
  let redacted = output;
  for (const secret of secrets) {
    if (secret.length >= 4) {
      redacted = redacted.replaceAll(secret, "[REDACTED]");
    }
  }
  return redacted
    .replace(/Bearer\s+\S+/giu, "Bearer [REDACTED]")
    .replace(
      /(?:gh[pousr]_[A-Za-z0-9_]+|github_pat_[A-Za-z0-9_]+|sk-[A-Za-z0-9_-]+)/gu,
      "[REDACTED]",
    )
    .slice(0, OUTPUT_LIMIT);
};

const probeSecrets = () =>
  Object.entries(process.env)
    .filter(([name]) =>
      /TOKEN|SECRET|PASSWORD|KEY|DATABASE_URL|REDIS_URL/iu.test(name),
    )
    .flatMap(([, value]) => (value ? [value] : []));

const checkedGit = (args: readonly string[]): string => {
  const proc = Bun.spawnSync(["git", ...args], {
    cwd: root,
    stdout: "pipe",
    stderr: "pipe",
  });
  if (proc.exitCode !== 0) {
    throw new HealingError({
      message: "Isolated probe checkout operation failed; output withheld.",
    });
  }
  return proc.stdout.toString().trim();
};

const boundedOutput = async (
  stream: ReadableStream<Uint8Array>,
  signal?: AbortSignal,
): Promise<string> => {
  const decoder = new TextDecoder();
  let output = "";
  const drained = await Result.tryPromise(async () =>
    stream.pipeTo(
      new WritableStream({
        write: (chunk) => {
          output = (output + decoder.decode(chunk, { stream: true })).slice(
            -OUTPUT_LIMIT,
          );
        },
      }),
      signal ? { signal } : {},
    ),
  );
  // Cancellation returns the bounded partial diagnostic to the caller, which
  // records timeout as red. pipeTo cancels the stream and releases its lock.
  if (Result.isError(drained) && !signal?.aborted) {
    throw drained.error;
  }
  return output;
};

type ExecuteProbeCommandOptions = {
  command: readonly string[];
  timeoutMs: number;
  cwd: string;
  env: Record<string, string | undefined>;
  secrets: readonly string[];
};
export const executeProbeCommand = async ({
  command,
  timeoutMs,
  cwd,
  env,
  secrets,
}: ExecuteProbeCommandOptions): Promise<ProbeResult> => {
  const controller = new AbortController();
  // The probe owns a process group, not a PID: launchers such as
  // `bun <package-bin>` run the real tool as a child, which a PID kill would
  // orphan to keep running beside every later attempt.
  const { child: proc, ...group } = attachTestProcessShutdown({
    spawn: () => ({
      child: Bun.spawn([...command], {
        cwd,
        env,
        stdout: "pipe",
        stderr: "pipe",
        detached: true,
      }),
    }),
    termination: "group",
    onWarning: (message) => {
      console.warn(redactProbeOutput(message, secrets));
    },
  });
  // Bound inherited output pipes as well as the process group. A descendant
  // that leaves the group could still hold them after the group is gone.
  const timer = setTimeout(() => {
    controller.abort();
    group.dispose();
  }, timeoutMs);
  try {
    const settled = await Result.tryPromise(async () =>
      Promise.all([
        boundedOutput(proc.stdout, controller.signal),
        boundedOutput(proc.stderr, controller.signal),
        // Once the command exits, nothing it started may outlive the attempt.
        // After a stop signal, its exit also ends output collection: a
        // descendant that left the group may still hold the pipes, and the
        // probe timeout is too late to honour the signal.
        proc.exited.finally(() => {
          if (group.exitCode() !== undefined) {
            controller.abort();
          }
          group.dispose();
        }),
      ]),
    );
    // The group forwards a stop signal to the probe and then lets go of it
    // once the probe exits, but the signal still ends the run: however the
    // attempt settled, it is not a failed sample to record and probe past.
    const interrupted = group.exitCode();
    if (interrupted !== undefined) {
      throw new ProbeInterruptedError({
        message: `A stop signal ended the probe (exit ${interrupted}).`,
        exitCode: interrupted,
      });
    }
    if (Result.isError(settled)) {
      throw settled.error;
    }
    const [stdout, stderr, exit] = settled.value;
    const output = redactProbeOutput(
      `${controller.signal.aborted ? "Probe attempt timed out.\n" : ""}${stdout}\n${stderr}`,
      secrets,
    );
    return controller.signal.aborted
      ? timedOutSample(timeoutMs, output)
      : { passed: exit === 0, output };
  } finally {
    clearTimeout(timer);
    group.dispose();
  }
};

// Hash the sources actually edited for the probe plus pinned dependencies.
// The target waiver is already removed, so changing its deadline is no fix.
const sourceFingerprint = (
  entry: DatedWaiver,
  files: Record<string, string>,
  checkout: string,
): string => {
  const inputs =
    Object.keys(files).length > 0
      ? { ...files }
      : {
          [entry.source]: readFileSync(
            path.join(checkout, entry.source),
            "utf-8",
          ),
        };
  const dependencies = entry.kind === "no-llms-txt" ? [] : trackedPolicyFiles();
  for (const source of dependencies.filter(
    (candidate) => path.basename(candidate) === "bun.lock",
  )) {
    inputs[source] = readFileSync(path.join(checkout, source), "utf-8");
  }
  return probeSourceFingerprint(inputs);
};

/** Workspace CSS must resolve inside this checkout. Otherwise Tailwind
 * hashes the installed package version instead of the local stylesheet. */
export const prepareProbeInputs = (source: string, checkout: string) => {
  borrowDependencies(source, checkout);
  const cache = path.join(source, ".tailwind-cache");
  if (existsSync(cache)) {
    symlinkSync(cache, path.join(checkout, ".tailwind-cache"), "dir");
  }
};

type ProbeBudget = ReturnType<typeof createProbeBudget>;

type ProbeEntryOptions = {
  entry: DatedWaiver;
  sha: string;
  budget: () => ProbeBudget;
  documentation: ReturnType<typeof createDocumentationPhase>;
};
const probeEntry = async ({
  entry,
  sha,
  budget,
  documentation,
}: ProbeEntryOptions): Promise<HealingEntry["outcome"]> => {
  const temporary = mkdtempSync(path.join(tmpdir(), "dated-waiver-"));
  // A documentation probe asks a URL and reads no source, so it needs no
  // checkout of its own.
  const isolated = entry.kind !== "no-llms-txt";
  const checkout = isolated ? path.join(temporary, "checkout") : root;
  if (isolated) {
    checkedGit(["worktree", "add", "--detach", checkout, sha]);
  }
  try {
    if (isolated) {
      prepareProbeInputs(root, checkout);
    }
    const isRemovable = AUTOMATIC_REMOVAL_ALLOWED[entry.kind];
    const prepared = Result.try(() =>
      isRemovable
        ? removeWaiver(entry, (source) =>
            readFileSync(path.join(checkout, source), "utf-8"),
          )
        : [],
    );
    if (Result.isError(prepared)) {
      return {
        status: "red",
        evidence: {
          attempts: 0,
          passed: 0,
          command: entry.probe.command,
          output:
            "The declared waiver cannot be safely removed for probing. Fix its owner declaration; no probe was run.",
          runner: process.env["RUNNER_OS"] ?? process.platform,
          sha,
          sourceFingerprint: sourceFingerprint(entry, {}, checkout),
          observedAt: new Date().toISOString(),
          run: process.env["GITHUB_RUN_ID"]
            ? `https://github.com/stella/stella/actions/runs/${process.env["GITHUB_RUN_ID"]}`
            : "local",
        },
        files: {},
        baseFiles: {},
      };
    }
    const changes = prepared.value;
    const files = Object.fromEntries(
      changes.map(({ source, after }) => [source, after]),
    );
    const baseFiles = Object.fromEntries(
      changes.map(({ source, before }) => [source, before]),
    );
    validateRemovalModules(files);
    if (isolated) {
      for (const { source, after } of changes) {
        writeFileSync(path.join(checkout, source), after);
      }
    }
    const secrets = probeSecrets();
    const env = Object.fromEntries(
      Object.entries(process.env).filter(([name]) =>
        /^(PATH|HOME|TMPDIR|TMP|TEMP|SystemRoot|CI|NODE_ENV|NO_COLOR|GITHUB_REPOSITORY)$/u.test(
          name,
        ),
      ),
    );
    let turnMs = 0;
    const execute = async ({
      command,
      timeoutMs,
    }: {
      command: readonly string[];
      timeoutMs: number;
    }) => {
      turnMs = Math.max(turnMs, timeoutMs);
      return await executeProbeCommand({
        command,
        timeoutMs,
        cwd: checkout,
        env,
        secrets,
      });
    };
    const result = await runWaiverProbe(entry, {
      run: async (command) =>
        (isolated ? budget() : documentation).run(command, execute),
    });
    if (result.status === "unanswered") {
      throw new ProbeUnansweredError({
        message: "The probe gave no answer within its time.",
        turnMs,
      });
    }
    const evidence = {
      attempts: result.attempts,
      passed: result.passed,
      command: result.command,
      output: result.output,
      runner: process.env["RUNNER_OS"] ?? process.platform,
      sha,
      sourceFingerprint: sourceFingerprint(entry, files, checkout),
      observedAt: new Date().toISOString(),
      run: process.env["GITHUB_RUN_ID"]
        ? `https://github.com/stella/stella/actions/runs/${process.env["GITHUB_RUN_ID"]}`
        : "local",
    };
    // A waiver only a person removes stays a task, with the probe's own answer.
    return {
      status: isRemovable ? result.status : "red",
      evidence,
      files,
      baseFiles,
    };
  } finally {
    if (isolated) {
      checkedGit(["worktree", "remove", "--force", checkout]);
    }
    rmSync(temporary, { recursive: true, force: true });
  }
};

/**
 * Lapsed entries probed per run. They share the probe phase's one time budget
 * with the entries still before their date, so the lapsed backlog is probed a
 * few at a time. Documentation entries are outside it: each is a few small
 * requests, and those that share a date renew only when one run confirms all.
 */
export const LAPSED_PROBES_PER_RUN = 6;

const isLapsed = (entry: DatedWaiver, now: Date) =>
  now.getTime() >= Date.parse(expiryInstant(entry.expiresAt));

/** The golden ratio's fractional part: the cursor's daily step. */
const GOLDEN_STEP = (Math.sqrt(5) - 1) / 2;

/**
 * The lapsed entries this run probes: a run of perRun entries, in key order,
 * starting where a daily cursor falls. A golden-ratio step
 * spreads the cursor evenly, so every lapsed entry comes up within twice
 * lapsed / perRun days, and an entry lapsing or leaving shifts the others by
 * one place instead of reshuffling the rotation.
 */
export const lapsedProbeSelection = (
  due: readonly DatedWaiver[],
  now: Date,
  perRun = LAPSED_PROBES_PER_RUN,
): ReadonlySet<string> => {
  const lapsed = due
    .filter((entry) => isLapsed(entry, now) && entry.kind !== "no-llms-txt")
    .map((entry) => waiverKey(entry))
    // A waiver key is a hash prefix, so key order is a fixed hashed order.
    .toSorted();
  if (lapsed.length <= perRun) {
    return new Set(lapsed);
  }
  const step = Math.floor(now.getTime() / DAY_MS) * GOLDEN_STEP;
  const cursor = step - Math.floor(step);
  const first = Math.floor(cursor * lapsed.length);
  return new Set(
    Array.from(
      { length: perRun },
      (_, offset) => lapsed[(first + offset) % lapsed.length] ?? "",
    ),
  );
};

type CutOffEntry = CutOffProbe & { entry: DatedWaiver };

type CollectProbeOptions = {
  due: readonly DatedWaiver[];
  /** Lapsed entries to probe this run, beside every documentation entry. */
  probeLapsed?: ReadonlySet<string>;
  sha: string;
  now: Date;
  /** Rejects when it could not answer for the entry. */
  probe: (entry: DatedWaiver) => Promise<HealingEntry["outcome"]>;
  /**
   * Shares the time the first round left among the entries it cut off and
   * returns the ones that get a longer turn than before.
   */
  reopenBudget: (cutOff: readonly CutOffEntry[]) => readonly CutOffEntry[];
};
export const collectProbeReport = async ({
  due,
  probeLapsed = new Set(),
  sha,
  now,
  probe,
  reopenBudget,
}: CollectProbeOptions): Promise<HealingReport> => {
  const entries: HealingEntry[] = [];
  const failures: HealingFailureSummary[] = [];
  const attempt = async (entry: DatedWaiver) => {
    const outcome = await Result.tryPromise(async () =>
      isLapsed(entry, now) &&
      entry.kind !== "no-llms-txt" &&
      !probeLapsed.has(waiverKey(entry))
        ? { status: "expired" as const }
        : probe(entry),
    );
    if (
      Result.isError(outcome) &&
      outcome.error.cause instanceof ProbeInterruptedError
    ) {
      throw outcome.error.cause;
    }
    return outcome;
  };
  const outcomes = new Map<DatedWaiver, Awaited<ReturnType<typeof attempt>>>();
  for (const entry of due) {
    outcomes.set(entry, await attempt(entry));
  }
  // The first round gives every attempt an equal share, which a whole-tree
  // command outlasts while quick probes leave most of theirs. The commands it
  // cut off share what is left. Documentation probes have their own phase.
  const cutOff = [...outcomes].flatMap(([entry, outcome]) =>
    entry.kind !== "no-llms-txt" &&
    Result.isError(outcome) &&
    outcome.error.cause instanceof ProbeUnansweredError
      ? [
          {
            entry,
            attempts: entry.probe.attempts,
            turnMs: outcome.error.cause.turnMs,
          },
        ]
      : [],
  );
  if (cutOff.length > 0) {
    for (const { entry } of reopenBudget(cutOff)) {
      outcomes.set(entry, await attempt(entry));
    }
  }
  for (const [entry, outcome] of outcomes) {
    if (Result.isOk(outcome)) {
      entries.push({ entry, outcome: outcome.value });
      continue;
    }
    // A probe that could not answer is a failure of this run, reported by the
    // run. It is no evidence about the waiver, so it opens no task.
    failures.push({ key: waiverKey(entry), stage: "probe" });
    entries.push({ entry, outcome: { status: "unavailable" } });
  }
  return { sha, observedAt: now.toISOString(), entries, failures };
};

const failureSchema = v.object({
  key: v.pipe(v.string(), v.regex(/^(?:[a-f0-9]{24}|evidence-[0-9]+)$/u)),
  stage: v.picklist(Object.values(FAILURE_STAGES)),
});
const reportSchema = v.object({
  sha: v.string(),
  observedAt: v.string(),
  failures: v.array(failureSchema),
  entries: v.array(v.unknown()),
});
const entrySchema = v.object({
  entry: v.object({
    source: v.string(),
    line: v.number(),
    id: v.string(),
    kind: v.string(),
    expiresAt: v.string(),
  }),
  outcome: v.unknown(),
});

type ReportAuthorities = {
  loadInventory: () => Promise<readonly DatedWaiver[]>;
  checkoutSha: () => string;
  readOwner: (source: string) => string;
  fingerprint: (entry: DatedWaiver, files: Record<string, string>) => string;
};
const REPORT_AUTHORITIES = {
  loadInventory: async () =>
    await Promise.resolve(loadWaivers(trackedPolicyFiles())),
  checkoutSha: () => checkedGit(["rev-parse", "HEAD"]),
  readOwner: (source) => readFileSync(path.join(root, source), "utf-8"),
  fingerprint: (entry, files) => sourceFingerprint(entry, files, root),
} satisfies ReportAuthorities;

// Re-bind runner-local evidence to current owner entries. Serialized input never
// decides executable commands, branch names, deadlines, or file paths.
export const readReport = async (
  file: string,
  authorities: ReportAuthorities = REPORT_AUTHORITIES,
): Promise<HealingReport> => {
  const parsed = v.parse(reportSchema, JSON.parse(readFileSync(file, "utf-8")));
  const current = await authorities.loadInventory();
  if (parsed.sha !== authorities.checkoutSha()) {
    panic("Evidence checkout SHA mismatch");
  }
  const entries: HealingEntry[] = [];
  const failures = [...parsed.failures];
  for (const [index, raw] of parsed.entries.entries()) {
    let owner: DatedWaiver | undefined;
    const checked = Result.try((): HealingEntry => {
      const { entry, outcome } = v.parse(entrySchema, raw);
      owner = current.find(
        (candidate) =>
          candidate.source === entry.source &&
          candidate.kind === entry.kind &&
          candidate.id === entry.id,
      );
      if (!owner || owner.expiresAt !== entry.expiresAt) {
        panic("Waiver evidence no longer matches owner");
      }
      const result = v.parse(
        v.variant("status", [
          v.object({ status: v.picklist(["expired", "unavailable"]) }),
          v.object({
            status: v.picklist(["green", "red", "absent"]),
            evidence: v.object({
              attempts: v.number(),
              passed: v.number(),
              command: v.array(v.string()),
              output: v.string(),
              runner: v.string(),
              sha: v.string(),
              sourceFingerprint: v.string(),
              observedAt: v.pipe(v.string(), v.isoTimestamp()),
              run: v.string(),
            }),
            files: v.record(v.string(), v.string()),
            baseFiles: v.record(v.string(), v.string()),
          }),
        ]),
        outcome,
      );
      switch (result.status) {
        case "expired":
        case "unavailable":
          return { entry: owner, outcome: result };
        case "green":
        case "red":
        case "absent":
          break;
        default:
          result satisfies never;
          return panic("Unhandled healing result");
      }
      if (
        JSON.stringify(result.evidence.command) !==
          JSON.stringify(owner.probe.command) ||
        result.evidence.sha !== parsed.sha ||
        result.evidence.sourceFingerprint !==
          authorities.fingerprint(owner, result.files)
      ) {
        panic("Evidence probe does not match owner");
      }
      if (result.status === "green" || Object.keys(result.files).length > 0) {
        const changes = removeWaiver(owner, authorities.readOwner);
        if (
          JSON.stringify(result.files) !==
            JSON.stringify(
              Object.fromEntries(
                changes.map(({ source, after }) => [source, after]),
              ),
            ) ||
          JSON.stringify(result.baseFiles) !==
            JSON.stringify(
              Object.fromEntries(
                changes.map(({ source, before }) => [source, before]),
              ),
            )
        ) {
          panic("Removal evidence does not match owner edit");
        }
      }
      return { entry: owner, outcome: result };
    });
    if (Result.isError(checked)) {
      failures.push({
        key: owner ? waiverKey(owner) : `evidence-${index}`,
        stage: "evidence",
      });
      if (owner) {
        entries.push({ entry: owner, outcome: { status: "unavailable" } });
      }
    } else {
      entries.push(checked.value);
      if (
        checked.value.outcome.status === "unavailable" &&
        !failures.some(({ key }) => key === waiverKey(checked.value.entry))
      ) {
        failures.push({
          key: waiverKey(checked.value.entry),
          stage: "evidence",
        });
      }
    }
  }
  return { sha: parsed.sha, observedAt: parsed.observedAt, entries, failures };
};

type RemovalMergeResult = { exitCode: number; stderr: string };

const runRemovalMerge = async (
  command: string[],
): Promise<RemovalMergeResult> => {
  const proc = Bun.spawn(command, {
    cwd: root,
    stdout: "pipe",
    stderr: "pipe",
    timeout: PROBE_TIMEOUT_MS,
    killSignal: "SIGKILL",
  });
  const execution = await Promise.all([
    boundedOutput(proc.stdout),
    boundedOutput(proc.stderr),
    proc.exited,
  ]);
  return { exitCode: execution[2], stderr: execution[1] };
};

const REMOVAL_REPOSITORY = "stella/stella";

export const armRemoval = async (
  { number, headSha }: PublishedRemoval,
  run = runRemovalMerge,
) => {
  if (!/^[a-f0-9]{40}$/u.test(headSha)) {
    throw new HealingError({
      message: "Removal head is not a full commit SHA.",
    });
  }
  const { exitCode } = await run([
    "gh",
    "pr",
    "merge",
    String(number),
    "--repo",
    REMOVAL_REPOSITORY,
    "--auto",
    "--match-head-commit",
    headSha,
  ]);
  if (exitCode !== 0) {
    throw new HealingError({
      message: "Removal enqueue refused or failed; diagnostic output withheld.",
    });
  }
  return { signal: "dated-waiver-armed", pr: number } as const;
};

export const disarmRemoval = async (
  number: number,
  run = runRemovalMerge,
): Promise<void> => {
  const { exitCode, stderr } = await run([
    "gh",
    "pr",
    "merge",
    String(number),
    "--repo",
    REMOVAL_REPOSITORY,
    "--disable-auto",
  ]);
  // Accept only the mutation's already-disarmed response, preserving other failures.
  const alreadyDisarmed =
    /^GraphQL: (?:Pull request )?Auto merge is not enabled \(disablePullRequestAutoMerge\)\s*$/iu.test(
      stderr,
    );
  if (exitCode !== 0 && !(exitCode === 1 && alreadyDisarmed)) {
    throw new HealingError({
      message: "Removal disarm refused or failed; diagnostic output withheld.",
    });
  }
};

/**
 * What a failure's cause may say in the signal. The publishing errors and
 * panics carry messages authored in these scripts, and a failed GitHub request
 * its HTTP status; any other error is named by its type only, since its
 * message may quote a response.
 */
export const failureReason = (
  cause: unknown,
): { error: string; message?: string; status?: number } => {
  // A thrown error the result library caught is named by what was thrown.
  if (cause instanceof UnhandledException) {
    return failureReason(cause.cause);
  }
  if (cause instanceof WaiverPublishError) {
    return cause.status === undefined
      ? { error: cause._tag, message: cause.message }
      : { error: cause._tag, message: cause.message, status: cause.status };
  }
  if (cause instanceof WaiverPublishFailures || Panic.is(cause)) {
    return { error: cause.name, message: cause.message };
  }
  if (cause instanceof Error) {
    return { error: cause.name };
  }
  return { error: typeof cause };
};

export const renderHealingFailureSignal = (error: HealingRunError) => ({
  signal: "dated-waiver-failed",
  failures: error.failures.map(({ key, stage, cause }) => ({
    key,
    stage,
    reason: failureReason(cause),
  })),
});

// Open proposals a run may have to retire even when no entry is due.
export type PendingProposals = {
  orphans: readonly RemovalProposal[];
  renewalOpen: boolean;
};
const NO_PENDING_PROPOSALS: PendingProposals = {
  orphans: [],
  renewalOpen: false,
};

export const healingWriteNeeded = (
  report: HealingReport,
  pending: PendingProposals = NO_PENDING_PROPOSALS,
) =>
  report.entries.length > 0 ||
  report.failures.length > 0 ||
  pending.orphans.length > 0 ||
  pending.renewalOpen;

export const discoverPendingProposals = async (
  inventory: readonly DatedWaiver[],
  request: typeof githubRequest = githubRequest,
): Promise<PendingProposals> => ({
  orphans: orphanRemovalProposals(
    inventory,
    await listRemovalProposals({ repo: "stella/stella", request }),
  ),
  renewalOpen: await renewalProposalOpen({ repo: "stella/stella", request }),
});

const main = async (): Promise<void> => {
  const fileIndex = process.argv.indexOf("--evidence");
  const file = process.argv.at(fileIndex + 1);
  if (fileIndex === -1 || !file) {
    panic("Runner-local --evidence path required");
  }
  if (process.argv.includes("--probe")) {
    const sha = checkedGit(["rev-parse", "HEAD"]);
    const now = new Date();
    const inventory = loadWaivers(trackedPolicyFiles());
    const due = dueWaivers(inventory, now);
    const probeLapsed = lapsedProbeSelection(due, now);
    const [quick, costly] = [
      due.filter(({ kind }) => kind === "no-llms-txt"),
      due.filter(({ kind }) => kind !== "no-llms-txt"),
    ];
    // The shared deadline starts with the first probe that spends it, after the
    // documentation probes.
    const attemptsOf = (entries: readonly DatedWaiver[]) =>
      entries.reduce((count, entry) => count + entry.probe.attempts, 0);
    let shared: ProbeBudget | undefined;
    const budget = (): ProbeBudget =>
      (shared ??= createProbeBudget({
        attempts: attemptsOf(
          costly.filter(
            (entry) =>
              !isLapsed(entry, now) || probeLapsed.has(waiverKey(entry)),
          ),
        ),
      }));
    const documentation = createDocumentationPhase();
    const report = await collectProbeReport({
      due: [...quick, ...costly],
      probeLapsed,
      sha,
      now,
      probe: async (entry) => probeEntry({ entry, sha, budget, documentation }),
      reopenBudget: (cutOff) => budget().reopen(cutOff),
    });
    // Discovery uses the read-only workflow token and the full inventory, even
    // when no entries are due. A failed discovery remains a recorded run failure.
    const discovered = await Result.tryPromise(async () =>
      discoverPendingProposals(inventory),
    );
    if (Result.isError(discovered)) {
      report.failures.push({ key: "evidence-0", stage: "evidence" });
    }
    const pending = Result.isOk(discovered)
      ? discovered.value
      : NO_PENDING_PROPOSALS;
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify(report), { mode: 0o600 });
    const output = process.env["GITHUB_OUTPUT"];
    if (output) {
      appendFileSync(
        output,
        `write_needed=${healingWriteNeeded(report, pending)}\n`,
      );
    }
    console.log(
      JSON.stringify({
        signal: "dated-waiver-probed",
        entries: report.entries.length,
        renewal: renewalPreview(report.entries, now),
      }),
    );
    return;
  }
  if (
    !process.argv.includes("--publish") ||
    process.env["GITHUB_REPOSITORY"] !== "stella/stella"
  ) {
    panic("Publishing requires the scheduled repository workflow");
  }
  const report = await readReport(file);
  const inventory = loadWaivers(trackedPolicyFiles());
  // Re-read proposals on the write path: runner evidence never supplies branch
  // names or authority to retire a proposal.
  const discovered = await Result.tryPromise(async () =>
    discoverPendingProposals(inventory),
  );
  if (
    Result.isOk(discovered) &&
    !healingWriteNeeded(report, discovered.value)
  ) {
    return;
  }
  const privateRepo = process.env["DATED_WAIVER_FIX_REPO"];
  if (!privateRepo) {
    panic("Private fix task repository required");
  }
  const { closeSettledTasks, ...taskActions } = await createPrivateTaskSink({
    repo: privateRepo,
    request: githubRequest,
  });
  const retireRenewal = async () =>
    retireRemoval({
      branch: RENEWAL_BRANCH,
      repo: "stella/stella",
      request: githubRequest,
      disarm: disarmRemoval,
    });
  await applyHealing({
    report,
    now: new Date(),
    settleTasks: async () =>
      closeSettledTasks(dueWaivers(inventory, new Date())),
    renewal: {
      publish: async (records, now) => {
        const plan = planDocRenewal({
          source: readFileSync(path.join(root, DOC_SOURCE_FILE), "utf-8"),
          absent: records.map(({ entry }) => entry),
          now,
        });
        console.log(JSON.stringify(renewalSignal(plan)));
        if (plan.renewed.length === 0) {
          await retireRenewal();
          return undefined;
        }
        const renewed = new Set(plan.renewed);
        return publishRemoval({
          branch: RENEWAL_BRANCH,
          baseSha: report.sha,
          baseFiles: plan.baseFiles,
          files: plan.files,
          body: renderRenewalEvidence(
            records.filter(({ entry }) => renewed.has(entry)),
            plan.dates,
          ),
          repo: process.env["GITHUB_REPOSITORY"],
          request: githubRequest,
          disarmExisting: disarmRemoval,
        });
      },
      retire: retireRenewal,
    },
    reconciliation: {
      discover: async () =>
        await (Result.isError(discovered)
          ? Promise.reject(discovered.error)
          : Promise.resolve(discovered.value.orphans)),
      retire: async ({ branch }) =>
        retireRemoval({
          branch,
          repo: "stella/stella",
          request: githubRequest,
          disarm: disarmRemoval,
        }),
    },
    actions: {
      ...taskActions,
      openRemoval: async ({ entry, outcome }) =>
        publishRemoval({
          branch: `chore/dated-waiver-${waiverKey(entry)}`,
          baseSha: report.sha,
          baseFiles: outcome.baseFiles,
          files: outcome.files,
          body: renderRemovalEvidence(outcome.evidence),
          repo: process.env["GITHUB_REPOSITORY"],
          request: githubRequest,
          disarmExisting: disarmRemoval,
        }),
      retireRemoval: async (entry) =>
        retireRemoval({
          branch: `chore/dated-waiver-${waiverKey(entry)}`,
          repo: "stella/stella",
          request: githubRequest,
          disarm: disarmRemoval,
        }),
      armRemoval: async (removal) => {
        console.log(JSON.stringify(await armRemoval(removal)));
      },
    },
  });
};

export const runHealingBoundary = async (run: () => Promise<void>) => {
  const result = await Result.tryPromise({ try: run, catch: (cause) => cause });
  if (Result.isOk(result)) {
    return { status: "complete", exitCode: 0 } as const;
  }
  if (result.error instanceof ProbeInterruptedError) {
    return {
      status: "interrupted",
      exitCode: result.error.exitCode,
      output:
        "Dated waiver healing stopped on a signal; no report was written.",
    } as const;
  }
  return {
    status: "failed",
    exitCode: 1,
    output:
      result.error instanceof HealingRunError
        ? JSON.stringify(renderHealingFailureSignal(result.error))
        : "Dated waiver healing failed; diagnostic output withheld.",
  } as const;
};

if (import.meta.main) {
  const completed = await runHealingBoundary(main);
  process.exitCode = completed.exitCode;
  if (completed.status !== "complete") {
    console.error(completed.output);
  }
}
