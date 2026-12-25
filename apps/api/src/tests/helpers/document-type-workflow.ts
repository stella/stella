import { eq } from "drizzle-orm";
import * as v from "valibot";

import { member, organization, user } from "@/api/db/auth-schema";
import { auditLogs, documentTypes } from "@/api/db/schema";
import {
  createSafeDb,
  createScopedDb,
  markRlsDatabase,
  type TransactionOf,
} from "@/api/db/scoped";
import listTypes from "@/api/handlers/document-types/list";
import { AUDIT_RESOURCE_TYPE, createAuditRecorder } from "@/api/lib/audit-log";
import { createSafeId, type SafeId } from "@/api/lib/branded-types";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { recordNewOrganizationAccessState } from "@/api/lib/usage/organization-access-state";
import {
  type GatedTestDb,
  withGatedTestClients,
} from "@/api/tests/gated-test-database";
import {
  mintAuthProviderId,
  mintAuthProviderIdValue,
} from "@/api/tests/helpers/auth-provider-id";
import { deleteOrganizationsForTest } from "@/api/tests/helpers/organization-deletion";
import type { rlsActors } from "@/api/tests/helpers/rls-actors";
import { shownBy } from "@/api/tests/helpers/rls-actors";

type Actors = Awaited<ReturnType<typeof rlsActors>>;

/** The document types both organizations classify by, as each one lists them. */
export const typeLists = ({ people, request, eventsAbout, testDb }: Actors) => {
  const add = async (
    by: "owner" | "stranger",
    label: string,
    sortOrder: number,
  ) => {
    const type = {
      id: createSafeId<"documentType">(),
      key: label.toLowerCase(),
      label,
      sortOrder,
    };
    await testDb
      .insert(documentTypes)
      .values({ ...type, organizationId: people[by].organizationId });
    return type;
  };
  const list = async (by: "lawyer" | "stranger") => {
    const { items } = await shownBy(
      listTypes,
      v.object({
        items: v.array(
          v.object({
            id: v.string(),
            key: v.string(),
            label: v.string(),
            sortOrder: v.number(),
          }),
        ),
      }),
      request(listTypes, { by, method: "GET", route: "/v1/document-types" }),
    );
    return items;
  };
  const read = async () => ({
    own: await list("lawyer"),
    elsewhere: await list("stranger"),
    events: await eventsAbout(AUDIT_RESOURCE_TYPE.DOCUMENT_TYPE),
  });
  return { add, read };
};

const seedStoredTypes = async (
  db: GatedTestDb,
  organizationId: ReturnType<typeof mintAuthProviderId<"organization">>,
  userId: ReturnType<typeof mintAuthProviderId<"user">>,
) => {
  const now = new Date("2026-01-01T00:00:00Z");
  const distribution = {
    id: createSafeId<"documentType">(),
    key: "distribution",
    label: "Distribution agreement",
  };
  const supplier = {
    id: createSafeId<"documentType">(),
    key: "supplier",
    label: "Supplier agreement",
  };
  await db.insert(user).values({
    id: userId,
    name: "Reviewer",
    email: `${userId}@review.test`,
  });
  await db.insert(organization).values({
    id: organizationId,
    slug: organizationId,
    name: "Review",
    createdAt: now,
  });
  await recordNewOrganizationAccessState(db, { organizationId, now });
  await db.insert(member).values({
    id: mintAuthProviderIdValue(),
    userId,
    organizationId,
    role: "owner",
    createdAt: now,
  });
  await db
    .insert(documentTypes)
    .values(
      [distribution, supplier].map((type) => ({ ...type, organizationId })),
    );

  const database = markRlsDatabase(db);
  const scopedDb = createScopedDb(database, [], organizationId, userId);
  const context = (
    method: "DELETE" | "PATCH",
    documentTypeId: SafeId<"documentType">,
  ) => {
    const request = new Request(
      `https://example.test/v1/document-types/${documentTypeId}`,
      { method },
    );
    return {
      request,
      route: "/v1/document-types/:documentTypeId",
      user: { id: userId },
      session: { activeOrganizationId: organizationId },
      memberRole: sessionMemberRole("owner"),
      params: { documentTypeId },
      safeDb: createSafeDb(database, [], organizationId, userId),
      scopedDb,
      audit: createAuditRecorder({
        userId,
        organizationId,
        workspaceId: null,
        request,
        server: null,
      }),
    };
  };
  const readTypes = async (tx: TransactionOf<GatedTestDb>) =>
    new Set(
      await tx
        .select({
          id: documentTypes.id,
          key: documentTypes.key,
          label: documentTypes.label,
        })
        .from(documentTypes)
        .where(eq(documentTypes.organizationId, organizationId)),
    );
  const readEvents = async (tx: TransactionOf<GatedTestDb>) =>
    await tx
      .select({
        action: auditLogs.action,
        resourceType: auditLogs.resourceType,
        resourceId: auditLogs.resourceId,
        userId: auditLogs.userId,
        changes: auditLogs.changes,
      })
      .from(auditLogs)
      .where(eq(auditLogs.organizationId, organizationId));
  return {
    db,
    organizationId,
    userId,
    distribution,
    supplier,
    scopedDb,
    context,
    readTypes,
    readEvents,
  };
};

/** One organization with two document types in a Postgres database. */
export const withStoredDocumentTypes = async (
  databaseUrl: string,
  run: (fixture: Awaited<ReturnType<typeof seedStoredTypes>>) => Promise<void>,
) =>
  await withGatedTestClients(databaseUrl, async ({ openClient }) => {
    const { db } = openClient();
    const organizationId = mintAuthProviderId<"organization">();
    const userId = mintAuthProviderId<"user">();
    try {
      await run(await seedStoredTypes(db, organizationId, userId));
    } finally {
      await deleteOrganizationsForTest(db, [organizationId]);
      await db.delete(user).where(eq(user.id, userId));
    }
  });
