import { afterAll, beforeAll, describe, expect, test } from "bun:test";

import { createTestClock } from "@stll/test-kit";

import { safeDbFromScoped } from "@/api/db/safe-db";
import type { ScopedDb } from "@/api/db/safe-db";
import {
  TEMPLATE_PERSISTENCE_REQUEST_STATUS,
  templatePersistenceRequests,
} from "@/api/db/schema";
import type { TemplatePersistenceResult } from "@/api/db/schema";
import { createScopedDb } from "@/api/db/scoped";
import { createSafeId } from "@/api/lib/branded-types";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { testTransaction } from "@/api/tests/helpers/test-transaction";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";

import {
  claimTemplatePersistenceRequest,
  fingerprintTemplatePersistenceRequest,
  recordTemplatePersistenceReceipt,
} from "./template-persistence";

const clock = createTestClock();
let fixture: Awaited<ReturnType<typeof getRlsFixture>>;
beforeAll(async () => {
  fixture = await getRlsFixture();
});
afterAll(releaseRlsFixture);

const RESULT: TemplatePersistenceResult = {
  action: "create_document",
  entityId: createSafeId<"entity">(),
  entityVersionId: createSafeId<"entityVersion">(),
  fileName: "filled.docx",
  unmatchedPlaceholders: [],
  unusedValues: [],
};

const context = () => {
  const { testDb, ids } = fixture;
  const scopedDb = createScopedDb(testDb, [ids.wsA1], ids.orgA, ids.userA1);
  const workspaceId = ids.wsA1;
  const earlier = fingerprintTemplatePersistenceRequest({
    entity_id: "doc",
    workspaceId,
  });
  const current = fingerprintTemplatePersistenceRequest({
    document_id: "doc",
    workspaceId,
  });
  return {
    scopedDb,
    // The test database's transactions stand in for the server's.
    safeDb: safeDbFromScoped(asTestRaw<ScopedDb>(scopedDb)),
    organizationId: ids.orgA,
    userId: ids.userA1,
    workspaceId,
    earlier,
    current,
    idempotencyKey: `earlier-name-${Bun.randomUUIDv7()}`,
  };
};

const storeEarlierReceipt = async (
  run: ReturnType<typeof context>,
  receipt:
    | { status: "completed" }
    | { status: "pending"; claimedAt: Date; claimToken: string },
) => {
  await run.scopedDb(async (tx) => {
    await tx.insert(templatePersistenceRequests).values({
      id: createSafeId<"templatePersistenceRequest">(),
      organizationId: run.organizationId,
      workspaceId: run.workspaceId,
      userId: run.userId,
      idempotencyKey: run.idempotencyKey,
      requestFingerprint: run.earlier,
      ...(receipt.status === "completed"
        ? {
            status: TEMPLATE_PERSISTENCE_REQUEST_STATUS.COMPLETED,
            claimToken: Bun.randomUUIDv7(),
            result: RESULT,
            completedAt: new Date(clock.now()),
          }
        : {
            status: TEMPLATE_PERSISTENCE_REQUEST_STATUS.PENDING,
            claimToken: receipt.claimToken,
            claimedAt: receipt.claimedAt,
          }),
    });
  });
};

const claim = async (
  run: ReturnType<typeof context>,
  earlierRequestFingerprints: readonly string[],
) =>
  (
    await claimTemplatePersistenceRequest({
      safeDb: run.safeDb,
      organizationId: run.organizationId,
      workspaceId: run.workspaceId,
      userId: run.userId,
      idempotencyKey: run.idempotencyKey,
      requestFingerprint: run.current,
      earlierRequestFingerprints,
    })
  ).unwrap();

describe("a receipt stored under an earlier input name", () => {
  test("answers a retry under the current name with its result", async () => {
    const run = context();
    await storeEarlierReceipt(run, { status: "completed" });

    expect(await claim(run, [run.earlier])).toEqual({
      status: "completed",
      result: RESULT,
    });
    // Without the earlier spelling the same key names another request.
    expect(await claim(run, [])).toEqual({ status: "conflict" });
  });

  test("is reclaimed when stale and completed under the current name", async () => {
    const run = context();
    await storeEarlierReceipt(run, {
      status: "pending",
      claimToken: Bun.randomUUIDv7(),
      // The test clock starts before the claim's own wall clock, so a claim
      // made then is long past the stale window.
      claimedAt: new Date(clock.now()),
    });

    const reclaimed = await claim(run, [run.earlier]);
    if (reclaimed.status !== "claimed") {
      throw new Error(`Expected a reclaim, got ${reclaimed.status}`);
    }
    await run.scopedDb(
      async (tx) =>
        await recordTemplatePersistenceReceipt({
          tx: testTransaction(tx),
          organizationId: run.organizationId,
          workspaceId: run.workspaceId,
          userId: run.userId,
          idempotencyKey: run.idempotencyKey,
          requestFingerprint: run.current,
          claimToken: reclaimed.claimToken,
          result: RESULT,
        }),
    );

    // The receipt now answers the current spelling on its own.
    expect(await claim(run, [])).toEqual({
      status: "completed",
      result: RESULT,
    });
  });
});
