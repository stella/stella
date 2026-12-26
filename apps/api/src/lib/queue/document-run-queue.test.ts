/**
 * What a document run queue adds for a feature that asks for it: a heartbeat,
 * retention, and a handoff that never fails its request. The feature here is
 * a row in memory, so each test sees the owner's part alone.
 */
import { panic, Result } from "better-result";
import { describe, expect, test } from "bun:test";

import { createSafeId, toSafeId } from "@/api/lib/branded-types";
import { ActionAdmissionError } from "@/api/lib/errors/action-admission-error";
import {
  createDocumentRunJobs,
  createDocumentRunQueue,
  STANDARD_DOCUMENT_RUN_LIMITS,
} from "@/api/lib/queue/document-run-queue";
import type { StuckRunAges } from "@/api/lib/queue/document-run-queue";
import {
  documentRunReconciler,
  sweepDocumentRuns,
} from "@/api/lib/queue/document-run-reconcile";
import type { RootRunActor } from "@/api/lib/root-scoped-db";
import type { SchedulerDb } from "@/api/lib/scheduler/types";
import { testModelAdmission } from "@/api/tests/helpers/model-dispatch-admission";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";

const ENDED_MS = 1000;
const HEARTBEAT_MS = 1;
const db = asTestRaw<SchedulerDb>({});

const member = {
  runId: createSafeId<"documentReviewRun">(),
  organizationId: toSafeId<"organization">("org_fixture"),
  workspaceId: createSafeId<"workspace">(),
  userId: toSafeId<"user">("user_fixture"),
};
const actor = asTestRaw<RootRunActor<"documentReviewRun">>(member);
const admission = testModelAdmission(member.organizationId);

const jobs = createDocumentRunJobs<
  "document-review-runs-v2",
  "documentReviewRun"
>({ name: "document-review-runs-v2", jobName: "run-fixture" });

type FeatureOptions = {
  renew?: () => Promise<boolean>;
  execute?: (deadline: () => AbortSignal) => Promise<"refused" | null>;
  deleteEnded?: (endedMs: number) => Promise<number>;
};

/** A feature over one row in memory. */
const feature = ({ renew, execute, deleteEnded }: FeatureOptions) => {
  const seen: { claims: number; failures: string[]; ages: StuckRunAges[] } = {
    claims: 0,
    failures: [],
    ages: [],
  };
  const queue = createDocumentRunQueue({
    jobs,
    actionKind: "document-reviews.background",
    limits: STANDARD_DOCUMENT_RUN_LIMITS,
    workerContext: null,
    actor: () => actor,
    claim: async () => {
      seen.claims += 1;
      return await Promise.resolve({});
    },
    execute: async ({ deadline }) => (await execute?.(deadline)) ?? null,
    fail: async ({ errorCode }) => {
      seen.failures.push(errorCode);
      await Promise.resolve();
    },
    readQueuedPage: async (_db: SchedulerDb) => await Promise.resolve([]),
    failStuck: async ({ stuck }) => {
      seen.ages.push(stuck);
      return await Promise.resolve(0);
    },
    ...(renew === undefined ? {} : { heartbeat: { renew } }),
    ...(deleteEnded === undefined
      ? {}
      : {
          retention: {
            endedMs: ENDED_MS,
            deleteEnded: async ({ endedMs }) => await deleteEnded(endedMs),
          },
        }),
  });
  return { queue, seen };
};

const abortOf = async (signal: AbortSignal): Promise<void> => {
  if (signal.aborted) {
    return;
  }
  const aborted = Promise.withResolvers<undefined>();
  signal.addEventListener("abort", () => aborted.resolve(undefined), {
    once: true,
  });
  await aborted.promise;
};

describe("a run with a heartbeat", () => {
  test("has it renewed while it goes on", async () => {
    let renewals = 0;
    const renewedTwice = Promise.withResolvers<undefined>();
    const { queue, seen } = feature({
      renew: async () => {
        renewals += 1;
        if (renewals === 2) {
          renewedTwice.resolve(undefined);
        }
        return await Promise.resolve(true);
      },
      execute: async (deadline) => {
        await renewedTwice.promise;
        expect(deadline().aborted).toBe(false);
        return null;
      },
    });

    await queue.processRun({
      actor,
      admission,
      heartbeatIntervalMs: HEARTBEAT_MS,
    });

    expect(seen.failures).toEqual([]);
  });

  test("is told to stop once its row has ended", async () => {
    const { queue, seen } = feature({
      renew: async () => await Promise.resolve(false),
      execute: async (deadline) => {
        const signal = deadline();
        await abortOf(signal);
        return "refused";
      },
    });

    await queue.processRun({
      actor,
      admission,
      heartbeatIntervalMs: HEARTBEAT_MS,
    });

    expect(seen.failures).toEqual(["refused"]);
  });

  test("goes on when one renewal fails", async () => {
    let renewals = 0;
    const renewedAgain = Promise.withResolvers<undefined>();
    const { queue, seen } = feature({
      renew: async () => {
        renewals += 1;
        if (renewals === 1) {
          return panic("The fixture renewal failed");
        }
        renewedAgain.resolve(undefined);
        return await Promise.resolve(true);
      },
      execute: async (deadline) => {
        await renewedAgain.promise;
        return deadline().aborted ? "refused" : null;
      },
    });

    await queue.processRun({
      actor,
      admission,
      heartbeatIntervalMs: HEARTBEAT_MS,
    });

    expect(seen.failures).toEqual([]);
  });

  test("counts as silent long before it counts as stuck", async () => {
    const { queue, seen } = feature({});

    await queue.reconcileStuck({ db });

    const ages = seen.ages.at(0) ?? panic("The sweep read no ages");
    expect(ages.silentMs).toBeLessThan(ages.runningMs);
  });
});

test("a job without a background slot leaves its run unclaimed", async () => {
  const { queue, seen } = feature({});
  const delayed: number[] = [];

  const refusal = await queue
    .processJob({
      job: {
        data: member,
        moveToDelayed: async (timestamp) => {
          delayed.push(timestamp);
          await Promise.resolve();
        },
      },
      slot: async () =>
        await Promise.resolve(
          Result.err(
            new ActionAdmissionError({
              message: "Every background slot is taken",
              reason: "busy",
            }),
          ),
        ),
    })
    .catch((error: unknown) => error);

  expect(refusal).toBeInstanceOf(Error);
  expect(delayed).toHaveLength(1);
  expect(seen.claims).toBe(0);
});

describe("the retention sweep", () => {
  test("deletes ended runs by the feature's own age and counts them", async () => {
    const ages: number[] = [];
    const { queue } = feature({
      deleteEnded: async (endedMs) => {
        ages.push(endedMs);
        return await Promise.resolve(3);
      },
    });

    const swept = await sweepDocumentRuns(
      db,
      documentRunReconciler("fixture", {
        ...queue,
        reconcileQueued: async () =>
          await Promise.resolve(
            Result.ok({ handedOff: 0, scanned: 0, unattributed: 0 }),
          ),
      }),
    );

    expect(ages).toEqual([ENDED_MS]);
    expect(swept.deletedEnded?.unwrap()).toBe(3);
  });

  test("leaves a feature without a retention alone", () => {
    expect(feature({}).queue.deleteEnded).toBeNull();
  });

  test("reports its own failure and keeps the other phases", async () => {
    const swept = await sweepDocumentRuns(db, {
      key: "fixture",
      reconcileStuck: async () => await Promise.resolve(1),
      reconcileQueued: async () =>
        await Promise.resolve(
          Result.ok({ handedOff: 2, scanned: 2, unattributed: 0 }),
        ),
      deleteEnded: async () =>
        await Promise.resolve(panic("The fixture deletion failed")),
    });

    expect(swept.failedStuck.unwrap()).toBe(1);
    expect(swept.queued.unwrap().handedOff).toBe(2);
    expect(
      swept.deletedEnded !== null && Result.isError(swept.deletedEnded),
    ).toBe(true);
  });
});

test("a run the queue does not take does not fail its request", async () => {
  const offered: unknown[] = [];

  await jobs.handoffCommitted(member, async (args) => {
    offered.push(args);
    await Promise.resolve(panic("The fixture queue is away"));
  });

  expect(offered).toEqual([member]);
});
