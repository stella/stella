import { panic } from "better-result";
import { afterAll, beforeAll } from "bun:test";
import { and, eq, inArray } from "drizzle-orm";

import { LIBRARY_COLLECTION_NOT_FOUND_CODE } from "@stll/api-contract/library";

import { auditLogs, libraryCollections } from "@/api/db/schema";
import { createSafeDb } from "@/api/db/scoped";
import createCollection from "@/api/handlers/library/collections/create";
import {
  AUDIT_ACTION,
  AUDIT_RESOURCE_TYPE,
  createAuditRecorder,
} from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import {
  createTestHandlerContext,
  NO_DB,
} from "@/api/tests/helpers/handler-context";
import { testWriteWorkflow } from "@/api/tests/helpers/write-workflow";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";

let fixture: Awaited<ReturnType<typeof getRlsFixture>>;

beforeAll(async () => {
  fixture = await getRlsFixture();
});
afterAll(releaseRlsFixture);

testWriteWorkflow(
  createCollection,
  "a subcollection is stored under its parent, and an unknown parent stores nothing",
  async (verify) => {
    const { testDb, ids } = fixture;
    const { orgA: organizationId, userA1: userId } = ids;
    const parent = {
      id: createSafeId<"libraryCollection">(),
      name: "Commentary",
      parentId: null,
    };
    const inOrganization = eq(
      libraryCollections.organizationId,
      organizationId,
    );
    const stored = async () =>
      await testDb
        .select({
          id: libraryCollections.id,
          name: libraryCollections.name,
          parentId: libraryCollections.parentId,
        })
        .from(libraryCollections)
        .where(inOrganization);
    try {
      await testDb
        .insert(libraryCollections)
        .values({ ...parent, organizationId, createdBy: userId });
      const request = (parentId: typeof parent.id) => {
        const httpRequest = new Request(
          "https://example.test/v1/library/collections",
          { method: "POST" },
        );
        return createTestHandlerContext<
          Parameters<typeof createCollection.handler>[0]
        >({
          memberRole: sessionMemberRole("owner"),
          session: { activeOrganizationId: organizationId },
          user: { id: userId },
          safeDb: createSafeDb(testDb, [], organizationId, userId),
          scopedDb: NO_DB,
          audit: createAuditRecorder({
            organizationId,
            workspaceId: null,
            userId,
            request: httpRequest,
            server: null,
          }),
          request: httpRequest,
          route: "/v1/library/collections",
          body: { name: "Contracts", parentId },
        });
      };
      const child = { name: "Contracts", parentId: parent.id };
      await verify({
        read: async () => {
          const collections = await stored();
          const events = await testDb
            .select({
              action: auditLogs.action,
              resourceId: auditLogs.resourceId,
            })
            .from(auditLogs)
            .where(
              and(
                eq(auditLogs.organizationId, organizationId),
                eq(auditLogs.resourceType, AUDIT_RESOURCE_TYPE.LIBRARY_WORK),
                inArray(
                  auditLogs.resourceId,
                  collections.map(({ id }) => id),
                ),
              ),
            );
          return { collections: new Set(collections), events };
        },
        before: { collections: new Set([parent]), events: [] },
        refused: request(createSafeId<"libraryCollection">()),
        refusal: {
          code: 404,
          response: {
            code: LIBRARY_COLLECTION_NOT_FOUND_CODE,
            message: "Parent library collection not found",
          },
        },
        retry: request(parent.id),
        seededIds: [parent.id],
        created: (id) => ({
          collections: new Set([parent, { id, ...child }]),
          events: [{ action: AUDIT_ACTION.CREATE, resourceId: id }],
        }),
        createdResponse: {
          idKey: "id",
          expected: (id) => ({
            id,
            organizationId,
            ...child,
            color: null,
            createdBy: userId,
          }),
          readStoredTimestamps: async () => {
            const [row] = await testDb
              .select({
                createdAt: libraryCollections.createdAt,
                updatedAt: libraryCollections.updatedAt,
              })
              .from(libraryCollections)
              .where(eq(libraryCollections.parentId, parent.id));
            return row ?? panic("The collection was not stored");
          },
        },
      });
    } finally {
      await testDb.delete(libraryCollections).where(inOrganization);
    }
  },
);
