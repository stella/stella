import { panic, Result } from "better-result";
import {
  afterAll,
  describe,
  expect,
  setDefaultTimeout,
  spyOn,
  test,
} from "bun:test";
import { and, count, desc, eq, inArray, sql } from "drizzle-orm";

import {
  API_FILE_SECURITY_REJECTED_ERROR_CODE,
  DOCUMENT_UPLOAD_PUT_TIMEOUT_MS,
  FILE_SECURITY_REMEDIATION,
  FINALIZE_CLAIM_TIMEOUT_MS,
} from "@stll/api-contract";
import type { ApiFileSecurityRejectionDetails } from "@stll/api-contract";
import { UNSCANNED_CONTENT_WARNING } from "@stll/api-contract/file-scan-warnings";
import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import { ZipArchive } from "@stll/docx-core/zip";
import { ATTACHED_TEMPLATE_SECURITY_RULE } from "@stll/docx-utils";
import { sha256Hex as hashSha256Hex } from "@stll/sha256/node";
import { rejectionOf, settledWithin, WaitTimeoutError } from "@stll/test-kit";
import { createTestState } from "@stll/test-state";

import {
  bufferObjectCleanupIntents,
  documentProcessingRuns,
  documentUnderstandingRecords,
  entityVersions,
  extractedContent,
  fields,
  legalHolds,
  pendingUploads,
  searchDocuments,
} from "@/api/db/schema";
import { createSafeDb, createScopedDb } from "@/api/db/scoped";
import { env } from "@/api/env";
import { envBase } from "@/api/env-base";
import type { ApiRoutePath } from "@/api/http/api-route-types";
import { createSafeId, type SafeId, toSafeId } from "@/api/lib/branded-types";
import { reconcileBufferObjectCleanupIntents } from "@/api/lib/buffer-intent-reconciliation";
import { processDocumentProcessingRun } from "@/api/lib/document-processing-queue";
import { installHermeticOrganizationFileDeletionDb } from "@/api/lib/files/organization-file-deletion-db";
import { readPdfPageTexts } from "@/api/lib/files/pdf-page-text";
import { FILE_SIZE_LIMIT_BYTES, LIMITS } from "@/api/lib/limits";
import { DOCUMENT_BYTES_ADMISSION } from "@/api/lib/load/document-bytes-admission";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import {
  legacyTmpUploadKey,
  PRESIGN_URL_EXPIRY_SECONDS,
} from "@/api/lib/uploads/runtime";
import { eicarTestFile } from "@/api/tests/fixtures/eicar";
import { makeZipArchive } from "@/api/tests/fixtures/zip-archive";
import { createApprovalHarness } from "@/api/tests/helpers/chat-approval-harness";
import { installScriptedProvider } from "@/api/tests/helpers/chat-scripted-provider";
import { docxWithMarkers } from "@/api/tests/helpers/docx-with-markers";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import type { FakeS3 } from "@/api/tests/helpers/fake-s3";
import { createTestOrgAISettingsGetter } from "@/api/tests/helpers/handler-context";
import { largeDocx } from "@/api/tests/helpers/large-ooxml";
import { largeScannedPdf } from "@/api/tests/helpers/large-pdf";
import {
  executeRowsDatabase,
  executeRowsSafeDb,
  executeRowsScopedDb,
} from "@/api/tests/helpers/pglite-rows-scoped-db";
import { installRecordingLogger } from "@/api/tests/helpers/recording-telemetry";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { holdFreeFileDeletionDb } from "@/api/tests/hold-free-file-deletion-db";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import type { TestDatabase } from "@/api/tests/security/test-utils";

import presignUpload from "./create";
import abortUpload from "./delete";
import reserveTree from "./entity-create-tree";
import finalizeUpload from "./update";

const testState = createTestState({ file: import.meta.path, config: env });

setDefaultTimeout(120_000);

type PresignCtx = Parameters<typeof presignUpload.handler>[0];
type ReserveTreeCtx = Parameters<typeof reserveTree.handler>[0];
type AbortCtx = Parameters<typeof abortUpload.handler>[0];
type FinalizeCtx = Parameters<typeof finalizeUpload.handler>[0];

let testDb: TestDatabase;
let ids: TestIds;
// The URL is signed by the real presigner and the bytes are PUT to the real
// store, so the key the API mints is the key the object lands under and the
// abort cleanup is observable in the store rather than on a spy.
let fake: FakeS3;

const seededUploadIds: SafeId<"pendingUpload">[] = [];
const ATTACHED_TEMPLATE_MESSAGE =
  "Document contains an external Word template link (potential template injection)";
const ATTACHED_TEMPLATE_REJECTION_MESSAGE = `File rejected by security rule ${ATTACHED_TEMPLATE_SECURITY_RULE}: ${ATTACHED_TEMPLATE_MESSAGE}`;

const makeAttachedTemplateDocx = async (): Promise<Uint8Array> => {
  const zip = new ZipArchive();
  zip.set(
    "[Content_Types].xml",
    '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
      '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
      '<Default Extension="xml" ContentType="application/xml"/>' +
      '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>' +
      "</Types>",
  );
  zip.set(
    "word/document.xml",
    '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"/>',
  );
  zip.set(
    "word/settings.xml",
    '<w:settings xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" ' +
      'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
      '<w:attachedTemplate r:id="rId1"/></w:settings>',
  );
  zip.set(
    "word/_rels/settings.xml.rels",
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="rId1" ' +
      'Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/attachedTemplate" ' +
      'Target="file:///C:/Templates/Contract.dotx" TargetMode="External"/>' +
      "</Relationships>",
  );
  return await zip.generate();
};

testState.beforeAll(async () => {
  fake = startFakeS3();
  const fixture = await getRlsFixture();
  testDb = fixture.testDb;
  ids = fixture.ids;
});

afterAll(async () => {
  try {
    fake.stop();
    if (seededUploadIds.length > 0) {
      await testDb
        .delete(pendingUploads)
        .where(inArray(pendingUploads.id, seededUploadIds));
    }
  } finally {
    await releaseRlsFixture();
  }
});

describe("presigned upload mutation flow", () => {
  test("a DOCX uploaded through create and finalize is cited by chat after extraction", async () => {
    const bytes = await docxWithMarkers([
      "API upload citation proof: the renewal date is 20 October 2030",
    ]);
    const presignResult = await presignUpload.handler(
      asTestRaw<PresignCtx>(
        createContext({
          body: {
            purpose: "entity_version",
            entityId: ids.entityA1,
            name: "api-upload-citation-proof.docx",
            mimeType: DOCX_MIME_TYPE,
            size: bytes.byteLength,
            sha256Hex: hashSha256Hex(bytes),
          },
          workspaceId: ids.wsA1,
          organizationId: ids.orgA,
          userId: ids.userA1,
        }),
      ),
    );
    const uploadId = getUploadId(presignResult);
    seededUploadIds.push(uploadId);
    const grant = readPresignedUpload(presignResult);
    expect(
      await fetch(grant.url, {
        method: "PUT",
        body: bytes,
        headers: grant.headers,
      }),
    ).toMatchObject({ status: 200 });

    const finalized = await finalizeUpload.handler(
      asTestRaw<FinalizeCtx>(
        createContext({
          params: { workspaceId: ids.wsA1, uploadId },
          workspaceId: ids.wsA1,
          organizationId: ids.orgA,
          userId: ids.userA1,
        }),
      ),
    );
    if (!("finalizedResult" in finalized)) {
      throw new Error(`Upload did not finalize: ${JSON.stringify(finalized)}`);
    }
    const result = finalized.finalizedResult;
    if (result.type !== "entity_version") {
      throw new Error(`Expected an entity version, received ${result.type}`);
    }

    const run = (
      await testDb
        .select({ id: documentProcessingRuns.id })
        .from(documentProcessingRuns)
        .where(
          and(
            eq(documentProcessingRuns.entityId, ids.entityA1),
            eq(documentProcessingRuns.entityVersionId, result.entityVersionId),
          ),
        )
        .orderBy(desc(documentProcessingRuns.createdAt))
        .limit(1)
    ).at(0);
    expect(run).toBeDefined();
    await processDocumentProcessingRun(
      executeRowsDatabase(testDb),
      run!.id,
      new AbortController().signal,
    );
    expect(
      await testDb
        .select({ entityId: extractedContent.entityId })
        .from(extractedContent)
        .where(eq(extractedContent.entityId, ids.entityA1)),
    ).toEqual([{ entityId: ids.entityA1 }]);
    expect(
      (
        await testDb
          .select({ text: searchDocuments.searchableText })
          .from(searchDocuments)
          .where(eq(searchDocuments.entityId, ids.entityA1))
      ).at(0)?.text,
    ).toContain("API upload citation proof");
    // The run recorded the file's structure before it completed.
    expect(
      await testDb
        .select({
          structureSource: documentUnderstandingRecords.structureSource,
        })
        .from(documentUnderstandingRecords)
        .where(
          eq(
            documentUnderstandingRecords.entityVersionId,
            result.entityVersionId,
          ),
        ),
    ).toEqual([{ structureSource: "native" }]);

    const fileField = (
      await testDb
        .select({ id: fields.id })
        .from(fields)
        .where(eq(fields.entityVersionId, result.entityVersionId))
        .limit(1)
    ).at(0);
    expect(fileField).toBeDefined();
    const scopedDb = executeRowsScopedDb(
      createScopedDb(testDb, [ids.wsA1], ids.orgA, ids.userA1),
    );
    const safeDb = executeRowsSafeDb(
      createSafeDb(testDb, [ids.wsA1], ids.orgA, ids.userA1),
    );
    const harness = createApprovalHarness({
      model: installScriptedProvider({ testState }),
      ids,
      safeDb,
      scopedDb,
      sources: { contextMatterIds: [ids.wsA1] },
      testDb,
    });
    const threadId = toSafeId<"chatThread">(Bun.randomUUIDv7());
    try {
      harness.script(threadId, [
        {
          finishReason: "stop",
          text: "The renewal date is [20 October 2030](#folio:api-upload-citation-proof).",
          type: "text",
        },
      ]);
      expect(
        await harness.send(
          harness.sendContext({
            activeFile: {
              entityId: ids.entityA1,
              fileFieldId: fileField!.id,
              fileName: result.fileName,
              supportsDocxEdits: false,
            },
            message: {
              id: toSafeId<"chatMessage">(Bun.randomUUIDv7()),
              parts: [{ content: "When is the renewal date?", type: "text" }],
              role: "user",
            },
            runId: `run-${Bun.randomUUIDv7()}`,
            threadId,
          }),
          { readAfterSettling: true },
        ),
      ).toEqual({ status: "streamed" });
      const answer = await harness.lastAssistant(threadId);
      expect(
        answer.parts.some(
          (part) =>
            part.type === "text" &&
            part.content.includes("[20 October 2030](#folio:"),
        ),
      ).toBe(true);
    } finally {
      await harness.close();
    }
  });

  test.each([
    { route: "one file", stated: "Alfa s.r.o..docx", stored: "Alfa s.r.o" },
    { route: "a folder", stated: "Beta s.r.o..docx", stored: "Beta s.r.o" },
  ])(
    "a document named after a company, sent as $route without a type, is stored as Word",
    async ({ route, stated, stored }) => {
      const bytes = await docxWithMarkers(["Lease"]);
      const caller = {
        workspaceId: ids.wsA1,
        organizationId: ids.orgA,
        userId: ids.userA1,
      };
      const file = {
        name: stated,
        mimeType: "application/octet-stream",
        size: bytes.byteLength,
        sha256Hex: hashSha256Hex(bytes),
      };
      const presign = async (): Promise<unknown> => {
        if (route === "one file") {
          return await presignUpload.handler(
            asTestRaw<PresignCtx>(
              createContext({
                ...caller,
                body: {
                  purpose: "entity_create",
                  propertyId: ids.filePropertyA1,
                  ...file,
                },
              }),
            ),
          );
        }
        const tree = await reserveTree.handler(
          asTestRaw<ReserveTreeCtx>(
            createContext({
              ...caller,
              body: {
                propertyId: ids.filePropertyA1,
                directories: [],
                files: [{ key: "0", ...file }],
              },
            }),
          ),
        );
        return "files" in tree ? tree.files.at(0) : tree;
      };
      const reserved = await presign();
      const uploadId = getUploadId(reserved);
      seededUploadIds.push(uploadId);
      const grant = readPresignedUpload(reserved);
      const put = await fetch(grant.url, {
        method: "PUT",
        body: bytes,
        headers: grant.headers,
      });
      expect(put.status).toBe(200);

      const finalized = await finalizeUpload.handler(
        asTestRaw<FinalizeCtx>(
          createContext({
            ...caller,
            params: { workspaceId: ids.wsA1, uploadId },
          }),
        ),
      );
      if (
        !("finalizedResult" in finalized) ||
        finalized.finalizedResult.type !== "entity_create"
      ) {
        throw new Error(
          `Upload did not finalize: ${JSON.stringify(finalized)}`,
        );
      }
      const contents = await testDb
        .select({ content: fields.content })
        .from(fields)
        .innerJoin(
          entityVersions,
          eq(fields.entityVersionId, entityVersions.id),
        )
        .where(eq(entityVersions.entityId, finalized.finalizedResult.entityId));
      expect(contents.map(({ content }) => content)).toEqual([
        expect.objectContaining({
          fileName: `${stored}.docx`,
          mimeType: DOCX_MIME_TYPE,
        }),
      ]);
    },
  );

  test("presigns an agent skill for an authorized owner", async () => {
    const presignResult = await presignUpload.handler(
      asTestRaw<PresignCtx>(
        createContext({
          body: {
            purpose: "agent_skill",
            scope: "private",
            name: "review.skill.md",
            mimeType: "text/markdown",
            size: 12,
            sha256Hex:
              "cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc",
          },
          workspaceId: ids.wsA1,
          organizationId: ids.orgA,
          userId: ids.userA1,
        }),
      ),
    );
    const uploadId = getUploadId(presignResult);
    seededUploadIds.push(uploadId);

    expect(
      await testDb.query.pendingUploads.findFirst({
        where: { id: { eq: uploadId } },
        columns: { purpose: true, purposeData: true, status: true },
      }),
    ).toEqual({
      purpose: "agent_skill",
      purposeData: { type: "agent_skill", scope: "private" },
      status: "pending",
    });
  });

  test("persists upload intent, aborts it, then replays the terminal rejection on finalize", async () => {
    // The store checks the body against the digest the grant commits to.
    const staged = new TextEncoder().encode("twelve bytes");
    const body = {
      purpose: "entity_version" as const,
      entityId: ids.entityA1,
      name: "evidence.pdf",
      mimeType: "application/pdf",
      size: staged.byteLength,
      sha256Hex: hashSha256Hex(staged),
    };

    const presignResult = await presignUpload.handler(
      asTestRaw<PresignCtx>(
        createContext({
          body,
          workspaceId: ids.wsA1,
          organizationId: ids.orgA,
          userId: ids.userA1,
        }),
      ),
    );
    const uploadId = getUploadId(presignResult);
    seededUploadIds.push(uploadId);

    expect(
      await testDb.query.pendingUploads.findFirst({
        where: { id: { eq: uploadId } },
        columns: {
          declaredName: true,
          purpose: true,
          status: true,
          workspaceId: true,
        },
      }),
    ).toMatchObject({
      declaredName: "evidence.pdf",
      purpose: "entity_version",
      status: "pending",
      workspaceId: ids.wsA1,
    });

    // Step 2 of the flow, against the real store: the client PUTs the bytes
    // to the URL the API signed, with the headers it committed to.
    const grant = readPresignedUpload(presignResult);
    const put = await fetch(grant.url, {
      method: "PUT",
      body: staged,
      headers: grant.headers,
    });
    expect(put.status).toBe(200);
    const stagedKey = new URL(grant.url).pathname.slice(
      `/${envBase.S3_BUCKET}/`.length,
    );
    expect(fake.objects.get(`${envBase.S3_BUCKET}/${stagedKey}`)).toMatchObject(
      { contentType: "application/pdf" },
    );
    // A pre-scoped-signing row would have staged under the legacy key; the
    // abort has to reclaim that slot too.
    fake.put(envBase.S3_BUCKET, legacyTmpUploadKey(uploadId), "stale bytes");

    const abortResult = await abortUpload.handler(
      asTestRaw<AbortCtx>(
        createContext({
          params: { workspaceId: ids.wsA1, uploadId },
          workspaceId: ids.wsA1,
          organizationId: ids.orgA,
          userId: ids.userA1,
        }),
      ),
    );

    expect(abortResult).toEqual({ ok: true });
    expect(
      await testDb.query.pendingUploads.findFirst({
        where: { id: { eq: uploadId } },
        columns: { rejectReason: true, status: true },
      }),
    ).toEqual({
      rejectReason: "Aborted by client",
      status: "rejected",
    });
    // Both staging slots the upload could occupy are back.
    expect(
      [...fake.objects.keys()].filter((key) => key.includes(uploadId)),
    ).toEqual([]);

    const finalizeResult = await finalizeUpload.handler(
      asTestRaw<FinalizeCtx>(
        createContext({
          params: { workspaceId: ids.wsA1, uploadId },
          workspaceId: ids.wsA1,
          organizationId: ids.orgA,
          userId: ids.userA1,
        }),
      ),
    );

    expect(finalizeResult).toEqual({
      code: 422,
      response: { message: "Aborted by client" },
    });
  });

  test("replays structured file-security rejection details after finalize", async () => {
    const bytes = await makeAttachedTemplateDocx();
    const presignResult = await presignUpload.handler(
      asTestRaw<PresignCtx>(
        createContext({
          body: {
            purpose: "entity_version",
            entityId: ids.entityA1,
            name: "attached-template.docx",
            mimeType: DOCX_MIME_TYPE,
            size: bytes.byteLength,
            sha256Hex: hashSha256Hex(bytes),
          },
          workspaceId: ids.wsA1,
          organizationId: ids.orgA,
          userId: ids.userA1,
        }),
      ),
    );
    const uploadId = getUploadId(presignResult);
    seededUploadIds.push(uploadId);

    const grant = readPresignedUpload(presignResult);
    const staged = await fetch(grant.url, {
      method: "PUT",
      body: bytes,
      headers: grant.headers,
    });
    expect(staged.status).toBe(200);

    const finalizeContext = () =>
      asTestRaw<FinalizeCtx>(
        createContext({
          params: { workspaceId: ids.wsA1, uploadId },
          workspaceId: ids.wsA1,
          organizationId: ids.orgA,
          userId: ids.userA1,
        }),
      );
    const firstFinalize = await finalizeUpload.handler(finalizeContext());
    const replayedFinalize = await finalizeUpload.handler(finalizeContext());
    const rejectionDetails = {
      code: API_FILE_SECURITY_REJECTED_ERROR_CODE,
      hint: "Remove the attached Word template link and its source reference, then upload the sanitized copy.",
      issues: [
        {
          code: ATTACHED_TEMPLATE_SECURITY_RULE,
          message: ATTACHED_TEMPLATE_MESSAGE,
          path: "file",
          remediation: FILE_SECURITY_REMEDIATION.removeAttachedTemplate,
        },
      ],
    } satisfies ApiFileSecurityRejectionDetails;

    expect(firstFinalize).toEqual({
      code: 422,
      response: {
        message: ATTACHED_TEMPLATE_REJECTION_MESSAGE,
        ...rejectionDetails,
      },
    });
    expect(replayedFinalize).toEqual(firstFinalize);
    expect(
      await testDb.query.pendingUploads.findFirst({
        where: { id: { eq: uploadId } },
        columns: { rejectReason: true, rejectionDetails: true, status: true },
      }),
    ).toEqual({
      rejectReason: ATTACHED_TEMPLATE_REJECTION_MESSAGE,
      rejectionDetails,
      status: "rejected",
    });
    expect(
      [...fake.objects.keys()].filter((key) => key.includes(uploadId)),
    ).toEqual([]);
  });

  test("does not claim an upload while it waits for finalize admission", async () => {
    const recording = installRecordingLogger();
    try {
      const bytes = await makeAttachedTemplateDocx();
      const presignResult = await presignUpload.handler(
        asTestRaw<PresignCtx>(
          createContext({
            body: {
              purpose: "entity_version",
              entityId: ids.entityA1,
              name: "admission-wait.docx",
              mimeType: DOCX_MIME_TYPE,
              size: bytes.byteLength,
              sha256Hex: hashSha256Hex(bytes),
            },
            workspaceId: ids.wsA1,
            organizationId: ids.orgA,
            userId: ids.userA1,
          }),
        ),
      );
      const uploadId = getUploadId(presignResult);
      seededUploadIds.push(uploadId);
      const grant = readPresignedUpload(presignResult);
      const staged = await fetch(grant.url, {
        method: "PUT",
        body: bytes,
        headers: grant.headers,
      });
      expect(staged.status).toBe(200);

      // Fill the whole budget so the finalization below has to wait.
      const holdBudget = await DOCUMENT_BYTES_ADMISSION.acquire(
        LIMITS.documentBytesInFlight,
        0,
      );
      if (holdBudget === null) {
        throw new Error(
          "Expected the idle admission budget to admit the hold.",
        );
      }
      let finalizeSettled = false;
      const finalizing = finalizeUpload
        .handler(
          asTestRaw<FinalizeCtx>(
            createContext({
              params: { workspaceId: ids.wsA1, uploadId },
              workspaceId: ids.wsA1,
              organizationId: ids.orgA,
              userId: ids.userA1,
            }),
          ),
        )
        .finally(() => {
          finalizeSettled = true;
        });

      try {
        expect(
          await rejectionOf(
            settledWithin(finalizing, {
              description: "finalizeUpload to bypass held admission gate",
              timeoutMs: 200, // timeout: bounded window asserting finalize stays blocked on admission gate
            }),
          ),
        ).toBeInstanceOf(WaitTimeoutError);
        expect(finalizeSettled).toBe(false);
        expect(
          recording.records.filter(
            ({ message }) => message === "uploads.finalize_admitted",
          ),
        ).toEqual([]);
        expect(
          await testDb.query.pendingUploads.findFirst({
            where: { id: { eq: uploadId } },
            columns: {
              claimedAt: true,
              claimedByRequestId: true,
              status: true,
            },
          }),
        ).toEqual({
          claimedAt: null,
          claimedByRequestId: null,
          status: "pending",
        });
      } finally {
        holdBudget();
      }

      const finalized = await finalizing;
      expect(finalized).toMatchObject({ code: 422 });
      expect(DOCUMENT_BYTES_ADMISSION.inUseBytes()).toBe(0);
      expect(
        recording.records.filter(
          ({ message }) => message === "uploads.finalize_admitted",
        ),
      ).toEqual([
        {
          severityText: "INFO",
          message: "uploads.finalize_admitted",
          attributes: {
            declaredBytes: bytes.byteLength,
            inFlightBytes: bytes.byteLength,
          },
        },
      ]);

      // The stored result replays at once even while the budget is full.
      const holdAgain = await DOCUMENT_BYTES_ADMISSION.acquire(
        LIMITS.documentBytesInFlight,
        0,
      );
      if (holdAgain === null) {
        throw new Error(
          "Expected the idle admission budget to admit the hold.",
        );
      }
      const replayAdmissions = spyOn(DOCUMENT_BYTES_ADMISSION, "acquire");
      try {
        const replayed = await finalizeUpload.handler(
          asTestRaw<FinalizeCtx>(
            createContext({
              params: { workspaceId: ids.wsA1, uploadId },
              workspaceId: ids.wsA1,
              organizationId: ids.orgA,
              userId: ids.userA1,
            }),
          ),
        );
        expect(replayed).toEqual(finalized);
        expect(replayAdmissions).not.toHaveBeenCalled();
        expect(
          recording.records.filter(
            ({ message }) => message === "uploads.finalize_admitted",
          ),
        ).toHaveLength(1);
      } finally {
        replayAdmissions.mockRestore();
        holdAgain();
      }
    } finally {
      recording.restore();
    }
  });

  test("rejects a rule match deep inside a large document and stores nothing", async () => {
    const bytes = await largeDocx({
      trailer:
        "<w:p><w:r><w:instrText>DDEAUTO marker</w:instrText></w:r></w:p>",
    });
    const presignResult = await presignUpload.handler(
      asTestRaw<PresignCtx>(
        createContext({
          body: {
            purpose: "entity_version",
            entityId: ids.entityA1,
            name: "large.docx",
            mimeType: DOCX_MIME_TYPE,
            size: bytes.byteLength,
            sha256Hex: hashSha256Hex(bytes),
          },
          workspaceId: ids.wsA1,
          organizationId: ids.orgA,
          userId: ids.userA1,
        }),
      ),
    );
    const uploadId = getUploadId(presignResult);
    seededUploadIds.push(uploadId);

    const grant = readPresignedUpload(presignResult);
    const staged = await fetch(grant.url, {
      method: "PUT",
      body: bytes,
      headers: grant.headers,
    });
    expect(staged.status).toBe(200);

    const finalized = await finalizeUpload.handler(
      asTestRaw<FinalizeCtx>(
        createContext({
          params: { workspaceId: ids.wsA1, uploadId },
          workspaceId: ids.wsA1,
          organizationId: ids.orgA,
          userId: ids.userA1,
        }),
      ),
    );

    expect(finalized).toMatchObject({
      code: 422,
      response: {
        code: API_FILE_SECURITY_REJECTED_ERROR_CODE,
        issues: [{ code: "ooxml_dde", path: "file" }],
      },
    });
    expect(
      await testDb.query.pendingUploads.findFirst({
        where: { id: { eq: uploadId } },
        columns: { status: true },
      }),
    ).toEqual({ status: "rejected" });
    expect(
      [...fake.objects.keys()].filter((key) => key.includes(uploadId)),
    ).toEqual([]);
  });

  test("stores a ZIP with a password-protected file, with the warning that it was not scanned", async () => {
    const bytes = makeZipArchive([
      { name: "letters/locked.pdf", data: "Locked letter", flags: 0x00_01 },
      { name: "letters/readme.txt", data: "Readable notes" },
    ]);
    const presignResult = await presignZip("protected.zip", bytes);
    const uploadId = getUploadId(presignResult);
    await stageBytes(presignResult, bytes);

    const finalized = await finalizeUpload.handler(
      asTestRaw<FinalizeCtx>(
        createContext({
          params: { workspaceId: ids.wsA1, uploadId },
          workspaceId: ids.wsA1,
          organizationId: ids.orgA,
          userId: ids.userA1,
        }),
      ),
    );
    if (!("finalizedResult" in finalized)) {
      throw new Error(`Upload did not finalize: ${JSON.stringify(finalized)}`);
    }
    const result = finalized.finalizedResult;
    if (result.type !== "entity_version") {
      throw new Error(`Expected an entity version, received ${result.type}`);
    }

    const stored = await testDb
      .select({ content: fields.content })
      .from(fields)
      .where(eq(fields.entityVersionId, result.entityVersionId));
    expect(stored.filter(({ content }) => content.type === "file")).toEqual([
      {
        content: expect.objectContaining({
          type: "file",
          fileName: "entityA1.zip",
          uploadedFileName: "protected.zip",
          scanWarnings: [UNSCANNED_CONTENT_WARNING.encrypted],
        }),
      },
    ]);
  });

  test("refuses a ZIP whose readable file is malware although another is password-protected", async () => {
    const bytes = makeZipArchive([
      { name: "letters/locked.pdf", data: "Locked letter", flags: 0x00_01 },
      { name: "tools/readme.txt", data: eicarTestFile() },
    ]);
    const presignResult = await presignZip("mixed.zip", bytes);
    const uploadId = getUploadId(presignResult);
    await stageBytes(presignResult, bytes);

    const finalized = await finalizeAsOwner(uploadId);

    expect(finalized).toMatchObject({
      code: 422,
      response: {
        code: API_FILE_SECURITY_REJECTED_ERROR_CODE,
        issues: [{ code: "eicar_test_file", path: "file" }],
      },
    });
    expect(await uploadStatus(uploadId)).toBe("rejected");
    expect(
      [...fake.objects.keys()].filter((key) => key.includes(uploadId)),
    ).toEqual([]);
  });

  test("does not let workspace A abort workspace B upload IDs", async () => {
    const uploadId = createSafeId<"pendingUpload">();
    await testDb.insert(pendingUploads).values({
      id: uploadId,
      organizationId: ids.orgB,
      workspaceId: ids.wsB1,
      userId: ids.userB1,
      purpose: "entity_version",
      purposeData: { type: "entity_version", entityId: ids.entityB1 },
      declaredName: "tenant-b.pdf",
      declaredMime: "application/pdf",
      declaredSize: 12,
      declaredSha256:
        "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      status: "pending",
      expiresAt: new Date(Date.now() + 60_000),
      createdAt: new Date(),
    });
    seededUploadIds.push(uploadId);

    const result = await abortUpload.handler(
      asTestRaw<AbortCtx>(
        createContext({
          params: { workspaceId: ids.wsA1, uploadId },
          workspaceId: ids.wsA1,
          organizationId: ids.orgA,
          userId: ids.userA1,
        }),
      ),
    );

    expect(result).toEqual({
      code: 404,
      response: { message: "Upload not found" },
    });
    expect(
      await testDb
        .select({ status: pendingUploads.status })
        .from(pendingUploads)
        .where(eq(pendingUploads.id, uploadId)),
    ).toEqual([{ status: "pending" }]);
  });
});

/** Holds the document of the upload's matter while `run` runs. */
const whileDocumentHeld = async (run: () => Promise<void>) => {
  const id = createSafeId<"legalHold">();
  await testDb.insert(legalHolds).values({
    id,
    organizationId: ids.orgA,
    scopeType: "entity",
    entityId: ids.entityA1,
    placedBy: ids.userA1,
    reason: "Preserve matter evidence",
  });
  // Deletions fence on the database that has the hold, not on the hold-free
  // one a hermetic process starts with.
  installHermeticOrganizationFileDeletionDb(asTestRaw(testDb));
  try {
    await run();
  } finally {
    installHermeticOrganizationFileDeletionDb(holdFreeFileDeletionDb);
    await testDb.delete(legalHolds).where(eq(legalHolds.id, id));
  }
};

const abortAsOwner = async (uploadId: SafeId<"pendingUpload">) =>
  await abortUpload.handler(
    asTestRaw<AbortCtx>(
      createContext({
        params: { workspaceId: ids.wsA1, uploadId },
        workspaceId: ids.wsA1,
        organizationId: ids.orgA,
        userId: ids.userA1,
      }),
    ),
  );

const isStored = (key: string) =>
  fake.objects.has(`${envBase.S3_BUCKET}/${key}`);

/** The cleanup the key still owes, run as the scheduler does once it is due. */
const runOwedCleanup = async (key: string) => {
  const owed = await testDb
    .select({ id: bufferObjectCleanupIntents.id })
    .from(bufferObjectCleanupIntents)
    .where(eq(bufferObjectCleanupIntents.objectKey, key));
  await reconcileBufferObjectCleanupIntents({
    safeDb: executeRowsSafeDb(async (run: (tx: unknown) => Promise<unknown>) =>
      Result.ok(await testDb.transaction(async (tx) => await run(tx))),
    ),
    limit: 100,
  });
  return owed.length;
};

describe("an ended upload in a held matter", () => {
  test("an aborted upload keeps its file until the hold ends", async () => {
    const { stagedKey, uploadId } = await stageDocxVersion("held-abort.docx");
    await whileDocumentHeld(async () => {
      expect(await abortAsOwner(uploadId)).toEqual({ ok: true });
      expect(await uploadStatus(uploadId)).toBe("rejected");
      expect(isStored(stagedKey)).toBe(true);
    });
    expect(await runOwedCleanup(stagedKey)).toBe(1);
    expect(isStored(stagedKey)).toBe(false);
  });

  test("a rejected file stays until the hold ends, and nobody can take it up", async () => {
    const bytes = await makeAttachedTemplateDocx();
    const presigned = await presignDocxVersion("held-rejected.docx", bytes);
    const uploadId = getUploadId(presigned);
    const stagedKey = new URL(
      readPresignedUpload(presigned).url,
    ).pathname.slice(`/${envBase.S3_BUCKET}/`.length);
    await stageBytes(presigned, bytes);
    const versions = await versionCount(ids.entityA1);
    await whileDocumentHeld(async () => {
      const refused = await finalizeAsOwner(uploadId);
      expect(refused).toMatchObject({
        code: 422,
        response: { code: API_FILE_SECURITY_REJECTED_ERROR_CODE },
      });
      expect(isStored(stagedKey)).toBe(true);
      const reads = fake.requests.length;
      expect(await finalizeAsOwner(uploadId)).toEqual(refused);
      expect(fake.requests).toHaveLength(reads);
      expect(await versionCount(ids.entityA1)).toBe(versions);
    });
    expect(await runOwedCleanup(stagedKey)).toBe(1);
    expect(isStored(stagedKey)).toBe(false);
  });
});

describe("presigned upload finalize lifecycle", () => {
  test("finalizes an upload whose PUT ran from its URL's expiry to the longest client PUT", async () => {
    const { uploadId } = await stageDocxVersion("long-put.docx");
    // The PUT started just before the URL expired and ran for the full
    // client budget: shift the reservation back by exactly that much.
    const elapsedMs =
      PRESIGN_URL_EXPIRY_SECONDS * 1000 + DOCUMENT_UPLOAD_PUT_TIMEOUT_MS;
    await testDb
      .update(pendingUploads)
      .set({
        createdAt: sql`${pendingUploads.createdAt} - ${elapsedMs} * interval '1 millisecond'`,
        expiresAt: sql`${pendingUploads.expiresAt} - ${elapsedMs} * interval '1 millisecond'`,
      })
      .where(eq(pendingUploads.id, uploadId));

    const finalized = await finalizeAsOwner(uploadId);

    expect(finalized).toHaveProperty("finalizedResult.type", "entity_version");
    expect(await uploadStatus(uploadId)).toBe("finalized");
  });

  test("a scanned PDF past the former 50 MiB cap finalizes through the presigned route and parses", async () => {
    const text = "Inquiry bundle exhibit 14";
    const bytes = await largeScannedPdf({ minBytes: 51 * 1024 * 1024, text });
    expect(bytes.byteLength).toBeLessThanOrEqual(
      FILE_SIZE_LIMIT_BYTES.document,
    );
    const presignResult = await presignUpload.handler(
      asTestRaw<PresignCtx>(
        createContext({
          body: {
            purpose: "entity_version",
            entityId: ids.entityA1,
            name: "inquiry-bundle.pdf",
            mimeType: "application/pdf",
            size: bytes.byteLength,
            sha256Hex: hashSha256Hex(bytes),
          },
          workspaceId: ids.wsA1,
          organizationId: ids.orgA,
          userId: ids.userA1,
        }),
      ),
    );
    const uploadId = getUploadId(presignResult);
    seededUploadIds.push(uploadId);
    const grant = readPresignedUpload(presignResult);
    const staged = await fetch(grant.url, {
      method: "PUT",
      body: bytes,
      headers: grant.headers,
    });
    expect(staged.status).toBe(200);

    const finalized = await finalizeAsOwner(uploadId);

    expect(finalized).toHaveProperty("finalizedResult.type", "entity_version");
    expect(await uploadStatus(uploadId)).toBe("finalized");
    // The promoted object is the whole file, and the reader parses it.
    const stored = [...fake.objects.entries()].find(
      ([key, object]) =>
        !key.includes(uploadId) && object.bytes.byteLength === bytes.byteLength,
    );
    if (stored === undefined) {
      throw new Error("The finalized PDF was not promoted to its final key");
    }
    const pages = await readPdfPageTexts({ bytes: stored[1].bytes });
    expect(pages.map((page) => page.text.trim())).toEqual([text]);
  });

  test("a recovery upload cannot replace the file in another column", async () => {
    const before = await versionCount(ids.entityA1);
    const { uploadId } = await stageDocxVersion(
      "recovery.docx",
      createSafeId<"property">(),
    );
    expect(await finalizeAsOwner(uploadId)).toMatchObject({
      code: 400,
      response: { message: "Entity has no file field" },
    });
    expect(await uploadStatus(uploadId)).toBe("rejected");
    expect(await versionCount(ids.entityA1)).toBe(before);
  });

  test("an edit of an older version is refused before an upload is reserved", async () => {
    const source = await testDb.query.entities.findFirst({
      where: { id: { eq: ids.entityA1 } },
      columns: { currentVersionId: true },
    });
    if (!source?.currentVersionId) {
      panic("Missing current document version");
    }
    const { uploadId } = await stageDocxVersion("updated.docx");
    expect(await finalizeAsOwner(uploadId)).toHaveProperty(
      "finalizedResult.type",
      "entity_version",
    );
    const name = "edited-older-version.pdf";
    const result = await presignUpload.handler(
      asTestRaw<PresignCtx>(
        createContext({
          body: {
            purpose: "entity_version",
            entityId: ids.entityA1,
            expectedCurrentVersionId: source.currentVersionId,
            name,
            mimeType: "application/pdf",
            size: 12,
            sha256Hex: hashSha256Hex("older source"),
          },
          workspaceId: ids.wsA1,
          organizationId: ids.orgA,
          userId: ids.userA1,
        }),
      ),
    );
    expect(result).toMatchObject({
      code: 409,
      response: { code: "version_conflict" },
    });
    expect(
      await testDb.query.pendingUploads.findFirst({
        where: { workspaceId: { eq: ids.wsA1 }, declaredName: { eq: name } },
        columns: { id: true },
      }),
    ).toBeUndefined();
  });

  test("a later finalize cannot replace a version saved during the upload", async () => {
    const earlier = await stageDocxVersion("earlier.docx");
    const newer = await stageDocxVersion("newer.docx");
    expect(await finalizeAsOwner(newer.uploadId)).toHaveProperty(
      "finalizedResult.type",
      "entity_version",
    );
    const acceptedCount = await versionCount(ids.entityA1);
    for (const uploadId of [earlier.uploadId, earlier.uploadId]) {
      expect(await finalizeAsOwner(uploadId)).toMatchObject({
        code: 409,
        response: { code: "version_conflict" },
      });
    }
    expect(await versionCount(ids.entityA1)).toBe(acceptedCount);
    expect(await uploadStatus(earlier.uploadId)).toBe("rejected");
  });

  test("replays a finalized upload's result without creating another version", async () => {
    const { uploadId } = await stageDocxVersion("replayed.docx");
    const first = await finalizeAsOwner(uploadId);
    expect(first).toHaveProperty("finalizedResult.type", "entity_version");
    const versionsAfterFirst = await versionCount(ids.entityA1);

    const replayed = await finalizeAsOwner(uploadId);

    expect(replayed).toEqual(first);
    expect(await versionCount(ids.entityA1)).toBe(versionsAfterFirst);
  });

  test("a storage failure while reading the staged object leaves the upload retryable", async () => {
    const { uploadId, stagedKey } = await stageDocxVersion("head-outage.docx");
    // Expired credentials answer the HEAD; the store says nothing about
    // whether the object exists.
    fake.failNext({
      method: "HEAD",
      key: stagedKey,
      code: "AccessDenied",
      status: 403,
    });

    const failed = await finalizeAsOwner(uploadId);

    expect(failed).toMatchObject({ code: 500 });
    expect(await uploadStatus(uploadId)).toBe("failed");
    expect(fake.objects.has(`${envBase.S3_BUCKET}/${stagedKey}`)).toBe(true);

    // Past the claim cool-down the same upload finalizes from the kept bytes.
    await testDb
      .update(pendingUploads)
      .set({
        claimedAt: sql`now() - ${FINALIZE_CLAIM_TIMEOUT_MS + 1000} * interval '1 millisecond'`,
      })
      .where(eq(pendingUploads.id, uploadId));
    const retried = await finalizeAsOwner(uploadId);

    expect(retried).toHaveProperty("finalizedResult.type", "entity_version");
    expect(await uploadStatus(uploadId)).toBe("finalized");
  });

  test("rejects an upload whose staged object the store confirms is absent", async () => {
    const presignResult = await presignDocxVersion(
      "never-put.docx",
      await docxWithMarkers(["Never staged"]),
    );
    const uploadId = getUploadId(presignResult);

    const rejected = await finalizeAsOwner(uploadId);

    expect(rejected).toMatchObject({ code: 404 });
    expect(await uploadStatus(uploadId)).toBe("rejected");
  });

  test.each([
    {
      owner: "another workspace",
      seed: () => ({
        organizationId: ids.orgB,
        workspaceId: ids.wsB1,
        userId: ids.userB1,
        entityId: ids.entityB1,
      }),
    },
    {
      owner: "another user in the same workspace",
      seed: () => ({
        organizationId: ids.orgA,
        workspaceId: ids.wsA1,
        userId: ids.userA2,
        entityId: ids.entityA1,
      }),
    },
  ])("does not finalize an upload that belongs to $owner", async ({ seed }) => {
    const owner = seed();
    const uploadId = createSafeId<"pendingUpload">();
    await testDb.insert(pendingUploads).values({
      id: uploadId,
      organizationId: owner.organizationId,
      workspaceId: owner.workspaceId,
      userId: owner.userId,
      purpose: "entity_version",
      purposeData: { type: "entity_version", entityId: owner.entityId },
      declaredName: "not-yours.pdf",
      declaredMime: "application/pdf",
      declaredSize: 12,
      declaredSha256:
        "dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd",
      status: "pending",
      expiresAt: sql`now() + interval '1 minute'`,
      createdAt: sql`now()`,
    });
    seededUploadIds.push(uploadId);

    const result = await finalizeAsOwner(uploadId);

    expect(result).toEqual({
      code: 404,
      response: { code: "upload_not_found", message: "Upload not found" },
    });
    expect(
      await testDb.query.pendingUploads.findFirst({
        where: { id: { eq: uploadId } },
        columns: { claimedAt: true, status: true },
      }),
    ).toEqual({ claimedAt: null, status: "pending" });
  });
});

const presignDocxVersion = async (
  name: string,
  bytes: Uint8Array,
  expectedPropertyId?: SafeId<"property">,
): Promise<unknown> => {
  const presignResult = await presignUpload.handler(
    asTestRaw<PresignCtx>(
      createContext({
        body: {
          purpose: "entity_version",
          entityId: ids.entityA1,
          expectedPropertyId,
          name,
          mimeType: DOCX_MIME_TYPE,
          size: bytes.byteLength,
          sha256Hex: hashSha256Hex(bytes),
        },
        workspaceId: ids.wsA1,
        organizationId: ids.orgA,
        userId: ids.userA1,
      }),
    ),
  );
  seededUploadIds.push(getUploadId(presignResult));
  return presignResult;
};

const presignZip = async (
  name: string,
  bytes: Uint8Array,
): Promise<unknown> => {
  const presignResult = await presignUpload.handler(
    asTestRaw<PresignCtx>(
      createContext({
        body: {
          purpose: "entity_version",
          entityId: ids.entityA1,
          name,
          mimeType: "application/zip",
          size: bytes.byteLength,
          sha256Hex: hashSha256Hex(bytes),
        },
        workspaceId: ids.wsA1,
        organizationId: ids.orgA,
        userId: ids.userA1,
      }),
    ),
  );
  seededUploadIds.push(getUploadId(presignResult));
  return presignResult;
};

const stageBytes = async (
  presignResult: unknown,
  bytes: Uint8Array,
): Promise<void> => {
  const grant = readPresignedUpload(presignResult);
  const staged = await fetch(grant.url, {
    method: "PUT",
    body: bytes,
    headers: grant.headers,
  });
  expect(staged.status).toBe(200);
};

/** Reserve a DOCX version upload for user A1 and PUT its bytes to the store. */
const stageDocxVersion = async (
  name: string,
  expectedPropertyId?: SafeId<"property">,
): Promise<{ uploadId: SafeId<"pendingUpload">; stagedKey: string }> => {
  const bytes = await docxWithMarkers([`Staged for ${name}`]);
  const presignResult = await presignDocxVersion(
    name,
    bytes,
    expectedPropertyId,
  );
  const grant = readPresignedUpload(presignResult);
  const staged = await fetch(grant.url, {
    method: "PUT",
    body: bytes,
    headers: grant.headers,
  });
  expect(staged.status).toBe(200);
  return {
    uploadId: getUploadId(presignResult),
    stagedKey: new URL(grant.url).pathname.slice(
      `/${envBase.S3_BUCKET}/`.length,
    ),
  };
};

const finalizeAsOwner = async (
  uploadId: SafeId<"pendingUpload">,
): Promise<unknown> =>
  await finalizeUpload.handler(
    asTestRaw<FinalizeCtx>(
      createContext({
        params: { workspaceId: ids.wsA1, uploadId },
        workspaceId: ids.wsA1,
        organizationId: ids.orgA,
        userId: ids.userA1,
      }),
    ),
  );

const uploadStatus = async (
  uploadId: SafeId<"pendingUpload">,
): Promise<string | undefined> =>
  (
    await testDb.query.pendingUploads.findFirst({
      where: { id: { eq: uploadId } },
      columns: { status: true },
    })
  )?.status;

const versionCount = async (entityId: SafeId<"entity">): Promise<number> =>
  (
    await testDb
      .select({ value: count() })
      .from(entityVersions)
      .where(eq(entityVersions.entityId, entityId))
  ).at(0)?.value ?? 0;

type TestContextOptions = {
  body?: unknown;
  organizationId: SafeId<"organization">;
  params?: unknown;
  userId: SafeId<"user">;
  workspaceId: SafeId<"workspace">;
};

const createContext = ({
  body,
  organizationId,
  params,
  userId,
  workspaceId,
}: TestContextOptions) => {
  const scopedDb = createScopedDb(
    testDb,
    [workspaceId],
    organizationId,
    userId,
  );
  const safeDb = createSafeDb(testDb, [workspaceId], organizationId, userId);

  return {
    getActiveWorkspaceIds: async () => [workspaceId],
    getAccessibleWorkspaces: async () => [
      { id: workspaceId, status: "active" },
    ],
    getWorkspaceAccess: async () => ({ id: workspaceId, status: "active" }),
    body,
    createAuditRecorder: () => async () => undefined,
    memberRole: sessionMemberRole("owner"),
    getOrgAISettings: createTestOrgAISettingsGetter(),
    params,
    recordAuditEvent: async () => undefined,
    request: new Request(`https://example.test/workspaces/${workspaceId}`),
    route: "/v1/uploads/:workspaceId/presign" satisfies ApiRoutePath,
    safeDb,
    scopedDb,
    session: { activeOrganizationId: organizationId },
    user: { id: userId },
    workspaceId,
  };
};

const getUploadId = (result: unknown): SafeId<"pendingUpload"> => {
  if (
    typeof result === "object" &&
    result !== null &&
    "uploadId" in result &&
    typeof result.uploadId === "string"
  ) {
    return toSafeId<"pendingUpload">(result.uploadId);
  }

  throw new Error("Expected presign result to include an uploadId.");
};

type PresignedUpload = {
  url: string;
  headers: Record<string, string>;
};

const isHeaderRecord = (value: unknown): value is Record<string, string> =>
  typeof value === "object" &&
  value !== null &&
  Object.values(value).every((header) => typeof header === "string");

const readPresignedUpload = (result: unknown): PresignedUpload => {
  if (
    typeof result === "object" &&
    result !== null &&
    "url" in result &&
    typeof result.url === "string" &&
    "headers" in result &&
    isHeaderRecord(result.headers)
  ) {
    return { url: result.url, headers: result.headers };
  }

  throw new Error("Expected presign result to include a url and headers.");
};
