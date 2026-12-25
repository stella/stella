import { Result } from "better-result";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { eq, inArray } from "drizzle-orm";

import { safeDbFromScoped } from "@/api/db/safe-db";
import {
  bufferObjectCleanupIntents,
  entities,
  fields,
  properties,
} from "@/api/db/schema";
import { createScopedDb } from "@/api/db/scoped";
import { envBase } from "@/api/env-base";
import type { ApiRoutePath } from "@/api/http/api-route-types";
import type { AuditRecorder } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import {
  lockCopyPublicationIntentsInTransaction,
  retirePublishedCopyIntentsInTransaction,
} from "@/api/lib/files/copy-organization-files";
import { createFileKey } from "@/api/lib/files/utils";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import {
  COMMIT_FAULTS,
  withCommitFault,
} from "@/api/tests/helpers/commit-faults";
import type { CommitFault } from "@/api/tests/helpers/commit-faults";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { driverScopedDb } from "@/api/tests/helpers/test-transaction";
import {
  createTestIds,
  setupRlsTestData,
} from "@/api/tests/security/rls-helpers";
import { getTestDb, releaseTestDb } from "@/api/tests/security/test-utils";
import type { TestDatabase } from "@/api/tests/security/test-utils";

import { createCopyToWorkspace } from "./copy";
import type { CopyToWorkspaceDependencies } from "./copy";
import { copyFileObjects } from "./copy-utils";
import { createDuplicateEntity } from "./duplicate";

type FileUsageDb = NonNullable<
  Parameters<typeof copyFileObjects>[0]["fileUsageDb"]
>;

const ids = createTestIds();
let testDb: TestDatabase;
beforeAll(async () => {
  testDb = await getTestDb();
  await setupRlsTestData(testDb, ids);
  // The document's column maps by its system identity in the other matter.
  await testDb
    .update(properties)
    .set({ system: true, kinds: ["document"] })
    .where(eq(properties.id, ids.filePropertyA1));
  await testDb.insert(properties).values({
    id: createSafeId<"property">(),
    workspaceId: ids.wsA2,
    name: "Documents",
    content: { type: "file", version: 1 },
    tool: { type: "manual-input", version: 1 },
    status: "fresh",
    system: true,
    kinds: ["document"],
  });
});
afterAll(async () => {
  await releaseTestDb();
});

const HANDLERS = ["copy", "duplicate"] as const;

type CopyWithFaultOptions = {
  handler: (typeof HANDLERS)[number];
  targetEntityId: SafeId<"entity"> | undefined;
  fault: CommitFault;
};

/** Copy the seeded document through one handler, with one fault on the way. */
const copyWithFault = async ({
  handler,
  targetEntityId,
  fault,
}: CopyWithFaultOptions) => {
  const fake = startFakeS3();
  try {
    const organizationId = ids.orgA;
    const workspaceId = ids.wsA1;
    const targetWorkspaceId = handler === "copy" ? ids.wsA2 : workspaceId;
    const [source] = await testDb
      .select({ content: fields.content })
      .from(fields)
      .where(eq(fields.id, ids.fileFieldA1));
    if (source?.content.type !== "file") {
      return expect.unreachable("The seeded document has a file");
    }
    fake.put(
      envBase.S3_BUCKET,
      createFileKey({
        organizationId,
        workspaceId,
        fileId: source.content.id,
        mimeType: source.content.mimeType,
      }),
      new TextEncoder().encode("agreement bytes"),
      source.content.mimeType,
    );

    const faulty = withCommitFault(
      driverScopedDb(
        createScopedDb(
          testDb,
          [ids.wsA1, ids.wsA2],
          organizationId,
          ids.userA1,
        ),
      ),
      fault,
    );
    const fileUsageDb: FileUsageDb = {
      transaction: async (run) =>
        await asTestRaw<FileUsageDb>(testDb).transaction(run),
    };
    const deleted: string[] = [];
    const flushed: string[] = [];
    const dependencies = {
      deleteCopiedObjects: (async (keys) => {
        await Promise.resolve();
        deleted.push(...keys);
        return Result.ok(undefined);
      }) satisfies CopyToWorkspaceDependencies["deleteCopiedObjects"],
      enqueueDocumentProcessingRun: async () => undefined,
      enqueueEntitySearchRepairs: faulty.insideWrite,
      flushEntitySearchRepairs: async (entityIds: readonly string[]) => {
        flushed.push(...entityIds);
        return await Promise.resolve({ failed: 0, repaired: 0 });
      },
      enqueueWorkspaceSearchRepairs: async () => undefined,
      flushWorkspaceSearchRepairs: async () => ({ failed: 0, repaired: 0 }),
      requestNativeExtractionRuns: async () => [],
    };
    const recordAuditEvent: AuditRecorder = async () => undefined;
    const context = {
      workspaceId,
      user: { id: ids.userA1 },
      session: { activeOrganizationId: organizationId },
      memberRole: sessionMemberRole("owner"),
      request: new Request("https://example.test/v1/entities/copy"),
      safeDb: safeDbFromScoped(faulty.scopedDb),
      recordAuditEvent,
      createAuditRecorder: () => recordAuditEvent,
    };
    const run = async (): Promise<unknown> => {
      if (handler === "copy") {
        const endpoint = createCopyToWorkspace({
          ...dependencies,
          copyFileObjects: async (options) =>
            await copyFileObjects({ ...options, fileUsageDb }),
          enqueueImageThumbnailOrMarkFailed: async () => undefined,
          enqueuePdfDerivativeOrMarkFailed: async () => undefined,
        });
        return await endpoint.handler(
          asTestRaw<Parameters<typeof endpoint.handler>[0]>({
            ...context,
            route:
              "/v1/entities/:workspaceId/copy-to-workspace" satisfies ApiRoutePath,
            body: {
              entityId: ids.entityA1,
              targetWorkspaceId,
              targetParentId: null,
              deleteSource: false,
              targetEntityId,
            },
            getWorkspaceAccess: async () => ({
              id: targetWorkspaceId,
              status: "active",
            }),
          }),
        );
      }
      const endpoint = createDuplicateEntity({
        ...dependencies,
        fileUsageDb,
        lockCopyPublicationIntentsInTransaction,
        retirePublishedCopyIntentsInTransaction,
      });
      return await endpoint.handler(
        asTestRaw<Parameters<typeof endpoint.handler>[0]>({
          ...context,
          route: "/v1/entities/:workspaceId/duplicate" satisfies ApiRoutePath,
          body: { entityId: ids.entityA1, targetEntityId },
        }),
      );
    };
    const documents = async () =>
      (
        await testDb
          .select({ id: entities.id })
          .from(entities)
          .where(eq(entities.workspaceId, targetWorkspaceId))
      ).map(({ id }) => String(id));
    const before = new Set(await documents());
    const response = await run();
    const copiedKeys = fake.requests
      .filter(({ method }) => method === "COPY")
      .map(({ key }) => key.replace(`${envBase.S3_BUCKET}/`, ""));
    expect(copiedKeys).toHaveLength(1);
    return {
      response,
      created: (await documents()).filter((id) => !before.has(id)),
      copiedKeys,
      deleted,
      flushed,
      ownedByIntents: (
        await testDb
          .select({ objectKey: bufferObjectCleanupIntents.objectKey })
          .from(bufferObjectCleanupIntents)
          .where(inArray(bufferObjectCleanupIntents.objectKey, copiedKeys))
      ).map(({ objectKey }) => objectKey),
    };
  } finally {
    fake.stop();
  }
};

const cases = HANDLERS.flatMap((handler) =>
  (["minted", "chosen"] as const).flatMap((targetId) =>
    COMMIT_FAULTS.map((fault) => ({ handler, targetId, fault })),
  ),
);

test.each(cases)(
  "$handler to a $targetId id settles its files after $fault",
  async ({ handler, targetId, fault }) => {
    const targetEntityId =
      targetId === "chosen" ? createSafeId<"entity">() : undefined;
    const outcome = await copyWithFault({ handler, targetEntityId, fault });
    const { response, created, copiedKeys, deleted, flushed, ownedByIntents } =
      outcome;
    switch (fault) {
      case "write-refused":
        expect(created).toEqual([]);
        expect(response).toMatchObject({ code: 500 });
        expect(deleted).toEqual(copiedKeys);
        break;
      case "commit-answer-lost":
        expect(created).toHaveLength(1);
        expect(response).toMatchObject({ entityId: created.at(0) });
        expect(flushed).toEqual(created);
        expect(deleted).toEqual([]);
        expect(ownedByIntents).toEqual([]);
        break;
      case "commit-answer-and-read-lost":
        expect(created).toHaveLength(1);
        expect(response).toMatchObject({
          code: 500,
          response: { code: "copy_outcome_unknown" },
        });
        expect(deleted).toEqual([]);
        expect(ownedByIntents).toEqual([]);
        break;
      case "commit-lost":
        expect(created).toEqual([]);
        expect(response).toMatchObject({
          code: 500,
          response: { code: "copy_outcome_unknown" },
        });
        expect(deleted).toEqual([]);
        // The sweeper owns what no stored row refers to.
        expect(ownedByIntents).toEqual(copiedKeys);
        break;
      default:
        fault satisfies never;
    }
    if (targetEntityId !== undefined && created.length > 0) {
      expect(created).toEqual([targetEntityId]);
    }
  },
);
