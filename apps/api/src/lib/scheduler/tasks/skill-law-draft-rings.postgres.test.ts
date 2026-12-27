import { panic } from "better-result";
import { describe, expect, spyOn, test } from "bun:test";
import { eq } from "drizzle-orm";

import { schedulerJobs } from "@/api/db/schema";
import { createSafeId, type SafeId } from "@/api/lib/branded-types";
import { logger } from "@/api/lib/observability/logger";
import { DECLARED_SCHEDULER_JOBS } from "@/api/lib/scheduler/jobs";
import type { GatedTestDb } from "@/api/tests/gated-test-database";
import {
  draft,
  DRAFT_START,
  jobOf,
  proposalsOf,
  withWaiting,
} from "@/api/tests/helpers/law-draft-runs";
import { createLeasedSchedulerJobFixture } from "@/api/tests/helpers/leased-scheduler-job";

import { ringWaitingLawDrafts } from "./skill-law-draft-rings";

const REFUSED_EVENT = "scheduler.skill_law_draft_queue_refused";
const AVAILABLE_EVENT = "scheduler.skill_law_draft_queue_available";
const RUNG_EVENT = "scheduler.skill_law_drafts_rung";

/** The error Bun's Valkey client raises for a command without a grant. */
const refused = async () =>
  await Promise.reject(
    Object.assign(new Error("NOPERM No permissions to access a key"), {
      code: "ERR_REDIS_SERVER_ERROR",
    }),
  );

const withWatchJob = async (
  db: GatedTestDb,
  run: (
    watch: (
      at: string,
      ring: (signalId: SafeId<"signal">) => Promise<void>,
    ) => Promise<unknown>,
  ) => Promise<void>,
) => {
  const id = `test.lawDraftRings.${Bun.randomUUIDv7()}`;
  await db.insert(schedulerJobs).values(
    createLeasedSchedulerJobFixture({
      id,
      task: "test.lawDraftRings",
      nextRunAt: new Date(DRAFT_START),
      payload: { setting: "kept" },
    }),
  );
  const storedJob = async () =>
    (await db.select().from(schedulerJobs).where(eq(schedulerJobs.id, id))).at(
      0,
    ) ?? panic("The watch's job row is missing");
  try {
    // Every run reads the row afresh, as a run on another instance does, and
    // answers with the events it logged, or with the error that failed it.
    await run(async (at, ring) => {
      const spies = [spyOn(logger, "info"), spyOn(logger, "error")];
      try {
        const settled = await ringWaitingLawDrafts({
          db,
          job: await storedJob(),
          logger,
          now: new Date(at),
          ring,
          runId: createSafeId<"schedulerJobRun">(),
        });
        if (settled.isErr()) {
          return settled.error.cause;
        }
        return spies.flatMap(({ mock }) =>
          mock.calls.flatMap(([event, attributes]) =>
            event === RUNG_EVENT
              ? [String(attributes?.["outcome"])]
              : [event].filter((name) =>
                  [REFUSED_EVENT, AVAILABLE_EVENT].includes(name),
                ),
          ),
        );
      } finally {
        for (const spy of spies) {
          spy.mockRestore();
        }
      }
    });
    expect((await storedJob()).payload).toMatchObject({ setting: "kept" });
  } finally {
    await db.delete(schedulerJobs).where(eq(schedulerJobs.id, id));
  }
};

describe.skipIf(process.env["STELLA_RUN_POSTGRES_TESTS"] !== "true")(
  "rings of waiting law drafts",
  () => {
    test("registering the watch again keeps the stored refusal", () => {
      expect(
        DECLARED_SCHEDULER_JOBS.find(
          ({ id }) => id === "agentSkills.watchLawChanges.minutely",
        ),
      ).toMatchObject({ payloadUpdate: "preserve" });
    });

    test("drafts wait out a refused queue and run once it is granted", async () => {
      await withWaiting(async ({ db, fixture, signalId }) => {
        await withWatchJob(db, async (watch) => {
          const before = await jobOf(db, signalId);
          expect(await watch(DRAFT_START, refused)).toEqual([
            "waiting_for_queue_access",
            REFUSED_EVENT,
          ]);
          // The refusal took no try and left the draft due.
          expect(await jobOf(db, signalId)).toEqual(before);

          const rung: SafeId<"signal">[] = [];
          const granted = async (id: SafeId<"signal">) => {
            await Promise.resolve();
            rung.push(id);
          };
          expect(await watch("2098-02-01T06:01:00Z", granted)).toEqual([
            "rung",
            AVAILABLE_EVENT,
          ]);
          expect(rung).toContain(signalId);
          expect(await draft(db, { fixture, signalId })).toBe("drafted");
          expect(await proposalsOf(db, signalId)).toHaveLength(1);
        });
      });
    });

    test("a refusal is reported once a day while it lasts, and anew after a grant", async () => {
      await withWaiting(async ({ db }) => {
        await withWatchJob(db, async (watch) => {
          const granted = async () => await Promise.resolve();
          const waiting = "waiting_for_queue_access";
          const runs = [
            [DRAFT_START, refused, [waiting, REFUSED_EVENT]],
            ["2098-02-01T06:01:00Z", refused, [waiting]],
            ["2098-02-02T05:59:59Z", refused, [waiting]],
            ["2098-02-02T06:00:00Z", refused, [waiting, REFUSED_EVENT]],
            ["2098-02-02T06:01:00Z", refused, [waiting]],
            ["2098-02-02T06:02:00Z", granted, ["rung", AVAILABLE_EVENT]],
            ["2098-02-02T06:03:00Z", granted, ["rung"]],
            ["2098-02-02T06:04:00Z", refused, [waiting, REFUSED_EVENT]],
          ] as const;
          for (const [at, ring, events] of runs) {
            // db-await-in-loop: each run starts from what the last one stored
            expect(await watch(at, ring)).toEqual([...events]);
          }
        });
      });
    });

    test("any other queue error still fails the run", async () => {
      await withWaiting(async ({ db }) => {
        await withWatchJob(db, async (watch) => {
          for (const error of [
            Object.assign(new Error("Connection closed"), {
              code: "ERR_REDIS_CONNECTION_CLOSED",
            }),
            ...[
              "OOM command not allowed",
              "NOAUTH Authentication required.",
              "WRONGPASS invalid username-password pair or user is disabled.",
              "ERR the script stopped on NOPERM",
            ].map((message) =>
              Object.assign(new Error(message), {
                code: "ERR_REDIS_SERVER_ERROR",
              }),
            ),
            new Error("NOPERM No permissions to access a key"),
          ]) {
            expect(
              await watch(DRAFT_START, async () => await Promise.reject(error)),
            ).toBe(error);
          }
        });
      });
    });
  },
);
