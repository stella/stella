import { and, asc, eq, inArray } from "drizzle-orm";
import { deepStrictEqual } from "node:assert";

import {
  auditLogs,
  clauseCategories,
  clauses,
  clauseVariants,
  clauseVersions,
  templateClauses,
  templates,
} from "@/api/db/schema";
import { AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import {
  type LibraryActors,
  withLibraryActors,
} from "@/api/tests/helpers/library-actors";

const seedClauseLibrary = async ({
  db,
  organizationId,
  actorUserId,
  scope,
  context,
}: LibraryActors) => {
  const parentId = createSafeId<"clauseCategory">();
  const categoryId = createSafeId<"clauseCategory">();
  const childId = createSafeId<"clauseCategory">();
  const clauseId = createSafeId<"clause">();
  const stamps = {
    currentVersion: 1,
    updatedAt: new Date("2026-01-02T09:00:00Z"),
    updatedBy: null,
  };
  const target = {
    ...stamps,
    id: clauseId,
    categoryId,
    title: "Term",
    body: [{ text: "One year." }],
  };
  const sibling = {
    ...stamps,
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
    sortOrder: 0,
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
    await tx
      .insert(clauseVariants)
      .values({ ...variant, organizationId, updatedAt: stamps.updatedAt });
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
          currentVersion: clauses.currentVersion,
          updatedBy: clauses.updatedBy,
          updatedAt: clauses.updatedAt,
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
          .where(eq(clauseVersions.organizationId, organizationId))
          .orderBy(asc(clauseVersions.version)),
        links: await tx
          .select({
            id: templateClauses.id,
            templateId: templateClauses.templateId,
            slotName: templateClauses.slotName,
            sortOrder: templateClauses.sortOrder,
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
  await withLibraryActors(
    databaseUrl,
    async (actors) => await run(await seedClauseLibrary(actors)),
  );
