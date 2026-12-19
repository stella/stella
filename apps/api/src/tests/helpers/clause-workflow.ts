import { panic } from "better-result";
import { and, eq, inArray } from "drizzle-orm";
import { deepStrictEqual } from "node:assert";

import { member } from "@/api/db/auth-schema";
import {
  auditLogs,
  clauseCategories,
  clauses,
  clauseVariants,
  clauseVersions,
  templateClauses,
  templates,
} from "@/api/db/schema";
import { createSafeDb, createScopedDb, markRlsDatabase } from "@/api/db/scoped";
import { AUDIT_RESOURCE_TYPE, createAuditRecorder } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { brandPersistedUserId } from "@/api/lib/safe-id-boundaries";
import { withGatedTestClients } from "@/api/tests/gated-test-database";
import { seedMemberBillingScaling } from "@/api/tests/read-scaling/member-billing-access";

const seedClauseLibrary = async ({
  db,
  organizationId,
  actorUserId,
  targetMemberId,
}: Awaited<ReturnType<typeof seedMemberBillingScaling>>) => {
  const [intern] = await db
    .update(member)
    .set({ role: "intern" })
    .where(
      and(
        eq(member.organizationId, organizationId),
        eq(member.id, targetMemberId),
      ),
    )
    .returning({ userId: member.userId });
  if (!intern) {
    return panic("Missing clause library intern");
  }
  const internId = brandPersistedUserId(intern.userId);
  const database = markRlsDatabase(db);
  const scope = createScopedDb(database, [], organizationId, actorUserId);
  const context = (role: "intern" | "owner") => {
    const userId = role === "owner" ? actorUserId : internId;
    const request = new Request("https://example.test/library", {
      method: "DELETE",
    });
    return {
      memberRole: sessionMemberRole(role),
      session: { activeOrganizationId: organizationId },
      user: { id: userId },
      request,
      safeDb: createSafeDb(database, [], organizationId, userId),
      scopedDb: createScopedDb(database, [], organizationId, userId),
      audit: createAuditRecorder({
        organizationId,
        workspaceId: null,
        userId,
        request,
        server: null,
      }),
    };
  };

  const parentId = createSafeId<"clauseCategory">();
  const categoryId = createSafeId<"clauseCategory">();
  const childId = createSafeId<"clauseCategory">();
  const clauseId = createSafeId<"clause">();
  const target = {
    id: clauseId,
    categoryId,
    title: "Term",
    body: [{ text: "One year." }],
  };
  const sibling = {
    id: createSafeId<"clause">(),
    categoryId: childId,
    title: "Notice",
    body: [{ text: "Thirty days." }],
  };
  const variant = {
    id: createSafeId<"clauseVariant">(),
    clauseId,
    label: "Short",
    body: [{ text: "Six months." }],
  };
  const version = {
    id: createSafeId<"clauseVersion">(),
    clauseId,
    version: 1,
    body: target.body,
  };
  const templateId = createSafeId<"template">();
  const link = {
    id: createSafeId<"templateClause">(),
    templateId,
    slotName: "term",
    clauseId,
    clauseVariantId: variant.id,
    clauseVariantLabel: variant.label,
    clauseVersionId: version.id,
  };
  await scope(async (tx) => {
    for (const category of [
      { id: parentId, name: "Agreements", parentId: null },
      { id: categoryId, name: "Duration", parentId },
      { id: childId, name: "Renewal", parentId: categoryId },
    ]) {
      await tx.insert(clauseCategories).values({ ...category, organizationId });
    }
    const author = { organizationId, createdBy: actorUserId };
    await tx.insert(clauses).values([
      { ...target, ...author },
      { ...sibling, ...author },
    ]);
    await tx.insert(clauseVariants).values({ ...variant, organizationId });
    await tx.insert(clauseVersions).values({ ...version, organizationId });
    await tx.insert(templates).values({
      ...author,
      id: templateId,
      name: "Agreement",
      fileName: "agreement.docx",
      s3Key: `${organizationId}/templates/${templateId}.docx`,
      sizeBytes: 1,
    });
    await tx.insert(templateClauses).values({ ...link, organizationId });
  });

  const read = async () =>
    await scope(async (tx) => {
      const categories = await tx
        .select({
          id: clauseCategories.id,
          parentId: clauseCategories.parentId,
        })
        .from(clauseCategories)
        .where(eq(clauseCategories.organizationId, organizationId));
      const rows = await tx
        .select({
          id: clauses.id,
          categoryId: clauses.categoryId,
          title: clauses.title,
          body: clauses.body,
        })
        .from(clauses)
        .where(eq(clauses.organizationId, organizationId));
      return {
        parents: Object.fromEntries(
          categories.map((row) => [row.id, row.parentId]),
        ),
        clauses: Object.fromEntries(rows.map((row) => [row.id, row])),
        variants: await tx
          .select({
            id: clauseVariants.id,
            clauseId: clauseVariants.clauseId,
            label: clauseVariants.label,
            body: clauseVariants.body,
          })
          .from(clauseVariants)
          .where(eq(clauseVariants.organizationId, organizationId)),
        versions: await tx
          .select({
            id: clauseVersions.id,
            clauseId: clauseVersions.clauseId,
            version: clauseVersions.version,
            body: clauseVersions.body,
          })
          .from(clauseVersions)
          .where(eq(clauseVersions.organizationId, organizationId)),
        links: await tx
          .select({
            id: templateClauses.id,
            templateId: templateClauses.templateId,
            slotName: templateClauses.slotName,
            clauseId: templateClauses.clauseId,
            clauseVariantId: templateClauses.clauseVariantId,
            clauseVariantLabel: templateClauses.clauseVariantLabel,
            clauseVersionId: templateClauses.clauseVersionId,
          })
          .from(templateClauses)
          .where(eq(templateClauses.organizationId, organizationId)),
        events: await tx
          .select({
            userId: auditLogs.userId,
            action: auditLogs.action,
            resourceType: auditLogs.resourceType,
            resourceId: auditLogs.resourceId,
          })
          .from(auditLogs)
          .where(
            and(
              eq(auditLogs.organizationId, organizationId),
              inArray(auditLogs.resourceType, [
                AUDIT_RESOURCE_TYPE.CLAUSE,
                AUDIT_RESOURCE_TYPE.CLAUSE_CATEGORY,
                AUDIT_RESOURCE_TYPE.CLAUSE_VARIANT,
              ]),
            ),
          ),
      };
    });
  const before = {
    parents: {
      [parentId]: null,
      [categoryId]: parentId,
      [childId]: categoryId,
    },
    clauses: { [clauseId]: target, [sibling.id]: sibling },
    variants: [variant],
    versions: [version],
    links: [link],
    events: [],
  };
  deepStrictEqual(await read(), before);
  return {
    context,
    db,
    organizationId,
    actorUserId,
    read,
    before,
    parentId,
    childId,
    target,
    sibling,
    link,
  };
};

export const withClauseWorkflow = async (
  databaseUrl: string,
  run: (
    fixture: Awaited<ReturnType<typeof seedClauseLibrary>>,
  ) => Promise<void>,
) =>
  await withGatedTestClients(databaseUrl, async ({ openClient }) => {
    const fixture = await seedMemberBillingScaling(openClient().db, 2);
    try {
      await run(await seedClauseLibrary(fixture));
    } finally {
      await fixture.cleanup();
    }
  });
