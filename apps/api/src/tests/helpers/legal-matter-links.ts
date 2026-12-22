import { panic } from "better-result";
import { eq, inArray } from "drizzle-orm";

import {
  auditLogs,
  caseLawDecisions,
  caseLawMatterLinks,
  caseLawSources,
  legislationDocuments,
  legislationMatterLinks,
  ORGANIZATION_ACCESS_STATE,
  organizationAccessStates,
  workspaceMembers,
} from "@/api/db/schema";
import { createSafeDb, createScopedDb, markRlsDatabase } from "@/api/db/scoped";
import type { ApiRoutePath } from "@/api/http/api-route-types";
import { AUDIT_ACTION, createAuditRecorder } from "@/api/lib/audit-log";
import { createSafeId, type SafeId } from "@/api/lib/branded-types";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { withGatedTestClients } from "@/api/tests/gated-test-database";
import { caseLawSourceRow } from "@/api/tests/helpers/case-law-source-row";
import { seedLegislationMatterLinkScaling } from "@/api/tests/read-scaling/legislation-matter-links";

type Seed = Awaited<ReturnType<typeof seedLegislationMatterLinkScaling>>;

const seedLinks = async (
  { db, links, workspaceId, otherWorkspaceId, organizationId, userId }: Seed,
  sourceId: SafeId<"caseLawSource">,
) => {
  const scope = [workspaceId, otherWorkspaceId];
  await db.insert(organizationAccessStates).values({
    organizationId,
    state: ORGANIZATION_ACCESS_STATE.selfManagedKeys,
  });
  await db
    .insert(workspaceMembers)
    .values(scope.map((id) => ({ workspaceId: id, userId })));

  const [provision, ...retained] = links;
  if (!provision) {
    return panic("Expected a seeded provision");
  }
  const siblingProvision = {
    ...provision,
    id: createSafeId<"legislationMatterLink">(),
    workspaceId: otherWorkspaceId,
  };
  await db.insert(legislationMatterLinks).values(siblingProvision);

  await db
    .insert(caseLawSources)
    .values(caseLawSourceRow({ id: sourceId, adapterKey: sourceId }));
  const decision = {
    id: createSafeId<"caseLawDecision">(),
    sourceId,
    caseNumber: "22 Cdo 1234/2026",
    court: "Nejvyšší soud",
    country: "CZE",
    language: "cs",
  };
  const second = {
    ...decision,
    id: createSafeId<"caseLawDecision">(),
    caseNumber: "22 Cdo 1235/2026",
  };
  await db.insert(caseLawDecisions).values([decision, second]);
  const citation = {
    id: createSafeId<"caseLawMatterLink">(),
    workspaceId,
    decisionId: decision.id,
    linkedBy: userId,
    note: "Notice period",
  };
  const siblingCitation = {
    ...citation,
    id: createSafeId<"caseLawMatterLink">(),
    workspaceId: otherWorkspaceId,
    note: "Remedy",
  };
  const otherCitation = {
    ...citation,
    id: createSafeId<"caseLawMatterLink">(),
    decisionId: second.id,
    note: "Costs",
  };
  await db
    .insert(caseLawMatterLinks)
    .values([citation, siblingCitation, otherCitation]);

  // Both matters are accessible, so RLS alone cannot mask a missing workspace filter.
  const database = markRlsDatabase(db);
  const scopedDb = createScopedDb(database, scope, organizationId, userId);
  const context = (
    ...args:
      | [
          route: Extract<
            ApiRoutePath,
            "/v1/legislation/matter-links/:workspaceId"
          >,
        ]
      | [
          route: Extract<
            ApiRoutePath,
            `${string}/matter-links/:workspaceId/:linkId`
          >,
          linkId: SafeId<"legislationMatterLink"> | SafeId<"caseLawMatterLink">,
        ]
  ) => {
    const [route, linkId] = args;
    const base = route.replace(":workspaceId", () => workspaceId);
    const path =
      linkId === undefined ? base : base.replace(":linkId", () => linkId);
    const request = new Request(`https://example.test${path}`, {
      method: linkId === undefined ? "POST" : "DELETE",
    });
    return {
      route,
      request,
      workspaceId,
      params: linkId === undefined ? { workspaceId } : { workspaceId, linkId },
      scopedDb,
      safeDb: createSafeDb(database, scope, organizationId, userId),
      memberRole: sessionMemberRole("owner"),
      session: { activeOrganizationId: organizationId },
      user: { id: userId },
      audit: createAuditRecorder({
        organizationId,
        workspaceId,
        userId,
        request,
        server: null,
      }),
    };
  };
  const read = async () => ({
    ...(await scopedDb(async (tx) => ({
      citations: new Set(
        await tx
          .select({
            id: caseLawMatterLinks.id,
            workspaceId: caseLawMatterLinks.workspaceId,
            decisionId: caseLawMatterLinks.decisionId,
            linkedBy: caseLawMatterLinks.linkedBy,
            note: caseLawMatterLinks.note,
          })
          .from(caseLawMatterLinks)
          .where(inArray(caseLawMatterLinks.workspaceId, scope)),
      ),
      provisions: new Set(
        await tx
          .select({
            id: legislationMatterLinks.id,
            workspaceId: legislationMatterLinks.workspaceId,
            documentId: legislationMatterLinks.documentId,
            provisionId: legislationMatterLinks.provisionId,
            statuteId: legislationMatterLinks.statuteId,
            linkedBy: legislationMatterLinks.linkedBy,
            appliedVersion: legislationMatterLinks.appliedVersion,
            jurisdiction: legislationMatterLinks.jurisdiction,
          })
          .from(legislationMatterLinks)
          .where(inArray(legislationMatterLinks.workspaceId, scope)),
      ),
      events: await tx
        .select({
          userId: auditLogs.userId,
          workspaceId: auditLogs.workspaceId,
          action: auditLogs.action,
          resourceId: auditLogs.resourceId,
          resourceType: auditLogs.resourceType,
        })
        .from(auditLogs)
        .where(eq(auditLogs.organizationId, organizationId)),
    }))),
    decisions: new Set(
      await db
        .select({
          id: caseLawDecisions.id,
          caseNumber: caseLawDecisions.caseNumber,
        })
        .from(caseLawDecisions)
        .where(eq(caseLawDecisions.sourceId, sourceId)),
    ),
    statutes: await db
      .select({ id: legislationDocuments.id, eli: legislationDocuments.eli })
      .from(legislationDocuments)
      .where(eq(legislationDocuments.id, provision.documentId)),
  });
  const retainedCitations = [siblingCitation, otherCitation];
  const retainedProvisions = [siblingProvision, ...retained];
  return {
    context,
    read,
    citation,
    db,
    decision,
    second,
    scopedDb,
    organizationId,
    userId,
    siblingCitation,
    provision,
    siblingProvision,
    retainedCitations,
    retainedProvisions,
    nextProvisionId: `p${links.length}`,
    event: { userId, workspaceId, action: AUDIT_ACTION.DELETE },
    before: {
      citations: new Set([citation, ...retainedCitations]),
      provisions: new Set([provision, ...retainedProvisions]),
      events: [],
      decisions: new Set(
        [decision, second].map(({ id, caseNumber }) => ({ id, caseNumber })),
      ),
      statutes: [{ id: provision.documentId, eli: provision.statuteId }],
    },
  };
};

export const withLegalMatterLinks = async (
  databaseUrl: string,
  run: (fixture: Awaited<ReturnType<typeof seedLinks>>) => Promise<void>,
) => {
  await withGatedTestClients(databaseUrl, async ({ openClient }) => {
    const { db } = openClient();
    const fixture = await seedLegislationMatterLinkScaling(db, 0);
    const sourceId = createSafeId<"caseLawSource">();
    try {
      await run(await seedLinks(fixture, sourceId));
    } finally {
      // Workspace deletion clears the links before either corpus may be removed.
      await fixture.cleanup();
      await db.delete(caseLawSources).where(eq(caseLawSources.id, sourceId));
    }
  });
};
