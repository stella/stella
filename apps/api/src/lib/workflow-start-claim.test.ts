/**
 * `startWorkflow` must not answer an exception while still holding the run
 * lock it just claimed.
 *
 * The claim is a `SET NX`, so a throw between claiming and the start path's
 * own error handling leaves a lock nobody owns. The caller then sees a thrown
 * error, and its retry is answered `already-running` by the very claim it
 * orphaned, which every caller reads as a run in flight: a review that never
 * started reported as one that did. The window is small (the lock's TTL and
 * `reconcileOrphanedWorkflows` both close it eventually) but it is exactly the
 * window a retryable error invites a caller into.
 *
 * The same release applies when the run's lifecycle row cannot be written: a
 * start with no run row plans and enqueues nothing.
 *
 * Its own file because the mocks below replace the run-state store and the
 * queue module process-wide.
 */

import { panic } from "better-result";
import { beforeEach, describe, expect, mock, test } from "bun:test";

import { createTestState } from "@stll/test-state";

import type { ScopedDb } from "@/api/db/safe-db";
import { env } from "@/api/env";
import { toSafeId } from "@/api/lib/branded-types";
import type { ExtractionRunStartStore } from "@/api/lib/extraction-runs/store";
import { withActionAdmission } from "@/api/lib/rate-limit/action-admission";
import { runQueuedKickoff } from "@/api/lib/rate-limit/queued-action-admission";
import { startWorkflow } from "@/api/lib/workflow-queue";
import { testExtractionStartAuthority } from "@/api/tests/helpers/extraction-start-authority";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import {
  scopedDbDouble,
  transactionDouble,
} from "@/api/tests/helpers/test-transaction";

const state = createTestState({ file: import.meta.path, config: env });

beforeEach(() => {
  endRunMock.mockClear();
  releaseClaimMock.mockClear();
  setRequestIdMock.mockClear();
  tryClaimMock.mockClear();
});

const claimedRequestIds: string[] = [];
const releasedClaims: { requestId: string; workspaceId: string }[] = [];

const tryClaimMock = mock(async ({ requestId }: { requestId: string }) => {
  claimedRequestIds.push(requestId);
  return await Promise.resolve(true);
});
const setRequestIdMock = mock(async () => {
  await Promise.resolve();
  throw new Error("valkey unreachable");
});
const releaseClaimMock = mock(
  async (release: { requestId: string; workspaceId: string }) => {
    releasedClaims.push(release);
    return await Promise.resolve(true);
  },
);
const endRunMock = mock(async () => await Promise.resolve(true));

const runStateStore = asTestRaw<
  NonNullable<Parameters<typeof startWorkflow>[0]["runStateStore"]>
>({
  tryClaim: tryClaimMock,
  setRequestId: setRequestIdMock,
  releaseClaim: releaseClaimMock,
  endRun: endRunMock,
});

const WORKSPACE_ID = toSafeId<"workspace">(
  "01931f4a-0000-7000-8000-000000000101",
);
const ORGANIZATION_ID = toSafeId<"organization">(
  "01931f4a-0000-7000-8000-000000000102",
);
const USER_ID = toSafeId<"user">("01931f4a-0000-7000-8000-000000000103");

const authority = await testExtractionStartAuthority({
  organizationId: ORGANIZATION_ID,
  userId: USER_ID,
  workspaceId: WORKSPACE_ID,
});

const unusedRunStore = asTestRaw<
  Parameters<typeof startWorkflow>[0]["extractionRunStore"]
>({
  create: async () => {
    await Promise.resolve();
    throw new Error("no run is recorded after a failed claim");
  },
});

const startAfterFailedClaimWrite = async () =>
  await startWorkflow({
    authority,
    scopedDb: scopedDbDouble(async () => {
      throw new Error("the plan must not be read after a failed claim");
    }),
    runStateStore,
    extractionRunStore: unusedRunStore,
  });

describe("startWorkflow when the run state write fails after the claim", () => {
  test("releases the claim and reports the failure in band", async () => {
    const result = await startAfterFailedClaimWrite();

    // In band, so the callers that now distinguish `failed` from `started`
    // surface it instead of receiving an exception they can only guess at.
    expect(result.status).toBe("failed");
    // Released, so the caller's retry is answered by a fresh claim rather than
    // by the orphan of the attempt that just failed.
    expect(releaseClaimMock).toHaveBeenCalledTimes(1);
    expect(releasedClaims.at(0)?.workspaceId).toBe(WORKSPACE_ID);
    // Never the blanket delete: it would take whatever holds the workspace at
    // the time, not what this attempt claimed.
    expect(endRunMock).not.toHaveBeenCalled();
  });

  test("releases only the claim it made, never a replacement's", async () => {
    // Two attempts, each with its own request id. The release runs after a
    // Valkey failure, so a slow one can land after its lock's TTL lapsed and a
    // later run claimed the workspace: what makes that harmless is that a
    // release names the id it claimed with, and the store's compare-and-delete
    // drops nothing when the ids differ.
    await startAfterFailedClaimWrite();
    await startAfterFailedClaimWrite();

    expect(new Set(claimedRequestIds).size).toBe(claimedRequestIds.length);
    expect(releasedClaims.map((release) => release.requestId)).toEqual(
      claimedRequestIds,
    );
  });
});

describe("startWorkflow when its run cannot be recorded", () => {
  const claimed: string[] = [];
  const released: { requestId: string; workspaceId: string }[] = [];
  const endAfterCreate = mock(async () => await Promise.resolve(true));
  const leaseAfterCreate = mock(async () => undefined);
  const claimingStore = asTestRaw<
    NonNullable<Parameters<typeof startWorkflow>[0]["runStateStore"]>
  >({
    tryClaim: async ({ requestId }: { requestId: string }) => {
      claimed.push(requestId);
      return await Promise.resolve(true);
    },
    setRequestId: async () => await Promise.resolve(true),
    releaseClaim: async (release: {
      requestId: string;
      workspaceId: string;
    }) => {
      released.push(release);
      return await Promise.resolve(true);
    },
    endRun: endAfterCreate,
    extendPlanningLease: leaseAfterCreate,
    initializeCompletion: leaseAfterCreate,
  });
  const createdIds: string[] = [];
  const transitionAfterCreate = mock(async () => undefined);
  const refusingRunStore = asTestRaw<
    Parameters<typeof startWorkflow>[0]["extractionRunStore"]
  >({
    create: async ({ id }: { id: string }) => {
      createdIds.push(id);
      await Promise.resolve();
      throw new Error("insert refused");
    },
    fail: transitionAfterCreate,
    skip: transitionAfterCreate,
    start: transitionAfterCreate,
  });
  const readPlan = mock(() => {
    throw new Error("the plan must not be read without a run");
  });

  test("dispatches nothing and releases only its own claim", async () => {
    const result = await startWorkflow({
      authority,
      scopedDb: scopedDbDouble(readPlan),
      runStateStore: claimingStore,
      extractionRunStore: refusingRunStore,
    });

    expect(result.status).toBe("failed");
    // The run was attempted on the store the caller supplied, under the id
    // this attempt claimed with.
    expect(createdIds).toEqual(claimed);
    // No planning, so no lease, no completion state and no queued job.
    expect(readPlan).not.toHaveBeenCalled();
    expect(leaseAfterCreate).not.toHaveBeenCalled();
    expect(transitionAfterCreate).not.toHaveBeenCalled();
    // The claim is released by its own request id, never cleared wholesale.
    expect(released).toEqual([
      { requestId: claimed.at(0) ?? "", workspaceId: WORKSPACE_ID },
    ]);
    expect(endAfterCreate).not.toHaveBeenCalled();
  });
});

describe("startWorkflow for a run that exists already", () => {
  const RUN_ID = toSafeId<"extractionRun">(
    "01931f4a-0000-7000-8000-000000000108",
  );

  test.each([
    ["begun", "new", "started", 1, 0],
    ["not-begun", "new", "failed", 1, 0],
    // Its record went with the hold: a new run follows, this one ends.
    ["part-queued", "new", "failed", 1, 1],
    // Its own jobs hold the matter, so nothing is released.
    ["begun", "held", "started", 0, 0],
  ] as const)(
    "one that is %s, on a %s claim, is never planned again: %s",
    async (phase, claim, answer, releases, failures) => {
      const released: string[] = [];
      const failed: string[] = [];
      const readPlan = mock(() => {
        throw new Error("a run that exists must not be planned again");
      });
      const { status } = await startWorkflow({
        authority,
        scopedDb: scopedDbDouble(readPlan),
        runId: RUN_ID,
        whenBusy: "refuse",
        runStateStore: asTestRaw<
          NonNullable<Parameters<typeof startWorkflow>[0]["runStateStore"]>
        >({
          tryClaim: async () => await Promise.resolve(claim === "new"),
          getRunningValue: async () => await Promise.resolve(RUN_ID),
          setRequestId: async () => await Promise.resolve(true),
          releaseClaim: async ({ requestId }: { requestId: string }) => {
            released.push(requestId);
            return await Promise.resolve(true);
          },
        }),
        extractionRunStore: asTestRaw<ExtractionRunStartStore>({
          create: async () => await Promise.resolve(phase),
          fail: async ({ id }: { id: string }) => {
            failed.push(id);
            await Promise.resolve();
          },
        }),
      });
      expect(status).toBe(answer);
      expect(readPlan).not.toHaveBeenCalled();
      expect(released).toHaveLength(releases);
      expect(failed).toHaveLength(failures);
    },
  );
});

describe("accepted extraction kickoff", () => {
  test("keeps enqueued work and its claim after late lease loss, including inherited admission", async () => {
    state.setConfig("FEATURE_ACTION_ADMISSION", true);
    for (const scope of ["fresh", "inherited"] as const) {
      let claim: string | undefined;
      let enqueued = 0;
      let releases = 0;
      let acquisitions = 0;
      let renew: (() => void) | undefined;
      let leaseSignal: AbortSignal | undefined;
      const entityId = toSafeId<"entity">(
        "01931f4a-0000-7000-8000-000000000104",
      );
      const redis = {
        send: async (_command: string, args: string[]) => {
          const script = args.at(0) ?? "";
          if (script.includes("ZREMRANGEBYSCORE")) {
            acquisitions += 1;
            return 1;
          }
          return script.includes("ZSCORE") && !script.includes("HEXISTS")
            ? 0
            : 1;
        },
      };
      const admission: typeof withActionAdmission = async (options) =>
        await withActionAdmission({
          ...options,
          enabled: true,
          policy: {
            organizationConcurrency: 1,
            userConcurrency: 1,
            leaseMs: 100,
          },
          periodPolicy: { periodMs: 86_400_000, limit: 10 },
          redis,
          timing: {
            now: () => 0,
            schedule: (callback) => {
              renew = callback;
              return () => undefined;
            },
          },
          run: async (signal, control) => {
            leaseSignal = signal;
            return await options.run(signal, control);
          },
        });
      const kickoff: typeof runQueuedKickoff = async (options) =>
        await runQueuedKickoff({ ...options, admission });
      const claimingStore = asTestRaw<
        NonNullable<Parameters<typeof startWorkflow>[0]["runStateStore"]>
      >({
        tryClaim: async ({ requestId }: { requestId: string }) => {
          claim = requestId;
          return true;
        },
        setRequestId: async () => undefined,
        extendPlanningLease: async () => undefined,
        initializeCompletion: async () => undefined,
        endRun: async () => {
          claim = undefined;
          return true;
        },
        releaseClaim: async () => {
          releases += 1;
          claim = undefined;
          return true;
        },
      });
      const transaction = transactionDouble({
        query: {
          properties: {
            findMany: async () => [
              {
                id: toSafeId<"property">(
                  "01931f4a-0000-7000-8000-000000000105",
                ),
                status: "stale",
                content: { version: 1, type: "text", value: "x" },
                tool: { version: 1, type: "ai-model", prompt: "test" },
                dependencies: [
                  {
                    dependsOnPropertyId: "01931f4a-0000-7000-8000-000000000106",
                    condition: null,
                  },
                ],
              },
              {
                id: toSafeId<"property">(
                  "01931f4a-0000-7000-8000-000000000106",
                ),
                status: "fresh",
                content: { version: 1, type: "file" },
                tool: { version: 1, type: "manual-input" },
                dependencies: [],
              },
            ],
          },
        },
        $count: async () => 1,
        select: () => ({
          from: () => ({
            where: async () => [{ id: entityId, kind: "document" }],
          }),
        }),
      });
      const scopedDb: ScopedDb = async (read) => await read(transaction);
      const queue = asTestRaw<
        NonNullable<Parameters<typeof startWorkflow>[0]["queue"]>
      >({
        addBulk: async (jobs: unknown[]) => {
          enqueued += jobs.length;
          const signal =
            leaseSignal ?? panic("Missing admitted enqueue signal");
          const lost = new Promise<void>((resolve) => {
            signal.addEventListener("abort", () => resolve(), { once: true });
          });
          (renew ?? panic("Missing admission renewal"))();
          await lost;
          expect(signal.aborted).toBe(true);
          return [];
        },
      });
      const start = async () =>
        await startWorkflow({
          authority,
          entityIds: [entityId],
          scopedDb,
          runStateStore: claimingStore,
          extractionRunStore: {
            create: async () => "planning",
            start: async () => undefined,
            skip: async () => undefined,
            fail: async () => undefined,
            waitingStarts: {
              keep: async () => await Promise.resolve("kept"),
            },
          },
          kickoff,
          queue,
        });
      const result =
        scope === "fresh"
          ? await start()
          : (
              await admission({
                organizationId: ORGANIZATION_ID,
                userId: USER_ID,
                periodIdentity: {
                  actionKind: "mcp.services/call",
                  logicalPhaseId: "parent-call",
                },
                run: start,
              })
            ).unwrap();
      expect(result).toEqual({ status: "started" });
      expect(enqueued).toBe(1);
      expect(claim).toBeDefined();
      expect(releases).toBe(0);
      expect(acquisitions).toBe(1);
    }
  });
});

describe("startWorkflow without a granted authority", () => {
  test("takes nothing and claims nothing", async () => {
    const lookAlikes: unknown[] = [
      Object.fromEntries(Object.entries(authority)),
      Object.create(authority),
      {
        organizationId: ORGANIZATION_ID,
        serviceTier: "standard",
        userId: USER_ID,
        workspaceId: WORKSPACE_ID,
      },
    ];
    for (const lookAlike of lookAlikes) {
      const refusal = await startWorkflow({
        authority: asTestRaw<typeof authority>(lookAlike),
        scopedDb: scopedDbDouble(async () => await Promise.resolve([])),
        runStateStore,
        extractionRunStore: asTestRaw<ExtractionRunStartStore>({}),
      }).catch((error: unknown) => error);
      expect(refusal).toBeInstanceOf(Error);
      expect(String(refusal)).toContain("needs its granted authority");
    }
    expect(tryClaimMock).not.toHaveBeenCalled();
  });
});

describe("startWorkflow while another run holds the matter", () => {
  type KeptStart = Parameters<
    ExtractionRunStartStore["waitingStarts"]["keep"]
  >[0];

  const startWhileBusy = async (
    {
      serviceTier = "standard",
      ...asked
    }: Pick<
      Parameters<typeof startWorkflow>[0],
      "entityIds" | "entityIdsOrder" | "propertyIds" | "whenBusy"
    > & { serviceTier?: "standard" | "flex" },
    keep: () => Promise<"kept" | "full"> = async () =>
      await Promise.resolve("kept"),
  ) => {
    const kept: Omit<KeptStart, "recordAuditEvent">[] = [];
    const { status } = await startWorkflow({
      authority: await testExtractionStartAuthority({
        organizationId: ORGANIZATION_ID,
        serviceTier,
        userId: USER_ID,
        workspaceId: WORKSPACE_ID,
      }),
      scopedDb: scopedDbDouble(async () => {
        throw new Error("a refused start plans nothing");
      }),
      runStateStore: asTestRaw<
        NonNullable<Parameters<typeof startWorkflow>[0]["runStateStore"]>
      >({ tryClaim: async () => await Promise.resolve(false) }),
      extractionRunStore: asTestRaw<ExtractionRunStartStore>({
        waitingStarts: {
          keep: async ({ recordAuditEvent: _record, ...start }: KeptStart) => {
            kept.push(start);
            return await keep();
          },
        },
      }),
      ...asked,
    });
    return { kept, status };
  };
  const propertyIds = [
    toSafeId<"property">("01931f4a-0000-7000-8000-000000000104"),
  ];
  const entityIds = [
    toSafeId<"entity">("01931f4a-0000-7000-8000-000000000105"),
  ];

  test("it is kept as it was asked: documents, columns and tier", async () => {
    expect(
      await startWhileBusy({ entityIds, propertyIds, serviceTier: "flex" }),
    ).toEqual({
      status: "already-running",
      kept: [
        {
          organizationId: ORGANIZATION_ID,
          workspaceId: WORKSPACE_ID,
          userId: USER_ID,
          serviceTier: "flex",
          entityIds,
          propertyIds,
        },
      ],
    });
  });

  test("it is kept in the order the person chose", async () => {
    const first = entityIds.at(0) ?? panic("No document");
    const second = toSafeId<"entity">("01931f4a-0000-7000-8000-000000000106");
    const elsewhere = toSafeId<"entity">(
      "01931f4a-0000-7000-8000-000000000107",
    );
    const { kept } = await startWhileBusy({
      entityIds: [first, second],
      entityIdsOrder: [elsewhere, second],
    });
    expect(kept.at(0)?.entityIds).toEqual([second, first]);
  });

  test("a caller that handles the refusal itself leaves nothing", async () => {
    expect(
      await startWhileBusy({ entityIds, propertyIds, whenBusy: "refuse" }),
    ).toEqual({ status: "refused", kept: [] });
  });

  test("a start that cannot be kept is never answered as waiting", async () => {
    const full = await startWhileBusy(
      { entityIds },
      async () => await Promise.resolve("full"),
    );
    expect(full.status).toBe("waiting-list-full");
    const unwritten = await startWhileBusy({ entityIds }, async () => {
      await Promise.resolve();
      throw new Error("database unreachable");
    });
    expect(unwritten.status).toBe("failed");
  });
});
