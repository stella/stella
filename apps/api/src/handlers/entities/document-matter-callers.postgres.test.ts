/**
 * The handles production builds all name a document's matter on request, and
 * what a caller writes beside a new version is stored from a chat that covers
 * several matters.
 */
import { panic, Result } from "better-result";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { and, eq } from "drizzle-orm";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";

import { user } from "@/api/db/auth-schema";
import type { SafeDb } from "@/api/db/safe-db";
import {
  auditLogs,
  chatThreads,
  entityVersions,
  fields,
  fileChatThreads,
  libraryUsageEvents,
  templateFills,
  templatePersistenceRequests,
  templates,
} from "@/api/db/schema";
import {
  markRlsDatabase,
  onLiveMembership,
  onMatter,
  TRANSACTION_DEADLINE,
} from "@/api/db/scoped";
import { readFileChatThreadMapping } from "@/api/handlers/chat/file-thread-mapping";
import { resolveToolWorkspaceIds } from "@/api/handlers/chat/tools/authorized-workspace-ids";
import { buildMcpContextFromChat } from "@/api/handlers/chat/tools/registry-adapter/mcp-chat-context";
import { clearLinkedAgentWrite } from "@/api/handlers/sharepoint/sync/agent-write";
import {
  AUDIT_RESOURCE_TYPE,
  createBackgroundAuditRecorder,
} from "@/api/lib/audit-log";
import { createAuthDatabases } from "@/api/lib/auth";
import { createSafeId, toSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { resolveCredentialMemberExecutionContext } from "@/api/lib/chat/credential-member-execution-context";
import { CALLER_AUTHORIZED } from "@/api/lib/entities/buffer-write-authority";
import { createEntityVersionFromBuffer } from "@/api/lib/entity-versions/create-entity-version-from-buffer";
import { serverBuiltFileEncryption } from "@/api/lib/files/detect-file-encryption";
import { isMemberRole } from "@/api/lib/member-roles";
import {
  authorizedMemberRole,
  SESSION_CREDENTIAL,
} from "@/api/lib/permission-authorization";
import {
  createRootMembershipSafeDb,
  createRootRunActor,
  createRootSafeDb,
} from "@/api/lib/root-scoped-db";
import { createMcpOperationDatabases } from "@/api/mcp/context";
import { TEMPLATE_TOOL_SET } from "@/api/mcp/template-tools";
import { openGatedTestDatabase } from "@/api/tests/gated-test-database";
import { authorizedMcpContextForTest } from "@/api/tests/helpers/authorized-mcp-context";
import {
  mattersInScope,
  seedDocumentMatter,
} from "@/api/tests/helpers/document-matter-fixture";
import type { SeededDocumentMatter } from "@/api/tests/helpers/document-matter-fixture";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import type { FakeS3 } from "@/api/tests/helpers/fake-s3";
import { mcpToolHandler } from "@/api/tests/helpers/mcp-tool-args";
import { deleteOrganizationsForTest } from "@/api/tests/helpers/organization-deletion";
import { testDocxFile } from "@/api/tests/helpers/scanned-file";

const enabled = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";

describe.skipIf(!enabled)("callers that work on a document's matter", () => {
  const databaseUrl = process.env["DATABASE_URL"] ?? "";
  const { db, cleanUp } = openGatedTestDatabase(databaseUrl, { max: 2 });
  const seeded: SeededDocumentMatter[] = [];
  let store: FakeS3;
  let f: SeededDocumentMatter;

  beforeEach(async () => {
    store = startFakeS3();
    f = await seedDocumentMatter(db);
    seeded.push(f);
  });
  afterEach(() => {
    store.stop();
  });
  cleanUp(async () => {
    await deleteOrganizationsForTest(
      db,
      seeded.map(({ organizationId }) => organizationId),
    );
    for (const { userId } of seeded) {
      await db.delete(user).where(eq(user.id, userId));
    }
  });

  /** What a chat turn's tools run on, for a chat over `matters`. */
  const chatContext = async (matters: readonly SafeId<"workspace">[]) => {
    const { organizationId, userId } = f;
    const execution =
      (
        await resolveCredentialMemberExecutionContext({
          organizationId,
          userId,
        })
      ).unwrap() ?? panic("The seeded person is a member");
    return buildMcpContextFromChat({
      organizationId,
      userId,
      userEmail: execution.userEmail,
      featureAccessSnapshot: execution.featureAccessSnapshot,
      memberRole: authorizedMemberRole({
        role: isMemberRole(execution.role)
          ? execution.role
          : panic(`Unknown role: ${execution.role}`),
        credential: SESSION_CREDENTIAL,
      }),
      pinServerValidatedWorkspaceId: execution.pinServerValidatedWorkspaceId,
      recordAuditEvent: createBackgroundAuditRecorder({
        organizationId,
        workspaceId: null,
        userId,
        execution: {
          performer: { type: "user", id: userId },
          trigger: { type: "system", source: "fixture" },
        },
      }),
      safeDb: execution.safeDb,
      scopedDb: execution.scopedDb,
      toolWorkspaceIds: resolveToolWorkspaceIds({
        pinnedIds: [...matters],
        accessibleWorkspaceIds: execution.accessibleWorkspaces.map(
          ({ id }) => id,
        ),
      }),
      workspaceStatusById: new Map(
        execution.accessibleWorkspaces.map(({ id, status }) => [id, status]),
      ),
      testDependencies: {
        fillStoredTemplateDocx: async () => ({
          templateName: "Lease",
          structureErrors: [],
          conditionDecisions: [],
          fileName: "lease.docx",
          file: testDocxFile(Buffer.from("Filled lease")),
          unmatchedPlaceholders: [],
          unusedValues: [],
          clauseWarnings: [],
          aiFieldErrors: [],
        }),
      },
    });
  };

  /** Every way production builds a handle that reaches the four callers. */
  const productionHandles = async (): Promise<Record<string, SafeDb>> => {
    const { organizationId, userId, workspaceId, otherWorkspaceId } = f;
    const person = { organizationId, userId };
    const rls = markRlsDatabase(db);
    const both = [workspaceId, otherWorkspaceId];
    const mcp = {
      ...person,
      deadline: TRANSACTION_DEADLINE.request,
      serverValidatedWorkspaceIds: [],
    };
    const request = createAuthDatabases({
      ...person,
      serverValidatedWorkspaceIds: [workspaceId],
    }).safeDb;
    const run = createRootRunActor(
      { ...person, workspaceId, runId: Bun.randomUUIDv7() },
      (id) => toSafeId<"bilingualTranslationRun">(id),
    );
    return {
      request,
      "chat turn, its own tools": onLiveMembership(request),
      "chat turn over all matters": (await chatContext([])).safeDb,
      "chat turn over two chosen matters": (await chatContext(both)).safeDb,
      "chat turn over this matter": (await chatContext([workspaceId])).safeDb,
      "outside client": createMcpOperationDatabases(rls, {
        ...mcp,
        tokenWorkspaceIds: undefined,
      }).safeDb,
      "outside client, token for two matters": createMcpOperationDatabases(
        rls,
        { ...mcp, tokenWorkspaceIds: both },
      ).safeDb,
      "background work for one matter": createRootSafeDb({
        ...person,
        workspaceIds: [workspaceId],
      }),
      "background work for a member": createRootMembershipSafeDb(person),
      "queued run, writing": run.writeSafeDb,
      "queued run, reading": run.inputSafeDb,
    };
  };

  const namesTheMatter = async (safeDb: SafeDb) => {
    const reached = await onMatter(
      safeDb,
      f.workspaceId,
    )(async (tx) => await mattersInScope(tx, f.organizationId));
    return reached
      .unwrap()
      .some(({ id, named }) => id === f.workspaceId && named);
  };

  test("every handle production builds names the document's matter", async () => {
    const unnamed: string[] = [];
    for (const [name, safeDb] of Object.entries(await productionHandles())) {
      if (!(await namesTheMatter(safeDb))) {
        unnamed.push(name);
      }
    }
    expect(unnamed).toEqual([]);
  });

  test("a filled template saved as a version keeps its receipt", async () => {
    const templateId = createSafeId<"template">();
    await db.insert(templates).values({
      id: templateId,
      organizationId: f.organizationId,
      createdBy: f.userId,
      name: "Lease",
      fileName: "lease.docx",
      scanState: "scanned",
      sizeBytes: 16,
      s3Key: `${f.organizationId}/templates/${templateId}`,
    });
    const context = authorizedMcpContextForTest(await chatContext([]));
    expect(context.accessibleWorkspaceIds).toHaveLength(2);

    const answer = await mcpToolHandler(
      TEMPLATE_TOOL_SET,
      "save_filled_template",
    )({
      args: {
        action: "create_version",
        template_id: templateId,
        matter_id: f.workspaceId,
        document_id: f.entityId,
        idempotency_key: "lease-version",
        values: {},
      },
      context,
    });

    expect(answer).not.toHaveProperty("isError", true);
    const [saved] = await db
      .select({ id: entityVersions.id })
      .from(entityVersions)
      .where(
        and(
          eq(entityVersions.entityId, f.entityId),
          eq(entityVersions.versionNumber, 3),
        ),
      );
    const versionId = saved?.id ?? panic("No version was saved");
    const receipts = await db
      .select({
        status: templatePersistenceRequests.status,
        result: templatePersistenceRequests.result,
      })
      .from(templatePersistenceRequests)
      .where(eq(templatePersistenceRequests.workspaceId, f.workspaceId));
    expect(receipts).toEqual([
      {
        status: "completed",
        result: expect.objectContaining({ entityVersionId: versionId }),
      },
    ]);
    expect(
      await db.$count(templateFills, eq(templateFills.templateId, templateId)),
    ).toBe(1);
    expect(
      await db.$count(
        libraryUsageEvents,
        eq(libraryUsageEvents.itemId, templateId),
      ),
    ).toBe(1);
    expect(
      await db.$count(
        auditLogs,
        and(
          eq(auditLogs.organizationId, f.organizationId),
          eq(auditLogs.resourceType, AUDIT_RESOURCE_TYPE.TEMPLATE),
        ),
      ),
    ).toBe(1);
  });

  test("an automatic edit keeps the document's chat", async () => {
    const chatThreadId = createSafeId<"chatThread">();
    await db.insert(chatThreads).values({
      id: chatThreadId,
      organizationId: f.organizationId,
      userId: f.userId,
      title: "Lease",
      dataWorkspaceIds: [f.workspaceId, f.otherWorkspaceId],
    });
    await db.insert(fileChatThreads).values({
      id: createSafeId<"fileChatThread">(),
      organizationId: f.organizationId,
      workspaceId: f.workspaceId,
      userId: f.userId,
      entityId: f.entityId,
      fieldId: f.currentFieldId,
      chatThreadId,
    });
    const { safeDb } = await chatContext([]);
    const buffer = new TextEncoder().encode("Revised lease");
    const recordAuditEvent = async () => undefined;

    const linkedWrite = (
      await clearLinkedAgentWrite({
        writer: {
          safeDb,
          authority: CALLER_AUTHORIZED,
          organizationId: f.organizationId,
          workspaceId: f.workspaceId,
          userId: f.userId,
          recordAuditEvent,
        },
        entityId: f.entityId,
        expectedCurrentVersionId: f.currentVersionId,
        filePropertyId: f.propertyId,
        bytes: buffer,
        now: new Date("2026-10-15T09:00:00Z"),
      })
    ).unwrap();
    const written = await createEntityVersionFromBuffer({
      authority: CALLER_AUTHORIZED,
      safeDb,
      organizationId: f.organizationId,
      workspaceId: f.workspaceId,
      entityId: f.entityId,
      userId: f.userId,
      recordAuditEvent,
      buffer,
      fileName: "lease.docx",
      mimeType: DOCX_MIME_TYPE,
      encryption: serverBuiltFileEncryption(),
      source: null,
      writePolicy: {
        type: "automatic-docx-edit",
        expectedCurrentVersionId: f.currentVersionId,
        filePropertyId: f.propertyId,
        replacedFileFieldId: f.currentFieldId,
        linkedWrite,
      },
    });

    expect(Result.isOk(written)).toBe(true);
    const [current] = await db
      .select({ fieldId: fields.id })
      .from(entityVersions)
      .innerJoin(fields, eq(fields.entityVersionId, entityVersions.id))
      .where(
        and(
          eq(entityVersions.entityId, f.entityId),
          eq(entityVersions.versionNumber, 3),
        ),
      );
    const opened = await safeDb(
      async (tx) =>
        await readFileChatThreadMapping(tx, {
          entityId: f.entityId,
          fieldId: current?.fieldId ?? panic("No version was saved"),
          organizationId: f.organizationId,
          userId: f.userId,
          workspaceId: f.workspaceId,
        }),
    );
    expect(opened.unwrap()?.thread?.id).toBe(chatThreadId);
  });
});
