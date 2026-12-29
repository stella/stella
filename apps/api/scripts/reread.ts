import { panic } from "better-result";
import { parseArgs } from "node:util";

import { registerPublisherRequestGate } from "@stll/case-law-ingestion-core/publisher-request-gate-hook";
import { sleepUntilAborted } from "@stll/concurrency/sleep-until-aborted";
import { decideStart } from "@stll/db-load-gate/health";

import { createDatabaseLoadVerdictReader } from "../src/db/backfill-runtime";
import { czNsAdapter } from "../src/handlers/case-law/ingestion/adapters/cz-ns";
import { caseLawCorpusDependencies } from "../src/handlers/case-law/ingestion/pipeline/dependencies";
import {
  createList,
  listHistory,
  offlineGate,
  reportList,
  restoreCheck,
  restoreList,
  runList,
  sourceForList,
  stopList,
} from "../src/handlers/case-law/ingestion/reread-list";
import { toSafeId } from "../src/lib/branded-types";
import {
  type CaseLawScriptHandles,
  enterCaseLawMaintenanceLane,
  openCaseLawReadOnlySession,
} from "../src/lib/case-law/maintenance-lane";
import { replayDisabledFor } from "../src/lib/case-law/replay-policy";
import { schedulerBackfillConfig } from "../src/lib/scheduler/backfill-config";

registerPublisherRequestGate(offlineGate);
const output = (value: unknown) => {
  process.stdout.write(`${JSON.stringify(value)}\n`);
};
const stop = new AbortController();
for (const name of ["SIGINT", "SIGTERM"]) {
  process.on(name, () => stop.abort());
}
const idsFromFile = async (file: string) =>
  (await Bun.file(file).text())
    .trim()
    .split(/\s+/u)
    .map((id) => toSafeId<"caseLawDecision">(id.toLowerCase()));
async function main() {
  const {
    values,
    positionals: [mode, ...extra],
  } = parseArgs({
    args: Bun.argv.slice(2),
    allowPositionals: true,
    options: {
      source: { type: "string" },
      file: { type: "string" },
      "stop-after": { type: "string" },
      apply: { type: "boolean" },
      run: { type: "string" },
      help: { type: "boolean" },
      ids: { type: "boolean" },
    },
  });
  if (values.help) {
    process.stdout
      .write(`Checked reread requires background replay off for the source.
create --source cz-ns --file ids.txt --stop-after N [--apply]
run --run UUID [--apply]
stop --run UUID [--apply]
restore --run UUID [--file ids.txt] [--apply]
report --run UUID [--ids]
restore-check --run UUID
Without --apply, changes are previewed only. Stop ends the run permanently.
`);
    return 0;
  }
  if (
    (mode === "create" || mode === "run") &&
    !replayDisabledFor(czNsAdapter.key)
  ) {
    output({ reason: "background_replay_enabled", source: czNsAdapter.key });
    return 1;
  }
  if (
    extra.length ||
    (values.apply && !["create", "restore", "stop", "run"].includes(mode ?? ""))
  ) {
    return 1;
  }
  const lane = new AbortController();
  const cancelLane = () => lane.abort();
  stop.signal.addEventListener("abort", cancelLane, { once: true });
  const work = async ({
    rootDb,
    ingestionDb: scopedDb,
  }: CaseLawScriptHandles) => {
    // After admission, let the current item commit and print the final counts.
    if (mode === "run" || mode === "restore") {
      stop.signal.removeEventListener("abort", cancelLane);
    }
    const corpus = caseLawCorpusDependencies();
    if (mode === "create") {
      const stopAfter = Number(values["stop-after"]);
      if (
        values.source !== czNsAdapter.key ||
        !values.file ||
        !Number.isSafeInteger(stopAfter) ||
        stopAfter < 1 ||
        stopAfter > 2_147_483_647
      ) {
        return 1;
      }
      const decisionIds = await idsFromFile(values.file);
      const sourceId = await sourceForList(scopedDb);
      const history = await listHistory({ scopedDb, sourceId, corpus });
      output(history);
      if (history.blocked) {
        return 1;
      }
      output(
        await createList(
          { scopedDb, sourceId, corpus },
          {
            decisionIds,
            progress: output,
            stopAfter,
            signal: stop.signal,
            apply: !!values.apply,
          },
        ),
      );
      return 0;
    }
    const runId = toSafeId<"caseLawRereadRun">(
      values.run?.toLowerCase() ?? panic("Missing run"),
    );
    const sourceId = await sourceForList(scopedDb, runId);
    // Only the maintenance handle can read the audit receipts.
    const maintenance = rootDb.transaction;
    const ctx = { scopedDb, sourceId, corpus };
    switch (mode ?? "") {
      case "report": {
        const report = await reportList(maintenance, runId, !!values.ids);
        stop.signal.throwIfAborted();
        output(report);
        return 0;
      }
      case "stop":
        output(await stopList({ maintenance }, runId, !!values.apply));
        return 0;
      case "restore-check":
        for await (const row of restoreCheck(
          { ...ctx, scopedDb: maintenance },
          runId,
          stop.signal,
        )) {
          stop.signal.throwIfAborted();
          output(row);
        }
        stop.signal.throwIfAborted();
        return 0;
      case "restore":
      case "run": {
        if (mode === "run" && !values.apply) {
          output({
            runId,
            ...(await reportList(maintenance, runId, true)),
          });
          return 0;
        }
        const config = schedulerBackfillConfig();
        const read = createDatabaseLoadVerdictReader({
          db: rootDb,
          config,
          tableName: "case_law_decisions",
          warn: () => output({ gate: "unavailable" }),
        });
        const controls = {
          progress: output,
          maintenance,
          signal: stop.signal,
          clock: () => performance.now(),
          wait: async () => await sleepUntilAborted(5000, stop.signal),
          admitted: async () =>
            decideStart(await read(), "backfill_batch", config).decision ===
            "start",
        };
        return mode === "restore"
          ? await restoreList(ctx, runId, {
              ...controls,
              apply: !!values.apply,
              selection:
                values.file === undefined
                  ? undefined
                  : await idsFromFile(values.file),
            })
          : await runList(ctx, runId, controls);
      }
      default:
        return 1;
    }
  };
  if (!values.apply) {
    return await work(
      await openCaseLawReadOnlySession({ reads: "paged", signal: stop.signal }),
    );
  }
  const result = await enterCaseLawMaintenanceLane({
    mode: "bounded",
    laneWaitMs: 1000,
    workTimeoutMs: 86_400_000,
    statementTimeout: 30_000,
    lockTimeout: 2000,
    signal: lane.signal,
    work,
  });
  if (result.status === "ran") {
    return result.value;
  }
  const reason = result.status === "busy" ? "lane_busy" : "timeout";
  output({
    reason: stop.signal.aborted ? "signal" : reason,
    processed: 0,
  });
  return 75;
}
try {
  const code = await main();
  process.exitCode = stop.signal.aborted && code === 0 ? 75 : code;
} catch {
  output({
    reason: stop.signal.aborted ? "signal" : "command_failed",
    processed: null,
    openMirrors: null,
  });
  process.exitCode = stop.signal.aborted ? 75 : 1;
}
