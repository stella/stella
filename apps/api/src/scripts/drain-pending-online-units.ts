import { panic } from "better-result";

import { printError } from "@stll/errors";
import { runScriptWithErrorOutput } from "@stll/errors/script-error";

import { resolveDatabaseUrl } from "../db-url";
import { createOnlineIndexHold } from "../db/online-index-gate";
import {
  openOnlineIndexObserver,
  openOnlineRepairConnection,
} from "../db/online-index-observer";
import {
  ONLINE_MIGRATION_REPAIRS,
  runNextPendingOnlineUnit,
} from "../db/online-migrations";
import type { PendingOnlineUnitOutcome } from "../db/online-migrations";
import { drainPendingOnlineUnits } from "../db/pending-online-drain";
import { envDbLoadGate } from "../env-db-load-gate";
import {
  requireEbsConfiguration,
  resolveEbsConfiguration,
} from "../lib/db/ebs-signal-reader";

// Builds every pending online entry a `migrate --online=finalized` run left,
// one unit per session, through the same health gate as the deploy.
const selector = "--maintenance-unit=corpus-projection-revision-space";
const argument = process.argv[2];
if (
  process.argv.length > 3 ||
  (argument !== undefined && argument !== selector)
) {
  panic(`Usage: db:drain-pending-online [${selector}]`);
}
const ebs = requireEbsConfiguration(resolveEbsConfiguration(envDbLoadGate));
if (ebs.isErr()) {
  printError("[drain-pending-online] failed:", ebs.error);
  process.exit(1);
}
const url = resolveDatabaseUrl();
if (!url) {
  panic("Draining pending online units requires a database connection");
}

await runScriptWithErrorOutput(async () => {
  const hold = createOnlineIndexHold();
  const emit = (outcome: PendingOnlineUnitOutcome) => {
    process.stdout.write(
      `${JSON.stringify({ event: "online.pending_unit", ...outcome })}\n`,
    );
  };
  const runUnit = async (skip?: ReadonlySet<string>) =>
    await runNextPendingOnlineUnit(
      { reserve: async () => await openOnlineRepairConnection(url) },
      {
        indexGate: { ebs: ebs.value, hold },
        reserveObserver: async () => await openOnlineIndexObserver(url),
        repairs: ONLINE_MIGRATION_REPAIRS,
        skip,
        maintenanceUnit:
          argument === selector
            ? "corpus-projection-revision-space"
            : undefined,
      },
    );
  if (argument === selector) {
    for (const attempt of [1, 2]) {
      const result = await runUnit();
      emit(result);
      if (result.type === "ran" && result.outcome.type === "complete") {
        return;
      }
      if (
        attempt === 1 &&
        result.type === "ran" &&
        result.outcome.type === "deferred" &&
        result.outcome.step === "corpus-projection-revision-space:vacuum"
      ) {
        await Bun.sleep(result.outcome.retryAfterMs);
        continue;
      }
      process.exitCode = 1;
      return;
    }
    return;
  }
  const units = await drainPendingOnlineUnits({
    runUnit,
    sleep: Bun.sleep,
    emit,
  });
  process.stdout.write(
    `${JSON.stringify({ event: "online.pending_drained", units })}\n`,
  );
});
