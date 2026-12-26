import { panic } from "better-result";
import { eq, sql } from "drizzle-orm";

import {
  SCOUT_KEY,
  SIGNAL_KIND,
  SIGNAL_KIND_ORIGIN,
  SIGNAL_SEVERITY,
} from "@stll/api-contract/signals";

import { organizationSettings } from "@/api/db/schema";
import { ringDueLawSuggestions } from "@/api/lib/agent-skills/law-suggestion-queue";
import {
  watchSkillLawChanges,
  WORK_PAGE,
} from "@/api/lib/scheduler/tasks/skill-law-watch";
import type {
  GatedTestClientScope,
  GatedTestDb,
} from "@/api/tests/gated-test-database";
import { takeLawSuggestions } from "@/api/tests/helpers/law-suggestions";
import { seedSkillMonitorScaling } from "@/api/tests/read-scaling/skill-monitor";

import { measureScheduledTaskReplay } from "./scheduled-task-replay";
import { QUERY_PERF_CONNECTION_SETTINGS } from "./settings";

const MEASURED_AT = new Date("2026-12-17T10:00:00Z");

/** More organizations than one watch rings, each with a day's calls waiting. */
const WAITING_ORGANIZATIONS = 80;
const WAITING_DRAFTS = 5;
const RUNG_ORGANIZATIONS = 64;

/** Due drafts of organizations that may start one; `cleanup` takes them back. */
const seedWaitingLawDrafts = async (
  db: GatedTestDb,
  { organizations, drafts }: { organizations: number; drafts: number },
) => {
  const owners: Awaited<ReturnType<typeof seedSkillMonitorScaling>>[] = [];
  // VACUUM leaves neither the drafts nor their dead rows to later measurements.
  const settle = async () => {
    await db.execute(
      sql`VACUUM (ANALYZE) organization_settings, signals, agent_skill_law_jobs`,
    );
  };
  const cleanup = async () => {
    for (const owner of owners) {
      // db-await-in-loop: each owner removes the rows it stored
      await owner.cleanup();
    }
    await settle();
  };
  try {
    for (let index = 0; index < organizations; index += 1) {
      // db-await-in-loop: a fixed number of fixture organizations
      const owner = await seedSkillMonitorScaling(db, 1);
      owners.push(owner);
      const { organizationId, skillId } = owner;
      // db-await-in-loop: each organization has a switch and a key of its own
      await takeLawSuggestions(db, organizationId);
      // db-await-in-loop: the switch was on before the drafts' signals
      await db
        .update(organizationSettings)
        .set({ lawSuggestionsEnabledAt: new Date("2026-12-01T00:00:00Z") })
        .where(eq(organizationSettings.organizationId, organizationId));
      // db-await-in-loop: one statement stores an organization's backlog
      await db.execute(sql`
        WITH stored AS (
          INSERT INTO signals (id, organization_id, kind, origin, scout_key, severity,
            title, summary, subject, evidence, suggestions, dedupe_key, created_at)
          SELECT gen_random_uuid(), ${organizationId}, ${SIGNAL_KIND.LAW_CHANGE},
            ${SIGNAL_KIND_ORIGIN[SIGNAL_KIND.LAW_CHANGE]}, ${SCOUT_KEY.LAW_CHANGE},
            ${SIGNAL_SEVERITY.NOTICE}, 'Law change', 'Waiting draft',
            '{"type":"none"}'::jsonb, '{}'::jsonb, '[]'::jsonb, 'waiting-' || n,
            '2026-12-16T00:00:00Z'::timestamptz
          FROM generate_series(1, ${drafts}::integer) n
          RETURNING id, organization_id)
        INSERT INTO agent_skill_law_jobs (signal_id, organization_id, skill_id, citation_id, run_at)
        SELECT id, organization_id, ${skillId}::uuid, gen_random_uuid(),
          '2026-12-16T00:00:00Z'::timestamptz
        FROM stored`);
    }
    await settle();
  } catch (error) {
    await cleanup();
    throw error;
  }
  return { cleanup };
};

/**
 * Put the uncited page before any trigger-generated changes in this disposable
 * corpus. Negative ids leave the identity sequence and the corpus rows alone.
 * The replay rolls back each drain, so only the tail grows between runs. The
 * drafts that wait are the same at both sizes.
 */
export const measureSkillLawWatchHistory = async (
  openClient: GatedTestClientScope["openClient"],
) => {
  const { db } = openClient({ connection: QUERY_PERF_CONNECTION_SETTINGS });
  const waiting = await seedWaitingLawDrafts(db, {
    organizations: WAITING_ORGANIZATIONS,
    drafts: WAITING_DRAFTS,
  });
  try {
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
        now: MEASURED_AT,
        task: async ({ db: measured, dueAt }) => {
          const result = await watchSkillLawChanges(measured);
          if (result.acknowledged !== WORK_PAGE || result.inserted !== 0) {
            panic("Expected one full page of uncited work changes", result);
          }
          const rings = await ringDueLawSuggestions({
            db: measured,
            now: dueAt.claimedAtDate(),
            ring: async () => await Promise.resolve(),
          });
          const { beyondPage, rung } = rings.unwrap();
          if (
            rung !== RUNG_ORGANIZATIONS ||
            beyondPage !== "left_to_next_watch"
          ) {
            panic("Expected one full page of waiting organizations", { rung });
          }
        },
      });
      measurements.push({ history, ...run });
    }
    return measurements;
  } finally {
    await waiting.cleanup();
  }
};
