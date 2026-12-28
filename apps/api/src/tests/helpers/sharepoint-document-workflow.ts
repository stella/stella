import { and, asc, eq, isNotNull, ne, sql } from "drizzle-orm";

import { PLAIN_TEXT_MIME_TYPE } from "@stll/api-contract/mime-types";
import {
  SHAREPOINT_FILE_LINK_MODE,
  SHAREPOINT_FILE_LINK_STATUS,
  SHAREPOINT_LINK_LAST_CHECK,
  SHAREPOINT_WRITE_RUN_STATUS,
  type SharepointFileLinkMode,
  type SharepointWriteRunKind,
} from "@stll/api-contract/sharepoint";
import { SHAREPOINT_ACCESS_POLICY } from "@stll/api-contract/sharepoint-access";
import { sha256Hex } from "@stll/sha256/bun";
import { withTestConfig } from "@stll/test-state";

import {
  auditLogs,
  entities as documents,
  organizationSettings,
  SHAREPOINT_PUSH_ATTEMPT_STATUS,
  sharepointConnections,
  sharepointFileLinks as links,
  sharepointPushAttempts as attempts,
  sharepointWriteRuns as writeRuns,
} from "@/api/db/schema";
import { env } from "@/api/env";
import { envBase } from "@/api/env-base";
import {
  sharepointWriteRunActor,
  sharepointWriteRunQueue,
} from "@/api/handlers/sharepoint/write-runs/run-queue";
import type { ApiRoutePath } from "@/api/http/api-route-types";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { delegatedReadScopes } from "@/api/lib/auth/microsoft365/capabilities";
import { encryptSharepointSecret } from "@/api/lib/auth/microsoft365/crypto";
import { createSafeId, type SafeId } from "@/api/lib/branded-types";
import { createFileKey } from "@/api/lib/file-key";
import { brandPersistedUserFileId } from "@/api/lib/safe-id-boundaries";
import {
  type EntityWorkflow,
  withEntityWorkflow,
} from "@/api/tests/helpers/entity-workflow";
import { createFakeGraph } from "@/api/tests/helpers/fake-graph";
import { type FakeS3, startFakeS3 } from "@/api/tests/helpers/fake-s3";
import { testModelAdmission } from "@/api/tests/helpers/model-dispatch-admission";
import { withOutboundTestFetch } from "@/api/tests/helpers/outbound-test-fetch";
import { holdSharepointWriteHandoff } from "@/api/tests/helpers/sharepoint-write-run";
import { seedWorkflowSourceFile } from "@/api/tests/helpers/workflow-source-file";

export const SHAREPOINT_WORKFLOW_DRIVE_ID = "b!matterDocuments";
export const SHAREPOINT_WORKFLOW_FOLDER_ID = "01LEASES";
const operationName = sql<string>`${auditLogs.metadata} ->> 'operation'`;
const WRITE_SCOPE = "https://graph.microsoft.com/Files.ReadWrite.All";

/** The matter's own copy of the document, current when a workflow starts. */
export const WORKFLOW_DOCUMENT = {
  name: "Lease agreement.txt",
  text: "The tenant pays the rent on the first of the month.",
} as const;

type RemoteFile = {
  itemId: string;
  name: string;
  text: string;
  revision?: number;
};

type LinkedDocument = {
  document: Pick<EntityWorkflow["target"], "id">;
  file: RemoteFile;
  mode: SharepointFileLinkMode;
  syncedVersionId: SafeId<"entityVersion">;
};

const webUrlOf = (name: string) =>
  `https://contoso.sharepoint.com/${encodeURIComponent(name)}`;

const tagsOf = ({ itemId, revision = 1 }: RemoteFile) => ({
  eTag: `"{${itemId}},${revision}"`,
  cTag: `"c:{${itemId}},${revision}"`,
});

/** Lets the member read and write files with a connected account. */
const connectMember = async ({
  organizationId,
  userId,
  scopedDb,
}: EntityWorkflow) => {
  const token = await encryptSharepointSecret({
    purpose: "sharepoint_access_token",
    secret: "graph-access-token",
    organizationId,
    userId,
  });
  await scopedDb(async (tx) => {
    await tx.insert(organizationSettings).values({
      id: createSafeId<"organizationSettings">(),
      organizationId,
      sharepointConnectionEnabled: true,
      sharepointFileWriteEnabled: true,
      sharepointAccessPolicy: SHAREPOINT_ACCESS_POLICY.off,
    });
    await tx.insert(sharepointConnections).values({
      id: createSafeId<"sharepointConnection">(),
      organizationId,
      userId,
      accessTokenEncrypted: token.ciphertext,
      accessTokenIv: token.iv,
      expiresAt: new Date("2040-03-01T10:00:00Z"),
      status: "connected",
      scope: `${delegatedReadScopes(["files.read"])} ${WRITE_SCOPE}`,
    });
  });
};

const seedSharepointDocument = async (
  fixture: EntityWorkflow,
  store: FakeS3,
) => {
  const { organizationId, workspaceId, userId, scopedDb, target, context } =
    fixture;
  await connectMember(fixture);
  const storedAt = (fileId: SafeId<"userFile">) =>
    createFileKey({
      organizationId,
      workspaceId,
      fileId,
      mimeType: PLAIN_TEXT_MIME_TYPE,
    });
  const { sourceFileId } = await seedWorkflowSourceFile({
    scopedDb,
    workspaceId,
    entityVersionId: target.currentVersionId,
    sourceFileName: WORKFLOW_DOCUMENT.name,
    sourceMimeType: PLAIN_TEXT_MIME_TYPE,
  });
  await scopedDb(async (tx) => {
    await tx
      .update(documents)
      .set({ name: WORKFLOW_DOCUMENT.name })
      .where(
        and(
          eq(documents.id, target.id),
          eq(documents.workspaceId, workspaceId),
        ),
      );
  });
  store.put(
    envBase.S3_BUCKET,
    storedAt(sourceFileId),
    WORKFLOW_DOCUMENT.text,
    PLAIN_TEXT_MIME_TYPE,
  );
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  const graph = createFakeGraph();
  graph.putFolder(SHAREPOINT_WORKFLOW_DRIVE_ID, SHAREPOINT_WORKFLOW_FOLDER_ID);

  /** Puts a file in the folder, or changes it with a later revision. */
  const putRemoteFile = (file: RemoteFile) => {
    graph.put(SHAREPOINT_WORKFLOW_DRIVE_ID, file.itemId, {
      ...tagsOf(file),
      bytes: encoder.encode(file.text),
      name: file.name,
      parentId: SHAREPOINT_WORKFLOW_FOLDER_ID,
    });
  };

  /** The link's row as `read` names it. */
  const linkRow = ({
    document,
    file,
    mode,
    syncedVersionId,
  }: LinkedDocument) => ({
    entityId: document.id,
    driveId: SHAREPOINT_WORKFLOW_DRIVE_ID,
    itemId: file.itemId,
    mode,
    syncUserId: mode === SHAREPOINT_FILE_LINK_MODE.synced ? userId : null,
    status: SHAREPOINT_FILE_LINK_STATUS.inSync,
    syncedVersionId,
    remoteEtag: tagsOf(file).eTag,
    remoteContentHash: sha256Hex(encoder.encode(file.text)),
    checked: mode === SHAREPOINT_FILE_LINK_MODE.synced,
  });

  /** The link as an answer describes it. */
  const linkView = (linked: LinkedDocument) => {
    const { entityId, driveId, itemId, mode, syncUserId, status } =
      linkRow(linked);
    return {
      entityId,
      driveId,
      itemId,
      webUrl: webUrlOf(linked.file.name),
      mode,
      syncUserId,
      status,
      seenAt: null,
      observedAt: null,
      failureCode: null,
      lastCheck: SHAREPOINT_LINK_LAST_CHECK.read,
      syncedVersionId: linked.syncedVersionId,
    };
  };

  /** Links the document to the file, both as the link last saw them. */
  const linkDocument = async (linked: LinkedDocument) => {
    const { checked, ...row } = linkRow(linked);
    putRemoteFile(linked.file);
    await scopedDb(async (tx) => {
      await tx.insert(links).values({
        ...row,
        organizationId,
        workspaceId,
        webUrl: webUrlOf(linked.file.name),
        remoteCtag: tagsOf(linked.file).cTag,
        createdBy: userId,
        nextCheckAt: checked ? new Date("2040-03-01T10:00:00Z") : null,
      });
    });
  };

  const folderFiles = () =>
    new Map(
      graph
        .children(SHAREPOINT_WORKFLOW_DRIVE_ID, SHAREPOINT_WORKFLOW_FOLDER_ID)
        .map(({ itemId, item }) => [
          item.name,
          { itemId, text: decoder.decode(item.bytes) },
        ]),
    );

  const read = async () => {
    const { entities, versions, events, fields } = await fixture.read();
    const files = [...fields].flatMap(({ entityVersionId, content }) =>
      content.type === "file"
        ? [
            {
              entityVersionId,
              name: content.fileName,
              // The document's text as the store holds it.
              text: decoder.decode(
                store.objects.get(
                  `${envBase.S3_BUCKET}/${storedAt(brandPersistedUserFileId(content.id))}`,
                )?.bytes,
              ),
            },
          ]
        : [],
    );
    return {
      entities,
      versions,
      events,
      files: new Set(files),
      ...(await scopedDb(async (tx) => ({
        links: new Set(
          await tx
            .select({
              entityId: links.entityId,
              driveId: links.driveId,
              itemId: links.itemId,
              mode: links.mode,
              syncUserId: links.syncUserId,
              status: links.status,
              syncedVersionId: links.syncedVersionId,
              remoteEtag: links.remoteEtag,
              remoteContentHash: links.remoteContentHash,
              checked: sql<boolean>`${links.nextCheckAt} is not null`,
            })
            .from(links)
            .where(eq(links.workspaceId, workspaceId)),
        ),
        runs: await tx
          .select({
            id: writeRuns.id,
            entityId: writeRuns.entityId,
            entityVersionId: writeRuns.entityVersionId,
            kind: writeRuns.kind,
            status: writeRuns.status,
            outcome: writeRuns.outcome,
            errorCode: writeRuns.errorCode,
            requestedBy: writeRuns.requestedBy,
          })
          .from(writeRuns)
          .where(eq(writeRuns.workspaceId, workspaceId))
          .orderBy(asc(writeRuns.createdAt), asc(writeRuns.id)),
        // A refused save stays on record as refused, apart from these.
        saves: await tx
          .select({
            kind: attempts.kind,
            status: attempts.status,
            entityVersionId: attempts.entityVersionId,
            fileName: attempts.fileName,
            pushedEtag: attempts.pushedEtag,
          })
          .from(attempts)
          .where(
            and(
              eq(attempts.workspaceId, workspaceId),
              ne(attempts.status, SHAREPOINT_PUSH_ATTEMPT_STATUS.refused),
            ),
          ),
        // Named by the SharePoint events; `events` holds every one.
        operations: new Set(
          (
            await tx
              .select({ operation: operationName })
              .from(auditLogs)
              .where(
                and(
                  eq(auditLogs.organizationId, organizationId),
                  eq(auditLogs.workspaceId, workspaceId),
                  eq(auditLogs.resourceType, AUDIT_RESOURCE_TYPE.ENTITY),
                  isNotNull(operationName),
                ),
              )
          ).map(({ operation }) => operation),
        ),
      }))),
      folder: {
        files: folderFiles(),
        writes: graph.writes(),
        openUploads: graph.openSessions(),
      },
    };
  };

  const before = {
    entities: fixture.before.entities,
    versions: fixture.before.versions,
    events: fixture.before.events,
    files: new Set([
      { entityVersionId: target.currentVersionId, ...WORKFLOW_DOCUMENT },
    ]),
    links: new Set<ReturnType<typeof linkRow>>(),
    runs: [],
    saves: [],
    operations: new Set<string>(),
    folder: {
      files: new Map<string, { itemId: string; text: string }>(),
      writes: 0,
      openUploads: 0,
    },
  };

  /** The run's row while it waits for a worker. */
  const queuedRun = (
    id: string,
    kind: SharepointWriteRunKind,
    document: Pick<
      EntityWorkflow["target"],
      "id" | "currentVersionId"
    > = target,
  ) => ({
    id,
    entityId: document.id,
    entityVersionId: document.currentVersionId,
    kind,
    status: SHAREPOINT_WRITE_RUN_STATUS.queued,
    outcome: null,
    errorCode: null,
    requestedBy: userId,
  });

  /** Carries a started write out, as the queue's worker does. */
  const carryOut = async (runId: string) => {
    await sharepointWriteRunQueue.processRun({
      admission: testModelAdmission(organizationId),
      actor: sharepointWriteRunActor(
        { runId, organizationId, workspaceId, userId },
        fixture.database,
      ),
      signal: new AbortController().signal,
    });
  };

  return {
    organizationId,
    workspaceId,
    userId,
    scopedDb,
    target,
    queuedRun,
    carryOut,
    sibling: fixture.sibling,
    graph,
    putRemoteFile,
    linkDocument,
    linkRow,
    linkView,
    read,
    before,
    event: { action: AUDIT_ACTION.UPDATE, resourceId: target.id, userId },
    /** The member's request to one route, in the matter they belong to. */
    requestTo: (
      method: "PATCH" | "POST",
      route: ApiRoutePath,
      headers: Record<string, string> = {},
    ) => ({
      ...context(
        new Request("https://example.test/v1/sharepoint", { method, headers }),
        route,
      ),
      getWorkspaceAccess: async (id: SafeId<"workspace">) =>
        await Promise.resolve(
          id === workspaceId ? { id, status: "active" as const } : null,
        ),
    }),
  };
};

export type SharepointDocumentWorkflow = Awaited<
  ReturnType<typeof seedSharepointDocument>
>;

/**
 * A matter document with its stored file, a member with a connected
 * Microsoft account and a SharePoint folder, for the length of `run`.
 */
export const withSharepointDocumentWorkflow = async (
  databaseUrl: string,
  run: (workflow: SharepointDocumentWorkflow) => Promise<void>,
) =>
  await withTestConfig(env, async ({ setConfig }) => {
    setConfig("FEATURE_SHAREPOINT", true);
    setConfig("FEATURE_SHAREPOINT_SYNC", true);
    await withEntityWorkflow(databaseUrl, async (fixture) => {
      const store = startFakeS3();
      const handoff = holdSharepointWriteHandoff();
      try {
        const workflow = await seedSharepointDocument(fixture, store);
        await withOutboundTestFetch(
          workflow.graph.fetch,
          async () => await run(workflow),
        );
      } finally {
        handoff.mockRestore();
        store.stop();
      }
    });
  });
