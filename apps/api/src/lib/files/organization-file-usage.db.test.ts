import { panic, Result } from "better-result";
import { afterAll, describe, expect, test } from "bun:test";
import { eq, inArray } from "drizzle-orm";

import { sha256Hex } from "@stll/sha256/bun";
import { createTestClock } from "@stll/test-kit";
import { createTestState } from "@stll/test-state";

import type { Transaction } from "@/api/db/root";
import {
  BUFFER_OBJECT_CLEANUP_INTENT_STATUS,
  bufferObjectCleanupIntents,
  ORGANIZATION_ACCESS_STATE,
  organizationAccessStates,
  organizationFileObjects,
  organizationFileUsage,
  usageEntitlements,
  usagePolicies,
  usageSeatAssignments,
  workspaces,
} from "@/api/db/schema";
import { env } from "@/api/env";
import { envBase } from "@/api/env-base";
import { createSafeId } from "@/api/lib/branded-types";
import {
  BUFFER_INTENT_RECOVERY_RETIRE_AFTER_ATTEMPTS,
  reconcileBufferObjectCleanupIntents,
  releaseObjectCleanupIntentsForLifecycle,
} from "@/api/lib/buffer-intent-reconciliation";
import {
  copyOrganizationFiles,
  copyOrganizationFilesForPublication,
  lockCopyPublicationIntentsInTransaction,
  retirePublishedCopyIntentsInTransaction,
} from "@/api/lib/files/copy-organization-files";
import {
  DeleteOrganizationFileError,
  deleteOrganizationFilesWithSignal,
  deleteOrganizationFileWithSignal,
} from "@/api/lib/files/delete-organization-file";
import {
  authorizeOrganizationFileWrite,
  commitOrganizationFileBytes,
  commitOrganizationFilesBytes,
  copyOrganizationFile,
  reconcileOrganizationFileObject,
  reconcileOrganizationFileObjects,
  releaseOrganizationFileBytes,
  releaseOrganizationFilesBytes,
  removeOrganizationFileBytes,
  removeOrganizationFilesBytes,
  reserveOrganizationFileBytes,
  reserveOrganizationFilesBytes,
  runCheckedOrganizationFileWrite,
  writeOrganizationFile,
  writeOrganizationFiles,
  writeTenantOrganizationFile,
} from "@/api/lib/files/organization-file-usage";
import { recordNewOrganizationAccessState } from "@/api/lib/usage/organization-access-state";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import { startScopedOnlyS3 } from "@/api/tests/helpers/scoped-s3";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { testTransaction } from "@/api/tests/helpers/test-transaction";
import {
  createTestIds,
  setupRlsTestData,
} from "@/api/tests/security/rls-helpers";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import { getTestDb, releaseTestDb } from "@/api/tests/security/test-utils";
import type { TestDatabase } from "@/api/tests/security/test-utils";

const testState = createTestState({ file: import.meta.path, config: env });
const workerState = testState.forConfig(envBase);

let testDb: TestDatabase;
let ids: TestIds;

const policyId = createSafeId<"usagePolicy">();
const entitlementId = createSafeId<"usageEntitlement">();
const assignmentId = createSafeId<"usageSeatAssignment">();
const db = () =>
  asTestRaw<NonNullable<Parameters<typeof reserveOrganizationFileBytes>[1]>>(
    testDb,
  );
const input = (objectKey: string, sizeBytes: number) => ({
  organizationId: ids.orgA,
  objectKey,
  sizeBytes,
});
const counter = async () =>
  await testDb
    .select()
    .from(organizationFileUsage)
    .where(eq(organizationFileUsage.organizationId, ids.orgA))
    .then((rows) => rows.at(0));
const releaseConfirmedAbsentReservation = async (key: string) => {
  const pending = await testDb
    .select({ writeId: organizationFileObjects.writeId })
    .from(organizationFileObjects)
    .where(eq(organizationFileObjects.objectKey, key))
    .then((rows) => rows.at(0));
  expect(pending?.writeId).toBeTruthy();
  if (!pending?.writeId) {
    return;
  }
  await releaseOrganizationFileBytes(
    {
      status: "reserved",
      organizationId: ids.orgA,
      objectKey: key,
      writeId: pending.writeId,
    },
    db(),
  );
};

testState.beforeAll(async () => {
  testDb = await getTestDb();
  ids = createTestIds();
  await setupRlsTestData(testDb, ids);
  const now = Date.now();
  await testDb.insert(usagePolicies).values({
    id: policyId,
    policyKey: `file-usage-${policyId}`.slice(0, 64),
    displayName: "File usage fixture",
    monthlyUsageUnits: 0,
    storageBytesPerAssignment: 29n,
  });
  await testDb.insert(usageEntitlements).values({
    id: entitlementId,
    organizationId: ids.orgA,
    usagePolicyId: policyId,
    status: "active",
    seats: 1,
    currentPeriodStart: new Date(now - 60_000),
    currentPeriodEnd: new Date(now + 60_000),
    // The suite walks provider statuses on this row: hosted semantics.
    source: "hosted",
  });
  await testDb.insert(usageSeatAssignments).values({
    id: assignmentId,
    organizationId: ids.orgA,
    userId: ids.userA1,
  });
  testState.setConfig("FEATURE_FILE_USAGE_LIMITS", true);
  workerState.setConfig("FEATURE_FILE_USAGE_LIMITS", true);
});

afterAll(async () => {
  await testDb
    .delete(organizationFileObjects)
    .where(eq(organizationFileObjects.organizationId, ids.orgA));
  await testDb
    .delete(organizationFileObjects)
    .where(eq(organizationFileObjects.organizationId, ids.orgB));
  await testDb
    .delete(organizationFileUsage)
    .where(eq(organizationFileUsage.organizationId, ids.orgA));
  await testDb
    .delete(organizationFileUsage)
    .where(eq(organizationFileUsage.organizationId, ids.orgB));
  await testDb
    .delete(usageSeatAssignments)
    .where(eq(usageSeatAssignments.id, assignmentId));
  await testDb
    .delete(usageEntitlements)
    .where(eq(usageEntitlements.id, entitlementId));
  await testDb.delete(usagePolicies).where(eq(usagePolicies.id, policyId));
  await releaseTestDb();
});

describe("organization file usage", () => {
  test("each stored object execution family admits checked input and refuses unavailable input", async () => {
    const attempted: string[] = [];
    const key = (family: string, allowed: boolean) =>
      `${ids.orgA}/evidence-${family}-${allowed}`;
    const runWrite = (family: string, allowed: boolean) => ({
      ...input(key(family, allowed), allowed ? 1 : 1000),
      content: key(family, allowed),
      write: async () => {
        attempted.push(key(family, allowed));
        return await Promise.resolve("stored");
      },
      db: db(),
    });
    const runCopy = (family: string, allowed: boolean) => ({
      ...input(key(family, allowed), allowed ? 1 : 1000),
      source: key(family, allowed),
      copy: async () => {
        attempted.push(key(family, allowed));
        return await Promise.resolve(Result.ok("stored"));
      },
      db: db(),
    });
    const families = {
      write: async (allowed: boolean) =>
        await writeOrganizationFile(runWrite("write", allowed)),
      copy: async (allowed: boolean) =>
        await copyOrganizationFile(runCopy("copy", allowed)),
      batchWrite: async (allowed: boolean) =>
        await writeOrganizationFiles([runWrite("batchWrite", allowed)], db()),
      batchCopy: async (allowed: boolean) =>
        await copyOrganizationFiles({
          inputs: [runCopy("batchCopy", allowed)],
          concurrency: 1,
          db: db(),
        }),
    };
    for (const [family, run] of Object.entries(families)) {
      try {
        expect((await run(true)).status).toBe("ok");
        const denied = await run(false);
        expect(denied.status).toBe("error");
        if (denied.status === "error") {
          expect(denied.error.reason).toBe("capacity_exceeded");
          expect(denied.error.status).toBe(413);
        }
        expect(attempted).toContain(key(family, true));
        expect(attempted).not.toContain(key(family, false));
      } finally {
        await removeOrganizationFileBytes(key(family, true), db());
      }
    }
  });

  test("reserved execution retains the checked object and nested input", async () => {
    const objectKey = `${ids.orgA}/evidence-snapshot`;
    const operation = {
      ...input(objectKey, 3),
      metadata: { label: "authorized" },
      content: "stored",
      write: async () => await Promise.resolve("stored"),
      db: db(),
    };
    try {
      const authorization = await authorizeOrganizationFileWrite(
        operation,
        operation.db,
      );
      if (Result.isError(authorization)) {
        panic("Successful evidence fixture was refused", authorization.error);
      }
      operation.objectKey = `${ids.orgA}/evidence-changed`;
      operation.sizeBytes = 7;
      operation.metadata.label = "changed";
      const written = await authorization.value.execute(async (checked) => {
        expect(checked.input.value.operation.objectKey).toBe(objectKey);
        expect(checked.input.value.operation.sizeBytes).toBe(3);
        expect(checked.input.value.operation.metadata.label).toBe("authorized");
        expect(Object.isFrozen(checked.input.value.operation.metadata)).toBe(
          true,
        );
        checked.scratch.operation.objectKey = `${ids.orgA}/execution-changed`;
        checked.scratch.operation.sizeBytes = 99;
        checked.scratch.operation.metadata.label = "scratch-only";
        checked.scratch.operation.write = async () =>
          await Promise.resolve("wrong write");
        return await runCheckedOrganizationFileWrite({
          ...checked,
          input: { ...checked.input, value: checked.scratch },
        });
      });
      expect(written).toEqual(Result.ok("stored"));
      const rows = await testDb
        .select()
        .from(organizationFileObjects)
        .where(eq(organizationFileObjects.objectKey, objectKey));
      expect(rows.at(0)?.sizeBytes).toBe(3n);
    } finally {
      await removeOrganizationFileBytes(objectKey, db());
    }
  });

  test("reservation and failure release restore available bytes", async () => {
    const first = await reserveOrganizationFileBytes(
      input(`${ids.orgA}/release-a`, 13),
      db(),
    );
    expect(Result.isOk(first)).toBe(true);
    if (Result.isError(first)) {
      return;
    }
    expect((await counter())?.reservedBytes).toBe(13n);

    const blocked = await reserveOrganizationFileBytes(
      input(`${ids.orgA}/release-b`, 17),
      db(),
    );
    expect(Result.isError(blocked)).toBe(true);
    if (Result.isError(blocked)) {
      expect(blocked.error.reason).toBe("capacity_exceeded");
    }

    expect(
      Result.isOk(await releaseOrganizationFileBytes(first.value, db())),
    ).toBe(true);
    expect((await counter())?.reservedBytes).toBe(0n);
    const second = await reserveOrganizationFileBytes(
      input(`${ids.orgA}/release-b`, 17),
      db(),
    );
    expect(Result.isOk(second)).toBe(true);
    if (Result.isOk(second)) {
      await releaseOrganizationFileBytes(second.value, db());
    }
  });

  test("uncertain failure retains a reservation until confirmed cleanup", async () => {
    const failed = await writeOrganizationFile({
      ...input(`${ids.orgA}/write`, 11),
      db: db(),
      content: `${ids.orgA}/write`,
      write: async () => {
        throw new Error("provider failed");
      },
    });
    expect(Result.isError(failed)).toBe(true);
    expect((await counter())?.reservedBytes).toBe(11n);
    await removeOrganizationFileBytes(`${ids.orgA}/write`, db());
    expect((await counter())?.reservedBytes).toBe(11n);
    await releaseConfirmedAbsentReservation(`${ids.orgA}/write`);
    expect((await counter())?.reservedBytes).toBe(0n);

    const written = await writeOrganizationFile({
      ...input(`${ids.orgA}/write`, 11),
      db: db(),
      content: `${ids.orgA}/write`,
      write: async () => "stored",
    });
    expect(Result.isOk(written)).toBe(true);
    expect((await counter())?.committedBytes).toBe(11n);
    const replay = await reserveOrganizationFileBytes(
      input(`${ids.orgA}/write`, 11),
      db(),
    );
    expect(replay).toMatchObject({ value: { status: "already_committed" } });
    if (Result.isOk(replay)) {
      await commitOrganizationFileBytes(replay.value, db());
    }
    expect((await counter())?.committedBytes).toBe(11n);
    await removeOrganizationFileBytes(`${ids.orgA}/write`, db());
    await removeOrganizationFileBytes(`${ids.orgA}/write`, db());
    expect((await counter())?.committedBytes).toBe(0n);
  });

  test("deleting a stored object removes its committed bytes", async () => {
    const key = `${ids.orgA}/tracked-delete`;
    const fake = startFakeS3();
    try {
      fake.put(envBase.S3_BUCKET, key, "stored");
      expect(
        Result.isOk(await reconcileOrganizationFileObject(input(key, 6), db())),
      ).toBe(true);
      expect((await counter())?.committedBytes).toBe(6n);

      const deleted = await deleteOrganizationFileWithSignal(
        key,
        AbortSignal.timeout(10_000),
        { fileUsageDb: db() },
      );
      expect(Result.isOk(deleted)).toBe(true);

      expect(fake.objects.has(`${envBase.S3_BUCKET}/${key}`)).toBe(false);
      expect((await counter())?.committedBytes).toBe(0n);
    } finally {
      fake.stop();
    }
  });

  test("a failed ledger decrement returns an error after storage deletion", async () => {
    const key = `${ids.orgA}/tracked-delete-ledger-failure`;
    const fake = startFakeS3();
    try {
      fake.put(envBase.S3_BUCKET, key, "stored");
      expect(
        Result.isOk(await reconcileOrganizationFileObject(input(key, 6), db())),
      ).toBe(true);

      let transactionCount = 0;
      const unavailableDb: NonNullable<
        Parameters<typeof reserveOrganizationFileBytes>[1]
      > = {
        transaction: async (run) => {
          transactionCount += 1;
          if (transactionCount === 1) {
            return await db().transaction(run);
          }
          throw new Error("ledger unavailable");
        },
      };
      const deleted = await deleteOrganizationFileWithSignal(
        key,
        AbortSignal.timeout(10_000),
        { fileUsageDb: unavailableDb },
      );

      expect(Result.isError(deleted)).toBe(true);
      if (Result.isError(deleted)) {
        expect(DeleteOrganizationFileError.is(deleted.error)).toBe(true);
        if (DeleteOrganizationFileError.is(deleted.error)) {
          expect(deleted.error.stage).toBe("usage_removal");
        }
      }
      expect(fake.objects.has(`${envBase.S3_BUCKET}/${key}`)).toBe(false);
      expect((await counter())?.committedBytes).toBe(6n);
      expect(Result.isOk(await removeOrganizationFileBytes(key, db()))).toBe(
        true,
      );
    } finally {
      fake.stop();
    }
  });

  test("distinguishes a storage failure from usage removal", async () => {
    const fake = startFakeS3();
    fake.stop();

    const deleted = await deleteOrganizationFileWithSignal(
      `${ids.orgA}/unavailable-storage`,
      AbortSignal.timeout(10_000),
      { fileUsageDb: db() },
    );

    expect(Result.isError(deleted)).toBe(true);
    if (Result.isError(deleted)) {
      expect(DeleteOrganizationFileError.is(deleted.error)).toBe(true);
      if (DeleteOrganizationFileError.is(deleted.error)) {
        expect(deleted.error.stage).toBe("storage");
      }
    }
  });

  test("reconciliation is idempotent and corrects changed lengths", async () => {
    const object = input(`${ids.orgA}/reconcile`, 7);
    expect(
      Result.isOk(await reconcileOrganizationFileObject(object, db())),
    ).toBe(true);
    expect(
      Result.isOk(await reconcileOrganizationFileObject(object, db())),
    ).toBe(true);
    expect((await counter())?.committedBytes).toBe(7n);
    expect(
      Result.isOk(
        await reconcileOrganizationFileObject(
          { ...object, sizeBytes: 9 },
          db(),
        ),
      ),
    ).toBe(true);
    expect((await counter())?.committedBytes).toBe(9n);
    await removeOrganizationFileBytes(object.objectKey, db());
  });

  test("page reconciliation is a fixed point and skips active writes without losing sibling deltas", async () => {
    const first = input(`${ids.orgA}/page-reconcile-first`, 6);
    const second = input(`${ids.orgA}/page-reconcile-second`, 5);
    const busy = input(`${ids.orgA}/page-reconcile-busy`, 4);
    const added = input(`${ids.orgA}/page-reconcile-added`, 7);
    const foreign = {
      ...input(`${ids.orgA}/page-reconcile-foreign`, 4),
      organizationId: ids.orgB,
    };
    const conflictSibling = input(
      `${ids.orgA}/page-reconcile-conflict-sibling`,
      1,
    );
    expect(
      await reconcileOrganizationFileObjects([first, second, foreign], db()),
    ).toMatchObject({ status: "ok", value: 3 });
    const reservations = await reserveOrganizationFilesBytes(
      [busy, { ...first, sizeBytes: 8 }],
      db(),
    );
    expect(Result.isOk(reservations)).toBe(true);
    if (Result.isError(reservations)) {
      return;
    }
    try {
      const page = [
        { ...busy, sizeBytes: 1 },
        { ...first, sizeBytes: 2 },
        { ...second, sizeBytes: 3 },
        added,
        foreign,
      ];
      expect(await reconcileOrganizationFileObjects(page, db())).toMatchObject({
        status: "ok",
        value: 3,
      });
      expect((await counter())?.committedBytes).toBe(16n);
      expect((await counter())?.reservedBytes).toBe(6n);
      expect(await reconcileOrganizationFileObjects(page, db())).toMatchObject({
        status: "ok",
        value: 3,
      });
      expect((await counter())?.committedBytes).toBe(16n);
      expect((await counter())?.reservedBytes).toBe(6n);
      const conflicted = await reconcileOrganizationFileObjects(
        [conflictSibling, { ...foreign, organizationId: ids.orgA }],
        db(),
      );
      expect(conflicted).toMatchObject({
        status: "error",
        error: { reason: "key_conflict" },
      });
      expect(
        await testDb
          .select()
          .from(organizationFileObjects)
          .where(
            eq(organizationFileObjects.objectKey, conflictSibling.objectKey),
          ),
      ).toHaveLength(0);
      expect((await counter())?.committedBytes).toBe(16n);
      expect((await counter())?.reservedBytes).toBe(6n);
    } finally {
      await releaseOrganizationFilesBytes(reservations.value, db());
      await removeOrganizationFilesBytes(
        [
          first.objectKey,
          second.objectKey,
          added.objectKey,
          foreign.objectKey,
          conflictSibling.objectKey,
        ],
        db(),
      );
    }
  });

  test("the free floor bounds the whole organization, with no seat assignment", async () => {
    const freePolicyId = createSafeId<"usagePolicy">();
    const now = Date.now();
    await testDb.insert(usagePolicies).values({
      id: freePolicyId,
      policyKey: `file-usage-free-${freePolicyId}`.slice(0, 64),
      displayName: "Free fixture",
      kind: "free",
      monthlyUsageUnits: 0,
      maxMembers: 1,
      storageBytesPerAssignment: 40n,
      serviceActionsPerPeriod: 3,
    });
    const evaluationEnded = {
      state: ORGANIZATION_ACCESS_STATE.evaluationEnded,
      evaluationStartedAt: new Date(now - 120_000),
      evaluationEndsAt: new Date(now - 60_000),
      evaluationEndedAt: new Date(now - 60_000),
    };
    await testDb
      .insert(organizationAccessStates)
      .values({ organizationId: ids.orgB, ...evaluationEnded })
      .onConflictDoUpdate({
        target: organizationAccessStates.organizationId,
        set: evaluationEnded,
      });
    try {
      const freeInput = (objectKey: string, sizeBytes: number) => ({
        organizationId: ids.orgB,
        objectKey,
        sizeBytes,
      });
      const over = await reserveOrganizationFileBytes(
        freeInput(`${ids.orgA}/free-over`, 41),
        db(),
      );
      expect(over).toMatchObject({ error: { reason: "capacity_exceeded" } });
      const overBatch = await reserveOrganizationFilesBytes(
        [
          freeInput(`${ids.orgA}/free-a`, 20),
          freeInput(`${ids.orgA}/free-b`, 21),
        ],
        db(),
      );
      expect(overBatch).toMatchObject({
        error: { reason: "capacity_exceeded" },
      });
      const fits = await reserveOrganizationFileBytes(
        freeInput(`${ids.orgA}/free-fits`, 40),
        db(),
      );
      expect(Result.isOk(fits)).toBe(true);
      if (Result.isOk(fits)) {
        await releaseOrganizationFileBytes(fits.value, db());
      }
    } finally {
      await testDb
        .delete(organizationFileObjects)
        .where(eq(organizationFileObjects.organizationId, ids.orgB));
      await testDb
        .delete(organizationAccessStates)
        .where(eq(organizationAccessStates.organizationId, ids.orgB));
      await recordNewOrganizationAccessState(testDb, {
        organizationId: ids.orgB,
        now: new Date(),
      });
      await testDb
        .delete(usagePolicies)
        .where(eq(usagePolicies.id, freePolicyId));
    }
  });

  test("zero-byte objects are recorded without consuming capacity", async () => {
    const zero = await reserveOrganizationFileBytes(
      input(`${ids.orgA}/empty`, 0),
      db(),
    );
    expect(Result.isOk(zero)).toBe(true);
    if (Result.isError(zero)) {
      return;
    }
    expect(
      Result.isOk(await commitOrganizationFileBytes(zero.value, db())),
    ).toBe(true);
    expect((await counter())?.committedBytes).toBe(0n);
    expect(
      await testDb
        .select({ objectKey: organizationFileObjects.objectKey })
        .from(organizationFileObjects)
        .where(eq(organizationFileObjects.objectKey, `${ids.orgA}/empty`))
        .then((rows) => rows.at(0)?.objectKey),
    ).toBe(`${ids.orgA}/empty`);
    await removeOrganizationFileBytes(`${ids.orgA}/empty`, db());
  });

  test("uncertain copy failure retains its reservation", async () => {
    const copied = await copyOrganizationFile({
      ...input(`${ids.orgA}/copy`, 23),
      source: `${ids.orgA}/source`,
      db: db(),
      copy: async () => Result.err(new Error("copy failed")),
    });
    expect(Result.isError(copied)).toBe(true);
    expect((await counter())?.reservedBytes).toBe(23n);
    expect((await counter())?.committedBytes).toBe(0n);
    await removeOrganizationFileBytes(`${ids.orgA}/copy`, db());
    expect((await counter())?.reservedBytes).toBe(23n);
    await releaseConfirmedAbsentReservation(`${ids.orgA}/copy`);
  });

  test("missing capability leaves writes unbounded but recorded", async () => {
    const object = {
      ...input(`${ids.orgA}/unbounded`, 70),
      organizationId: ids.orgB,
    };
    const reserved = await reserveOrganizationFileBytes(object, db());
    expect(Result.isOk(reserved)).toBe(true);
    if (Result.isError(reserved)) {
      return;
    }
    await commitOrganizationFileBytes(reserved.value, db());
    const usage = await testDb
      .select({ committedBytes: organizationFileUsage.committedBytes })
      .from(organizationFileUsage)
      .where(eq(organizationFileUsage.organizationId, ids.orgB))
      .then((rows) => rows.at(0));
    expect(usage?.committedBytes).toBe(70n);
    await removeOrganizationFileBytes(object.objectKey, db());
  });

  test("configured file capacity remains enforced for non-consumable entitlements", async () => {
    const now = Date.now();
    const cases = [
      {
        status: "active",
        currentPeriodStart: new Date(now - 120_000),
        currentPeriodEnd: new Date(now - 60_000),
      },
      {
        status: "cancelled",
        currentPeriodStart: new Date(now - 60_000),
        currentPeriodEnd: new Date(now + 60_000),
      },
      {
        status: "paused",
        currentPeriodStart: new Date(now - 60_000),
        currentPeriodEnd: new Date(now + 60_000),
      },
      {
        status: "past_due",
        currentPeriodStart: new Date(now - 60_000),
        currentPeriodEnd: new Date(now + 60_000),
      },
    ] as const;
    for (const [index, state] of cases.entries()) {
      await testDb
        .update(usageEntitlements)
        .set(state)
        .where(eq(usageEntitlements.id, entitlementId));
      const reserved = await reserveOrganizationFileBytes(
        input(`${ids.orgA}/non-consumable-${index}`, 30),
        db(),
      );
      expect(Result.isError(reserved)).toBe(true);
      if (Result.isError(reserved)) {
        expect(reserved.error.reason).toBe("capacity_exceeded");
      }
    }
    await testDb
      .update(usageEntitlements)
      .set({
        status: "active",
        currentPeriodStart: new Date(now - 60_000),
        currentPeriodEnd: new Date(now + 60_000),
      })
      .where(eq(usageEntitlements.id, entitlementId));
  });

  test("capacity reduction permits no-growth overwrites and rejects new objects", async () => {
    const existing = await reserveOrganizationFileBytes(
      input(`${ids.orgA}/over-cap`, 17),
      db(),
    );
    expect(Result.isOk(existing)).toBe(true);
    if (Result.isError(existing)) {
      return;
    }
    await commitOrganizationFileBytes(existing.value, db());
    await testDb
      .delete(usageSeatAssignments)
      .where(eq(usageSeatAssignments.id, assignmentId));
    const replacement = await reserveOrganizationFileBytes(
      {
        ...input(`${ids.orgA}/over-cap`, 17),
        contentSha256Hex: "a".repeat(64),
      },
      db(),
    );
    expect(replacement).toMatchObject({ value: { status: "reserved" } });
    if (Result.isOk(replacement)) {
      expect(
        Result.isOk(await commitOrganizationFileBytes(replacement.value, db())),
      ).toBe(true);
    }
    const blocked = await reserveOrganizationFileBytes(
      input(`${ids.orgA}/after-reduction`, 1),
      db(),
    );
    expect(Result.isError(blocked)).toBe(true);
    if (Result.isError(blocked)) {
      expect(blocked.error.reason).toBe("capacity_exceeded");
    }
    expect((await counter())?.committedBytes).toBe(17n);
    await removeOrganizationFileBytes(`${ids.orgA}/over-cap`, db());
    await testDb.insert(usageSeatAssignments).values({
      id: assignmentId,
      organizationId: ids.orgA,
      userId: ids.userA1,
    });
  });

  test("ledger commit failure leaves a recoverable write identity", async () => {
    const fake = startFakeS3();
    const key = `${ids.orgA}/commit-failure`;
    let transactionCount = 0;
    const backingDb = db();
    const failingTransaction: typeof backingDb.transaction = async (fn) => {
      transactionCount += 1;
      if (transactionCount === 2) {
        throw new Error("ledger unavailable");
      }
      return await backingDb.transaction(fn);
    };
    const written = await writeOrganizationFile({
      ...input(key, 9),
      db: { transaction: failingTransaction },
      content: "confirmed",
      write: async ({ content, objectKey }) => {
        fake.put(envBase.S3_BUCKET, objectKey, content, undefined, new Date());
        return "confirmed";
      },
    });
    expect(Result.isError(written)).toBe(true);
    const object = await testDb
      .select({ writeId: organizationFileObjects.writeId })
      .from(organizationFileObjects)
      .where(eq(organizationFileObjects.objectKey, key))
      .then((rows) => rows.at(0));
    expect(object?.writeId).toBeTruthy();
    expect((await counter())?.reservedBytes).toBe(9n);
    await testDb
      .update(organizationFileObjects)
      .set({ reservationStartedAt: new Date(Date.now() - 6 * 60_000) })
      .where(eq(organizationFileObjects.objectKey, key));
    const recovered = await reserveOrganizationFileBytes(input(key, 9), db());
    expect(Result.isOk(recovered)).toBe(true);
    expect((await counter())?.committedBytes).toBe(9n);
    expect((await counter())?.reservedBytes).toBe(0n);
    await removeOrganizationFileBytes(key, db());
    fake.stop();
  });

  test("an obsolete write identity cannot settle a newer reservation", async () => {
    const original = await reserveOrganizationFileBytes(
      input(`${ids.orgA}/identity`, 5),
      db(),
    );
    expect(Result.isOk(original)).toBe(true);
    if (Result.isError(original)) {
      return;
    }
    await releaseOrganizationFileBytes(original.value, db());
    const replacement = await reserveOrganizationFileBytes(
      input(`${ids.orgA}/identity`, 8),
      db(),
    );
    expect(Result.isOk(replacement)).toBe(true);
    if (Result.isError(replacement)) {
      return;
    }
    const stale = await commitOrganizationFileBytes(original.value, db());
    expect(Result.isError(stale)).toBe(true);
    expect((await counter())?.reservedBytes).toBe(8n);
    await releaseOrganizationFileBytes(replacement.value, db());
  });

  test("concurrent reservations cannot exceed the organization cap", async () => {
    const attempts = await Promise.all([
      reserveOrganizationFileBytes(input(`${ids.orgA}/race-a`, 17), db()),
      reserveOrganizationFileBytes(input(`${ids.orgA}/race-b`, 17), db()),
    ]);
    expect(attempts.filter(Result.isOk)).toHaveLength(1);
    const accepted = attempts.find(Result.isOk);
    if (accepted) {
      await releaseOrganizationFileBytes(accepted.value, db());
    }
    expect((await counter())?.reservedBytes).toBe(0n);
  });

  test("replacing a fixed key reserves only growth and restores the old count on failure", async () => {
    const object = input(`${ids.orgA}/overwrite`, 13);
    await reconcileOrganizationFileObject(object, db());
    const growing = await reserveOrganizationFileBytes(
      { ...object, sizeBytes: 19 },
      db(),
    );
    expect(Result.isOk(growing)).toBe(true);
    expect((await counter())?.committedBytes).toBe(13n);
    expect((await counter())?.reservedBytes).toBe(6n);
    if (Result.isOk(growing)) {
      await releaseOrganizationFileBytes(growing.value, db());
    }
    expect((await counter())?.committedBytes).toBe(13n);
    expect((await counter())?.reservedBytes).toBe(0n);

    const shrinking = await reserveOrganizationFileBytes(
      { ...object, sizeBytes: 7 },
      db(),
    );
    expect(Result.isOk(shrinking)).toBe(true);
    if (Result.isOk(shrinking)) {
      await commitOrganizationFileBytes(shrinking.value, db());
    }
    expect((await counter())?.committedBytes).toBe(7n);
    await removeOrganizationFileBytes(object.objectKey, db());
  });

  test("batch deletion settles confirmed objects and retains failed objects", async () => {
    const fake = startFakeS3();
    const confirmedKey = `${ids.orgA}/batch-delete-confirmed`;
    const failedKey = `${ids.orgA}/batch-delete-failed`;
    const emptyKeys = Array.from(
      { length: 55 },
      (_, index) => `${ids.orgA}/batch-delete-empty-${index}`,
    );
    try {
      for (const key of emptyKeys) {
        fake.put(envBase.S3_BUCKET, key, "");
      }
      const emptyReservations = await reserveOrganizationFilesBytes(
        emptyKeys.map((key) => input(key, 0)),
        db(),
      );
      expect(Result.isOk(emptyReservations)).toBe(true);
      if (Result.isError(emptyReservations)) {
        return;
      }
      await commitOrganizationFilesBytes(emptyReservations.value, db());
      fake.put(envBase.S3_BUCKET, confirmedKey, "stored");
      fake.put(envBase.S3_BUCKET, failedKey, "stored");
      await reconcileOrganizationFileObject(input(confirmedKey, 6), db());
      await reconcileOrganizationFileObject(input(failedKey, 6), db());
      fake.failNext({
        method: "DELETE",
        key: failedKey,
        code: "AccessDenied",
        status: 403,
      });
      const deleted = await deleteOrganizationFilesWithSignal(
        [confirmedKey, failedKey, ...emptyKeys],
        AbortSignal.timeout(10_000),
        { fileUsageDb: db() },
      );
      expect(Result.isError(deleted)).toBe(true);
      expect(fake.objects.has(`${envBase.S3_BUCKET}/${confirmedKey}`)).toBe(
        false,
      );
      expect(fake.objects.has(`${envBase.S3_BUCKET}/${failedKey}`)).toBe(true);
      expect((await counter())?.committedBytes).toBe(6n);
      const retried = await deleteOrganizationFilesWithSignal(
        [confirmedKey, failedKey, ...emptyKeys],
        AbortSignal.timeout(10_000),
        { fileUsageDb: db() },
      );
      expect(Result.isOk(retried)).toBe(true);
      expect((await counter())?.committedBytes).toBe(0n);
    } finally {
      fake.stop();
    }
  });

  test("batch capacity is atomic and competing batches cannot overbook", async () => {
    const overCap = await reserveOrganizationFilesBytes(
      [
        input(`${ids.orgA}/batch-over-a`, 17),
        input(`${ids.orgA}/batch-over-b`, 17),
      ],
      db(),
    );
    expect(overCap).toMatchObject({ error: { reason: "capacity_exceeded" } });
    expect((await counter())?.reservedBytes).toBe(0n);
    const attempts = await Promise.all([
      reserveOrganizationFilesBytes(
        [
          input(`${ids.orgA}/batch-race-a`, 9),
          input(`${ids.orgA}/batch-race-b`, 8),
        ],
        db(),
      ),
      reserveOrganizationFilesBytes(
        [
          input(`${ids.orgA}/batch-race-c`, 9),
          input(`${ids.orgA}/batch-race-d`, 8),
        ],
        db(),
      ),
    ]);
    expect(attempts.filter(Result.isOk)).toHaveLength(1);
    const accepted = attempts.find(Result.isOk);
    if (!accepted) {
      return;
    }
    expect((await counter())?.reservedBytes).toBe(17n);
    expect(
      Result.isOk(await releaseOrganizationFilesBytes(accepted.value, db())),
    ).toBe(true);
    expect(
      Result.isOk(await releaseOrganizationFilesBytes(accepted.value, db())),
    ).toBe(true);
    expect((await counter())?.reservedBytes).toBe(0n);
  });

  test("batch settlement preserves replacements and stale identities cannot settle newer writes", async () => {
    const original = await reserveOrganizationFilesBytes(
      [
        input(`${ids.orgA}/batch-settle-a`, 7),
        input(`${ids.orgA}/batch-settle-b`, 5),
      ],
      db(),
    );
    expect(Result.isOk(original)).toBe(true);
    if (Result.isError(original)) {
      return;
    }
    expect(
      Result.isOk(await commitOrganizationFilesBytes(original.value, db())),
    ).toBe(true);
    expect((await counter())?.committedBytes).toBe(12n);
    const replacements = await reserveOrganizationFilesBytes(
      [
        input(`${ids.orgA}/batch-settle-a`, 9),
        input(`${ids.orgA}/batch-settle-b`, 3),
      ],
      db(),
    );
    expect(Result.isOk(replacements)).toBe(true);
    if (Result.isError(replacements)) {
      return;
    }
    expect((await counter())?.reservedBytes).toBe(2n);
    expect(
      await commitOrganizationFilesBytes(original.value, db()),
    ).toMatchObject({
      value: {
        busyObjectKeys: [
          `${ids.orgA}/batch-settle-a`,
          `${ids.orgA}/batch-settle-b`,
        ],
      },
    });
    expect(
      Result.isOk(await releaseOrganizationFilesBytes(original.value, db())),
    ).toBe(true);
    expect((await counter())?.reservedBytes).toBe(2n);
    expect(
      Result.isOk(await commitOrganizationFilesBytes(replacements.value, db())),
    ).toBe(true);
    expect((await counter())?.committedBytes).toBe(12n);
    expect((await counter())?.reservedBytes).toBe(0n);
    const keys = [`${ids.orgA}/batch-settle-a`, `${ids.orgA}/batch-settle-b`];
    expect(Result.isOk(await removeOrganizationFilesBytes(keys, db()))).toBe(
      true,
    );
    expect(Result.isOk(await removeOrganizationFilesBytes(keys, db()))).toBe(
      true,
    );
    expect((await counter())?.committedBytes).toBe(0n);
  });

  test("batch writes commit confirmed successes while uncertain siblings stay reserved", async () => {
    const written = await writeOrganizationFiles(
      [
        {
          ...input(`${ids.orgA}/batch-success`, 4),
          content: "success",
          write: async () => "stored",
        },
        {
          ...input(`${ids.orgA}/batch-uncertain`, 6),
          content: "uncertain",
          write: async () => {
            throw new Error("provider timeout");
          },
        },
      ],
      db(),
    );
    expect(Result.isOk(written)).toBe(true);
    if (Result.isOk(written)) {
      expect(written.value).toHaveLength(2);
      expect(written.value.at(0)).toMatchObject({ value: "stored" });
      expect(written.value.at(1)).toMatchObject({
        error: { reason: "storage_unavailable" },
      });
    }
    expect((await counter())?.committedBytes).toBe(4n);
    expect((await counter())?.reservedBytes).toBe(6n);
    await removeOrganizationFilesBytes(
      [`${ids.orgA}/batch-success`, `${ids.orgA}/batch-uncertain`],
      db(),
    );
    expect((await counter())?.committedBytes).toBe(0n);
    expect((await counter())?.reservedBytes).toBe(6n);
    await releaseConfirmedAbsentReservation(`${ids.orgA}/batch-uncertain`);
    expect((await counter())?.reservedBytes).toBe(0n);
  });

  test("copy rounds settle earlier successes and open no later round after uncertainty", async () => {
    const copiedKeys: string[] = [];
    const attempted: number[] = [];
    let earlierCommitted = 0n;
    const inputs = Array.from({ length: 260 }, (_, index) => ({
      organizationId: ids.orgB,
      objectKey: `${ids.orgA}/copy-round-${index}`,
      sizeBytes: 1,
      source: `${ids.orgA}/source-${index}`,
      copy: async () => {
        attempted.push(index);
        if (index === 150) {
          earlierCommitted =
            (
              await testDb
                .select()
                .from(organizationFileUsage)
                .where(eq(organizationFileUsage.organizationId, ids.orgB))
            ).at(0)?.committedBytes ?? 0n;
          return Result.err(new Error("uncertain copy timeout"));
        }
        copiedKeys.push(`${ids.orgA}/copy-round-${index}`);
        return Result.ok(index);
      },
    }));
    const copied = await copyOrganizationFiles({
      inputs,
      concurrency: 16,
      db: db(),
    });
    expect(Result.isOk(copied)).toBe(true);
    expect(earlierCommitted).toBe(128n);
    expect(attempted).toHaveLength(256);
    expect(copiedKeys).toHaveLength(255);
    if (Result.isOk(copied)) {
      expect(copied.value).toHaveLength(260);
      expect(copied.value.filter(Result.isOk)).toHaveLength(255);
    }
    const usage = (
      await testDb
        .select()
        .from(organizationFileUsage)
        .where(eq(organizationFileUsage.organizationId, ids.orgB))
    ).at(0);
    expect(usage?.committedBytes).toBe(255n);
    expect(usage?.reservedBytes).toBe(1n);
    const pending = (
      await testDb
        .select()
        .from(organizationFileObjects)
        .where(
          eq(organizationFileObjects.objectKey, `${ids.orgA}/copy-round-150`),
        )
    ).at(0);
    expect(pending?.writeId).toBeTruthy();
    await removeOrganizationFilesBytes(copiedKeys, db());
    if (pending?.writeId) {
      await releaseOrganizationFileBytes(
        {
          status: "reserved",
          organizationId: ids.orgB,
          objectKey: pending.objectKey,
          writeId: pending.writeId,
        },
        db(),
      );
    }
  });

  test("publishes copied ownership and retires its exact-key cleanup intent atomically", async () => {
    const key = `${ids.orgA}/${ids.wsA1}/prepublication-success.pdf`;
    const copied = await copyOrganizationFilesForPublication({
      inputs: [
        {
          cleanupScope: {
            type: "workspaces",
            workspaces: [{ id: ids.wsA1, state: "active" }],
          },
          copy: async () => Result.ok("copied"),
          objectKey: key,
          organizationId: ids.orgA,
          sizeBytes: 3,
          source: "source",
        },
      ],
      concurrency: 1,
      db: db(),
    });
    expect(Result.isOk(copied)).toBe(true);
    if (Result.isError(copied)) {
      return;
    }
    const intentIds = copied.value.publicationIntents.flatMap(
      ({ cleanupIntentIds }) => cleanupIntentIds,
    );
    expect(intentIds).toHaveLength(1);
    await testDb.transaction(async (tx) => {
      const transaction = testTransaction(tx);
      expect(
        Result.isOk(
          await lockCopyPublicationIntentsInTransaction({
            intentIds,
            organizationId: ids.orgA,
            tx: transaction,
            workspaceIds: [ids.wsA1],
            workspaceMode: "share",
          }),
        ),
      ).toBe(true);
      expect(
        Result.isOk(
          await retirePublishedCopyIntentsInTransaction({
            intentIds,
            organizationId: ids.orgA,
            tx: transaction,
            workspaceIds: [ids.wsA1],
          }),
        ),
      ).toBe(true);
    });
    expect(
      await testDb
        .select({ id: bufferObjectCleanupIntents.id })
        .from(bufferObjectCleanupIntents)
        .where(inArray(bufferObjectCleanupIntents.id, intentIds)),
    ).toEqual([]);
    expect(
      await testDb
        .select({ status: organizationFileObjects.status })
        .from(organizationFileObjects)
        .where(eq(organizationFileObjects.objectKey, key)),
    ).toEqual([{ status: "committed" }]);
    await removeOrganizationFileBytes(key, db());
  });

  test("a lifecycle deletion preempts a paused copy and late completion converges through cleanup", async () => {
    const workspaceId = createSafeId<"workspace">();
    const key = `${ids.orgB}/${workspaceId}/late-copy.pdf`;
    await testDb.insert(workspaces).values({
      id: workspaceId,
      name: "Late copy target",
      organizationId: ids.orgB,
      reference: `late-${workspaceId}`,
      status: "active",
    });
    const started = Promise.withResolvers<undefined>();
    const completeCopy = Promise.withResolvers<Result<string, Error>>();
    const running = copyOrganizationFilesForPublication({
      inputs: [
        {
          cleanupScope: {
            type: "workspaces",
            workspaces: [{ id: workspaceId, state: "active" }],
          },
          copy: async () => {
            started.resolve(undefined);
            return await completeCopy.promise;
          },
          objectKey: key,
          organizationId: ids.orgB,
          sizeBytes: 4,
          source: "source",
        },
      ],
      concurrency: 1,
      db: db(),
    });
    await started.promise;
    const safeDb = async <T>(run: (tx: Transaction) => Promise<T>) =>
      await Result.tryPromise(
        async () =>
          await testDb.transaction(
            async (tx) => await run(testTransaction(tx)),
          ),
      );
    const inFlightDeletes: string[] = [];
    expect(
      await reconcileBufferObjectCleanupIntents({
        deleteObject: async (objectKey) => {
          inFlightDeletes.push(objectKey);
          return Result.ok(undefined);
        },
        limit: 1,
        safeDb,
      }),
    ).toBe(0);
    expect(inFlightDeletes).toEqual([]);
    await testDb.transaction(async (tx) => {
      const transaction = testTransaction(tx);
      await tx
        .update(workspaces)
        .set({ status: "deleting" })
        .where(eq(workspaces.id, workspaceId));
      await releaseObjectCleanupIntentsForLifecycle(transaction, {
        organizationId: ids.orgB,
        type: "workspace",
        workspaceId,
      });
      await tx.delete(workspaces).where(eq(workspaces.id, workspaceId));
    });
    completeCopy.resolve(Result.ok("copied late"));
    const late = await running;
    expect(late).toMatchObject({
      error: { reason: "destination_unavailable" },
    });
    const intent = await testDb
      .select({
        id: bufferObjectCleanupIntents.id,
        status: bufferObjectCleanupIntents.status,
      })
      .from(bufferObjectCleanupIntents)
      .where(eq(bufferObjectCleanupIntents.objectKey, key))
      .then((rows) => rows.at(0));
    expect(intent?.status).toBe(BUFFER_OBJECT_CLEANUP_INTENT_STATUS.RECOVERING);
    expect(intent).toBeDefined();
    if (!intent) {
      return;
    }
    await testDb
      .update(bufferObjectCleanupIntents)
      .set({
        attemptCount: BUFFER_INTENT_RECOVERY_RETIRE_AFTER_ATTEMPTS,
        nextAttemptAt: new Date(0),
      })
      .where(eq(bufferObjectCleanupIntents.id, intent.id));
    const deletedKeys: string[] = [];
    expect(
      await reconcileBufferObjectCleanupIntents({
        deleteObject: async (objectKey) => {
          deletedKeys.push(objectKey);
          return Result.ok(undefined);
        },
        limit: 1,
        safeDb,
      }),
    ).toBe(1);
    expect(deletedKeys).toEqual([key]);
    expect(
      await testDb
        .select({ id: bufferObjectCleanupIntents.id })
        .from(bufferObjectCleanupIntents)
        .where(eq(bufferObjectCleanupIntents.id, intent.id)),
    ).toEqual([]);
    const reservation = await testDb
      .select({ writeId: organizationFileObjects.writeId })
      .from(organizationFileObjects)
      .where(eq(organizationFileObjects.objectKey, key))
      .then((rows) => rows.at(0));
    expect(reservation?.writeId).toBeTruthy();
    if (reservation?.writeId) {
      await releaseOrganizationFileBytes(
        {
          objectKey: key,
          organizationId: ids.orgB,
          status: "reserved",
          writeId: reservation.writeId,
        },
        db(),
      );
    }
  });

  test("batch commits settle matching siblings when one reservation is reclaimed", async () => {
    const reserved = await reserveOrganizationFilesBytes(
      [
        input(`${ids.orgA}/reclaimed-a`, 7),
        input(`${ids.orgA}/reclaimed-b`, 5),
      ],
      db(),
    );
    expect(Result.isOk(reserved)).toBe(true);
    if (Result.isError(reserved)) {
      return;
    }
    const reclaimedId = Bun.randomUUIDv7();
    await testDb
      .update(organizationFileObjects)
      .set({ writeId: reclaimedId })
      .where(eq(organizationFileObjects.objectKey, `${ids.orgA}/reclaimed-a`));
    const committed = await commitOrganizationFilesBytes(reserved.value, db());
    expect(committed).toMatchObject({
      value: { busyObjectKeys: [`${ids.orgA}/reclaimed-a`] },
    });
    expect((await counter())?.committedBytes).toBe(5n);
    expect((await counter())?.reservedBytes).toBe(7n);
    await removeOrganizationFileBytes(`${ids.orgA}/reclaimed-b`, db());
    await releaseOrganizationFileBytes(
      {
        status: "reserved",
        organizationId: ids.orgA,
        objectKey: `${ids.orgA}/reclaimed-a`,
        writeId: reclaimedId,
      },
      db(),
    );
  });

  test("batch reservation recovers confirmed stale writes and retries once", async () => {
    const fake = startFakeS3();
    const inputs = [
      input(`${ids.orgA}/batch-recover-a`, 4),
      input(`${ids.orgA}/batch-recover-b`, 5),
    ];
    try {
      const reserved = await reserveOrganizationFilesBytes(inputs, db());
      expect(Result.isOk(reserved)).toBe(true);
      fake.put(
        envBase.S3_BUCKET,
        `${ids.orgA}/batch-recover-a`,
        "four",
        undefined,
        new Date(),
      );
      fake.put(
        envBase.S3_BUCKET,
        `${ids.orgA}/batch-recover-b`,
        "fives",
        undefined,
        new Date(),
      );
      await testDb
        .update(organizationFileObjects)
        .set({ reservationStartedAt: new Date(Date.now() - 6 * 60_000) })
        .where(eq(organizationFileObjects.organizationId, ids.orgA));
      const recovered = await reserveOrganizationFilesBytes(inputs, db());
      expect(recovered).toMatchObject({
        value: [
          { status: "already_committed" },
          { status: "already_committed" },
        ],
      });
      expect((await counter())?.committedBytes).toBe(9n);
      expect((await counter())?.reservedBytes).toBe(0n);
      await removeOrganizationFilesBytes(
        inputs.map((item) => item.objectKey),
        db(),
      );
    } finally {
      fake.stop();
    }
  });

  test.each(["stored", "absent"] as const)(
    "a tenant write settles its own unfinished predecessor only on evidence: %s",
    async (state) => {
      const store = startScopedOnlyS3();
      const workspaceId = createSafeId<"workspace">();
      const objectKey = `${ids.orgA}/${workspaceId}/ocr/${state}.pdf`;
      // Old enough that a confirmed absence would release the reservation.
      const reservedAt = new Date(createTestClock().now());
      const before = await counter();
      try {
        const held = await reserveOrganizationFileBytes(
          input(objectKey, 4),
          db(),
        );
        expect(Result.isOk(held)).toBe(true);
        if (state === "stored") {
          store.put(
            envBase.S3_BUCKET,
            objectKey,
            "four",
            undefined,
            reservedAt,
          );
        }
        await testDb
          .update(organizationFileObjects)
          .set({ reservationStartedAt: reservedAt })
          .where(eq(organizationFileObjects.objectKey, objectKey));

        let writes = 0;
        const written = await writeTenantOrganizationFile({
          ...input(objectKey, 4),
          content: "four",
          db: db(),
          workspaceId,
          write: async () => {
            writes += 1;
            await Promise.resolve();
          },
        });

        expect(store.ownerRequests()).toEqual([]);
        if (state === "stored") {
          expect(written.isOk()).toBe(true);
          expect((await counter())?.reservedBytes).toBe(
            before?.reservedBytes ?? 0n,
          );
        } else {
          // The session cannot tell absent from withheld, so nothing is
          // released and nothing is written over.
          expect(written).toMatchObject({
            error: { reason: "reservation_busy" },
          });
          expect(writes).toBe(0);
          await releaseConfirmedAbsentReservation(objectKey);
        }
      } finally {
        store.stop();
        await removeOrganizationFileBytes(objectKey, db());
      }
    },
  );

  test.each([
    { code: "AccessDenied", status: 403, writer: "tenant" },
    { code: "NoSuchKey", status: 404, writer: "tenant" },
    { code: "NoSuchKey", status: 404, writer: "owner" },
  ] as const)(
    "an object a $writer write can no longer read ($code) leaves its reservation to the next pass",
    async ({ code, status, writer }) => {
      const store = writer === "tenant" ? startScopedOnlyS3() : startFakeS3();
      const workspaceId = createSafeId<"workspace">();
      const objectKey = `${ids.orgA}/${workspaceId}/ocr/${code}-${writer}.pdf`;
      const reservedAt = new Date(createTestClock().now());
      const before = await counter();
      try {
        const held = await reserveOrganizationFileBytes(
          { ...input(objectKey, 4), contentSha256Hex: sha256Hex("four") },
          db(),
        );
        expect(Result.isOk(held)).toBe(true);
        store.put(envBase.S3_BUCKET, objectKey, "four", undefined, reservedAt);
        await testDb
          .update(organizationFileObjects)
          .set({ reservationStartedAt: reservedAt })
          .where(eq(organizationFileObjects.objectKey, objectKey));
        store.failNext({ code, key: objectKey, method: "GET", status });

        let writes = 0;
        const write = {
          ...input(objectKey, 4),
          content: "four",
          db: db(),
          write: async () => {
            writes += 1;
            await Promise.resolve();
          },
        };
        const written =
          writer === "tenant"
            ? await writeTenantOrganizationFile({ ...write, workspaceId })
            : await writeOrganizationFile(write);

        expect(written).toMatchObject({
          error: { reason: "reservation_busy" },
        });
        expect(writes).toBe(0);
        expect(store.requests.map(({ method }) => method)).toEqual([
          "HEAD",
          "GET",
        ]);
        expect((await counter())?.reservedBytes).toBe(
          (before?.reservedBytes ?? 0n) + 4n,
        );
        await releaseConfirmedAbsentReservation(objectKey);
      } finally {
        store.stop();
        await removeOrganizationFileBytes(objectKey, db());
      }
    },
  );

  test("busy and cross-organization batch aborts retain typed errors without reserving siblings", async () => {
    const held = await reserveOrganizationFileBytes(
      input(`${ids.orgA}/abort-held`, 5),
      db(),
    );
    expect(Result.isOk(held)).toBe(true);
    if (Result.isError(held)) {
      return;
    }
    const busy = await reserveOrganizationFilesBytes(
      [input(`${ids.orgA}/abort-fresh`, 3), input(`${ids.orgA}/abort-held`, 5)],
      db(),
    );
    expect(busy).toMatchObject({ error: { reason: "reservation_busy" } });
    expect((await counter())?.reservedBytes).toBe(5n);
    const sibling = await testDb
      .select()
      .from(organizationFileObjects)
      .where(eq(organizationFileObjects.objectKey, `${ids.orgA}/abort-fresh`));
    expect(sibling).toHaveLength(0);
    const conflict = await reserveOrganizationFilesBytes(
      [{ ...input(`${ids.orgA}/abort-held`, 5), organizationId: ids.orgB }],
      db(),
    );
    expect(conflict).toMatchObject({ error: { reason: "key_conflict" } });
    expect((await counter())?.reservedBytes).toBe(5n);
    await releaseOrganizationFileBytes(held.value, db());
  });

  test("flag off does not call the database", async () => {
    testState.setConfig("FEATURE_FILE_USAGE_LIMITS", false);
    workerState.setConfig("FEATURE_FILE_USAGE_LIMITS", false);
    const noDb = {
      transaction: async () => {
        throw new Error("unexpected transaction");
      },
    };
    const reservation = await reserveOrganizationFileBytes(
      input(`${ids.orgA}/off`, 3),
      asTestRaw<
        NonNullable<Parameters<typeof reserveOrganizationFileBytes>[1]>
      >(noDb),
    );
    expect(reservation).toMatchObject({ value: { status: "disabled" } });
    testState.setConfig("FEATURE_FILE_USAGE_LIMITS", true);
    workerState.setConfig("FEATURE_FILE_USAGE_LIMITS", true);
  });
});
