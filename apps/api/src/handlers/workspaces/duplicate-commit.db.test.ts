import { Result } from "better-result";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import * as v from "valibot";

import { MCP_CAPABILITY_EXECUTORS } from "@stll/api-contract/mcp-capability-executors";

import { WORKSPACE_ACCESS_MODE } from "@/api/db/rls";
import { safeDbFromScoped } from "@/api/db/safe-db";
import { fields, workspaces } from "@/api/db/schema";
import { createScopedDb } from "@/api/db/scoped";
import { envBase } from "@/api/env-base";
import type { ApiRoutePath } from "@/api/http/api-route-types";
import type { AuditRecorder } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import { createFileKey } from "@/api/lib/files/utils";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { copyObject } from "@/api/lib/s3-presign";
import { handleMcpToolCall } from "@/api/mcp/tools";
import type { AuthorizedMcpRequestContext } from "@/api/mcp/write-tool-authority";
import { withCommitFault } from "@/api/tests/helpers/commit-faults";
import type { CommitFault } from "@/api/tests/helpers/commit-faults";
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

const OUTCOME_UNKNOWN = {
  code: 500,
  response: { code: "copy_outcome_unknown" },
};

const readToolErrorText = (response: unknown): unknown => {
  const { content } = v.parse(
    v.object({
      isError: v.literal(true),
      content: v.tuple([
        v.object({ type: v.literal("text"), text: v.string() }),
      ]),
    }),
    response,
  );
  return JSON.parse(content[0].text);
};

/** Duplicate the seeded matter with its document, with one fault on the way. */
const duplicateWith = async (
  fault: CommitFault,
  caller: "handler" | "mcp" = "handler",
) => {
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

    const faulty = withCommitFault(
      driverScopedDb(
        createScopedDb(
          testDb,
          {
            type: WORKSPACE_ACCESS_MODE.membership,
            serverValidatedWorkspaceIds: [],
          },
          organizationId,
          ids.userA1,
        ),
      ),
      fault,
    );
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
      enqueueWorkspaceSearchRepairs: faulty.insideWrite,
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
    const safeDb = safeDbFromScoped(faulty.scopedDb);
    const callHandler = async (): Promise<unknown> =>
      await duplicate.handler(
        asTestRaw<Parameters<typeof duplicate.handler>[0]>({
          body: { includeContent: true },
          safeDb,
          scopedDb: faulty.scopedDb,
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
    const callOverMcp = async (): Promise<unknown> =>
      await handleMcpToolCall({
        mode: "advanced",
        toolName: MCP_CAPABILITY_EXECUTORS.write,
        args: {
          capability: "matters.duplicate",
          input: {
            params: { matterId: sourceWorkspaceId },
            body: { includeContent: true },
          },
        },
        context: asTestRaw<AuthorizedMcpRequestContext>({
          accessibleWorkspaceIds: [sourceWorkspaceId],
          accessibleWorkspaceIdSet: new Set([sourceWorkspaceId]),
          accessibleWorkspaceStatusById: new Map([
            [sourceWorkspaceId, "active"],
          ]),
          accessibleWorkspaces: [{ id: sourceWorkspaceId, status: "active" }],
          createAuditRecorder: () => recordAuditEvent,
          createOperationDatabaseScope: () => ({
            pinServerValidatedWorkspaceId: () => true,
            safeDb,
            scopedDb: faulty.scopedDb,
          }),
          grantedScopes: ["stella:read", "stella:matters_write"],
          memberRole: "owner",
          organizationId,
          recordAuditEvent,
          request: new Request("https://example.test/mcp"),
          safeDb,
          scopedDb: faulty.scopedDb,
          testDependencies: {
            consumeInvokeCapabilityRateLimit: async () => ({
              ok: true,
              retryAfterSeconds: 60,
            }),
            isCapabilityFeatureEnabled: () => true,
            loadCapabilityEndpoint: async () => duplicate,
            loadOrgSettingsForAuth: async () => ({
              orgAIConfig: null,
              orgAIConfigStatus: "ok",
              managedAIResidency: "eu",
              promptCachingEnabled: false,
            }),
          },
          userEmail: "test@example.test",
          userId: ids.userA1,
        }),
      });
    const response =
      caller === "mcp" ? await callOverMcp() : await callHandler();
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

test("an unproven commit says the copy may be saved and leaves the files to their cleanup intents", async () => {
  const unread = await duplicateWith("commit-answer-and-read-lost");
  expect(unread.created).toHaveLength(1);
  expect(unread.response).toMatchObject(OUTCOME_UNKNOWN);
  expect(unread.deleted).toEqual([]);

  const absent = await duplicateWith("commit-lost");
  expect(absent.created).toEqual([]);
  expect(absent.response).toMatchObject(OUTCOME_UNKNOWN);
  expect(absent.deleted).toEqual([]);
});

test("a copy that may be saved tells an agent to look before it copies again", async () => {
  const { response, created, deleted } = await duplicateWith(
    "commit-answer-and-read-lost",
    "mcp",
  );
  expect(created).toHaveLength(1);
  expect(deleted).toEqual([]);
  expect(readToolErrorText(response)).toEqual({
    error: {
      code: "copy_outcome_unknown",
      message: "The copy may already be saved.",
      hint: "Look for the copy before you copy again.",
    },
  });
});
