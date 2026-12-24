import { and, count, eq, isNotNull, sql } from "drizzle-orm";
import { deepStrictEqual, ok } from "node:assert";

import { createTestState } from "@stll/test-state";

import { user } from "@/api/db/auth-schema";
import {
  auditLogs,
  entities,
  fields,
  legalListItems,
  legalLists,
  properties,
  workspaceMembers,
  workspaces,
} from "@/api/db/schema";
import { env } from "@/api/env";
import { envBase } from "@/api/env-base";
import createSampleCase from "@/api/handlers/lists/sample-case/create";
import { unwrapStatus } from "@/api/http/status";
import { AUDIT_RESOURCE_TYPE, createAuditRecorder } from "@/api/lib/audit-log";
import { resolveFeatureAccessSnapshot } from "@/api/lib/auth/feature-access/context";
import { createSafeId } from "@/api/lib/branded-types";
import { LIST_VERIFICATION_FEATURE_ID } from "@/api/lib/feature-access/registry";
import { createFileKey } from "@/api/lib/file-key";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import {
  memberSafeDb,
  memberScopedDb,
} from "@/api/tests/helpers/application-role-db";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import { organizationFeatureGrants } from "@/api/tests/helpers/feature-grants";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import type { getRlsFixture } from "@/api/tests/security/rls-fixture";

type Fixture = Awaited<ReturnType<typeof getRlsFixture>>;
type Input = Parameters<typeof createSampleCase.handler>[0];

const testState = createTestState({ file: import.meta.path, config: env });

/** A matter whose loaded sample lost its document. */
const seedStaleSample = async (
  {
    testDb,
    ids: { orgA: organizationId, userA1: userId },
    workspaceId,
  }: Pick<Fixture, "testDb" | "ids"> & {
    workspaceId: ReturnType<typeof createSafeId<"workspace">>;
  },
  store: ReturnType<typeof startFakeS3>,
) => {
  await testDb.insert(workspaces).values({
    id: workspaceId,
    organizationId,
    name: "Whitfield v Harrow",
    reference: workspaceId,
  });
  await testDb.insert(workspaceMembers).values({ workspaceId, userId });
  await testDb.insert(properties).values({
    id: createSafeId<"property">(),
    workspaceId,
    name: "Documents",
    status: "fresh",
    content: { type: "file", version: 1 },
    tool: { type: "manual-input", version: 1 },
  });
  const scope = { organizationId, workspaceIds: [workspaceId], userId };
  const scopedDb = memberScopedDb(testDb, scope);
  const featureAccessSnapshot = await scopedDb(
    async (tx) =>
      await resolveFeatureAccessSnapshot({ tx, organizationId, userId }),
  );
  const input = (role: "intern" | "owner") => {
    const request = new Request(
      `https://example.test/v1/lists/${workspaceId}/sample-case`,
      { method: "POST" },
    );
    return createTestHandlerContext<Input>({
      workspaceId,
      params: { workspaceId },
      body: { filePropertyName: "Documents" },
      memberRole: sessionMemberRole(role),
      session: { activeOrganizationId: organizationId },
      user: { id: userId },
      request,
      route: "/v1/lists/:workspaceId/sample-case",
      featureAccessSnapshot,
      safeDb: memberSafeDb(testDb, scope),
      scopedDb,
      audit: createAuditRecorder({
        organizationId,
        workspaceId,
        userId,
        request,
        server: null,
      }),
    });
  };

  const documents = async () =>
    await testDb
      .select({ id: entities.id, fieldId: fields.id, file: fields.content })
      .from(entities)
      .innerJoin(fields, eq(fields.entityVersionId, entities.currentVersionId))
      .where(
        and(
          eq(entities.workspaceId, workspaceId),
          eq(entities.kind, "document"),
        ),
      );
  const read = async () => ({
    lists: new Set(
      await testDb
        .select({
          id: legalLists.id,
          sample: sql<boolean>`${isNotNull(legalLists.sampleCase)}`,
          facts: count(legalListItems.entityId),
        })
        .from(legalLists)
        .leftJoin(legalListItems, eq(legalListItems.listId, legalLists.id))
        .where(eq(legalLists.workspaceId, workspaceId))
        .groupBy(legalLists.id),
    ),
    // Each document with whether its bytes are in the store.
    documents: (await documents()).map(({ file }) => {
      ok(file.type === "file");
      const key = createFileKey({
        organizationId,
        workspaceId,
        fileId: file.id,
        mimeType: file.mimeType,
      });
      return {
        name: file.fileName,
        stored: store.objects.has(`${envBase.S3_BUCKET}/${key}`),
      };
    }),
    events: new Set(
      await testDb
        .select({
          userId: auditLogs.userId,
          resourceId: auditLogs.resourceId,
          operation: sql<string>`${auditLogs.metadata} ->> 'operation'`,
        })
        .from(auditLogs)
        .where(
          and(
            eq(auditLogs.workspaceId, workspaceId),
            eq(auditLogs.resourceType, AUDIT_RESOURCE_TYPE.LEGAL_LIST),
          ),
        ),
    ),
  });

  const load = async () =>
    unwrapStatus(await createSampleCase.handler(input("owner")));
  const first = await load();
  deepStrictEqual(first.code, undefined, JSON.stringify(first.value));
  const [document] = await documents();
  const [list] = await testDb
    .select({ id: legalLists.id })
    .from(legalLists)
    .where(eq(legalLists.workspaceId, workspaceId));
  ok(document && list, "the first load must store a sample");
  await testDb.delete(entities).where(eq(entities.id, document.id));

  return {
    input,
    read,
    userId,
    staleListId: list.id,
    // The document is found by its own row, not through the list's receipt.
    readStoredIds: async () => {
      const [stored, ...others] = await documents();
      ok(stored && others.length === 0, "expected one sample document");
      return { documentEntityId: stored.id, fileFieldId: stored.fieldId };
    },
    load,
  };
};

export const withStaleSample = async (
  { testDb, ids }: Fixture,
  run: (fixture: Awaited<ReturnType<typeof seedStaleSample>>) => Promise<void>,
) => {
  testState.setConfig("FEATURE_LEGAL_LISTS", true);
  testState.setConfig("FEATURE_FILE_USAGE_LIMITS", false);
  testState.setConfig(
    "API_FEATURE_ACCESS_GRANTS",
    organizationFeatureGrants(ids.orgA, [LIST_VERIFICATION_FEATURE_ID]),
  );
  const workspaceId = createSafeId<"workspace">();
  const store = startFakeS3();
  // An invited feature admits only a verified address.
  const verifyEmail = async (emailVerified: boolean) =>
    await testDb
      .update(user)
      .set({ emailVerified })
      .where(eq(user.id, ids.userA1));
  try {
    await verifyEmail(true);
    await run(await seedStaleSample({ testDb, ids, workspaceId }, store));
  } finally {
    store.stop();
    await testDb.delete(workspaces).where(eq(workspaces.id, workspaceId));
    await verifyEmail(false);
  }
};
