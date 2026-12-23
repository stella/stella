/**
 * Capture bounded pages before the projection cutover, using --after to
 * resume at nextAfter. Replan any page whose capture reported unavailable
 * decisions before applying with --apply <file>. Retry a held or apply-time
 * unreadable candidate with the same plan.
 */
import { panic } from "better-result";
import { readFile, stat } from "node:fs/promises";
import { parseArgs } from "node:util";
import * as v from "valibot";

import { runScriptWithErrorOutput } from "@stll/errors/script-error";

import {
  CORPUS_NOTE_CALL_REFRESH_PAGE_SIZE,
  readCorpusNoteCallRefreshCandidates,
} from "@/api/lib/case-law/corpus-ast-census";
import {
  enterCaseLawMaintenanceLane,
  failOverranMaintenancePass,
  openCaseLawReadOnlySession,
} from "@/api/lib/case-law/maintenance-lane";
import {
  type CorpusProjectionServedCopyHold,
  refreshCaseLawProjectionTextTx,
} from "@/api/lib/legal-search/corpus-index-projection-desired-state";
import { brandPersistedCaseLawDecisionId } from "@/api/lib/safe-id-boundaries";

const STATEMENT_TIMEOUT_MS = 5000;
const LOCK_TIMEOUT_MS = 1000;
const PLAN_TIMEOUT_MS = 60_000;
const APPLY_TIMEOUT_MS = 60_000;
const MAX_PLAN_BYTES = 16_384;
const uuid = v.pipe(v.string(), v.uuid(), v.toLowerCase());

const planSchema = v.strictObject({
  scanned: v.pipe(
    v.number(),
    v.integer(),
    v.minValue(0),
    v.maxValue(CORPUS_NOTE_CALL_REFRESH_PAGE_SIZE),
  ),
  nextAfter: v.nullable(uuid),
  unavailable: v.pipe(
    v.array(
      v.strictObject({
        decisionId: uuid,
        reason: v.picklist(["chunk-budget", "unreadable"]),
      }),
    ),
    v.maxLength(CORPUS_NOTE_CALL_REFRESH_PAGE_SIZE),
  ),
  candidates: v.pipe(
    v.array(
      v.strictObject({
        decisionId: uuid,
        expectedEpoch: v.pipe(v.string(), v.regex(/^\d{1,19}$/u)),
        expectedContentHash: v.pipe(v.string(), v.regex(/^[\da-f]{64}$/u)),
      }),
    ),
    v.maxLength(CORPUS_NOTE_CALL_REFRESH_PAGE_SIZE),
    v.check(
      (rows) =>
        new Set(rows.map(({ decisionId }) => decisionId)).size === rows.length,
      "Duplicate decision in refresh plan",
    ),
  ),
});

type Plan = v.InferOutput<typeof planSchema>;
type Candidate = Plan["candidates"][number];
type HeldDecision = { decisionId: string } & Pick<
  CorpusProjectionServedCopyHold,
  "copies" | "omittedCopies"
>;

const applyPlan = async (plan: Plan, candidates: readonly Candidate[]) => {
  const held: HeldDecision[] = [];
  if (candidates.length === 0) {
    return {
      selected: plan.candidates.length,
      refreshed: 0,
      skipped: plan.candidates.length,
      held,
    };
  }
  const result = await enterCaseLawMaintenanceLane({
    mode: "bounded",
    laneWaitMs: STATEMENT_TIMEOUT_MS,
    workTimeoutMs: APPLY_TIMEOUT_MS,
    statementTimeout: STATEMENT_TIMEOUT_MS,
    lockTimeout: LOCK_TIMEOUT_MS,
    signal: AbortSignal.timeout(APPLY_TIMEOUT_MS + STATEMENT_TIMEOUT_MS),
    work: async ({ ingestionDb }, signal) => {
      let refreshed = 0;
      for (const {
        decisionId,
        expectedEpoch,
        expectedContentHash,
      } of candidates) {
        signal.throwIfAborted();
        // db-await-in-loop: one guarded projection transaction per planned decision.
        const outcome = await ingestionDb(
          async (tx) =>
            await refreshCaseLawProjectionTextTx(tx, {
              decisionId: brandPersistedCaseLawDecisionId(decisionId),
              expectedEpoch: BigInt(expectedEpoch),
              expectedContentHash,
            }),
        );
        if (outcome.isErr()) {
          const { copies, omittedCopies } = outcome.error;
          held.push({ decisionId, copies, omittedCopies });
        } else if (outcome.value.type === "refreshed") {
          refreshed += 1;
        }
      }
      return {
        selected: plan.candidates.length,
        refreshed,
        held,
        skipped: plan.candidates.length - refreshed - held.length,
      };
    },
  });
  if (result.status === "busy") {
    return panic("Case-law maintenance lane is busy; retry the same plan");
  }
  if (result.status === "overran") {
    return failOverranMaintenancePass(result);
  }
  return result.value;
};

const readPlanFile = async (path: string): Promise<Plan> => {
  const { size } = await stat(path);
  if (size > MAX_PLAN_BYTES) {
    return panic("Expected one bounded note-call projection plan page");
  }
  const raw = await readFile(path, "utf-8");
  const parsed: unknown = JSON.parse(raw);
  return v.parse(planSchema, parsed);
};

await runScriptWithErrorOutput(async () => {
  const { values } = parseArgs({
    options: {
      after: { type: "string" },
      source: { type: "string" },
      apply: { type: "string" },
    },
  });
  const signal = AbortSignal.timeout(PLAN_TIMEOUT_MS);
  const { ingestionDb } = await openCaseLawReadOnlySession({
    reads: "interactive",
    boundedRead: {
      signal,
      laneWaitMs: STATEMENT_TIMEOUT_MS,
      statementTimeoutMs: STATEMENT_TIMEOUT_MS,
      transactionTimeoutMs: 2 * STATEMENT_TIMEOUT_MS,
      idleInTransactionTimeoutMs: LOCK_TIMEOUT_MS,
      lockTimeoutMs: LOCK_TIMEOUT_MS,
    },
  });
  if (values.apply === undefined) {
    const after =
      values.after === undefined ? undefined : v.parse(uuid, values.after);
    const plan = await readCorpusNoteCallRefreshCandidates(ingestionDb, {
      signal,
      selection: {
        type: "page",
        after,
        source: values.source,
      },
    });
    process.stdout.write(`${JSON.stringify(plan)}\n`);
    return;
  }
  if (values.after !== undefined || values.source !== undefined) {
    panic("Apply takes a plan file without scan options");
  }
  const plan = await readPlanFile(values.apply);
  if (plan.unavailable.length > 0) {
    panic(
      "Plan has capture-time unavailable decisions; replan this page before applying",
    );
  }
  const { candidates, unavailable } = await readCorpusNoteCallRefreshCandidates(
    ingestionDb,
    {
      signal,
      selection: { type: "plan", candidates: plan.candidates },
    },
  );
  const outcome = await applyPlan(plan, candidates);
  const skipped = outcome.skipped - unavailable.length;
  process.stdout.write(
    `${JSON.stringify({ ...outcome, skipped, unavailable })}\n`,
  );
  if (outcome.held.length > 0 || unavailable.length > 0) {
    process.exitCode = 1;
  }
});
