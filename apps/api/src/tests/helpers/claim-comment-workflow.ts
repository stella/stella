import { eq } from "drizzle-orm";

import { member, user } from "@/api/db/auth-schema";
import {
  auditLogs,
  legalListClaims,
  legalListVerificationRuns,
  legalReaderAnnotations,
  workspaceMembers,
} from "@/api/db/schema";
import {
  createMembershipSafeDb,
  createMembershipScopedDb,
  createScopedDb,
  markRlsDatabase,
} from "@/api/db/scoped";
import { AUDIT_RESOURCE_TYPE, createAuditRecorder } from "@/api/lib/audit-log";
import { resolveFeatureAccessSnapshot } from "@/api/lib/auth/feature-access/context";
import { createSafeId, type SafeId } from "@/api/lib/branded-types";
import { LIST_VERIFICATION_FEATURE_ID } from "@/api/lib/feature-access/registry";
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
import { organizationFeatureGrants } from "@/api/tests/helpers/feature-grants";
import { seedVerificationClaim } from "@/api/tests/read-scaling/claim-comments";

const prepare = async (
  db: GatedTestDb,
  {
    ids: { organizationId, userId, workspaceId, runId, claimId },
    text,
  }: Awaited<ReturnType<typeof seedVerificationClaim>>,
  colleague: SafeId<"user">,
) => {
  const createdAt = new Date("2026-01-01T00:00:00Z");
  await recordNewOrganizationAccessState(db, {
    organizationId,
    now: createdAt,
  });
  await db.insert(user).values({
    id: colleague,
    name: "Colleague",
    email: `${colleague}@example.test`,
    emailVerified: true,
  });
  await db.insert(member).values({
    id: mintAuthProviderIdValue(),
    organizationId,
    userId: colleague,
    role: "member",
    createdAt,
  });
  await db
    .insert(workspaceMembers)
    .values([userId, colleague].map((id) => ({ userId: id, workspaceId })));
  const database = markRlsDatabase(db);
  const scope = async (reader: SafeId<"user">) => {
    const featureAccessSnapshot = await createScopedDb(
      database,
      [workspaceId],
      organizationId,
      reader,
    )(
      async (tx) =>
        await resolveFeatureAccessSnapshot({
          tx,
          organizationId,
          userId: reader,
          grants: organizationFeatureGrants(organizationId, [
            LIST_VERIFICATION_FEATURE_ID,
          ]),
        }),
    );
    return {
      organizationId,
      userId: reader,
      serverValidatedWorkspaceIds: [workspaceId],
      featureAccessSnapshot,
    };
  };
  const author = await scope(userId);
  const own = createMembershipScopedDb(database, author);
  const peer = createMembershipScopedDb(database, await scope(colleague));
  const target = {
    kind: "comment" as const,
    blockAnchorId: "p1",
    quote: text,
    startOffset: 0,
    endOffset: text.length,
    id: createSafeId<"legalReaderAnnotation">(),
    userId,
    workspaceId,
    targetType: "verification-claim" as const,
    targetId: claimId,
    verificationRunId: runId,
    verificationClaimId: claimId,
    visibility: "private" as const,
    body: "Check the meeting date.",
  };
  const neighbor = {
    ...target,
    id: createSafeId<"legalReaderAnnotation">(),
    body: "Compare the signatures.",
  };
  const shared = {
    ...target,
    id: createSafeId<"legalReaderAnnotation">(),
    userId: colleague,
    visibility: "shared" as const,
    body: "Reviewed the minutes.",
  };
  await own(async (tx) => {
    await tx.insert(legalReaderAnnotations).values([
      { ...target, organizationId },
      { ...neighbor, organizationId },
    ]);
  });
  await peer(async (tx) => {
    await tx
      .insert(legalReaderAnnotations)
      .values({ ...shared, organizationId });
  });
  const readMarks = async (read: typeof own) =>
    await read(
      async (tx) =>
        new Set(
          await tx
            .select({
              id: legalReaderAnnotations.id,
              kind: legalReaderAnnotations.kind,
              blockAnchorId: legalReaderAnnotations.blockAnchorId,
              quote: legalReaderAnnotations.quote,
              startOffset: legalReaderAnnotations.startOffset,
              endOffset: legalReaderAnnotations.endOffset,
              userId: legalReaderAnnotations.userId,
              workspaceId: legalReaderAnnotations.workspaceId,
              targetType: legalReaderAnnotations.targetType,
              targetId: legalReaderAnnotations.targetId,
              verificationRunId: legalReaderAnnotations.verificationRunId,
              verificationClaimId: legalReaderAnnotations.verificationClaimId,
              visibility: legalReaderAnnotations.visibility,
              body: legalReaderAnnotations.body,
            })
            .from(legalReaderAnnotations)
            .where(eq(legalReaderAnnotations.organizationId, organizationId)),
        ),
    );
  const read = async () => ({
    author: await readMarks(own),
    colleague: await readMarks(peer),
    ...(await own(async (tx) => ({
      claims: await tx
        .select({
          id: legalListClaims.id,
          runId: legalListClaims.runId,
          text: legalListClaims.text,
        })
        .from(legalListClaims)
        .where(eq(legalListClaims.workspaceId, workspaceId)),
      runs: await tx
        .select({
          id: legalListVerificationRuns.id,
          status: legalListVerificationRuns.status,
        })
        .from(legalListVerificationRuns)
        .where(eq(legalListVerificationRuns.workspaceId, workspaceId)),
      events: await tx
        .select({
          userId: auditLogs.userId,
          workspaceId: auditLogs.workspaceId,
          action: auditLogs.action,
          resourceType: auditLogs.resourceType,
          resourceId: auditLogs.resourceId,
          metadata: auditLogs.metadata,
          changes: auditLogs.changes,
        })
        .from(auditLogs)
        .where(eq(auditLogs.organizationId, organizationId)),
    }))),
  });
  const access = (request: Request) => ({
    request,
    workspaceId,
    memberRole: sessionMemberRole("owner"),
    user: { id: userId },
    session: { activeOrganizationId: organizationId },
    scopedDb: own,
    safeDb: createMembershipSafeDb(database, author),
    featureAccessSnapshot: author.featureAccessSnapshot,
    audit: createAuditRecorder({
      organizationId,
      workspaceId,
      userId,
      request,
      server: null,
    }),
  });
  const createContext = () => ({
    ...access(
      new Request(
        `https://example.test/v1/lists/${workspaceId}/claim-comments`,
        { method: "POST" },
      ),
    ),
    route: "/v1/lists/:workspaceId/claim-comments" as const,
    params: { workspaceId },
  });
  const context = (
    method: "DELETE" | "PATCH",
    annotationId: typeof target.id,
  ) => {
    const request = new Request(
      `https://example.test/v1/lists/${workspaceId}/claim-comments/${annotationId}`,
      { method },
    );
    return {
      ...access(request),
      route: "/v1/lists/:workspaceId/claim-comments/:annotationId" as const,
      params: { workspaceId, annotationId },
    };
  };
  return {
    read,
    context,
    createContext,
    target,
    neighbor,
    shared,
    before: {
      author: new Set([target, neighbor, shared]),
      colleague: new Set([shared]),
      claims: [{ id: claimId, runId, text }],
      runs: [{ id: runId, status: "completed" }],
      events: [],
    },
    event: {
      userId,
      workspaceId,
      resourceType: AUDIT_RESOURCE_TYPE.LEGAL_LIST_VERIFICATION,
      resourceId: runId,
      changes: null,
      metadata: {
        annotationId: target.id,
        claimId,
        ipAddress: null,
        forwardedFor: null,
        userAgent: null,
      },
    },
  };
};

export const withClaimComments = async (
  databaseUrl: string,
  run: (fixture: Awaited<ReturnType<typeof prepare>>) => Promise<void>,
) => {
  await withGatedTestClients(databaseUrl, async ({ openClient }) => {
    const { db } = openClient();
    const claim = await seedVerificationClaim(db);
    const colleague = mintAuthProviderId<"user">();
    try {
      await run(await prepare(db, claim, colleague));
    } finally {
      await claim.cleanup();
      await db.delete(user).where(eq(user.id, colleague));
    }
  });
};
