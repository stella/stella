import { and, eq } from "drizzle-orm";

import {
  anonymizationAllowlistEntries,
  anonymizationBlacklistEntries,
  auditLogs,
} from "@/api/db/schema";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import {
  type EntityWorkflow,
  withEntityWorkflow,
} from "@/api/tests/helpers/entity-workflow";

const seedAnonymization = async ({
  workspaceId,
  organizationId,
  userId,
  context,
  scopedDb,
  target,
}: EntityWorkflow) => {
  // The same spelling can exist at each scope. Only the selected row changes.
  const allowed = { canonical: "Review", label: "ORG" };
  const documentEntry = {
    ...allowed,
    id: createSafeId<"anonymizationAllowlistEntry">(),
    entityId: target.id,
  };
  const matterEntry = {
    ...allowed,
    id: createSafeId<"anonymizationAllowlistEntry">(),
    entityId: null,
    workspaceId,
  };
  const firmEntry = {
    ...allowed,
    id: createSafeId<"anonymizationAllowlistEntry">(),
    entityId: null,
    workspaceId: null,
  };
  const term = {
    id: createSafeId<"anonymizationBlacklistEntry">(),
    canonical: "Schedule",
    label: "ORG",
    variants: [],
  };
  const otherTerm = {
    id: createSafeId<"anonymizationBlacklistEntry">(),
    canonical: "Appendix",
    label: "ORG",
    variants: [],
    workspaceId,
  };
  const firmTerm = {
    ...term,
    id: createSafeId<"anonymizationBlacklistEntry">(),
    workspaceId: null,
  };
  const entries = [{ ...documentEntry, workspaceId }, matterEntry, firmEntry];
  const terms = [{ ...term, workspaceId }, otherTerm, firmTerm];
  await scopedDb(async (tx) => {
    await tx
      .insert(anonymizationAllowlistEntries)
      .values(entries.map((row) => ({ ...row, organizationId })));
    await tx
      .insert(anonymizationBlacklistEntries)
      .values(terms.map((row) => ({ ...row, organizationId })));
  });
  const read = async () =>
    await scopedDb(async (tx) => ({
      entries: new Set(
        await tx
          .select({
            id: anonymizationAllowlistEntries.id,
            canonical: anonymizationAllowlistEntries.canonical,
            label: anonymizationAllowlistEntries.label,
            entityId: anonymizationAllowlistEntries.entityId,
            workspaceId: anonymizationAllowlistEntries.workspaceId,
          })
          .from(anonymizationAllowlistEntries)
          .where(
            eq(anonymizationAllowlistEntries.organizationId, organizationId),
          ),
      ),
      terms: new Set(
        await tx
          .select({
            id: anonymizationBlacklistEntries.id,
            canonical: anonymizationBlacklistEntries.canonical,
            label: anonymizationBlacklistEntries.label,
            variants: anonymizationBlacklistEntries.variants,
            workspaceId: anonymizationBlacklistEntries.workspaceId,
          })
          .from(anonymizationBlacklistEntries)
          .where(
            eq(anonymizationBlacklistEntries.organizationId, organizationId),
          ),
      ),
      events: await tx
        .select({
          action: auditLogs.action,
          userId: auditLogs.userId,
          resourceId: auditLogs.resourceId,
          changes: auditLogs.changes,
          metadata: auditLogs.metadata,
        })
        .from(auditLogs)
        .where(
          and(
            eq(auditLogs.organizationId, organizationId),
            eq(auditLogs.workspaceId, workspaceId),
            eq(auditLogs.resourceType, AUDIT_RESOURCE_TYPE.WORKSPACE),
          ),
        ),
    }));
  const before = {
    entries: new Set(entries),
    terms: new Set(terms),
    events: [],
  };
  // The whole stored entry: a listed name in any part of it fails the read.
  const countsEvent = (counts: {
    field: "anonymizationAllowlist" | "anonymizationTerms";
    addedCount: number;
    deletedCount: number;
  }) => ({
    userId,
    action: AUDIT_ACTION.UPDATE,
    resourceId: workspaceId,
    changes: null,
    metadata: {
      ...counts,
      forwardedFor: null,
      ipAddress: null,
      userAgent: null,
    },
  });
  return {
    read,
    before,
    context,
    workspaceId,
    documentEntry,
    matterEntry,
    firmEntry,
    term,
    otherTerm,
    firmTerm,
    countsEvent,
    organizationId,
    scopedDb,
    target,
    refusal: {
      code: 404,
      response: { code: "not_found", message: "Anonymization entry not found" },
    },
  };
};

export const withAnonymizationWorkflow = async (
  databaseUrl: string,
  run: (
    fixture: Awaited<ReturnType<typeof seedAnonymization>>,
  ) => Promise<void>,
) =>
  await withEntityWorkflow(
    databaseUrl,
    async (fixture) => await run(await seedAnonymization(fixture)),
  );
