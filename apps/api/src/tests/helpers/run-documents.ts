import { panic, Result } from "better-result";
import { and, eq, inArray } from "drizzle-orm";

import { DESKTOP_RUNNER_PROTOCOL } from "@stll/api-contract/desktop-runner";
import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import { sha256Hex } from "@stll/sha256/bun";

import type { rootDb } from "@/api/db/root";
import type { SafeDb } from "@/api/db/safe-db-types";
import {
  auditLogs,
  chatThreads,
  desktopRunnerRuns,
  desktopRunners,
  entities,
  entityVersions,
  fields,
  properties,
} from "@/api/db/schema";
import { createSafeDb, createScopedDb } from "@/api/db/scoped";
import { envBase } from "@/api/env-base";
import { createReadRunDocumentFile } from "@/api/handlers/chat/run-outputs/document-file";
import { routes } from "@/api/http/route";
import { AUDIT_ACTION, createAuditRecorder } from "@/api/lib/audit-log";
import { createSafeId, toSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { readOpenRunChatThread } from "@/api/lib/desktop-runner/store";
import { createFileKey } from "@/api/lib/files/utils";
import { AGENT_RUN_TOKEN_PURPOSE } from "@/api/mcp/constants";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import { serveRoutesForTest } from "@/api/tests/helpers/serve-routes";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { driverScopedDb } from "@/api/tests/helpers/test-transaction";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";
import type { TestDatabase } from "@/api/tests/security/test-utils";

type Claims = {
  sub: string;
  org_id: string;
  run_id: string;
  purpose: string;
  scope: string;
  workspace_ids: string[];
};
/** The matters of the member when a request is answered. */
type Reach = {
  /** Those the member's context names. */
  accessible: SafeId<"workspace">[];
  /** Those the database's row security lets the member read. */
  visible: SafeId<"workspace">[];
};

type StoredDocument = {
  bytes?: Uint8Array;
  encrypted?: boolean;
  fileName?: string;
  scanWarnings?: string[];
  sizeBytes?: number;
};

export const bytesOf = (text: string) => new TextEncoder().encode(text);

type ServeOptions = {
  claimsOf: (token: string) => Claims;
  reachNow: () => Reach;
  testDb: TestDatabase;
};

const serveRunDocuments = ({ claimsOf, reachNow, testDb }: ServeOptions) => {
  const handler = createReadRunDocumentFile({
    admissionDb: asTestRaw<Pick<typeof rootDb, "select">>(testDb),
    verifyToken: async (token) => await Promise.resolve(claimsOf(token)),
    resolveContext: async (session, { request }) => {
      const organizationId = toSafeId<"organization">(session.organizationId);
      const userId = toSafeId<"user">(session.userId);
      return await Promise.resolve({
        accessibleWorkspaceIds: reachNow().accessible,
        grantedScopes: session.scopes,
        memberRole: "member" as const,
        safeDb: asTestRaw<SafeDb>(
          createSafeDb(testDb, reachNow().visible, organizationId, userId),
        ),
        scopedDb: driverScopedDb(
          createScopedDb(testDb, reachNow().visible, organizationId, userId),
        ),
        recordAuditEvent: createAuditRecorder({
          organizationId,
          workspaceId: null,
          userId,
          request,
          server: null,
        }),
      });
    },
    readRunThread: async (options) =>
      Result.ok(await readOpenRunChatThread(testDb, options)),
  });
  return serveRoutesForTest(
    routes(
      { "/:runId/documents/:documentId/file": { GET: handler } },
      { prefix: "/v1/chat/local-runs" },
    ),
  );
};

/** Serves the route of a document's file to runs, behind the API's pipeline. */
export const startRunDocumentsApi = async () => {
  const fake = startFakeS3();
  const { ids, testDb } = await getRlsFixture();
  const filePropertyId = createSafeId<"property">();
  const documents: SafeId<"entity">[] = [];
  const tokens = new Map<string, Claims>();
  const everything: Reach = { accessible: [ids.wsA1], visible: [ids.wsA1] };
  let reach = everything;

  const startRun = async ({
    scope = "stella:read stella:chat",
  }: { scope?: string } = {}) => {
    const runId = Bun.randomUUIDv7();
    const desktopId = Bun.randomUUIDv7();
    const seen = new Date("2026-01-01T00:00:00.000Z");
    await testDb.insert(desktopRunners).values({
      userId: ids.userA1,
      organizationId: ids.orgA,
      desktopId,
      deviceJkt: "jkt",
      keyId: "key",
      sessionId: Bun.randomUUIDv7(),
      instanceId: "api-elsewhere",
      connection: "connected",
      protocol: DESKTOP_RUNNER_PROTOCOL.current,
      appVersion: "1.4.0",
      sidecarVersion: "1.4.0",
      harnesses: [],
      connectedAt: seen,
      lastSeenAt: seen,
    });
    await testDb.insert(desktopRunnerRuns).values({
      runId,
      userId: ids.userA1,
      organizationId: ids.orgA,
      desktopId,
      deviceJkt: "jkt",
      harness: "codex",
      harnessVersion: "1.0.0",
      workspaceIds: [],
      state: "running",
      leaseExpiresAt: new Date("2099-01-01T00:00:00.000Z"),
      chatThreadId: ids.chatThreadWorkspaceA1,
    });
    const token = `token-${runId}`;
    tokens.set(token, {
      sub: ids.userA1,
      org_id: ids.orgA,
      run_id: runId,
      purpose: AGENT_RUN_TOKEN_PURPOSE,
      scope,
      workspace_ids: [ids.wsA1],
    });
    return { runId, token };
  };

  const addVersion = async (
    entityId: SafeId<"entity">,
    versionNumber: number,
    {
      bytes = bytesOf("the stored file"),
      encrypted = false,
      fileName = "Smlouva o dílo.docx",
      scanWarnings,
      sizeBytes = bytes.byteLength,
    }: StoredDocument,
  ) => {
    const versionId = createSafeId<"entityVersion">();
    const fileId = Bun.randomUUIDv7();
    await testDb.insert(entityVersions).values({
      id: versionId,
      entityId,
      versionNumber,
      workspaceId: ids.wsA1,
    });
    await testDb
      .update(entities)
      .set({ currentVersionId: versionId })
      .where(eq(entities.id, entityId));
    await testDb.insert(fields).values({
      id: createSafeId<"field">(),
      workspaceId: ids.wsA1,
      propertyId: filePropertyId,
      entityVersionId: versionId,
      content: {
        version: 1,
        type: "file",
        id: fileId,
        fileName,
        mimeType: DOCX_MIME_TYPE,
        sizeBytes,
        encrypted,
        sha256Hex: sha256Hex(bytes),
        pdfFileId: null,
        ...(scanWarnings === undefined ? {} : { scanWarnings }),
      },
    });
    const key = createFileKey({
      organizationId: ids.orgA,
      workspaceId: ids.wsA1,
      fileId,
      mimeType: DOCX_MIME_TYPE,
    });
    fake.put(envBase.S3_BUCKET, key, bytes, DOCX_MIME_TYPE);
    return { fileId, versionId };
  };

  const addEntity = async (kind: "document" | "folder") => {
    const entityId = createSafeId<"entity">();
    await testDb
      .insert(entities)
      .values({ id: entityId, workspaceId: ids.wsA1, kind, name: "Lease" });
    documents.push(entityId);
    return entityId;
  };

  const addDocument = async (stored: StoredDocument = {}) => {
    const entityId = await addEntity("document");
    return { entityId, ...(await addVersion(entityId, 1, stored)) };
  };

  const deliveriesOf = async (entityId: SafeId<"entity">) =>
    await testDb
      .select({ metadata: auditLogs.metadata, userId: auditLogs.userId })
      .from(auditLogs)
      .where(
        and(
          eq(auditLogs.resourceId, entityId),
          eq(auditLogs.action, AUDIT_ACTION.DOWNLOAD),
        ),
      );

  const setAnonymized = async (usedAnonymization: boolean) =>
    await testDb
      .update(chatThreads)
      .set({ usedAnonymization })
      .where(eq(chatThreads.id, ids.chatThreadWorkspaceA1));

  await testDb.insert(properties).values({
    id: filePropertyId,
    workspaceId: ids.wsA1,
    name: "File",
    content: { version: 1, type: "file" },
    tool: { version: 1, type: "manual-input" },
    status: "fresh",
  });
  const server = serveRunDocuments({
    claimsOf: (token) => tokens.get(token) ?? panic("An unknown token"),
    reachNow: () => reach,
    testDb,
  });

  return {
    addDocument,
    addEntity,
    addVersion,
    deliveriesOf,
    ids,
    origin: server.url.origin,
    /** Until the next `reset`, what the member reaches. */
    setReach: (next: Reach) => {
      reach = next;
    },
    reset: async () => {
      reach = everything;
      await setAnonymized(false);
    },
    setAnonymized,
    startRun,
    testDb,
    finishRun: async ({ runId }: { runId: string }) => {
      await testDb
        .update(desktopRunnerRuns)
        .set({ state: "finished", outcome: "completed" })
        .where(eq(desktopRunnerRuns.runId, runId));
    },
    stop: async () => {
      await server.stop();
      fake.stop();
      await testDb.delete(entities).where(inArray(entities.id, documents));
      await testDb.delete(properties).where(eq(properties.id, filePropertyId));
      await releaseRlsFixture();
    },
  };
};

export type RunDocumentsApi = Awaited<ReturnType<typeof startRunDocumentsApi>>;
export type StartedRun = Awaited<ReturnType<RunDocumentsApi["startRun"]>>;
