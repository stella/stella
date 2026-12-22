import { Result } from "better-result";
import { SQL } from "bun";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { eq } from "drizzle-orm";

import { WORKSPACE_ACCESS_MODE } from "@/api/db/rls";
import { safeDbFromScoped } from "@/api/db/safe-db";
import type { ScopedDb } from "@/api/db/safe-db-types";
import { fields, workspaces } from "@/api/db/schema";
import { createScopedDb } from "@/api/db/scoped";
import { envBase } from "@/api/env-base";
import type { ApiRoutePath } from "@/api/http/api-route-types";
import type { AuditRecorder } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import { createFileKey } from "@/api/lib/files/utils";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { copyObject } from "@/api/lib/s3-presign";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import { createTestOrgAISettingsGetter } from "@/api/tests/helpers/handler-context";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { driverScopedDb } from "@/api/tests/helpers/test-transaction";
import {
  createTestIds,
  setupRlsTestData,
} from "@/api/tests/security/rls-helpers";
import { getTestDb, releaseTestDb } from "@/api/tests/security/test-utils";
import type { TestDatabase } from "@/api/tests/security/test-utils";

import { createDuplicateWorkspace } from "./duplicate";

const ids = createTestIds();
let testDb: TestDatabase;
beforeAll(async () => {
  testDb = await getTestDb();
  await setupRlsTestData(testDb, ids);
});
afterAll(async () => {
  await releaseTestDb();
});

const connectionClosed = () =>
  new SQL.PostgresError("Connection closed", {
    code: "ERR_POSTGRES_CONNECTION_CLOSED",
    detail: "",
    hint: "",
    severity: "ERROR",
  });

type Fault =
  | "write-refused"
  | "commit-answer-lost"
  | "commit-answer-and-read-lost"
  | "commit-lost";

/** Duplicate the seeded matter with its document, with one fault on the way. */
const duplicateWith = async (fault: Fault) => {
  const fake = startFakeS3();
  try {
    const organizationId = ids.orgA;
    const sourceWorkspaceId = ids.wsA1;
    const [source] = await testDb
      .select({ content: fields.content })
      .from(fields)
      .where(eq(fields.id, ids.fileFieldA1));
    if (source?.content.type !== "file") {
      return expect.unreachable("The seeded document has a file");
    }
    const sourceKey = createFileKey({
      organizationId,
      workspaceId: sourceWorkspaceId,
      fileId: source.content.id,
      mimeType: source.content.mimeType,
    });
    fake.put(
      envBase.S3_BUCKET,
      sourceKey,
      new TextEncoder().encode("agreement bytes"),
      source.content.mimeType,
    );

    const scopedDb = driverScopedDb(
      createScopedDb(
        testDb,
        {
          type: WORKSPACE_ACCESS_MODE.membership,
          serverValidatedWorkspaceIds: [],
        },
        organizationId,
        ids.userA1,
      ),
    );
    // The copy reads its source, writes the matter, then may read it back.
    let transactions = 0;
    const faulty: ScopedDb = async (run) => {
      transactions += 1;
      if (transactions === 2 && fault === "commit-lost") {
        return await scopedDb(async (tx) => {
          await run(tx);
          throw connectionClosed();
        });
      }
      if (transactions === 3 && fault === "commit-answer-and-read-lost") {
        throw connectionClosed();
      }
      const value = await scopedDb(run);
      if (transactions === 2 && fault !== "write-refused") {
        throw connectionClosed();
      }
      return value;
    };
    const deleted: string[] = [];
    const duplicate = createDuplicateWorkspace({
      copyWorkspaceFiles: async ({
        copiedS3Keys,
        copies,
        targetWorkspaceId,
      }) => {
        const copied = await Promise.all(
          copies.map(async ({ sourceFileId, targetFileId, mimeType }) => {
            const targetKey = createFileKey({
              organizationId,
              workspaceId: targetWorkspaceId,
              fileId: targetFileId,
              mimeType,
            });
            copiedS3Keys.push(targetKey);
            return await copyObject(
              createFileKey({
                organizationId,
                workspaceId: sourceWorkspaceId,
                fileId: sourceFileId,
                mimeType,
              }),
              targetKey,
            );
          }),
        );
        return Result.all(copied).map(() => []);
      },
      cleanupCopiedS3Keys: async ({ copiedS3Keys }) => {
        await Promise.resolve();
        deleted.push(...copiedS3Keys);
      },
      enqueueDocumentProcessingRun: async () => undefined,
      enqueueEntitySearchRepairs: async () => undefined,
      enqueueWorkspaceSearchRepairs: async () => {
        await Promise.resolve();
        if (fault === "write-refused") {
          throw connectionClosed();
        }
      },
      flushEntitySearchRepairs: async () => ({ failed: 0, repaired: 0 }),
      flushWorkspaceSearchRepairs: async () => ({ failed: 0, repaired: 0 }),
      requestNativeExtractionRuns: async ({ requests }) =>
        requests.map(() => createSafeId<"documentProcessingRun">()),
    });
    const matters = async () =>
      (
        await testDb
          .select({ id: workspaces.id })
          .from(workspaces)
          .where(eq(workspaces.organizationId, organizationId))
      ).map(({ id }) => String(id));
    const before = new Set(await matters());
    const recordAuditEvent: AuditRecorder = async () => undefined;
    const response = await duplicate.handler(
      asTestRaw<Parameters<typeof duplicate.handler>[0]>({
        body: { includeContent: true },
        safeDb: safeDbFromScoped(faulty),
        scopedDb: faulty,
        memberRole: sessionMemberRole("owner"),
        getOrgAISettings: createTestOrgAISettingsGetter(),
        request: new Request(
          `https://example.test/v1/workspaces/${sourceWorkspaceId}/duplicate`,
        ),
        route: "/v1/workspaces/:workspaceId/duplicate" satisfies ApiRoutePath,
        session: { activeOrganizationId: organizationId },
        user: { id: ids.userA1 },
        workspaceId: sourceWorkspaceId,
        recordAuditEvent,
        createAuditRecorder: () => recordAuditEvent,
      }),
    );
    const copiedKeys = fake.requests
      .filter(({ method }) => method === "COPY")
      .map(({ key }) => key.replace(`${envBase.S3_BUCKET}/`, ""));
    expect(copiedKeys).toHaveLength(1);
    return {
      response,
      created: (await matters()).filter((id) => !before.has(id)),
      copiedKeys,
      deleted,
    };
  } finally {
    fake.stop();
  }
};

test("a commit whose answer is lost returns the new matter and keeps its files", async () => {
  const { response, created, deleted } =
    await duplicateWith("commit-answer-lost");
  expect(created).toHaveLength(1);
  expect(response).toEqual({ workspaceId: created.at(0) });
  expect(deleted).toEqual([]);
});

test("a write that fails inside its transaction gives the copied files back", async () => {
  const { response, created, copiedKeys, deleted } =
    await duplicateWith("write-refused");
  expect(created).toEqual([]);
  expect(response).toMatchObject({ code: 500 });
  expect(deleted).toEqual(copiedKeys);
});

test("an unproven commit reports the failure and leaves the files to their cleanup intents", async () => {
  const unread = await duplicateWith("commit-answer-and-read-lost");
  expect(unread.created).toHaveLength(1);
  expect(unread.response).toMatchObject({ code: 500 });
  expect(unread.deleted).toEqual([]);

  const absent = await duplicateWith("commit-lost");
  expect(absent.created).toEqual([]);
  expect(absent.response).toMatchObject({ code: 500 });
  expect(absent.deleted).toEqual([]);
});
