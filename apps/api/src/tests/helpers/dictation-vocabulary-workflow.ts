import { and, eq, inArray } from "drizzle-orm";

import { auditLogs, dictationVocabularyTerms } from "@/api/db/schema";
import { createSafeDb, createScopedDb, markRlsDatabase } from "@/api/db/scoped";
import {
  AUDIT_ACTION,
  AUDIT_RESOURCE_TYPE,
  createAuditRecorder,
} from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { withGatedTestClients } from "@/api/tests/gated-test-database";
import { seedMemberBillingScaling } from "@/api/tests/read-scaling/member-billing-access";

type Organization = Awaited<ReturnType<typeof seedMemberBillingScaling>>;
const seedVocabulary = async (current: Organization, other: Organization) => {
  const { db, organizationId, actorUserId, targetUserId } = current;
  const selected = {
    organizationId,
    term: "Novák",
    termKey: "novák",
    createdBy: actorUserId,
  };
  const sibling = { ...selected, term: "Řízení", termKey: "řízení" };
  const foreign = {
    ...selected,
    organizationId: other.organizationId,
    createdBy: other.actorUserId,
  };
  const selectedId = createSafeId<"dictationVocabularyTerm">();
  const foreignId = createSafeId<"dictationVocabularyTerm">();
  await db.insert(dictationVocabularyTerms).values([
    { ...selected, id: selectedId },
    { ...sibling, id: createSafeId<"dictationVocabularyTerm">() },
    { ...foreign, id: foreignId },
  ]);
  const organizationIds = [organizationId, other.organizationId];
  const before = { terms: new Set([selected, sibling, foreign]), events: [] };
  const read = async () => ({
    terms: new Set(
      await db
        .select({
          organizationId: dictationVocabularyTerms.organizationId,
          term: dictationVocabularyTerms.term,
          termKey: dictationVocabularyTerms.termKey,
          createdBy: dictationVocabularyTerms.createdBy,
        })
        .from(dictationVocabularyTerms)
        .where(
          inArray(dictationVocabularyTerms.organizationId, organizationIds),
        ),
    ),
    events: await db
      .select({
        organizationId: auditLogs.organizationId,
        userId: auditLogs.userId,
        action: auditLogs.action,
        resourceId: auditLogs.resourceId,
        metadata: auditLogs.metadata,
        changes: auditLogs.changes,
      })
      .from(auditLogs)
      .where(
        and(
          inArray(auditLogs.organizationId, organizationIds),
          eq(auditLogs.resourceType, AUDIT_RESOURCE_TYPE.ORGANIZATION_SETTINGS),
        ),
      ),
  });
  const database = markRlsDatabase(db);
  const context = (method: "POST" | "DELETE", role: "member" | "owner") => {
    const userId = role === "member" ? targetUserId : actorUserId;
    const request = new Request(
      "https://example.test/v1/organization-settings/dictation-vocabulary",
      { method },
    );
    return {
      request,
      memberRole: sessionMemberRole(role),
      session: { activeOrganizationId: organizationId },
      user: { id: userId },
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
  const audit = {
    organizationId,
    userId: actorUserId,
    action: AUDIT_ACTION.UPDATE,
    resourceId: organizationId,
    changes: null,
    metadata: {
      field: "dictationVocabulary",
      forwardedFor: null,
      ipAddress: null,
      userAgent: null,
    },
  };
  return {
    read,
    before,
    context,
    selectedId,
    foreignId,
    sibling,
    foreign,
    audit,
  };
};

export const withDictationVocabularyWorkflow = async (
  databaseUrl: string,
  run: (fixture: Awaited<ReturnType<typeof seedVocabulary>>) => Promise<void>,
) =>
  await withGatedTestClients(databaseUrl, async ({ openClient }) => {
    const { db } = openClient();
    const current = await seedMemberBillingScaling(db, 2);
    try {
      const other = await seedMemberBillingScaling(db, 1);
      try {
        await run(await seedVocabulary(current, other));
      } finally {
        await other.cleanup();
      }
    } finally {
      await current.cleanup();
    }
  });
