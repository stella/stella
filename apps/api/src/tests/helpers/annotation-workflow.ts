import { eq } from "drizzle-orm";

import {
  auditLogs,
  legalReaderAnnotations,
  ORGANIZATION_ACCESS_STATE,
  organizationAccessStates,
} from "@/api/db/schema";
import { createScopedDb, markRlsDatabase } from "@/api/db/scoped";
import { AUDIT_ACTION, createAuditRecorder } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import {
  type GatedTestDb,
  withGatedTestClients,
} from "@/api/tests/gated-test-database";
import { seedInternalLibraryScaling } from "@/api/tests/read-scaling/internal-library";

type Library = Awaited<ReturnType<typeof seedInternalLibraryScaling>>;

const annotationWorkflow = async (
  db: GatedTestDb,
  {
    organizationId,
    userId,
    editionId,
    revisionId,
    sectionId,
    historicalAnnotation,
    safeDb,
  }: Library,
) => {
  await db.insert(organizationAccessStates).values({
    organizationId,
    state: ORGANIZATION_ACCESS_STATE.selfManagedKeys,
  });
  const historical = { ...historicalAnnotation, groupId: null, body: null };
  const current = {
    ...historical,
    id: createSafeId<"legalReaderAnnotation">(),
    libraryRevisionId: revisionId,
    librarySectionId: sectionId,
    blockAnchorId: "b-1",
  };
  const first = {
    id: createSafeId<"legalReaderAnnotation">(),
    organizationId,
    userId,
    targetType: "decision" as const,
    targetId: createSafeId<"caseLawDecision">(),
    libraryRevisionId: null,
    librarySectionId: null,
    kind: "comment" as const,
    visibility: "private" as const,
    color: null,
    style: null,
    groupId: Bun.randomUUIDv7(),
    body: "Check the time limit",
    blockAnchorId: "p1",
    startOffset: 0,
    endOffset: 6,
    quote: "Appeal",
    quotePrefix: "",
    quoteSuffix: "",
  };
  const last = {
    ...first,
    id: createSafeId<"legalReaderAnnotation">(),
    blockAnchorId: "p2",
    quote: "period",
    body: null,
  };
  const separate = {
    ...first,
    id: createSafeId<"legalReaderAnnotation">(),
    groupId: null,
    body: "Independent comment",
  };

  const scopedDb = createScopedDb(
    markRlsDatabase(db),
    [],
    organizationId,
    userId,
  );
  await scopedDb(async (tx) => {
    await tx
      .insert(legalReaderAnnotations)
      .values([current, first, last, separate]);
  });
  const read = async () =>
    await scopedDb(async (tx) => ({
      marks: new Set(
        await tx
          .select({
            id: legalReaderAnnotations.id,
            organizationId: legalReaderAnnotations.organizationId,
            userId: legalReaderAnnotations.userId,
            targetType: legalReaderAnnotations.targetType,
            targetId: legalReaderAnnotations.targetId,
            libraryRevisionId: legalReaderAnnotations.libraryRevisionId,
            librarySectionId: legalReaderAnnotations.librarySectionId,
            kind: legalReaderAnnotations.kind,
            visibility: legalReaderAnnotations.visibility,
            color: legalReaderAnnotations.color,
            style: legalReaderAnnotations.style,
            groupId: legalReaderAnnotations.groupId,
            body: legalReaderAnnotations.body,
            blockAnchorId: legalReaderAnnotations.blockAnchorId,
            startOffset: legalReaderAnnotations.startOffset,
            endOffset: legalReaderAnnotations.endOffset,
            quote: legalReaderAnnotations.quote,
            quotePrefix: legalReaderAnnotations.quotePrefix,
            quoteSuffix: legalReaderAnnotations.quoteSuffix,
          })
          .from(legalReaderAnnotations)
          .where(eq(legalReaderAnnotations.organizationId, organizationId)),
      ),
      events: await tx
        .select({
          workspaceId: auditLogs.workspaceId,
          userId: auditLogs.userId,
          action: auditLogs.action,
          resourceType: auditLogs.resourceType,
          resourceId: auditLogs.resourceId,
          changes: auditLogs.changes,
          metadata: auditLogs.metadata,
        })
        .from(auditLogs)
        .where(eq(auditLogs.organizationId, organizationId)),
    }));
  const context = (request: Request) => ({
    request,
    safeDb,
    scopedDb,
    user: { id: userId },
    session: { activeOrganizationId: organizationId },
    memberRole: sessionMemberRole("owner"),
    audit: createAuditRecorder({
      organizationId,
      workspaceId: null,
      userId,
      request,
      server: null,
    }),
  });
  return {
    context,
    read,
    editionId,
    historical,
    current,
    first,
    last,
    separate,
    before: {
      marks: new Set([historical, current, first, last, separate]),
      events: [],
    },
    event: {
      userId,
      workspaceId: null,
      action: AUDIT_ACTION.DELETE,
      changes: null,
      metadata: { ipAddress: null, forwardedFor: null, userAgent: null },
    },
  };
};

export const withReaderAnnotations = async (
  databaseUrl: string,
  run: (
    fixture: Awaited<ReturnType<typeof annotationWorkflow>>,
  ) => Promise<void>,
) => {
  await withGatedTestClients(databaseUrl, async ({ openClient }) => {
    const { db } = openClient();
    const library = await seedInternalLibraryScaling(db, 1);
    try {
      await run(await annotationWorkflow(db, library));
    } finally {
      await library.cleanup();
    }
  });
};
