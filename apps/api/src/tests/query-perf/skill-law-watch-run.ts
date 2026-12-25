import { panic } from "better-result";
import { sql } from "drizzle-orm";

import { ringDueLawSuggestions } from "@/api/lib/agent-skills/law-suggestion-queue";
import {
  watchSkillLawChanges,
  WORK_PAGE,
} from "@/api/lib/scheduler/tasks/skill-law-watch";
import type { GatedTestClientScope } from "@/api/tests/gated-test-database";

import { measureScheduledTaskReplay } from "./scheduled-task-replay";
import { QUERY_PERF_CONNECTION_SETTINGS } from "./settings";

/**
 * Put the uncited page before any trigger-generated changes in this disposable
 * corpus. Negative ids leave the identity sequence and the corpus rows alone.
 * The replay rolls back each drain, so only the tail grows between runs.
 */
export const measureSkillLawWatchHistory = async (
  openClient: GatedTestClientScope["openClient"],
) => {
  const { db } = openClient({ connection: QUERY_PERF_CONNECTION_SETTINGS });
  const measurements = [];
  let previous = 0;
  for (const history of [1000, 10_000]) {
    // db-await-in-loop: grow only the backlog beyond the same first page.
    await db.execute(sql`INSERT INTO legislation_work_changes (id, country, eli)
      OVERRIDING SYSTEM VALUE
      SELECT n - 1000000, 'CZE', 'fixture/skill-watch/' || n
      FROM generate_series(${previous + 1}::integer, ${history}::integer) n`);
    previous = history;
    // db-await-in-loop: each run needs the planner statistics for its queue size.
    await db.execute(sql`ANALYZE legislation_work_changes`);
    // db-await-in-loop: replay one admitted batch at each backlog size.
    const run = await measureScheduledTaskReplay({
      openClient,
      label: "skill law change queue",
      now: new Date("2026-12-17T10:00:00Z"),
      task: async ({ db: measured, dueAt }) => {
        const result = await watchSkillLawChanges(measured);
        if (result.acknowledged !== WORK_PAGE || result.inserted !== 0) {
          panic("Expected one full page of uncited work changes", result);
        }
        await ringDueLawSuggestions({
          db: measured,
          now: dueAt.claimedAtDate(),
          ring: async () => await Promise.resolve(),
        });
      },
    });
    measurements.push({ history, ...run });
  }
  return measurements;
};
