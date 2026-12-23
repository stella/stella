import { eq, sql } from "drizzle-orm";

import type { SkillBlindTestStatus } from "@stll/api-contract/skill-blind-test";
import { DAY_IN_MS } from "@stll/time";

import { organization, user } from "@/api/db/auth-schema";
import { agentSkills, skillBlindTests, workspaces } from "@/api/db/schema";
import {
  AUDIT_ACTION,
  AUDIT_RESOURCE_TYPE,
  recordAuditGroups,
} from "@/api/lib/audit-log";
import { createSafeId, toSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { reconcileSkillBlindTests } from "@/api/lib/scheduler/tasks/skill-blind-test-reconcile";
import { sweepSkillBlindTests } from "@/api/lib/scheduler/tasks/skill-blind-test-retention";
import type { SchedulerTask } from "@/api/lib/scheduler/types";
import type {
  GatedTestClientScope,
  GatedTestDb,
} from "@/api/tests/gated-test-database";
import { mintAuthProviderId } from "@/api/tests/helpers/auth-provider-id";
import { skillBlindTestStateFields } from "@/api/tests/helpers/skill-blind-test-state-fields";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";

import { measureScheduledTaskReplay } from "./scheduled-task-replay";
import { QUERY_PERF_CONNECTION_SETTINGS } from "./settings";

const USER_ID = toSafeId<"user">("01990000-00e7-7000-8000-000000000001");
const NOW = new Date("2026-12-18T00:00:00Z");
/** An organization runs one test at a time, so each stuck one has its own. */
const ORGANIZATIONS = 25;
const EXPIRED_TESTS = 25;
const INSERT_CHUNK = 1000;
/**
 * Entries in the audit log before the first run. Each run adds its own, so in
 * an empty log the indexes would grow a level between the two history sizes.
 */
const AUDIT_ENTRIES_PER_MATTER = 200;
const AUDIT_SEED_EXECUTION = {
  performer: { type: "service", id: "query-perf-seed", name: null },
  trigger: { type: "system", source: "query-perf-seed" },
} as const;
const SEALED = Buffer.alloc(64);

type MeasuredMatter = {
  organizationId: SafeId<"organization">;
  skillId: SafeId<"agentSkill">;
  workspaceId: SafeId<"workspace">;
};

const seedMatters = async (db: GatedTestDb): Promise<MeasuredMatter[]> => {
  await db
    .insert(user)
    .values({
      email: "skill-blind-test-measurement@example.test",
      emailVerified: true,
      id: USER_ID,
      name: "Skill blind test measurement",
    })
    .onConflictDoNothing();
  const matters = Array.from({ length: ORGANIZATIONS }, () => ({
    organizationId: mintAuthProviderId<"organization">(),
    skillId: createSafeId<"agentSkill">(),
    workspaceId: createSafeId<"workspace">(),
  }));
  await db.insert(organization).values(
    matters.map(({ organizationId }) => ({
      createdAt: NOW,
      id: organizationId,
      name: "Skill blind test measurement",
      slug: organizationId,
    })),
  );
  await db.insert(workspaces).values(
    matters.map(({ organizationId, workspaceId }) => ({
      id: workspaceId,
      organizationId,
      name: "Skill blind test measurement",
      reference: workspaceId,
    })),
  );
  for (const { organizationId, workspaceId } of matters) {
    // db-await-in-loop: seeds the audit log matter by matter before the measured runs.
    await db.transaction(async (tx) => {
      await recordAuditGroups({
        tx: asTestRaw(tx),
        groups: [
          {
            bindings: {
              organizationId,
              workspaceId,
              userId: USER_ID,
              execution: AUDIT_SEED_EXECUTION,
            },
            events: Array.from({ length: AUDIT_ENTRIES_PER_MATTER }, () => ({
              action: AUDIT_ACTION.UPDATE,
              resourceType: AUDIT_RESOURCE_TYPE.SKILL_BLIND_TEST,
              resourceId: createSafeId<"skillBlindTest">(),
              metadata: {},
            })),
          },
        ],
      });
    });
  }
  // A test without its skill is removed, so the ones that stay have one.
  await db.insert(agentSkills).values(
    matters.map(({ organizationId, skillId }) => ({
      id: skillId,
      organizationId,
      userId: USER_ID,
      name: "Skill blind test measurement",
      slug: "skill-blind-test-measurement",
      description: "Skill blind test measurement",
      scope: "private" as const,
      origin: "authored" as const,
      metadata: {},
      contentHash: "0".repeat(64),
      body: "Skill blind test measurement",
    })),
  );
  return matters;
};

type SeededTests = {
  count: number;
  expiresAt: Date;
  matters: readonly MeasuredMatter[];
  status: SkillBlindTestStatus;
};

/** `count` tests, spread over the matters in turn. */
const insertTests = async (
  db: GatedTestDb,
  { count, expiresAt, matters, status }: SeededTests,
) => {
  const rows = Array.from(
    { length: Math.ceil(count / matters.length) },
    () => matters,
  )
    .flat()
    .slice(0, count);
  for (let start = 0; start < count; start += INSERT_CHUNK) {
    // db-await-in-loop: seeds the tests in bounded chunks before the measured run.
    await db.insert(skillBlindTests).values(
      rows.slice(start, start + INSERT_CHUNK).map((matter) => ({
        id: createSafeId<"skillBlindTest">(),
        ...matter,
        userId: USER_ID,
        skillContentHash: "0".repeat(64),
        status,
        contaminations: [],
        documentCount: 1,
        promptVersion: 1,
        confirmedUnits: 1,
        packetCiphertext: SEALED,
        packetIv: SEALED,
        outcomeCiphertext: SEALED,
        outcomeIv: SEALED,
        ...skillBlindTestStateFields(status),
        startedAt: new Date(NOW.getTime() - DAY_IN_MS),
        expiresAt,
      })),
    );
  }
};

type MeasuredJob = {
  label: string;
  /** The rows one run has to work through, the same at every history size. */
  due: (matters: readonly MeasuredMatter[]) => SeededTests;
  task: SchedulerTask;
};

const measureHistory = async (
  openClient: GatedTestClientScope["openClient"],
  { due, label, task }: MeasuredJob,
) => {
  const { db } = openClient({ connection: QUERY_PERF_CONNECTION_SETTINGS });
  const matters = await seedMatters(db);
  const measurements = [];
  for (const history of [1000, 10_000]) {
    // db-await-in-loop: each history size is seeded on its own before its run is measured.
    await db.delete(skillBlindTests).where(eq(skillBlindTests.userId, USER_ID));
    // db-await-in-loop: finished tests the run must not walk.
    await insertTests(db, {
      count: history,
      expiresAt: new Date(NOW.getTime() + DAY_IN_MS),
      matters,
      status: "completed",
    });
    // db-await-in-loop: the same due rows are present at both history sizes.
    await insertTests(db, due(matters));
    // db-await-in-loop: each scenario gets current statistics before its run.
    await db.execute(sql`ANALYZE skill_blind_tests`);
    // db-await-in-loop: one measured run per independently seeded history size.
    measurements.push({
      history,
      ...(await measureScheduledTaskReplay({
        openClient,
        label,
        task,
        now: NOW,
      })),
    });
  }
  return measurements;
};

/** 25 expired tests beside 1,000 and 10,000 still inside their retention. */
export const measureSkillBlindTestSweepHistory = async (
  openClient: GatedTestClientScope["openClient"],
) =>
  await measureHistory(openClient, {
    label: "skill blind test sweep",
    task: sweepSkillBlindTests,
    due: (matters) => ({
      count: EXPIRED_TESTS,
      expiresAt: new Date(NOW.getTime() - DAY_IN_MS),
      matters,
      status: "completed",
    }),
  });

/**
 * The sweep closes its rows side by side, each on a connection of its own. The
 * measured run has one connection, so its transactions take turns.
 */
const reconcileInTurn: SchedulerTask = async (context) => {
  let last: Promise<unknown> = Promise.resolve();
  const transaction: typeof context.db.transaction = async (run) => {
    const turn = last.then(async () => await context.db.transaction(run));
    last = Promise.allSettled([turn]);
    return await turn;
  };
  return await reconcileSkillBlindTests({
    ...context,
    db: asTestRaw<typeof context.db>({ transaction }),
  });
};

/** 25 tests whose worker is gone, beside 1,000 and 10,000 finished ones. */
export const measureSkillBlindTestReconcileHistory = async (
  openClient: GatedTestClientScope["openClient"],
) =>
  await measureHistory(openClient, {
    label: "skill blind test reconcile",
    task: reconcileInTurn,
    due: (matters) => ({
      count: ORGANIZATIONS,
      expiresAt: new Date(NOW.getTime() + DAY_IN_MS),
      matters,
      status: "running",
    }),
  });
