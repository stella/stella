import { panic } from "better-result";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test";
import { and, eq, inArray } from "drizzle-orm";

import type { SafeDb } from "@/api/db/safe-db";
import {
  auditLogs,
  cellMetadata,
  entities,
  entityVersions,
  fields,
  justifications,
  properties,
  workspaces,
} from "@/api/db/schema";
import { createSafeDb } from "@/api/db/scoped";
import cellsTranslate from "@/api/handlers/workspaces/cells/translate";
import { HttpStatusResponse } from "@/api/http/status";
import { AUDIT_RESOURCE_TYPE, createAuditRecorder } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import * as translationAi from "@/api/lib/document-translation/ai";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import {
  createTestHandlerContext,
  NO_DB,
} from "@/api/tests/helpers/handler-context";
import { testModelAdmission } from "@/api/tests/helpers/model-dispatch-admission";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import type { TestDatabase } from "@/api/tests/security/test-utils";

let db: TestDatabase;
let ids: TestIds;
const workspaceId = createSafeId<"workspace">();
const entityId = createSafeId<"entity">();
const entityVersionId = createSafeId<"entityVersion">();
const propertyIds = Array.from({ length: 5 }, () => createSafeId<"property">());
const source = (index: number) => `Answer ${String(index)}`;
const translation = (index: number) => `Translated ${String(index)}`;

beforeAll(async () => {
  const fixture = await getRlsFixture();
  db = fixture.testDb;
  ids = fixture.ids;
  await db.insert(workspaces).values({
    id: workspaceId,
    organizationId: ids.orgA,
    name: "Cell translation test",
    reference: workspaceId,
    status: "active",
  });
  await db
    .insert(entities)
    .values({ id: entityId, workspaceId, kind: "document", name: "Lease" });
  await db
    .insert(entityVersions)
    .values({ id: entityVersionId, workspaceId, entityId });
  await db
    .update(entities)
    .set({ currentVersionId: entityVersionId })
    .where(eq(entities.id, entityId));
  await db.insert(properties).values(
    propertyIds.map((id, index) => ({
      id,
      workspaceId,
      name: `Question ${String(index)}`,
      status: "fresh" as const,
      content: { version: 1 as const, type: "text" as const },
      tool: {
        version: 1 as const,
        type: "ai-model" as const,
        prompt: "What does it say?",
      },
    })),
  );
});

const removeAnswers = async () => {
  await db.delete(auditLogs).where(eq(auditLogs.workspaceId, workspaceId));
  await db
    .delete(justifications)
    .where(eq(justifications.workspaceId, workspaceId));
  await db.delete(fields).where(inArray(fields.propertyId, propertyIds));
  await db
    .delete(cellMetadata)
    .where(inArray(cellMetadata.propertyId, propertyIds));
};

afterEach(async () => {
  mock.restore();
  await removeAnswers();
});

afterAll(async () => {
  await db.delete(properties).where(inArray(properties.id, propertyIds));
  await db
    .update(entities)
    .set({ currentVersionId: null })
    .where(eq(entities.id, entityId));
  await db.delete(entityVersions).where(eq(entityVersions.id, entityVersionId));
  await db.delete(entities).where(eq(entities.id, entityId));
  await db.delete(workspaces).where(eq(workspaces.id, workspaceId));
  await releaseRlsFixture();
});

/** One request, which ends once `reach` answers are written. */
const translateUntil = async (reach: number, cursor: string | undefined) => {
  const caller = new AbortController();
  const request = new Request("https://example.test/cells/translate", {
    method: "POST",
    signal: caller.signal,
  });
  const record = createAuditRecorder({
    organizationId: ids.orgA,
    workspaceId,
    userId: ids.userAdmin,
    request,
    server: null,
  });
  let written = 0;
  const answer = await cellsTranslate.handler(
    createTestHandlerContext<Parameters<typeof cellsTranslate.handler>[0]>({
      audit: async (...event) => {
        await record(...event);
        written += 1;
        if (written === reach) {
          caller.abort();
        }
      },
      body: {
        targetLang: "en",
        propertyIds,
        ...(cursor === undefined ? {} : { cursor }),
      },
      memberRole: sessionMemberRole("owner"),
      modelAdmission: testModelAdmission(ids.orgA),
      request,
      safeDb: asTestRaw<SafeDb>(
        createSafeDb(db, [workspaceId], ids.orgA, ids.userAdmin),
      ),
      scopedDb: NO_DB,
      session: { activeOrganizationId: ids.orgA },
      user: { id: ids.userAdmin },
      workspaceId,
    }),
  );
  return answer instanceof HttpStatusResponse
    ? panic("The request was refused", { status: answer.code })
    : answer;
};

describe("translating answers over several requests", () => {
  test.each([1, 2, 3, 4])(
    "a request that ends after %i answers leaves the others to the next one, and each is translated once",
    async (reach) => {
      spyOn(translationAi, "translateTaggedSegments").mockImplementation(
        async ({ segments }) =>
          await Promise.resolve(
            new Map(
              segments.map(({ id, taggedText }) => [
                id,
                taggedText.replace("Answer", () => "Translated"),
              ]),
            ),
          ),
      );
      await db.insert(fields).values(
        propertyIds.map((propertyId, index) => ({
          workspaceId,
          entityVersionId,
          propertyId,
          content: {
            version: 1 as const,
            type: "text" as const,
            value: source(index),
          },
        })),
      );

      const counts: { translated: number; failed: number }[] = [];
      let cursor: string | undefined;
      do {
        // await-in-loop: each request starts where the one before it stopped.
        const { translated, failed, nextCursor } = await translateUntil(
          reach,
          cursor,
        );
        counts.push({ translated, failed });
        cursor = nextCursor ?? undefined;
      } while (cursor !== undefined && counts.length <= propertyIds.length);

      const last = propertyIds.length % reach;
      expect(counts).toEqual([
        ...Array.from(
          { length: Math.floor(propertyIds.length / reach) },
          () => ({ translated: reach, failed: 0 }),
        ),
        ...(last === 0 ? [] : [{ translated: last, failed: 0 }]),
      ]);
      const stored = await db
        .select({ propertyId: fields.propertyId, content: fields.content })
        .from(fields)
        .where(eq(fields.workspaceId, workspaceId));
      expect(
        new Map(stored.map(({ propertyId, content }) => [propertyId, content])),
      ).toEqual(
        new Map(
          propertyIds.map((propertyId, index) => [
            propertyId,
            { version: 1, type: "text", value: translation(index) },
          ]),
        ),
      );
      const writes = await db
        .select({ resourceId: auditLogs.resourceId })
        .from(auditLogs)
        .where(
          and(
            eq(auditLogs.workspaceId, workspaceId),
            eq(auditLogs.resourceType, AUDIT_RESOURCE_TYPE.FIELD),
          ),
        );
      expect(writes.map(({ resourceId }) => resourceId).toSorted()).toEqual(
        propertyIds.map((id) => `${entityVersionId}:${id}`).toSorted(),
      );
    },
  );
});
