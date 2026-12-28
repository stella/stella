/**
 * A style set's package and row are stored in separate steps, and the request
 * may not learn whether the row committed. These cases drive the real storage
 * writers against PGlite and a fake object store, then run the claimed cleanup
 * the way its worker does: a package a row names stays, any other one goes.
 */

import { panic, Result } from "better-result";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import { eq } from "drizzle-orm";

import type { ScopedDb } from "@/api/db/safe-db";
import { safeDbFromScoped } from "@/api/db/safe-db";
import { styleSets } from "@/api/db/schema";
import { envBase } from "@/api/env-base";
import {
  createStoredStyleSet,
  replaceStoredStyleSet,
} from "@/api/handlers/style-sets/storage";
import rename from "@/api/handlers/style-sets/update";
import {
  deleteUnreferencedStyleSetPackage,
  STYLE_SET_PACKAGE_ABANDON_DELAY_MS,
} from "@/api/lib/style-set-package-cleanup-queue";
import { withCommitFault } from "@/api/tests/helpers/commit-faults";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import type { FakeS3 } from "@/api/tests/helpers/fake-s3";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { testDocxFile } from "@/api/tests/helpers/scanned-file";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { driverScopedDb } from "@/api/tests/helpers/test-transaction";
import { toSafeDbMock } from "@/api/tests/scoped-db-mock";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import type {
  TestDatabase,
  TestDatabaseTransaction,
} from "@/api/tests/security/test-utils";

type CleanupClaim = { delayMs?: number; s3Key: string; styleSetId: string };

let testDb: TestDatabase;
let ids: TestIds;
let scopedDb: ScopedDb;
let fake: FakeS3;
const claims: CleanupClaim[] = [];
const enqueueCleanup = async (claim: CleanupClaim) => {
  claims.push(claim);
  await Promise.resolve();
};

beforeAll(async () => {
  const fixture = await getRlsFixture();
  testDb = fixture.testDb;
  ids = fixture.ids;
  scopedDb = driverScopedDb(
    async <T>(run: (tx: TestDatabaseTransaction) => Promise<T>) =>
      await fixture.scopedQuery([ids.wsA1], ids.orgA, run, ids.userA1),
  );
});

beforeEach(() => {
  claims.length = 0;
  fake = startFakeS3();
});

afterEach(async () => {
  fake.stop();
  await testDb.delete(styleSets).where(eq(styleSets.organizationId, ids.orgA));
});

afterAll(async () => {
  await releaseRlsFixture();
});

const packageFile = (text: string) =>
  testDocxFile(new TextEncoder().encode(text));

const isStored = (s3Key: string) =>
  fake.objects.has(`${envBase.S3_BUCKET}/${s3Key}`);

const storedRows = async () =>
  await testDb
    .select({ cleanupS3Key: styleSets.cleanupS3Key, s3Key: styleSets.s3Key })
    .from(styleSets)
    .where(eq(styleSets.organizationId, ids.orgA));

/** The claim the last write placed, run as the cleanup worker runs it. */
const runAbandonedClaim = async () => {
  const claim =
    claims.findLast(
      ({ delayMs }) => delayMs === STYLE_SET_PACKAGE_ABANDON_DELAY_MS,
    ) ?? panic("The writer claimed no cleanup");
  const outcome = await deleteUnreferencedStyleSetPackage(
    claim.s3Key,
    asTestRaw<Parameters<typeof deleteUnreferencedStyleSetPackage>[1]>(testDb),
  );
  return { outcome, s3Key: claim.s3Key };
};

const createStyleSet = async (
  fault: Parameters<typeof withCommitFault>[1] | null,
) => {
  const faulty = fault === null ? null : withCommitFault(scopedDb, fault);
  return await createStoredStyleSet({
    safeDb: safeDbFromScoped(faulty?.scopedDb ?? scopedDb),
    organizationId: ids.orgA,
    userId: ids.userA1,
    name: "Kancelářské styly",
    file: packageFile("první styl"),
    recordAuditEvent: faulty?.insideWrite ?? (async () => undefined),
    enqueueCleanup,
    requestReceipt: undefined,
  });
};

const replaceStyleSet = async (
  fault: Parameters<typeof withCommitFault>[1],
) => {
  const created = (await createStyleSet(null)).unwrap();
  const faulty = withCommitFault(scopedDb, fault);
  return await replaceStoredStyleSet({
    safeDb: safeDbFromScoped(faulty.scopedDb),
    organizationId: ids.orgA,
    styleSetId: created.id,
    replacementName: { type: "preserve" },
    file: packageFile("druhý styl"),
    expectedUpdatedAt: created.updatedAt.toISOString(),
    editorId: ids.userA1,
    recordAuditEvent: faulty.insideWrite,
    enqueueCleanup,
  });
};

describe("style set package and row", () => {
  test("each package has a claimed cleanup before it is in storage", async () => {
    const storedAtClaim: boolean[] = [];
    const watchClaim = async (claim: CleanupClaim) => {
      if (claim.delayMs === STYLE_SET_PACKAGE_ABANDON_DELAY_MS) {
        storedAtClaim.push(isStored(claim.s3Key));
      }
      await enqueueCleanup(claim);
    };
    const created = (
      await createStoredStyleSet({
        safeDb: safeDbFromScoped(scopedDb),
        organizationId: ids.orgA,
        userId: ids.userA1,
        name: "Kancelářské styly",
        file: packageFile("první styl"),
        recordAuditEvent: async () => undefined,
        enqueueCleanup: watchClaim,
        requestReceipt: undefined,
      })
    ).unwrap();
    const claimedForCreate = (await storedRows()).map(({ s3Key }) => s3Key);
    (
      await replaceStoredStyleSet({
        safeDb: safeDbFromScoped(scopedDb),
        organizationId: ids.orgA,
        styleSetId: created.id,
        replacementName: { type: "preserve" },
        file: packageFile("druhý styl"),
        expectedUpdatedAt: created.updatedAt.toISOString(),
        editorId: ids.userA1,
        recordAuditEvent: async () => undefined,
        enqueueCleanup: watchClaim,
      })
    ).unwrap();
    const claimedForReplace = (await storedRows()).map(({ s3Key }) => s3Key);

    expect(storedAtClaim).toEqual([false, false]);
    expect(
      claims.flatMap(({ delayMs, s3Key }) =>
        delayMs === STYLE_SET_PACKAGE_ABANDON_DELAY_MS ? [s3Key] : [],
      ),
    ).toEqual([...claimedForCreate, ...claimedForReplace]);
  });

  test("a replacement keeps the style set's name, and the package older downloads still use", async () => {
    const created = (await createStyleSet(null)).unwrap();
    const before = (await storedRows()).at(0) ?? panic("No style set stored");
    const [renamed] = await testDb
      .update(styleSets)
      .set({ name: "Přejmenované styly" })
      .where(eq(styleSets.id, created.id))
      .returning({ updatedAt: styleSets.updatedAt });
    const replaced = await replaceStoredStyleSet({
      safeDb: safeDbFromScoped(scopedDb),
      organizationId: ids.orgA,
      styleSetId: created.id,
      replacementName: { type: "preserve" },
      file: packageFile("druhý styl"),
      expectedUpdatedAt: (
        renamed ?? panic("The style set is gone")
      ).updatedAt.toISOString(),
      editorId: ids.userA1,
      recordAuditEvent: async () => undefined,
      enqueueCleanup,
    });

    expect(replaced.unwrap().name).toBe("Přejmenované styly");
    const after = (await storedRows()).at(0) ?? panic("The style set is gone");
    expect(after.cleanupS3Key).toBe(before.s3Key);
    expect(isStored(before.s3Key)).toBe(true);
    // The scheduled cleanup waits out the download links by default.
    expect(claims.at(-1)).toEqual({
      s3Key: before.s3Key,
      styleSetId: created.id,
    });
  });

  test("saving the same name changes nothing on the style set", async () => {
    const created = (await createStyleSet(null)).unwrap();
    const stored = async () =>
      await testDb.select().from(styleSets).where(eq(styleSets.id, created.id));
    await testDb
      .update(styleSets)
      .set({ fileName: "Kancelářské styly_.docx" })
      .where(eq(styleSets.id, created.id));
    const before = await stored();
    const renamed = await rename.handler(
      createTestHandlerContext<Parameters<typeof rename.handler>[0]>({
        session: { activeOrganizationId: ids.orgA },
        user: { id: ids.userA1 },
        safeDb: toSafeDbMock(scopedDb),
        scopedDb,
        audit: async () => panic("Nothing changed, so nothing is recorded"),
        params: { styleSetId: created.id },
        body: { name: created.name },
      }),
    );

    expect(renamed).toMatchObject({ fileName: "Kancelářské styly_.docx" });
    expect(await stored()).toEqual(before);
  });

  test("a created style set keeps its package when the commit does not answer", async () => {
    const created = await createStyleSet("commit-answer-lost");

    expect(Result.isError(created)).toBe(true);
    const { outcome, s3Key } = await runAbandonedClaim();
    expect(outcome).toBe("live-reference");
    expect(await storedRows()).toEqual([{ cleanupS3Key: null, s3Key }]);
    expect(isStored(s3Key)).toBe(true);
  });

  test("a replaced style set keeps its new package when the commit does not answer", async () => {
    const replaced = await replaceStyleSet("commit-answer-lost");

    expect(Result.isError(replaced)).toBe(true);
    const { outcome, s3Key } = await runAbandonedClaim();
    expect(outcome).toBe("live-reference");
    expect(await storedRows()).toEqual([
      { cleanupS3Key: expect.any(String), s3Key },
    ]);
    expect(isStored(s3Key)).toBe(true);
  });

  test("a replacement refused as outdated deletes its own package at once", async () => {
    const created = (await createStyleSet(null)).unwrap();
    const replaced = await replaceStoredStyleSet({
      safeDb: safeDbFromScoped(scopedDb),
      organizationId: ids.orgA,
      styleSetId: created.id,
      replacementName: { type: "preserve" },
      file: packageFile("druhý styl"),
      expectedUpdatedAt: created.updatedAt.toISOString(),
      editorId: ids.userA1,
      recordAuditEvent: async () => undefined,
      // The claim falls between the read of the style set and its lock.
      enqueueCleanup: async (claim) => {
        await enqueueCleanup(claim);
        await testDb
          .update(styleSets)
          .set({ updatedAt: new Date(created.updatedAt.getTime() + 1) })
          .where(eq(styleSets.id, created.id));
      },
    });

    expect(Result.isError(replaced)).toBe(true);
    const row = (await storedRows()).at(0) ?? panic("The style set is gone");
    expect([...fake.objects.keys()]).toEqual([
      `${envBase.S3_BUCKET}/${row.s3Key}`,
    ]);
  });

  test("the claimed cleanup removes the package of a refused create", async () => {
    const created = await createStyleSet("write-refused");

    expect(Result.isError(created)).toBe(true);
    const { outcome, s3Key } = await runAbandonedClaim();
    expect(outcome).toBe("removed");
    expect(await storedRows()).toEqual([]);
    expect(isStored(s3Key)).toBe(false);
  });

  test("the claimed cleanup removes only the package of a refused replacement", async () => {
    const replaced = await replaceStyleSet("write-refused");

    expect(Result.isError(replaced)).toBe(true);
    const { outcome, s3Key } = await runAbandonedClaim();
    expect(outcome).toBe("removed");
    expect(isStored(s3Key)).toBe(false);
    const [row] = await storedRows();
    expect(row?.cleanupS3Key).toBeNull();
    expect(row && isStored(row.s3Key)).toBe(true);
  });
});
