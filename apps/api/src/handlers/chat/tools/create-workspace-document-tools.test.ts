import { Result } from "better-result";
import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import { compileLegalSourceDraftToDocx } from "@stll/docx-authoring/legal-source";
import { validateLetterhead } from "@stll/docx-authoring/letterhead";
import { readDocxZip } from "@stll/docx-core/zip";
import { docxToMarkdown } from "@stll/folio-core/server";
import { rejectionOf } from "@stll/property-testing/rejection";

import {
  bufferObjectCleanupIntents,
  documentCounters,
  entities,
  entityVersions,
  fields,
  pendingUploads,
  searchProjectionRepairQueue,
} from "@/api/db/schema";
import { envBase } from "@/api/env-base";
import {
  CREATE_MATTER_DOCUMENT_TOOL_NAME,
  createCreateWorkspaceDocumentTools,
} from "@/api/handlers/chat/tools/create-workspace-document-tools";
import { toSafeId } from "@/api/lib/branded-types";
import { createChatRefRegistry } from "@/api/lib/chat/ref-registry";
import { createEntityFromBuffer } from "@/api/lib/entities/create-from-buffer";
import type { CreateEntityFromBufferDependencies } from "@/api/lib/entities/create-from-buffer";
import { ChatToolError } from "@/api/lib/errors/tagged-errors";
import { OrganizationFileUsageError } from "@/api/lib/files/organization-file-usage";
import { withDeferredCommitEffects } from "@/api/lib/idempotency/commit-effects";
import { enqueueEntitySearchRepairs } from "@/api/lib/search/projection-repair-queue";
import { memberDocumentWriteAccess } from "@/api/tests/helpers/document-write-access";
import { entityVersionInsertResult } from "@/api/tests/helpers/entity-version-insert-mock";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import type { FakeS3 } from "@/api/tests/helpers/fake-s3";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import {
  createScopedDbMock,
  createSelectQueryMock,
} from "@/api/tests/scoped-db-mock";

beforeEach(() => {
  enqueueImageThumbnailOrMarkFailedMock.mockClear();
  enqueuePdfDerivativeOrMarkFailedMock.mockClear();
  processExtractionMock.mockClear();
});

const processExtractionMock = mock(async () => {});
const enqueueImageThumbnailOrMarkFailedMock = mock(async () => {});
const enqueuePdfDerivativeOrMarkFailedMock = mock(async () => {});

const createEntityDependencies = {
  broadcastWorkspaceResourceUpdated: () => undefined,
  enqueueImageThumbnailOrMarkFailed: enqueueImageThumbnailOrMarkFailedMock,
  enqueuePdfDerivativeOrMarkFailed: enqueuePdfDerivativeOrMarkFailedMock,
  processExtraction: processExtractionMock,
  enqueueEntitySearchRepairs,
  flushEntitySearchRepairs: async () => ({ failed: 0, repaired: 0 }),
  requestNativeExtractionRun: mock(async () => null),
} satisfies CreateEntityFromBufferDependencies;

const createEntityForTest: typeof createEntityFromBuffer = async (input) =>
  await createEntityFromBuffer({
    ...input,
    dependencies: createEntityDependencies,
  });

const organizationId = toSafeId<"organization">(
  "00000000-0000-0000-0000-000000000001",
);
const workspaceId = toSafeId<"workspace">(
  "00000000-0000-0000-0000-000000000002",
);
const userId = toSafeId<"user">("00000000-0000-0000-0000-000000000003");
const access = memberDocumentWriteAccess({ type: "create", workspaceId });
const propertyId = toSafeId<"property">("00000000-0000-0000-0000-000000000004");

const bucket = envBase.S3_BUCKET;
let fake: FakeS3;

const markdown = `# Title Heading

Some **bold** paragraph text.

## Section Two

- one
- two

1. first
2. second
`;

describe("createCreateWorkspaceDocumentTools", () => {
  beforeEach(() => {
    fake = startFakeS3();
  });

  afterEach(() => {
    fake.stop();
  });

  const buildTx = () => {
    let insertedFileName: string | undefined;
    const tx = {
      query: {
        properties: {
          findMany: async () => [
            { id: propertyId, content: { type: "file" as const } },
          ],
        },
        workspaces: {
          findFirst: async () => ({ reference: null }),
        },
      },
      execute: async () => [{ id: workspaceId }],
      $count: async () => 0,
      select: (selection: Record<string, unknown>) =>
        "sourceId" in selection
          ? {
              from: () => ({
                innerJoin: () => ({
                  where: async () => [{ organizationId, sourceId: "entity" }],
                }),
              }),
            }
          : createSelectQueryMock([{ status: "active" }]),
      insert: (table: unknown) => ({
        select: (query: Promise<unknown>) => ({
          onConflictDoUpdate: async () => {
            if (table !== searchProjectionRepairQueue) {
              throw new TypeError("Unexpected insert-select target");
            }
            await query;
          },
        }),
        values: (values: { id?: string; name?: string }) => {
          if (table === documentCounters) {
            return {
              onConflictDoUpdate: () => ({
                returning: async () => [{ lastValue: 1 }],
              }),
            };
          }
          if (table === pendingUploads) {
            return { returning: async () => [{ id: values.id }] };
          }
          if (table === entities) {
            insertedFileName = values.name;
          }
          if (table === entityVersions) {
            return entityVersionInsertResult(values);
          }
          if (table === entities || table === fields) {
            return undefined;
          }
          return undefined;
        },
      }),
      update: (table: unknown) => ({
        set: () => ({
          where: () =>
            table === pendingUploads
              ? { returning: async () => [{ id: "intent_1" }] }
              : undefined,
        }),
      }),
      delete: (table: unknown) => ({
        where: async () => {
          if (table !== bufferObjectCleanupIntents) {
            throw new TypeError("Unexpected delete target");
          }
          return [];
        },
      }),
    };
    return { tx, getInsertedFileName: () => insertedFileName };
  };

  test("registers a single server-executed create_matter_document tool", () => {
    const { tx } = buildTx();
    const { scopedDb } = createScopedDbMock(tx, { siblingRows: [] });
    const tools = createCreateWorkspaceDocumentTools({
      scopedDb,
      organizationId,
      userId,
      access,
      recordAuditEvent: async () => undefined,
      refRegistry: createChatRefRegistry(),
      createEntityFromBuffer: createEntityForTest,
    });

    expect(Object.keys(tools)).toEqual([CREATE_MATTER_DOCUMENT_TOOL_NAME]);
    const tool = tools[CREATE_MATTER_DOCUMENT_TOOL_NAME];
    expect(tool.needsApproval).toBeUndefined();
    expect(tool.execute).toBeDefined();
  });

  test("creates the entity from the rendered DOCX and returns a ref-mediated mention", async () => {
    const { tx, getInsertedFileName } = buildTx();
    const { scopedDb } = createScopedDbMock(tx, { siblingRows: [] });
    const recordedAuditEvents: unknown[] = [];
    const tools = createCreateWorkspaceDocumentTools({
      scopedDb,
      organizationId,
      userId,
      access,
      recordAuditEvent: async (_tx, event) => {
        recordedAuditEvents.push(event);
      },
      refRegistry: createChatRefRegistry(),
      createEntityFromBuffer: createEntityForTest,
    });
    const execute = tools[CREATE_MATTER_DOCUMENT_TOOL_NAME].execute;
    if (!execute) {
      throw new Error("create_matter_document must be server-executed");
    }

    const result = await execute(
      { title: "Loan Agreement", markdown },
      asTestRaw<Parameters<typeof execute>[1]>({}),
    );

    expect(getInsertedFileName()).toBe("Loan Agreement.docx");
    // Exactly one object landed, tenant-scoped and typed as a DOCX, and it is
    // the rendered document rather than an empty placeholder.
    expect(fake.requests.map(({ method }) => method)).toEqual(["PUT"]);
    const [storedKey = "", stored] = [...fake.objects.entries()].at(0) ?? [];
    expect(storedKey).toStartWith(
      `${bucket}/${organizationId}/${workspaceId}/`,
    );
    expect(storedKey).toEndWith(".docx");
    expect(stored?.contentType).toBe(DOCX_MIME_TYPE);
    expect(await docxToMarkdown(stored?.bytes ?? new Uint8Array())).toContain(
      "# Title Heading",
    );
    expect(recordedAuditEvents).toHaveLength(1);
    expect(result).toEqual({
      success: true,
      fileName: "Loan Agreement.docx",
      entityRef: "ent_1",
      matterRef: "mat_1",
      href: "#stella-entity-ref=ent_1",
      mention: "[Loan Agreement.docx](#stella-entity-ref=ent_1)",
    });
  });

  test.each([
    { label: "off", applyLetterhead: false },
    { label: "on by default", applyLetterhead: undefined },
  ])(
    "stores the requested matter document with letterhead $label",
    async ({ applyLetterhead }) => {
      const draft = await compileLegalSourceDraftToDocx(
        "# Private letterhead source",
      );
      if (draft.status !== "ok") {
        expect.unreachable("Expected a legal draft");
      }
      const docx = (
        await validateLetterhead(new Uint8Array(draft.buffer))
      ).unwrap();
      const { tx } = buildTx();
      const { scopedDb } = createScopedDbMock(tx, {
        siblingRows: [],
        letterhead: { docx, revision: "a" },
      });
      const tools = createCreateWorkspaceDocumentTools({
        scopedDb,
        organizationId,
        userId,
        access,
        recordAuditEvent: async () => {},
        refRegistry: createChatRefRegistry(),
        createEntityFromBuffer: createEntityForTest,
      });
      const execute = tools[CREATE_MATTER_DOCUMENT_TOOL_NAME].execute;
      if (!execute) {
        expect.unreachable("Expected a server tool");
      }
      await execute(
        {
          title: "Loan Agreement",
          markdown,
          ...(applyLetterhead === false ? { applyLetterhead } : {}),
        },
        asTestRaw<Parameters<typeof execute>[1]>({}),
      );
      expect(fake.objects.size).toBe(1);
      const stored = [...fake.objects.values()].at(0);
      if (!stored) {
        expect.unreachable("Expected a saved file");
      }
      const zip = await readDocxZip(stored.bytes);
      const content = await zip.entry("word/document.xml")?.text();
      expect(content).toContain("Title Heading");
      expect(content).not.toContain("Private letterhead source");
      expect(content?.includes("footerReference")).toBe(
        applyLetterhead !== false,
      );
    },
  );

  for (const committed of [false, true]) {
    test(`starts extraction ${committed ? "once after commit" : "never after rollback"}`, async () => {
      const { tx } = buildTx();
      const { scopedDb } = createScopedDbMock(tx, { siblingRows: [] });
      const tools = createCreateWorkspaceDocumentTools({
        scopedDb,
        organizationId,
        userId,
        access,
        recordAuditEvent: async () => {},
        refRegistry: createChatRefRegistry(),
        createEntityFromBuffer: createEntityForTest,
      });
      const execute = tools[CREATE_MATTER_DOCUMENT_TOOL_NAME].execute;
      if (!execute) {
        expect.unreachable("Expected a server tool");
      }
      await withDeferredCommitEffects(
        async () => {
          await execute(
            { title: "Draft", markdown },
            asTestRaw<Parameters<typeof execute>[1]>({}),
          );
          expect(processExtractionMock).not.toHaveBeenCalled();
        },
        () => committed,
      );
      expect(processExtractionMock).toHaveBeenCalledTimes(committed ? 1 : 0);
    });
  }

  test("raises a chat tool error when the matter has no file property", async () => {
    const tx = {
      query: { properties: { findMany: async () => [] } },
      $count: async () => 0,
    };
    const { scopedDb } = createScopedDbMock(tx, { siblingRows: [] });
    const tools = createCreateWorkspaceDocumentTools({
      scopedDb,
      organizationId,
      userId,
      access,
      recordAuditEvent: async () => undefined,
      refRegistry: createChatRefRegistry(),
      createEntityFromBuffer: createEntityForTest,
    });
    const execute = tools[CREATE_MATTER_DOCUMENT_TOOL_NAME].execute;
    if (!execute) {
      throw new Error("create_matter_document must be server-executed");
    }

    // bun-types declares `.rejects.toThrow` as void, so awaiting it trips
    // type-aware lint; capture the rejection explicitly instead.
    const rejection = await Promise.allSettled([
      Promise.resolve(
        execute(
          { title: "Loan Agreement", markdown },
          asTestRaw<Parameters<typeof execute>[1]>({}),
        ),
      ),
    ]).then(([settlement]): unknown =>
      settlement.status === "fulfilled" ? null : settlement.reason,
    );
    expect(rejection).toBeInstanceOf(Error);
    expect(rejection instanceof Error ? rejection.message : "").toMatch(
      /missing a file property/iu,
    );
  });
  test.each([
    { reason: "capacity_exceeded", kind: "limit" },
    { reason: "key_conflict", kind: "limit" },
    { reason: "reservation_busy", kind: "limit" },
    { reason: "storage_unavailable", kind: "server-defect" },
  ] as const)(
    "surfaces $reason as a recoverable $kind tool failure",
    async ({ reason, kind }) => {
      const { scopedDb } = createScopedDbMock({});
      const failure = new OrganizationFileUsageError({
        reason,
        message: "File storage unavailable.",
      });
      const tools = createCreateWorkspaceDocumentTools({
        scopedDb,
        organizationId,
        userId,
        access,
        recordAuditEvent: async () => undefined,
        refRegistry: createChatRefRegistry(),
        createEntityFromBuffer: async () => Result.err(failure),
      });
      const execute = tools[CREATE_MATTER_DOCUMENT_TOOL_NAME].execute;
      expect(execute).toBeDefined();
      if (!execute) {
        return;
      }
      const rejection = await rejectionOf(
        Promise.resolve(
          execute(
            { title: "Loan Agreement", markdown },
            asTestRaw<Parameters<typeof execute>[1]>({}),
          ),
        ),
      );
      expect(rejection).toBeInstanceOf(ChatToolError);
      expect(rejection).toEqual(
        expect.objectContaining({
          kind,
          message: failure.message,
          cause: failure,
        }),
      );
    },
  );
});
