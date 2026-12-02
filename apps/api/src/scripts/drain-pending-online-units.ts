import { panic, Result } from "better-result";

import { printError, sanitizeErrorAttributesForOutput } from "@stll/errors";
import { runScriptWithErrorOutput } from "@stll/errors/script-error";

import { resolveDatabaseUrl, resolveMaintenanceDatabase } from "../db-url";
import { createOnlineIndexHold } from "../db/online-index-gate";
import {
  openOnlineIndexObserver,
  openOnlineRepairConnection,
} from "../db/online-index-observer";
import {
  ONLINE_MAINTENANCE_EXIT_CODE,
  ONLINE_MIGRATION_REPAIRS,
  onlineMaintenanceExitCode,
  runNextPendingOnlineUnit,
  runSelectedOnlineMaintenance,
} from "../db/online-migrations";
import type {
  OnlineMaintenanceTerminal,
  PendingOnlineUnitOutcome,
} from "../db/online-migrations";
import { drainPendingOnlineUnits } from "../db/pending-online-drain";
import { createRdsFreeStorageReader } from "../lib/db/ebs-balance-reader";
import {
  requireEbsConfiguration,
  resolveEbsConfiguration,
} from "../lib/db/ebs-signal-reader";

// Builds every pending online entry a `migrate --online=finalized` run left,
// one unit per session, through the same health gate as the deploy.
const selector = "--maintenance-unit=corpus-projection-revision-space";
const argument = process.argv[2];
const usage = `Usage: db:drain-pending-online [${selector}]

Without an argument, builds every pending online unit and waits out each
deferral until nothing is pending.

With ${selector}, runs that one maintenance unit once and exits:
  ${ONLINE_MAINTENANCE_EXIT_CODE.done}   done
  ${ONLINE_MAINTENANCE_EXIT_CODE["deferred-busy"]}  deferred: the run changed nothing; it is safe to dispatch again after the advisory wait it prints
  ${ONLINE_MAINTENANCE_EXIT_CODE["failed-step"]}   a step failed`;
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
    indexGate: { ebs: ebs.value, hold: createOnlineIndexHold() },
  };
};

const emitMaintenanceTerminal = (
  type: OnlineMaintenanceTerminal["type"],
  step: string,
  retryAfterMs?: number,
  reason?: string,
) => {
  process.stdout.write(
    `${JSON.stringify({ event: "online.maintenance_terminal", type, step, retryAfterMs, reason })}\n`,
  );
};

// A deferral's step and reason are fixed slugs, never error text.
const printMaintenanceDeferral = (
  step: string,
  reason: string,
  retryAfterMs: number | undefined,
) => {
  const wait = retryAfterMs === undefined ? "" : ` after ${retryAfterMs} ms`;
  process.stderr.write(
    `[online-maintenance] deferred at ${step}: ${reason}; the run changed nothing and is safe to dispatch again${wait}\n`,
  );
};

const runMaintenance = async () => {
  const result = await Result.tryPromise({
    try: async () => {
      if (process.argv.length !== 3) {
        return panic(usage);
      }
      const { url, ebs } = resolveMaintenanceDatabase();
      const { pool, reserveObserver } = databaseAccess(url);
      return await runSelectedOnlineMaintenance(
        "corpus-projection-revision-space",
        pool,
        {
          indexGate: { ebs, hold: createOnlineIndexHold() },
          readFreeStorage: createRdsFreeStorageReader(ebs.instanceIdentifier),
          reserveObserver,
          reportWriterWindowDiagnostic: (diagnostic) => {
            process.stderr.write(
              `${JSON.stringify(sanitizeErrorAttributesForOutput(diagnostic))}\n`,
            );
          },
        },
      );
    },
    catch: (cause: unknown): OnlineMaintenanceTerminal => ({
      type: "failed-step",
      step: "configuration",
      cause,
    }),
  });
  const terminal = result.isOk() ? result.value : result.error;
  emitMaintenanceTerminal(
    terminal.type,
    terminal.step,
    terminal.type === "deferred-busy" ? terminal.retryAfterMs : undefined,
    terminal.type === "deferred-busy" ? terminal.reason : undefined,
  );
  if (terminal.type === "failed-step") {
    printError("[online-maintenance] failed:", terminal.cause);
  }
  if (terminal.type === "deferred-busy") {
    printMaintenanceDeferral(
      terminal.step,
      terminal.reason,
      terminal.retryAfterMs,
    );
  }
  process.exitCode = onlineMaintenanceExitCode(terminal);
};

await runScriptWithErrorOutput(async () => {
  if (argument === "--help") {
    process.stdout.write(`${usage}\n`);
    return;
  }
  if (argument === selector) {
    await runMaintenance();
    return;
  }
  if (argument !== undefined) {
    panic(usage);
  }
  const { pool, ...options } = await readConfiguration();
  const emit = (outcome: PendingOnlineUnitOutcome) => {
    process.stdout.write(
      `${JSON.stringify({ event: "online.pending_unit", ...outcome })}\n`,
    );
  };
  const runUnit = async (skip?: ReadonlySet<string>) =>
    await runNextPendingOnlineUnit(pool, {
      ...options,
      repairs: ONLINE_MIGRATION_REPAIRS,
      skip,
    });
  const units = await drainPendingOnlineUnits({
    runUnit,
    sleep: Bun.sleep,
    emit,
  });
  process.stdout.write(
    `${JSON.stringify({ event: "online.pending_drained", units })}\n`,
  );
});
