import { panic, Result } from "better-result";

import { printError } from "@stll/errors";
import { runScriptWithErrorOutput } from "@stll/errors/script-error";

import { resolveDatabaseUrl, resolveMaintenanceDatabase } from "../db-url";
import { readHeldSignalOwners } from "../db/admission-signal-owners";
import { createOnlineIndexHold } from "../db/online-index-gate";
import {
  openOnlineIndexObserver,
  openOnlineRepairConnection,
} from "../db/online-index-observer";
import {
  describeMaintenanceDeferral,
  ONLINE_MAINTENANCE_EXIT_CODE,
  ONLINE_MAINTENANCE_UNIT_NAMES,
  ONLINE_MIGRATION_REPAIRS,
  onlineMaintenanceExitCode,
  runNextPendingOnlineUnit,
  runSelectedOnlineMaintenance,
} from "../db/online-migrations";
import type {
  OnlineMaintenanceTerminal,
  PendingOnlineUnitHeld,
  PendingOnlineUnitOutcome,
} from "../db/online-migrations";
import { drainPendingOnlineUnits } from "../db/pending-online-drain";
import { createPendingOnlineStops } from "../db/pending-online-stops";
import { readOnlineIndexConfig } from "../env-online-index";
import { createRdsFreeStorageReader } from "../lib/db/ebs-balance-reader";
import {
  requireEbsConfiguration,
  resolveEbsConfiguration,
} from "../lib/db/ebs-signal-reader";
import { APP_COMMIT_SHA } from "../lib/version";

// Builds every pending online entry a `migrate --online=finalized` run left,
// one unit per session, through the same health gate as the deploy.
const SELECTOR_PREFIX = "--maintenance-unit=";
const WITHIN_PREFIX = "--within-seconds=";
const argument = process.argv[2];
const usage = `Usage: db:drain-pending-online [${SELECTOR_PREFIX}<unit> | ${WITHIN_PREFIX}<seconds>]

Without an argument, builds every pending online unit and waits out each
deferral until nothing is pending. A repair blocked on rows or a key only an
operator corrects, or held by an admission signal whose owning scheduler job
a running scheduler will not run, is set aside while the rest build; so is a
unit whose work started and was stopped five times, over every run since it
last completed, and a unit that needs one set aside. Each is named in an
online.pending_unit_blocked line at that moment. The drain then exits 1, and
the next drain tries each once more.

With ${WITHIN_PREFIX}<seconds>, does the same, but ends as soon as nothing can
start before that many seconds after its own start: each unit left is named
the same way and the drain exits 1. A unit being built is not interrupted.

Maintenance units: ${ONLINE_MAINTENANCE_UNIT_NAMES.join(", ")}.

With ${SELECTOR_PREFIX}<unit>, runs that one maintenance unit once and exits:
  ${ONLINE_MAINTENANCE_EXIT_CODE.done}   done
  ${ONLINE_MAINTENANCE_EXIT_CODE["deferred-busy"]}  deferred: it prints the steps this run completed, or that nothing
      was changed, and where it deferred; safe to dispatch again after the
      advisory wait it prints
  ${ONLINE_MAINTENANCE_EXIT_CODE["failed-step"]}   a step failed

Dispatching again is safe because every step is repeatable: the receipt keeps
each index's identity from before the first run, so a rerun records a fresh
baseline, skips an index that a previous run already rebuilt, and drops the
leftovers of an interrupted rebuild before building that index again.`;
const databaseAccess = (url: string) => ({
  pool: { reserve: async () => await openOnlineRepairConnection(url) },
  reserveObserver: async () => await openOnlineIndexObserver(url),
});

const readConfiguration = async () => {
  const { envDbLoadGate } = await import("../env-db-load-gate");
  const ebs = requireEbsConfiguration(resolveEbsConfiguration(envDbLoadGate));
  if (ebs.isErr()) {
    return panic(ebs.error.message);
  }
  const url = resolveDatabaseUrl();
  if (!url) {
    return panic(
      "Draining pending online units requires a database connection",
    );
  }
  return {
    ...databaseAccess(url),
    indexGate: {
      ebs: ebs.value,
      hold: createOnlineIndexHold(),
      config: readOnlineIndexConfig(),
    },
  };
};

// The terminal event carries fixed step names and reason slugs only.
const emitMaintenanceTerminal = ({
  type,
  step,
  retryAfterMs,
  reason,
  completed,
}: {
  type: OnlineMaintenanceTerminal["type"];
  step: string;
  retryAfterMs?: number | undefined;
  reason?: string | undefined;
  completed?: readonly string[] | undefined;
}) => {
  process.stdout.write(
    `${JSON.stringify({ event: "online.maintenance_terminal", type, step, retryAfterMs, reason, completed })}\n`,
  );
};

// A deferral's step and reason are fixed slugs, never error text.
const printMaintenanceDeferral = (
  step: string,
  reason: string,
  retryAfterMs: number | undefined,
  completed: readonly string[],
) => {
  process.stderr.write(
    `[online-maintenance] ${describeMaintenanceDeferral({ step, reason, retryAfterMs, completed })}\n`,
  );
};

/** The maintenance unit an argument selects, or undefined when it selects none. */
const selectedMaintenanceUnit = (
  value: string | undefined,
): string | undefined => {
  if (value === undefined || !value.startsWith(SELECTOR_PREFIX)) {
    return undefined;
  }
  const name = value.slice(SELECTOR_PREFIX.length);
  return ONLINE_MAINTENANCE_UNIT_NAMES.includes(name)
    ? name
    : panic(`Unknown maintenance unit ${JSON.stringify(name)}\n\n${usage}`);
};

/**
 * When the drain has to end, in milliseconds since this process started, or
 * undefined without an argument that says so.
 */
const drainEndBy = (value: string | undefined): number | undefined => {
  if (value === undefined) {
    return undefined;
  }
  const seconds = value.startsWith(WITHIN_PREFIX)
    ? value.slice(WITHIN_PREFIX.length)
    : "";
  return /^[1-9]\d{0,6}$/u.test(seconds)
    ? Number(seconds) * 1000
    : panic(usage);
};

const runMaintenance = async (unit: string) => {
  const result = await Result.tryPromise({
    try: async () => {
      if (process.argv.length !== 3) {
        return panic(usage);
      }
      const { url, ebs } = resolveMaintenanceDatabase();
      const { pool, reserveObserver } = databaseAccess(url);
      return await runSelectedOnlineMaintenance(unit, pool, {
        indexGate: { ebs, hold: createOnlineIndexHold() },
        readFreeStorage: createRdsFreeStorageReader(ebs.instanceIdentifier),
        reserveObserver,
      });
    },
    catch: (cause: unknown): OnlineMaintenanceTerminal => ({
      type: "failed-step",
      step: "configuration",
      cause,
    }),
  });
  const terminal = result.isOk() ? result.value : result.error;
  emitMaintenanceTerminal(
    terminal.type === "deferred-busy"
      ? {
          type: terminal.type,
          step: terminal.step,
          retryAfterMs: terminal.retryAfterMs,
          reason: terminal.reason,
          completed: terminal.completed,
        }
      : { type: terminal.type, step: terminal.step },
  );
  if (terminal.type === "failed-step") {
    printError("[online-maintenance] failed:", terminal.cause);
  }
  if (terminal.type === "deferred-busy") {
    printMaintenanceDeferral(
      terminal.step,
      terminal.reason,
      terminal.retryAfterMs,
      terminal.completed,
    );
  }
  process.exitCode = onlineMaintenanceExitCode(terminal);
};

await runScriptWithErrorOutput(async () => {
  if (argument === "--help") {
    process.stdout.write(`${usage}\n`);
    return;
  }
  const unit = selectedMaintenanceUnit(argument);
  if (unit !== undefined) {
    await runMaintenance(unit);
    return;
  }
  const endBy = drainEndBy(argument);
  const { pool, ...options } = await readConfiguration();
  const emit = (outcome: PendingOnlineUnitOutcome) => {
    process.stdout.write(
      `${JSON.stringify({ event: "online.pending_unit", ...outcome })}\n`,
    );
  };
  const runUnit = async (
    skip?: ReadonlySet<string>,
    proven?: ReadonlySet<string>,
  ) =>
    await runNextPendingOnlineUnit(pool, {
      ...options,
      repairs: ONLINE_MIGRATION_REPAIRS,
      skip,
      proven,
    });
  // An owner waiting on something that ends without an operator (a timed
  // pause, a powered-down deployment), or one whose row could not be read,
  // keeps the unit held, named: holding is safe.
  const ownerStopped = async (held: PendingOnlineUnitHeld) => {
    const reading = await readHeldSignalOwners(
      held,
      options.reserveObserver,
      APP_COMMIT_SHA,
    );
    switch (reading.type) {
      case "running":
        return undefined;
      case "waiting":
      case "unread":
        process.stdout.write(
          `${JSON.stringify({ event: `online.pending_unit_owner_${reading.type}`, reason: reading.reason })}\n`,
        );
        return undefined;
      case "owner_stopped":
        return reading;
      default:
        reading satisfies never;
        return panic("Unknown held signal owner reading");
    }
  };
  const { units, blocked } = await drainPendingOnlineUnits({
    runUnit,
    sleep: Bun.sleep,
    now: () => performance.now(),
    busyWindows: options.indexGate.config.health.busyWindows,
    endBy,
    stops: createPendingOnlineStops({ pool }),
    emit,
    // Written at once: the units after it can take hours.
    onSetAside: ({ step, outcome }) => {
      process.stdout.write(
        `${JSON.stringify({ event: "online.pending_unit_blocked", step, ...outcome })}\n`,
      );
    },
    ownerStopped,
  });
  process.stdout.write(
    `${JSON.stringify({ event: "online.pending_drained", units, blocked: blocked.length })}\n`,
  );
  // A unit set aside for the run fails the drain, so it reaches an operator.
  if (blocked.length > 0) {
    process.exitCode = 1;
  }
});
