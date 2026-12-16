import { asc, gt, sql } from "drizzle-orm";

import { caseLawDecisions } from "@/api/db/schema";
import { readParsedInputStateBackfillEnvironment } from "@/api/env-parsed-input-state-backfill";
import { lockCaseLawDecisionWalkPage } from "@/api/lib/db/aggregate-lock";
import { deriveCaseLawParsedInputStateBatch } from "@/api/lib/db/transitions";
import { SCHEDULER_BACKFILL_IDS } from "@/api/lib/scheduler/backfill-config";
import type { SchedulerTask } from "@/api/lib/scheduler/types";
import { recordSystemAudit } from "@/api/lib/system-audit/record";

import {
  createOneShotBackfillTask,
  type OneShotBackfillOptions,
} from "./one-shot-backfill";

export const BACKFILL_CASE_LAW_PARSED_INPUT_STATE_TASK =
  "caseLaw.backfillParsedInputState" as const;

const DEFAULT_PAGE_ROWS = 1000;

/** Historical NULLs form a fixed set: the trigger derives every later write. */
export const createCaseLawParsedInputStateBackfill = ({
  pageRows = DEFAULT_PAGE_ROWS,
  ...options
}: OneShotBackfillOptions): SchedulerTask =>
  createOneShotBackfillTask(
    {
      name: SCHEDULER_BACKFILL_IDS.parsedInputState,
      tableName: "case_law_decisions",
      pageRows,
      killSwitch: {
        engaged: () =>
          readParsedInputStateBackfillEnvironment()
            .CASE_LAW_PARSED_INPUT_STATE_BACKFILL_KILL_SWITCH,
        event: "scheduler.case_law_parsed_input_state_backfill_disabled",
      },
      batch: async ({ tx, cursor, size, runId, signal }) => {
        const page = await tx
          .select({
            id: caseLawDecisions.id,
            state: caseLawDecisions.parsedInputState,
          })
          .from(caseLawDecisions)
          .where(
            cursor === null
              ? undefined
              : gt(caseLawDecisions.id, sql`${cursor}::uuid`),
          )
          .orderBy(asc(caseLawDecisions.id))
          .limit(size);
        if (page.length === 0) {
          return { cursor: null, done: true, value: 0 };
        }
        // An abort during the page read must not derive one more batch.
        signal.throwIfAborted();
        const underived = ({ state }: (typeof page)[number]) => state === null;
        const locked = await lockCaseLawDecisionWalkPage({
          tx,
          page,
          writes: underived,
        });
        const walked = locked.type === "held" ? [] : locked.rows;
        const last = walked.at(-1);
        // Another writer holds the first row to derive: the next run asks for
        // the same page again.
        if (last === undefined) {
          return { cursor, done: false, value: 0 };
        }
        const updated = await deriveCaseLawParsedInputStateBatch({
          tx,
          ids: walked.filter(underived).map(({ id }) => id),
          recordTransitionAuditEvent: async (count) => {
            await recordSystemAudit(
              tx,
              "system:case-law-parsed-input-state-backfill",
              { subject: runId, counts: { updatedDecisions: count } },
            );
          },
        });
        return { cursor: last.id, done: false, value: updated };
      },
      events: {
        held: "scheduler.case_law_parsed_input_state_backfill_held",
        leaseLost: "scheduler.case_law_parsed_input_state_backfill_lease_lost",
        progress: "scheduler.case_law_parsed_input_state_backfilled",
        failure: "Case-law parsed input state backfill failed",
      },
      attribute: "parsedInputState",
    },
    options,
  );
