import { panic, Result } from "better-result";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  onTestFinished,
  test,
} from "bun:test";
import { eq, inArray, sql } from "drizzle-orm";

import { PREVIEW_UNAVAILABLE_ERROR_CODE } from "@stll/api-contract";
import { DATA_BOX_MESSAGE_MIME_TYPE } from "@stll/api-contract/data-box";
import {
  FILE_PART_TEXT_PREVIEW_MAX_BYTES,
  parseFilePartId,
} from "@stll/api-contract/file-parts";
import {
  ASIC_E_FILE_FORMAT,
  ASIC_S_FILE_FORMAT,
  CADES_FILE_FORMAT,
  E_AKTA_FILE_FORMAT,
  ISDOC_FILE_FORMAT,
  ISDOCX_FILE_FORMAT,
  MBOX_FILE_FORMAT,
  PST_FILE_FORMAT,
  XML_FILE_FORMAT,
} from "@stll/api-contract/legal-file-formats";
import {
  DOC_MIME_TYPE,
  DOCX_MIME_TYPE,
  EML_MIME_TYPE,
  PDF_MIME_TYPE,
} from "@stll/api-contract/mime-types";
import { SIGNED_DOSSIER_FORMATS } from "@stll/api-contract/signed-dossier-formats";
import { LINK_DELIVERY } from "@stll/api-contract/storage-link";
import { STRUCTURED_DOCUMENT_FORMATS } from "@stll/api-contract/structured-document-formats";
import { WORKSPACE_STATUS } from "@stll/api-contract/workspace-status";
import { ZipArchive } from "@stll/docx-core/zip";
import { encodeDosCodePage } from "@stll/mojibake/dos-code-pages";
import { PdfFixture } from "@stll/pdf-engine/test-fixture";
import { BILLING_MATTER_READ_PERMISSION } from "@stll/permissions";
import { rejectionOf } from "@stll/property-testing/rejection";
import { sha256Hex } from "@stll/sha256/bun";
import { dbClock } from "@stll/test-kit/db";

import { member, session, user } from "@/api/db/auth-schema";
import { WORKSPACE_ACCESS_MODE } from "@/api/db/rls";
import type { SafeDb, ScopedDb } from "@/api/db/safe-db";
import {
  anonymizationBlacklistEntries,
  auditLogs,
  correspondence,
  correspondenceAttachments,
  entities,
  entityVersions,
  fields,
  organizationSettings,
  properties,
  syntheticSessionControl,
  workspaceMembers,
  workspaces,
} from "@/api/db/schema";
import { createSafeDb, createScopedDb } from "@/api/db/scoped";
import type { CurrentMembershipScope } from "@/api/db/scoped";
import { envBase } from "@/api/env-base";
import asicPreviewEndpoint from "@/api/handlers/files/asic";
import { cadesPreviewEndpoint } from "@/api/handlers/files/cades";
import { readDocumentMask } from "@/api/handlers/files/document-mask";
import { readDocumentProperties } from "@/api/handlers/files/document-properties";
import { eInvoicePreviewEndpoint } from "@/api/handlers/files/e-invoice";
import emailReadingEndpoint from "@/api/handlers/files/email-reading";
import {
  printPdfHandler,
  readEmailHtmlPreviewHandler,
  stampedDownloadHandler,
} from "@/api/handlers/files/get";
import { mailboxPreviewEndpoint } from "@/api/handlers/files/mailbox";
import { readMarkedDownload } from "@/api/handlers/files/marked-download";
import { readFilePartListEndpoint } from "@/api/handlers/files/part-list";
import saveFilePartEndpoint from "@/api/handlers/files/part-save";
import { createReadFileContentEndpoint } from "@/api/handlers/files/read-content";
import { createRedeemDeliveryEndpoint } from "@/api/handlers/files/redeem-delivery";
import { readScrubbedDownload } from "@/api/handlers/files/scrubbed-download";
import { signaturePreviewEndpoint } from "@/api/handlers/files/signature";
import { signedDossierPreviewEndpoint } from "@/api/handlers/files/signed-dossier";
import structuredDocumentEndpoint from "@/api/handlers/files/structured-document";
import { zipArchivePreviewEndpoint } from "@/api/handlers/files/zip-archive";
import type { ApiRoutePath } from "@/api/http/api-route-types";
import { createResponseSet } from "@/api/http/context";
import { toResponse } from "@/api/http/respond";
import { HttpStatusResponse } from "@/api/http/status";
import type { AuditRecorder } from "@/api/lib/audit-log";
import { createAuditRecorder } from "@/api/lib/audit-log";
import { deriveSigningKey } from "@/api/lib/auth/signing-keys";
import type { SafeId } from "@/api/lib/branded-types";
import { createSafeId } from "@/api/lib/branded-types";
import { runWithMeasuredQueryCounter } from "@/api/lib/db-query-counter";
import { DESKTOP_EDIT_FILE_TYPE_CONFIG } from "@/api/lib/desktop-edit-file-types";
import { dataBoxPayloadIdentity } from "@/api/lib/email/correspondence/data-box/payload-hash";
import { parseDataBoxMessage } from "@/api/lib/email/correspondence/data-box/zfo";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { deliverFile } from "@/api/lib/file-delivery/delivery";
import {
  type DeliveryRights,
  FILE_DELIVERY_GRANT_LENGTH,
} from "@/api/lib/file-delivery/grant";
import { DOCUMENT_ARCHIVE_MAX_BYTES } from "@/api/lib/files/archive-preview-protocol";
import { xmlDocumentPreviewText } from "@/api/lib/files/e-invoice-text";
import {
  checkFileContentGrant,
  createFileContentGrant,
  FILE_CONTENT_GRANT_TTL_MS,
} from "@/api/lib/files/file-content-grant";
import { loadLegalFileSource } from "@/api/lib/files/legal-file-source";
import { readDataBoxFile } from "@/api/lib/files/read-data-box-file";
import {
  readFileContentHandler,
  readFileHandler,
  readFilePartContentHandler,
  readFilePartUrlHandler,
} from "@/api/lib/files/read-file";
import { LEGAL_FILE_READERS } from "@/api/lib/files/read-legal-file";
import { createFileKey } from "@/api/lib/files/utils";
import { resetWorkAdmissionForTesting } from "@/api/lib/load/work-admission";
import {
  brandPersistedOrganizationId,
  brandPersistedUserId,
} from "@/api/lib/safe-id-boundaries";
import {
  SYNTHETIC_PRINCIPAL,
  SYNTHETIC_SESSION_CONTROL_ID,
} from "@/api/lib/synthetic-principal/constants";
import { readSyntheticSessionAuthority } from "@/api/lib/synthetic-principal/session-authority";
import { createSyntheticSessionStore } from "@/api/lib/synthetic-principal/store";
import { makeAsicFixture } from "@/api/tests/fixtures/asic";
import {
  fatturaPaXml,
  isdocXml,
  isdocxPackage,
  plainXml,
  SAMPLE_ATTACHMENT_TEXT,
  xmlBytes,
} from "@/api/tests/fixtures/e-invoice";
import {
  mailMessage,
  MATTER_CORRESPONDENCE,
  writeMbox,
} from "@/api/tests/fixtures/mbox";
import { wrapP7m } from "@/api/tests/fixtures/p7m";
import {
  PEC_FIXTURE,
  PEC_SIGNER_NAME,
  pecMessage,
} from "@/api/tests/fixtures/pec";
import { LAW_FIRM_MAILBOX_NAME, pstFixture } from "@/api/tests/fixtures/pst";
import {
  detachedCms,
  envelopingXades,
} from "@/api/tests/fixtures/signature-files";
import { makeEAktaFixture } from "@/api/tests/fixtures/signed-dossier";
import { FIXTURE_MESSAGE, zfoFile } from "@/api/tests/fixtures/zfo";
import { makeZipArchive } from "@/api/tests/fixtures/zip-archive";
import { mintAuthProviderId } from "@/api/tests/helpers/auth-provider-id";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import type { FakeS3 } from "@/api/tests/helpers/fake-s3";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { withTestFetch } from "@/api/tests/helpers/test-fetch";
import { asFetchMock, asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { driverScopedDb } from "@/api/tests/helpers/test-transaction";
import { asicPreviewScalingScenario } from "@/api/tests/read-scaling/asic-preview";
import { cadesPreviewScalingScenario } from "@/api/tests/read-scaling/cades-preview";
import { dataBoxPreviewScalingScenario } from "@/api/tests/read-scaling/data-box-preview";
import { eInvoicePreviewScalingScenario } from "@/api/tests/read-scaling/e-invoice";
import { emailReadingScalingScenario } from "@/api/tests/read-scaling/email-reading";
import { filePartListScalingScenario } from "@/api/tests/read-scaling/file-part-list";
import { mailboxScalingScenario } from "@/api/tests/read-scaling/mailbox";
import { readScalingViolations } from "@/api/tests/read-scaling/measurement";
import { signaturePreviewScalingScenario } from "@/api/tests/read-scaling/signature-preview";
import { signedDossierPreviewScalingScenario } from "@/api/tests/read-scaling/signed-dossier";
import { structuredDocumentScalingScenario } from "@/api/tests/read-scaling/structured-document";
import { zipArchiveScalingScenario } from "@/api/tests/read-scaling/zip-archive";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import type { TestDatabase } from "@/api/tests/security/test-utils";

// Every route that hands a caller stored file content commits one audit row
// bound to the actor, the matter and the document: an access for an inline
// view, a download for a saved copy. The rows are read back from the database
// the handlers wrote to.

const contentGrantFromUrl = (url: string): string =>
  decodeURIComponent(new URL(url).pathname.split("/").at(-1) ?? "");

/**
 * The wall clock the handlers stamp grants with, read from the database so
 * the test holds no ambient clock: floored for a bound taken before a grant is
 * issued, ceiled for one taken after.
 */
const databaseClockMs = async (bound: "before" | "after"): Promise<number> => {
  const epochMs =
    bound === "before"
      ? sql`floor(extract(epoch from clock_timestamp()) * 1000)`
      : sql`ceil(extract(epoch from clock_timestamp()) * 1000)`;
  const [row] = await testDb
    .select({ epochMs: sql<number>`(${epochMs})::float8`.mapWith(Number) })
    .from(sql`(SELECT 1) AS database_clock`);
  return row?.epochMs ?? panic("Database clock missing");
};

let testDb: TestDatabase;
let ids: TestIds;
let fake: FakeS3;
const seededEntityIds: SafeId<"entity">[] = [];
const seededWorkspaceIds: SafeId<"workspace">[] = [];

beforeAll(async () => {
  const fixture = await getRlsFixture();
  testDb = fixture.testDb;
  ids = fixture.ids;
});

afterAll(releaseRlsFixture);

beforeEach(() => {
  fake = startFakeS3();
});

afterEach(async () => {
  fake.stop();
  // Matter lookups can match by name as well as digest. Neither the rows
  // nor their backing objects may outlive the test that supplied them.
  if (seededEntityIds.length > 0) {
    await testDb
      .update(entities)
      .set({ currentVersionId: null })
      .where(inArray(entities.id, seededEntityIds));
    await testDb
      .delete(fields)
      .where(
        inArray(
          fields.entityVersionId,
          testDb
            .select({ id: entityVersions.id })
            .from(entityVersions)
            .where(inArray(entityVersions.entityId, seededEntityIds)),
        ),
      );
    await testDb
      .delete(entityVersions)
      .where(inArray(entityVersions.entityId, seededEntityIds));
    await testDb.delete(entities).where(inArray(entities.id, seededEntityIds));
    seededEntityIds.length = 0;
  }
  if (seededWorkspaceIds.length > 0) {
    await testDb
      .delete(properties)
      .where(inArray(properties.workspaceId, seededWorkspaceIds));
    await testDb
      .delete(workspaceMembers)
      .where(inArray(workspaceMembers.workspaceId, seededWorkspaceIds));
    await testDb
      .delete(workspaces)
      .where(inArray(workspaces.id, seededWorkspaceIds));
    seededWorkspaceIds.length = 0;
  }
});

type StoredFile = {
  fileName: string;
  mimeType: string;
  pdfFileId: string | null;
  sha256Hex?: string;
  sizeBytes?: number;
};

type SeededFile = {
  entityId: SafeId<"entity">;
  entityVersionId: SafeId<"entityVersion">;
  fieldId: SafeId<"field">;
  fileId: string;
};

/** A document with one stored file in matter A1 (or B1 for `side: "b"`). */
const seedFile = async (
  {
    fileName,
    mimeType,
    pdfFileId,
    sha256Hex: storedHash = "b".repeat(64),
    sizeBytes = 2048,
  }: StoredFile,
  side: "a" | "b" = "a",
): Promise<SeededFile> => {
  const workspaceId = side === "a" ? ids.wsA1 : ids.wsB1;
  const entityId = createSafeId<"entity">();
  const entityVersionId = createSafeId<"entityVersion">();
  const fieldId = createSafeId<"field">();
  const fileId = Bun.randomUUIDv7();
  seededEntityIds.push(entityId);
  await testDb
    .insert(entities)
    .values({ id: entityId, workspaceId, kind: "document", name: fileName });
  await testDb
    .insert(entityVersions)
    .values({ id: entityVersionId, workspaceId, entityId });
  await testDb.insert(fields).values({
    id: fieldId,
    workspaceId,
    propertyId: side === "a" ? ids.filePropertyA1 : ids.filePropertyB1,
    entityVersionId,
    content: {
      version: 1,
      type: "file",
      id: fileId,
      fileName,
      mimeType,
      sizeBytes,
      encrypted: false,
      sha256Hex: storedHash,
      pdfFileId,
    },
  });
  return { entityId, entityVersionId, fieldId, fileId };
};

const scopedDbA = (): ScopedDb =>
  driverScopedDb(createScopedDb(testDb, [ids.wsA1], ids.orgA, ids.userA1));

const recorderA = (): AuditRecorder =>
  createAuditRecorder({
    organizationId: ids.orgA,
    workspaceId: ids.wsA1,
    userId: ids.userA1,
    request: new Request("https://api.example.test/files"),
    server: null,
  });

const failingRecorder: AuditRecorder = async () =>
  await Promise.reject(new Error("audit store unavailable"));

// bun-types declares `.rejects.toThrow` as void; capture the rejection so
// type-aware lint and the runtime observe the same promise.
const rejectionMessage = async (
  promise: Promise<unknown>,
): Promise<string | null> =>
  await promise
    .then(() => null)
    .catch((error: unknown) =>
      error instanceof Error ? error.message : String(error),
    );

const auditRowsFor = async (entityId: SafeId<"entity">) =>
  await testDb
    .select({
      action: auditLogs.action,
      metadata: auditLogs.metadata,
      organizationId: auditLogs.organizationId,
      resourceId: auditLogs.resourceId,
      resourceType: auditLogs.resourceType,
      userId: auditLogs.userId,
      workspaceId: auditLogs.workspaceId,
    })
    .from(auditLogs)
    .where(eq(auditLogs.resourceId, entityId));

type ExpectedRow = {
  action: "access" | "download";
  metadata: Record<string, unknown>;
};

const expectOneContentRow = async (
  entityId: SafeId<"entity">,
  { action, metadata }: ExpectedRow,
) => {
  expect(await auditRowsFor(entityId)).toEqual([
    {
      action,
      metadata: expect.objectContaining(metadata),
      organizationId: ids.orgA,
      resourceId: entityId,
      resourceType: "entity",
      userId: ids.userA1,
      workspaceId: ids.wsA1,
    },
  ]);
};

const expectStatus = (response: unknown, code: number) => {
  expect(response).toBeInstanceOf(HttpStatusResponse);
  if (response instanceof HttpStatusResponse) {
    expect(response.code).toBe(code);
  }
};

const fileKeyFor = (fileId: string, mimeType: string) =>
  createFileKey({
    organizationId: ids.orgA,
    workspaceId: ids.wsA1,
    fileId,
    mimeType,
  });

const readUrl = async (
  fieldId: SafeId<"field">,
  purpose: "download" | "display" | "native-display",
  recordAuditEvent: AuditRecorder = recorderA(),
) =>
  await readFileHandler({
    readSessionAuthority: async () => null,
    source: { kind: "request", sessionId: "fixture-session" },
    scopedDb: scopedDbA(),
    fieldId,
    organizationId: ids.orgA,
    workspaceId: ids.wsA1,
    userId: ids.userA1,
    purpose,
    recordAuditEvent,
  });

const readPartUrl = async (
  fieldId: SafeId<"field">,
  partId: string,
  {
    purpose = "download",
    recordAuditEvent = recorderA(),
    scopedDb = scopedDbA(),
  }: {
    purpose?: "download" | "display";
    recordAuditEvent?: AuditRecorder;
    scopedDb?: ScopedDb;
  } = {},
) =>
  await readFilePartUrlHandler({
    part: parseFilePartId(partId) ?? panic(`Not a part address: ${partId}`),
    readSessionAuthority: async () => null,
    source: { kind: "request", sessionId: "fixture-session" },
    scopedDb,
    fieldId,
    organizationId: ids.orgA,
    workspaceId: ids.wsA1,
    userId: ids.userA1,
    purpose,
    recordAuditEvent,
  });

/** Redeems a part link as `/file-content/:grant` does. */
const redeemPartUrl = async (presignedUrl: string) => {
  const checked = checkFileContentGrant({
    grant: contentGrantFromUrl(presignedUrl),
    now: await databaseClockMs("after"),
    key: deriveSigningKey("fileContentGrant"),
    rootSigned: null,
  });
  if (checked.status !== "valid" || checked.grant.part === null) {
    return panic("Expected a valid part grant");
  }
  const { grant } = checked;
  return await readFilePartContentHandler({
    fieldId: grant.fieldId,
    organizationId: grant.organizationId,
    part: grant.part ?? panic("Expected a part grant"),
    purpose: grant.purpose,
    scopedDb: scopedDbA(),
    workspaceId: grant.workspaceId,
  });
};

const setupDedicatedDownload = async () => {
  const store = createSyntheticSessionStore(asTestRaw(testDb));
  await store.revokeSyntheticSessions();
  await testDb
    .insert(syntheticSessionControl)
    .values({ id: SYNTHETIC_SESSION_CONTROL_ID, status: "enabled" })
    .onConflictDoUpdate({
      target: syntheticSessionControl.id,
      set: { status: "enabled" },
    });
  await store.mintSyntheticSession({
    keyLabel: "file-download-fixture",
    requestId: undefined,
    userAgent: null,
  });
  const [source] = await testDb
    .select({ id: session.id })
    .from(session)
    .where(eq(session.userId, SYNTHETIC_PRINCIPAL.user.id));
  expect(source).toBeDefined();
  if (!source) {
    throw new Error("Dedicated session fixture was not created");
  }

  const organizationId = brandPersistedOrganizationId(
    SYNTHETIC_PRINCIPAL.org.id,
  );
  const userId = brandPersistedUserId(SYNTHETIC_PRINCIPAL.user.id);
  const workspaceId = createSafeId<"workspace">();
  seededWorkspaceIds.push(workspaceId);
  await testDb.insert(workspaces).values({
    id: workspaceId,
    organizationId,
    name: "Dedicated principal fixture",
    reference: workspaceId,
  });
  await testDb.insert(workspaceMembers).values({
    id: createSafeId<"workspaceMember">(),
    workspaceId,
    userId,
  });
  const propertyId = createSafeId<"property">();
  await testDb.insert(properties).values({
    id: propertyId,
    workspaceId,
    name: "File",
    status: "fresh",
    content: { version: 1, type: "file" },
    tool: { version: 1, type: "manual-input" },
  });
  const entityId = createSafeId<"entity">();
  const entityVersionId = createSafeId<"entityVersion">();
  const fieldId = createSafeId<"field">();
  const fileId = createSafeId<"userFile">();
  seededEntityIds.push(entityId);
  await testDb.insert(entities).values({
    id: entityId,
    workspaceId,
    kind: "document",
    name: "Dedicated download.pdf",
  });
  await testDb.insert(entityVersions).values({
    id: entityVersionId,
    workspaceId,
    entityId,
  });
  await testDb.insert(fields).values({
    id: fieldId,
    workspaceId,
    propertyId,
    entityVersionId,
    content: {
      version: 1,
      type: "file",
      id: fileId,
      fileName: "dedicated-download.pdf",
      mimeType: PDF_MIME_TYPE,
      sizeBytes: 2048,
      encrypted: false,
      sha256Hex: "d".repeat(64),
      pdfFileId: null,
    },
  });
  fake.put(
    envBase.S3_BUCKET,
    createFileKey({
      organizationId,
      workspaceId,
      fileId,
      mimeType: PDF_MIME_TYPE,
    }),
    new Uint8Array([37, 80, 68, 70]),
    PDF_MIME_TYPE,
  );

  const scopedDb = driverScopedDb(
    createScopedDb(testDb, [workspaceId], organizationId, userId),
  );
  const recordAuditEvent = createAuditRecorder({
    organizationId,
    workspaceId,
    userId,
    request: new Request("https://api.example.test/files"),
    server: null,
  });
  const download = async () => {
    const authority = await readSyntheticSessionAuthority(testDb, {
      sessionId: source.id,
      userId,
    });
    return await readFileHandler({
      readSessionAuthority: async ({ sessionId, userId: authorityUserId }) =>
        sessionId === source.id && authorityUserId === userId
          ? authority
          : null,
      source: { kind: "request", sessionId: source.id },
      scopedDb,
      fieldId,
      userId,
      organizationId,
      workspaceId,
      purpose: "download",
      recordAuditEvent,
    });
  };

  return { download, store };
};

const URL_CASES = [
  {
    name: "a download",
    purpose: "download",
    stored: {
      fileName: "smlouva.docx",
      mimeType: DOCX_MIME_TYPE,
      pdfFileId: null,
    },
    deliveredMimeType: DOCX_MIME_TYPE,
    action: "download",
    disposition: "attachment",
  },
  {
    name: "a native display of the original",
    purpose: "native-display",
    stored: {
      fileName: "smlouva.docx",
      mimeType: DOCX_MIME_TYPE,
      pdfFileId: null,
    },
    deliveredMimeType: DOCX_MIME_TYPE,
    action: "access",
    disposition: "inline",
  },
  {
    name: "a display of an original PDF",
    purpose: "display",
    stored: {
      fileName: "rozsudek.pdf",
      mimeType: PDF_MIME_TYPE,
      pdfFileId: null,
    },
    deliveredMimeType: PDF_MIME_TYPE,
    action: "access",
    disposition: "inline",
  },
  {
    name: "a display of a converted PDF",
    purpose: "display",
    stored: {
      fileName: "plná moc.doc",
      mimeType: DOC_MIME_TYPE,
      pdfFileId: "derived-pdf",
    },
    deliveredMimeType: PDF_MIME_TYPE,
    action: "access",
    disposition: "inline",
  },
] as const;

const CURRENT_MEMBERSHIP = {
  type: WORKSPACE_ACCESS_MODE.membership,
  serverValidatedWorkspaceIds: [],
} as const satisfies CurrentMembershipScope;

/** A stored PDF in a new matter of organization A that only user A1 is assigned to. */
const seedAssignedMatterFile = async () => {
  const workspaceId = createSafeId<"workspace">();
  seededWorkspaceIds.push(workspaceId);
  await testDb.insert(workspaces).values({
    id: workspaceId,
    organizationId: ids.orgA,
    clientId: null,
    name: "Assigned matter",
    reference: workspaceId,
  });
  const assignmentId = createSafeId<"workspaceMember">();
  await testDb.insert(workspaceMembers).values({
    id: assignmentId,
    workspaceId,
    userId: ids.userA1,
  });
  const propertyId = createSafeId<"property">();
  await testDb.insert(properties).values({
    id: propertyId,
    workspaceId,
    name: "File",
    status: "fresh",
    content: { version: 1, type: "file" },
    tool: { version: 1, type: "manual-input" },
  });
  const entityId = createSafeId<"entity">();
  const entityVersionId = createSafeId<"entityVersion">();
  const fieldId = createSafeId<"field">();
  const fileId = Bun.randomUUIDv7();
  seededEntityIds.push(entityId);
  await testDb.insert(entities).values({
    id: entityId,
    workspaceId,
    kind: "document",
    name: "plná moc.pdf",
  });
  await testDb
    .insert(entityVersions)
    .values({ id: entityVersionId, workspaceId, entityId });
  await testDb.insert(fields).values({
    id: fieldId,
    workspaceId,
    propertyId,
    entityVersionId,
    content: {
      version: 1,
      type: "file",
      id: fileId,
      fileName: "plná moc.pdf",
      mimeType: PDF_MIME_TYPE,
      sizeBytes: 2048,
      encrypted: false,
      sha256Hex: "b".repeat(64),
      pdfFileId: null,
    },
  });
  fake.put(
    envBase.S3_BUCKET,
    createFileKey({
      organizationId: ids.orgA,
      workspaceId,
      fileId,
      mimeType: PDF_MIME_TYPE,
    }),
    "assigned matter bytes",
    PDF_MIME_TYPE,
  );
  return { assignmentId, fieldId, workspaceId };
};

/** Redeems a grant through `/file-content/:grant` under the grantee's current access. */
const redeemThroughEndpoint = async (grant: string, now: number) => {
  const endpoint = createReadFileContentEndpoint({
    database: (grantee) =>
      driverScopedDb(
        createScopedDb(
          testDb,
          CURRENT_MEMBERSHIP,
          grantee.organizationId,
          grantee.userId,
        ),
      ),
    now: () => now,
  });
  const checked = checkFileContentGrant({
    grant,
    now,
    key: deriveSigningKey("fileContentGrant"),
    rootSigned: null,
  });
  if (checked.status !== "valid") {
    return panic("Expected a valid grant");
  }
  return await endpoint.handler(
    asTestRaw<Parameters<typeof endpoint.handler>[0]>({
      route: "/v1/file-content/:grant" satisfies ApiRoutePath,
      caller: checked.grant,
      params: { grant },
      request: new Request(`https://api.example.test/v1/file-content/${grant}`),
    }),
  );
};

type RedeemDatabase = NonNullable<
  NonNullable<Parameters<typeof createRedeemDeliveryEndpoint>[0]>["database"]
>;

/** The same address with a token no delivery was issued under. */
const unknownDelivery = (url: string) =>
  url.replace(contentGrantFromUrl(url), () =>
    "A".repeat(FILE_DELIVERY_GRANT_LENGTH),
  );

describe("file URL grants", () => {
  test.each(["temporary", "stored", "several matters"] as const)(
    "%s delivery checks the matter on every fetch and navigation",
    async (type) => {
      const { workspaceId, assignmentId } = await seedAssignedMatterFile();
      const exportKey =
        type === "several matters"
          ? `exports/${ids.orgA}/invoice-reports/report.zip`
          : `exports/${ids.orgA}/${workspaceId}/chat/answer.docx`;
      // Losing one of the matters is enough, whatever the reader keeps.
      const requiredWorkspaceIds =
        type === "several matters"
          ? [(await seedAssignedMatterFile()).workspaceId, workspaceId]
          : [];
      const bytes = new TextEncoder().encode("reformatted document");
      const delivery = (
        await deliverFile({
          bytes,
          fileName: "agreement.docx",
          contentType: DOCX_MIME_TYPE,
          downloadUrl: "https://storage.example.test/object",
          expiresAt: "2099-01-01T00:00:00.000Z",
          owner: {
            organizationId: ids.orgA,
            userId: ids.userA1,
            rights: {
              permissions: { workspace: ["read"] },
              featureId: null,
              scopes: ["stella:read"],
            },
            source:
              type === "temporary"
                ? {
                    type,
                    uploadId: createSafeId<"fileComparisonUpload">(),
                    workspaceId,
                  }
                : {
                    type: "stored",
                    workspaceId:
                      type === "several matters" ? null : workspaceId,
                    requiredWorkspaceIds,
                    key: exportKey,
                    keyspace: "exports",
                  },
          },
        })
      ).unwrap();
      const grant = contentGrantFromUrl(delivery.downloadUrl);
      let opens = 0;
      const endpoint = createRedeemDeliveryEndpoint({
        database: (grantee) =>
          driverScopedDb(
            createScopedDb(
              testDb,
              CURRENT_MEMBERSHIP,
              grantee.organizationId,
              grantee.userId,
            ),
          ),
        openObject: async (key) => {
          if (type !== "temporary") {
            expect(key).toBe(exportKey);
          }
          opens += 1;
          return await Promise.resolve({
            body: new ReadableStream({
              start(controller) {
                controller.enqueue(bytes);
                controller.close();
              },
            }),
            contentLength: bytes.byteLength,
          });
        },
      });
      const route = "/v1/file-content/delivery/:grant" satisfies ApiRoutePath;
      const redeem = async (deliveryMode: string) => {
        const url = new URL(delivery.downloadUrl);
        url.searchParams.set("delivery", deliveryMode);
        return await endpoint.run({
          route,
          ctx: {
            route,
            routeEntry: undefined,
            path: url.pathname,
            params: { grant },
            request: new Request(url.href),
            query: { delivery: deliveryMode },
            server: null,
            set: createResponseSet(),
          },
          readBody: async () => await Promise.resolve(undefined),
        });
      };
      const modes = Object.values(LINK_DELIVERY);
      for (const mode of modes) {
        const active = await redeem(mode);
        if (!(active instanceof Response)) {
          panic("Expected the active matter's delivery response");
        }
        expect(active.headers.get("location")).toBeNull();
        expect(active.headers.get("content-disposition")).toContain(
          "attachment",
        );
        expect(await active.text()).toBe("reformatted document");
      }
      await testDb
        .delete(workspaceMembers)
        .where(eq(workspaceMembers.id, assignmentId));
      for (const mode of modes) {
        expect(await redeem(mode)).toMatchObject({ code: 404 });
      }
      expect(opens).toBe(modes.length);
      await testDb
        .insert(workspaceMembers)
        .values({ id: assignmentId, workspaceId, userId: ids.userA1 });
      const restored = await redeem(LINK_DELIVERY.link);
      if (!(restored instanceof Response)) {
        panic("Expected the restored matter's delivery response");
      }
      expect(await restored.text()).toBe("reformatted document");
      await testDb
        .update(workspaces)
        .set({ status: WORKSPACE_STATUS.deleting })
        .where(eq(workspaces.id, workspaceId));
      for (const mode of modes) {
        expect(await redeem(mode)).toMatchObject({ code: 404 });
      }
      expect(opens).toBe(modes.length + 1);
    },
  );

  test("a file outside any matter opens under its reader's current rights", async () => {
    // A reader of the test's own: a membership that ends takes its matter
    // assignments along, and other tests read as the shared one.
    const readerId = mintAuthProviderId<"user">();
    const membershipRow = {
      id: Bun.randomUUIDv7(),
      organizationId: ids.orgA,
      userId: readerId,
      role: "member",
      createdAt: new Date("2026-12-01T09:00:00.000Z"),
    };
    await testDb.insert(user).values({
      id: readerId,
      name: "Delivery reader",
      email: `${readerId}@example.test`,
    });
    await testDb.insert(member).values(membershipRow);
    const storageUrl = "https://storage.example.test/object";
    const issue = async (rights: DeliveryRights) =>
      (
        await deliverFile({
          bytes: new Uint8Array([1]),
          fileName: "report.docx",
          contentType: DOCX_MIME_TYPE,
          downloadUrl: storageUrl,
          expiresAt: "2099-01-01T00:00:00.000Z",
          owner: {
            organizationId: ids.orgA,
            userId: readerId,
            rights,
            source: {
              type: "temporary",
              uploadId: createSafeId<"fileComparisonUpload">(),
            },
          },
        })
      ).unwrap().downloadUrl;
    const readerDatabase: RedeemDatabase = (grantee) =>
      driverScopedDb(
        createScopedDb(
          testDb,
          CURRENT_MEMBERSHIP,
          grantee.organizationId,
          grantee.userId,
        ),
      );
    type RedeemOptions = {
      database?: RedeemDatabase;
      query?: Record<string, string>;
    };
    const redeem = async (
      url: string,
      { database = readerDatabase, query = {} }: RedeemOptions = {},
    ) => {
      const route = "/v1/file-content/delivery/:grant" satisfies ApiRoutePath;
      const set = createResponseSet();
      const answer = await createRedeemDeliveryEndpoint({ database }).run({
        route,
        ctx: {
          route,
          routeEntry: undefined,
          path: new URL(url).pathname,
          params: { grant: contentGrantFromUrl(url) },
          request: new Request(url),
          query,
          server: null,
          set,
        },
        readBody: async () => await Promise.resolve(undefined),
      });
      const response = toResponse(answer, set);
      return {
        status: response.status,
        headers: Object.fromEntries(response.headers),
        body: await response.text(),
      };
    };
    const opens = async (url: string) => {
      const response = await redeem(url);
      if (response.status === 302) {
        expect(response.headers).toMatchObject({ location: storageUrl });
        return true;
      }
      expect(response.status).toBe(404);
      for (const query of [{}, { delivery: "link" }, { delivery: "invalid" }]) {
        expect(await redeem(url, { query })).toEqual(response);
        expect(await redeem(unknownDelivery(url), { query })).toEqual(response);
      }
      return false;
    };
    const membership = eq(member.id, membershipRow.id);
    const setBillingAccess = async (billingAccess: boolean) => {
      await testDb.update(member).set({ billingAccess }).where(membership);
    };
    const setPause = async (accessPauseId: string | null) => {
      await testDb
        .update(user)
        .set({ accessPauseId })
        .where(eq(user.id, readerId));
    };
    const plain = await issue({
      permissions: { workspace: ["read"] },
      featureId: null,
      scopes: ["stella:read"],
    });
    const billing = await issue({
      permissions: BILLING_MATTER_READ_PERMISSION,
      featureId: null,
      scopes: ["stella:billing_write"],
    });
    const hidden = await issue({
      permissions: { workspace: ["read"] },
      featureId: "feature-no-one-has",
      scopes: ["stella:read"],
    });
    try {
      await setBillingAccess(true);
      expect(await opens(billing)).toBe(true);
      expect(await opens(billing)).toBe(true);
      await setBillingAccess(false);
      expect(await opens(billing)).toBe(false);
      expect(await opens(plain)).toBe(true);
      expect(await opens(hidden)).toBe(false);

      await setPause(Bun.randomUUIDv7());
      expect(await opens(plain)).toBe(false);
      await setPause(null);
      expect(await opens(plain)).toBe(true);

      await testDb.delete(member).where(membership);
      expect(await opens(plain)).toBe(false);
      await testDb.insert(member).values(membershipRow);
      expect(await opens(plain)).toBe(true);

      const unread = await redeem(plain, {
        database: () => async () =>
          await Promise.reject(new Error("connection refused")),
      });
      expect(unread.status).toBe(503);
      expect(JSON.parse(unread.body)).toMatchObject({ retryable: true });
    } finally {
      await testDb.delete(member).where(membership);
      await testDb.delete(user).where(eq(user.id, readerId));
    }
  });

  test("a dedicated principal receives a session-bound signed URL", async () => {
    const { download } = await setupDedicatedDownload();

    const response = await download();
    const checkedAt = await databaseClockMs("after");

    expect(response).toHaveProperty("presignedUrl");
    if (!("presignedUrl" in response)) {
      return;
    }
    const checked = checkFileContentGrant({
      grant: contentGrantFromUrl(response.presignedUrl),
      now: checkedAt,
      key: deriveSigningKey("fileContentGrant"),
      rootSigned: null,
    });
    expect(checked).toMatchObject({ status: "valid" });
    if (checked.status === "valid") {
      expect(checked.grant.expiresAt - checkedAt).toBeLessThanOrEqual(60_000);
    }
  });

  test("a revoked dedicated session is refused a signed URL", async () => {
    const { download, store } = await setupDedicatedDownload();
    await store.revokeSyntheticSessions();

    expect(await rejectionOf(download())).toMatchObject({
      status: 403,
      code: "account_access_unavailable",
    });
  });

  test.each(URL_CASES)(
    "$name commits one $action row bound to the actor, matter and document",
    async ({ purpose, stored, deliveredMimeType, action, disposition }) => {
      const seeded = await seedFile(stored);
      const deliveredKey = fileKeyFor(
        stored.pdfFileId ?? seeded.fileId,
        deliveredMimeType,
      );

      const requestedAt = await databaseClockMs("before");
      const response = await readUrl(seeded.fieldId, purpose);

      expect(response).toMatchObject({
        mimeType: deliveredMimeType,
      });
      expect(JSON.stringify(response)).not.toContain(deliveredKey);
      if (!("presignedUrl" in response)) {
        return;
      }
      const { presignedUrl } = response;
      expect(presignedUrl).toContain("/v1/file-content/fc2.");
      const checkedAt = await databaseClockMs("after");
      const checked = checkFileContentGrant({
        grant: contentGrantFromUrl(presignedUrl),
        now: checkedAt,
        key: deriveSigningKey("fileContentGrant"),
        rootSigned: null,
      });
      expect(checked).toMatchObject({ status: "valid" });
      if (checked.status === "valid") {
        expect(checked.grant.expiresAt).toBeGreaterThanOrEqual(
          requestedAt + FILE_CONTENT_GRANT_TTL_MS,
        );
        expect(checked.grant.expiresAt - checkedAt).toBeLessThanOrEqual(
          FILE_CONTENT_GRANT_TTL_MS,
        );
      }
      await expectOneContentRow(seeded.entityId, {
        action,
        metadata: {
          disposition,
          fieldId: seeded.fieldId,
          mimeType: deliveredMimeType,
          purpose,
          s3Key: deliveredKey,
        },
      });
    },
  );

  test.each(URL_CASES)(
    "$name grants no URL when the audit row cannot be written",
    async ({ purpose, stored }) => {
      const seeded = await seedFile(stored);

      expect(
        await rejectionMessage(
          readUrl(seeded.fieldId, purpose, failingRecorder),
        ),
      ).toBe("audit store unavailable");
      expect(await auditRowsFor(seeded.entityId)).toEqual([]);
    },
  );

  test("an issued grant cannot read retained bytes after its version is tombstoned", async () => {
    const seeded = await seedFile({
      fileName: "withdrawn.pdf",
      mimeType: PDF_MIME_TYPE,
      pdfFileId: null,
    });
    const key = fileKeyFor(seeded.fileId, PDF_MIME_TYPE);
    fake.put(
      envBase.S3_BUCKET,
      key,
      "retained legal-hold bytes",
      PDF_MIME_TYPE,
    );

    const issued = await readUrl(seeded.fieldId, "download");
    expect(issued).toMatchObject({
      presignedUrl: expect.stringContaining("/v1/file-content/fc2."),
    });
    await testDb
      .update(entityVersions)
      .set({ deletedAt: dbClock.now() })
      .where(eq(entityVersions.id, seeded.entityVersionId));

    const redeemed = await readFileContentHandler({
      abortSignal: new AbortController().signal,
      fieldId: seeded.fieldId,
      organizationId: ids.orgA,
      purpose: "download",
      scopedDb: scopedDbA(),
      workspaceId: ids.wsA1,
    });

    expectStatus(redeemed, 404);
    expect(fake.requests.filter((request) => request.method === "GET")).toEqual(
      [],
    );
  });

  test("a grant reads nothing once its grantee is no longer assigned to the matter", async () => {
    const seeded = await seedAssignedMatterFile();
    const now = await databaseClockMs("before");
    const grant = createFileContentGrant({
      fieldId: seeded.fieldId,
      now,
      organizationId: ids.orgA,
      purpose: "download",
      key: deriveSigningKey("fileContentGrant"),
      userId: ids.userA1,
      workspaceId: seeded.workspaceId,
    });

    const before = await redeemThroughEndpoint(grant, now);
    expect(before).toBeInstanceOf(Response);
    if (before instanceof Response) {
      expect(await before.text()).toBe("assigned matter bytes");
    }

    await testDb
      .delete(workspaceMembers)
      .where(eq(workspaceMembers.id, seeded.assignmentId));
    const reads = fake.requests.filter((r) => r.method === "GET").length;

    expectStatus(await redeemThroughEndpoint(grant, now), 404);
    expect(fake.requests.filter((r) => r.method === "GET")).toHaveLength(reads);
  });

  test("redeems a live grant through stella without exposing the storage URL", async () => {
    const seeded = await seedFile({
      fileName: "live.pdf",
      mimeType: PDF_MIME_TYPE,
      pdfFileId: null,
    });
    const key = fileKeyFor(seeded.fileId, PDF_MIME_TYPE);
    fake.put(envBase.S3_BUCKET, key, "authorized bytes", PDF_MIME_TYPE);

    const issued = await readUrl(seeded.fieldId, "download");
    expect(JSON.stringify(issued)).not.toContain(key);
    const redeemed = await readFileContentHandler({
      abortSignal: new AbortController().signal,
      fieldId: seeded.fieldId,
      organizationId: ids.orgA,
      purpose: "download",
      scopedDb: scopedDbA(),
      workspaceId: ids.wsA1,
    });

    expect(redeemed).toBeInstanceOf(Response);
    if (!(redeemed instanceof Response)) {
      return;
    }
    expect(await redeemed.text()).toBe("authorized bytes");
    expect(redeemed.headers.get("Content-Disposition")).toContain(
      'attachment; filename="live.pdf"',
    );
    expect(
      fake.requests.filter((request) => request.method === "GET"),
    ).toHaveLength(1);
  });

  test.each(["download", "display", "native-display"] as const)(
    "a %s request for another matter's field is not found and records nothing",
    async (purpose) => {
      const other = await seedFile(
        { fileName: "cizí.pdf", mimeType: PDF_MIME_TYPE, pdfFileId: null },
        "b",
      );

      expectStatus(await readUrl(other.fieldId, purpose), 404);
      expect(await auditRowsFor(other.entityId)).toEqual([]);
    },
  );

  test.each([
    {
      name: "a native display of a type the browser cannot render",
      purpose: "native-display",
      stored: {
        fileName: "plná moc.doc",
        mimeType: DOC_MIME_TYPE,
        pdfFileId: null,
      },
    },
    {
      name: "a display of a file with no PDF rendition",
      purpose: "display",
      stored: {
        fileName: "plná moc.doc",
        mimeType: DOC_MIME_TYPE,
        pdfFileId: null,
      },
    },
  ] as const)(
    "$name grants nothing and records nothing",
    async ({ purpose, stored }) => {
      const seeded = await seedFile(stored);

      expectStatus(await readUrl(seeded.fieldId, purpose), 400);
      expect(await auditRowsFor(seeded.entityId)).toEqual([]);
    },
  );
});

const EMAIL_WITH_ATTACHMENT = [
  "From: Jana Nováková <jana@example.test>",
  "To: kancelar@example.test",
  "Subject: =?UTF-8?Q?Smlouva_o_d=C3=ADlo?=",
  "Date: Thu, 01 Oct 2026 09:30:00 +0200",
  "MIME-Version: 1.0",
  'Content-Type: multipart/mixed; boundary="hranice"',
  "",
  "--hranice",
  "Content-Type: text/plain; charset=utf-8",
  "Content-Transfer-Encoding: 8bit",
  "",
  "Dobrý den, v příloze posílám návrh smlouvy.",
  "--hranice",
  'Content-Type: text/plain; charset=utf-8; name="poznamky.txt"',
  'Content-Disposition: attachment; filename="poznamky.txt"',
  "Content-Transfer-Encoding: 8bit",
  "",
  "Lhůta: 15. 10. 2026",
  "--hranice--",
  "",
].join("\r\n");

const seedEmail = async (eml: string = EMAIL_WITH_ATTACHMENT) => {
  const seeded = await seedFile({
    fileName: "smlouva.eml",
    mimeType: EML_MIME_TYPE,
    pdfFileId: null,
  });
  fake.put(
    envBase.S3_BUCKET,
    fileKeyFor(seeded.fileId, EML_MIME_TYPE),
    new TextEncoder().encode(eml),
    EML_MIME_TYPE,
  );
  return seeded;
};

/** An email whose text attachment is longer than a preview shows. */
const LONG_TEXT_ATTACHMENT_BYTES = FILE_PART_TEXT_PREVIEW_MAX_BYTES * 2;
const EMAIL_WITH_LONG_TEXT_ATTACHMENT = EMAIL_WITH_ATTACHMENT.replace(
  "Lhůta: 15. 10. 2026",
  () => "a".repeat(LONG_TEXT_ATTACHMENT_BYTES),
);

const previewEmail = async (
  fieldId: SafeId<"field">,
  recordAuditEvent: AuditRecorder = recorderA(),
) =>
  await readEmailHtmlPreviewHandler({
    scopedDb: scopedDbA(),
    fieldId,
    organizationId: ids.orgA,
    workspaceId: ids.wsA1,
    recordAuditEvent,
  });

describe("email preview", () => {
  test("commits one access row bound to the actor, matter and document", async () => {
    const seeded = await seedEmail();

    const response = await previewEmail(seeded.fieldId);

    expect(response).toMatchObject({
      source: { entityId: seeded.entityId, fieldId: seeded.fieldId },
    });
    await expectOneContentRow(seeded.entityId, {
      action: "access",
      metadata: {
        disposition: "inline",
        fieldId: seeded.fieldId,
        format: "email-html",
        mimeType: EML_MIME_TYPE,
      },
    });
  });

  test("returns no preview when the audit row cannot be written", async () => {
    const seeded = await seedEmail();

    expect(
      await rejectionMessage(previewEmail(seeded.fieldId, failingRecorder)),
    ).toBe("audit store unavailable");
    expect(await auditRowsFor(seeded.entityId)).toEqual([]);
  });

  test("another matter's email is not found and records nothing", async () => {
    const other = await seedFile(
      { fileName: "cizí.eml", mimeType: EML_MIME_TYPE, pdfFileId: null },
      "b",
    );

    expectStatus(await previewEmail(other.fieldId), 404);
    expect(await auditRowsFor(other.entityId)).toEqual([]);
  });
});

describe("email attachment", () => {
  test.each([
    ["display", "access", "inline"],
    ["download", "download", "attachment"],
  ] as const)(
    "a %s part link commits one %s row bound to the actor, matter and document",
    async (purpose, action, recorded) => {
      const seeded = await seedEmail();

      const issued = (
        await readPartUrl(seeded.fieldId, "attachment:0", { purpose })
      ).unwrap();

      expect(issued).toMatchObject({
        fileName: "poznamky.txt",
        mimeType: "text/plain",
      });
      await expectOneContentRow(seeded.entityId, {
        action,
        metadata: {
          disposition: recorded,
          fieldId: seeded.fieldId,
          format: "email",
          part: "attachment:0",
        },
      });
      const response = (await redeemPartUrl(issued.presignedUrl)).unwrap();
      expect(await response.text()).toContain("Lhůta");
    },
  );

  test.each(["display", "download"] as const)(
    "a %s part link is not issued when the audit row cannot be written",
    async (purpose) => {
      const seeded = await seedEmail();

      expect(
        await rejectionMessage(
          readPartUrl(seeded.fieldId, "attachment:0", {
            purpose,
            recordAuditEvent: failingRecorder,
          }),
        ),
      ).toBe("audit store unavailable");
      expect(await auditRowsFor(seeded.entityId)).toEqual([]);
    },
  );

  test("a display carries a long text part's preview and a download all of it", async () => {
    const seeded = await seedEmail(EMAIL_WITH_LONG_TEXT_ATTACHMENT);

    const delivered = async (purpose: "display" | "download") => {
      const issued = (
        await readPartUrl(seeded.fieldId, "attachment:0", { purpose })
      ).unwrap();
      const response = (await redeemPartUrl(issued.presignedUrl)).unwrap();
      return {
        contentLength: response.headers.get("content-length"),
        bytes: new Uint8Array(await response.arrayBuffer()),
      };
    };

    const display = await delivered("display");
    expect(display.bytes.byteLength).toBe(FILE_PART_TEXT_PREVIEW_MAX_BYTES + 1);
    expect(display.contentLength).toBe(
      String(FILE_PART_TEXT_PREVIEW_MAX_BYTES + 1),
    );
    const download = await delivered("download");
    expect(download.bytes.byteLength).toBe(LONG_TEXT_ATTACHMENT_BYTES);
    expect(download.contentLength).toBe(String(LONG_TEXT_ATTACHMENT_BYTES));
  });

  test("an attachment the email does not list is not found and records nothing", async () => {
    const seeded = await seedEmail();
    const read = await readPartUrl(seeded.fieldId, "attachment:1");
    expect(read.isErr() && read.error.status).toBe(404);
    expect(await auditRowsFor(seeded.entityId)).toEqual([]);
  });
});

// Streamed deliveries read or derive the bytes outside any lock and record the
// delivery afterwards. A version tombstoned in between must answer as a
// missing file and leave no row, the same refusal a link for a tombstoned
// version gets.

/**
 * Matter A's scoped database, tombstoning `entityVersionId` once the first
 * transaction (the handler's lookup) has committed: the withdrawal lands
 * while the handler reads and transforms the bytes.
 */
const withdrawnAfterLookup = (
  entityVersionId: SafeId<"entityVersion">,
): ScopedDb => {
  const scopedDb = scopedDbA();
  let transactions = 0;
  return async (fn) => {
    const result = await scopedDb(fn);
    transactions += 1;
    if (transactions === 1) {
      await testDb
        .update(entityVersions)
        .set({ deletedAt: new Date("2026-02-01T00:00:00.000Z") })
        .where(eq(entityVersions.id, entityVersionId));
    }
    return result;
  };
};

const docxBytes = async () => {
  const zip = new ZipArchive();
  zip.set(
    "[Content_Types].xml",
    [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">',
      '<Default Extension="xml" ContentType="application/xml"/>',
      `<Override PartName="/${DESKTOP_EDIT_FILE_TYPE_CONFIG.docx.mainPartPath}" ContentType="${DESKTOP_EDIT_FILE_TYPE_CONFIG.docx.mainPartContentType}"/>`,
      "</Types>",
    ].join(""),
  );
  zip.set(
    DESKTOP_EDIT_FILE_TYPE_CONFIG.docx.mainPartPath,
    [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">',
      "<w:body><w:p><w:r><w:t>Smlouva</w:t></w:r></w:p><w:sectPr/></w:body>",
      "</w:document>",
    ].join(""),
  );
  return await zip.generate({ compression: "store" });
};

const pdfBytes = async () => {
  const pdf = new PdfFixture();
  pdf.addPage({ size: "a4" }).drawText("Rozsudek", { x: 72, y: 700, size: 12 });
  return pdf.bytes();
};

const seedStored = async (stored: StoredFile, bytes: Uint8Array) => {
  const seeded = await seedFile(stored);
  fake.put(
    envBase.S3_BUCKET,
    fileKeyFor(seeded.fileId, stored.mimeType),
    bytes,
    stored.mimeType,
  );
  return seeded;
};

const seedDataBox = async () =>
  await seedStored(
    {
      fileName: "zprava.ZFO",
      mimeType: DATA_BOX_MESSAGE_MIME_TYPE,
      pdfFileId: null,
    },
    await zfoFile(),
  );

const seedCades = async (bytes?: Uint8Array) =>
  await seedStored(
    {
      fileName: "contratto.PDF.P7M",
      mimeType: CADES_FILE_FORMAT.mimeType,
      pdfFileId: null,
    },
    await wrapP7m(bytes ?? (await pdfBytes())),
  );

const legalFileContext = (
  fieldId: SafeId<"field">,
  scopedDb: ScopedDb,
  audit = recorderA(),
) =>
  createTestHandlerContext<Parameters<typeof cadesPreviewEndpoint.handler>[0]>({
    workspaceId: ids.wsA1,
    session: { activeOrganizationId: ids.orgA },
    user: { id: ids.userA1 },
    audit,
    scopedDb,
    safeDb: createSafeDb(testDb, [ids.wsA1], ids.orgA, ids.userA1),
    params: { workspaceId: ids.wsA1, fieldId },
    query: {},
  });

const seedAsic = async () =>
  await seedStored(
    { fileName: "toimik.BDOC", mimeType: "application/zip", pdfFileId: null },
    await makeAsicFixture({
      mimeType: ASIC_E_FILE_FORMAT.mimeType,
      members: [{ fileName: "lisa.txt", bytes: "Töölepingu lisa" }],
      signature: "xades",
    }),
  );

/** A plain archive: a filing in a folder, a locked report, a forwarded email. */
const seedZip = async () =>
  await seedStored(
    {
      fileName: "podklady-ke-sporu.zip",
      mimeType: "application/x-zip-compressed",
      pdfFileId: null,
    },
    makeZipArchive([
      { name: "podání/vyjádření.txt", data: "Vyjádření žalovaného k žalobě" },
      { name: "znalecký posudek.pdf", data: "%PDF-1.7", flags: 0x00_01 },
      {
        name: "korespondence/podklady.eml",
        data: [
          "From: Mgr. Ondřej Kalina <kalina@ak-kalina-vesela.cz>",
          "To: Jitka Skořepová <skorepova@stavby-hradec.cz>",
          "Subject: Podklady k jednání",
          "MIME-Version: 1.0",
          'Content-Type: multipart/mixed; boundary="SPIS"',
          "",
          "--SPIS",
          "Content-Type: text/plain; charset=utf-8",
          "",
          "Dobrý den, v příloze posílám plnou moc.",
          "--SPIS",
          "Content-Type: text/plain; charset=utf-8",
          'Content-Disposition: attachment; filename="plna-moc.txt"',
          "",
          "Plná moc ze dne 2. 11. 2026",
          "--SPIS--",
          "",
        ].join("\r\n"),
      },
    ]),
  );

const POWER_OF_ATTORNEY = "Plná moc ze dne 2. 11. 2026";

/** A forwarded message, attached as an email file of its own. */
const FORWARDED = mailMessage(
  {
    from: "Jitka Skořepová <skorepova@stavby-hradec.cz>",
    to: "Mgr. Ondřej Kalina <kalina@ak-kalina-vesela.cz>",
    subject: "Fwd: Výzva k zaplacení",
    date: "Mon, 16 Nov 2026 16:40:00 +0100",
    body: "Přeposílám výzvu, kterou jsme obdrželi.",
  },
  "\r\n",
);

/**
 * A matter's mailbox as a mail client exports it (mboxrd): three messages,
 * then one with a power of attorney and a forwarded email attached.
 */
const MAILBOX = writeMbox(
  [
    ...MATTER_CORRESPONDENCE.map((message) => mailMessage(message)),
    mailMessage({
      from: "Mgr. Ondřej Kalina <kalina@ak-kalina-vesela.cz>",
      to: "Jitka Skořepová <skorepova@stavby-hradec.cz>",
      subject: "Plná moc a výzva",
      date: "Thu, 19 Nov 2026 10:15:00 +0100",
      body: "Dobrý den, v příloze posílám plnou moc.",
      attachments: [
        {
          fileName: "plna-moc.txt",
          mediaType: "text/plain; charset=utf-8",
          bytes: new TextEncoder().encode(POWER_OF_ATTORNEY),
        },
        {
          fileName: "vyzva.eml",
          mediaType: "message/rfc822",
          bytes: FORWARDED,
        },
      ],
    }),
  ],
  "mboxrd",
);

const seedMbox = async (tenant: "a" | "b" = "a") => {
  const stored = {
    fileName: "spis-23-C-118-2026.mbox",
    mimeType: "application/octet-stream",
    pdfFileId: null,
  };
  if (tenant === "b") {
    return await seedFile(stored, "b");
  }
  return await seedStored(stored, MAILBOX.bytes);
};

/** An Outlook mailbox, stored as bytes named `.pst` as a browser uploads it. */
const seedPst = async (tenant: "a" | "b" = "a") => {
  const stored = {
    fileName: LAW_FIRM_MAILBOX_NAME,
    mimeType: "application/octet-stream",
    pdfFileId: null,
  };
  if (tenant === "b") {
    return await seedFile(stored, "b");
  }
  return await seedStored(stored, pstFixture("law-firm.pst"));
};

const partListContext = (
  fieldId: SafeId<"field">,
  part: string,
  scopedDb: ScopedDb,
  audit = recorderA(),
) =>
  createTestHandlerContext<
    Parameters<typeof readFilePartListEndpoint.handler>[0]
  >({
    workspaceId: ids.wsA1,
    session: { activeOrganizationId: ids.orgA },
    user: { id: ids.userA1 },
    audit,
    scopedDb,
    safeDb: createSafeDb(testDb, [ids.wsA1], ids.orgA, ids.userA1),
    params: { workspaceId: ids.wsA1, fieldId },
    query: { part },
  });

// A generic type models an older upload recognized by its stored extension.
const seedEAkta = async (pdf?: Uint8Array) =>
  await seedStored(
    {
      fileName: "kérelem.DOSSZIE",
      mimeType: "application/octet-stream",
      pdfFileId: null,
    },
    await makeEAktaFixture({
      documents: [
        { title: "kérelem.txt", extension: "txt", bytes: "Kérelem szövege" },
        {
          title: "végzés.pdf",
          extension: "pdf",
          bytes: pdf ?? (await pdfBytes()),
        },
      ],
      frameSigners: ["Example frame signer"],
    }),
  );

const UYAP_FIXTURE_TEXT = "İçtihat özeti";
const structuredFixtures = {
  uyap: {
    text: UYAP_FIXTURE_TEXT,
    bytes: async () => {
      const archive = new ZipArchive();
      archive.set(
        "content.xml",
        `<template format_id="1.8"><content><![CDATA[${UYAP_FIXTURE_TEXT}]]></content><elements><paragraph><content startOffset="0" length="${UYAP_FIXTURE_TEXT.length}"/></paragraph></elements></template>`,
      );
      return await archive.generate({ compression: "store" });
    },
  },
  ofd: {
    text: "你好呀，OFD Reader&Writer！",
    bytes: async () =>
      await Bun.file(
        new URL(
          "../../lib/files/fixtures/ofdrw/helloworld.ofd",
          import.meta.url,
        ),
      ).bytes(),
  },
};

describe.each(STRUCTURED_DOCUMENT_FORMATS)(
  "$label text delivery",
  ({ kind, label, auditFormat, extensions: [extension] }) => {
    // A generic ZIP MIME models an older upload recognized by its stored extension.
    const stored = {
      fileName: `record${extension.toUpperCase()}`,
      mimeType: "application/zip",
      pdfFileId: null,
    };
    const fixture = structuredFixtures[kind];
    const seed = async () => await seedStored(stored, await fixture.bytes());

    test("Files and the agent receive the same stored text and each read is audited", async () => {
      const { fieldId, entityId, entityVersionId } = await seed();
      await testDb
        .update(entities)
        .set({ currentVersionId: entityVersionId })
        .where(eq(entities.id, entityId));

      const preview = await structuredDocumentEndpoint.handler(
        legalFileContext(fieldId, scopedDbA()),
      );
      expect(preview).toEqual({ text: fixture.text, truncated: false });
      await expectOneContentRow(entityId, {
        action: "access",
        metadata: { fieldId, format: auditFormat, disposition: "inline" },
      });
      const agent = await LEGAL_FILE_READERS[kind]({
        fieldId,
        scopedDb: scopedDbA(),
        workspaceId: ids.wsA1,
        organizationId: ids.orgA,
        recordAuditEvent: recorderA(),
        purpose: "agent",
      });
      expect(agent.unwrap()).toEqual({
        text: fixture.text,
        attachments: [],
      });
      const rows = await auditRowsFor(entityId);
      expect(rows).toHaveLength(2);
      expect(rows.at(1)).toEqual(rows.at(0));
    });

    test("preview and agent reads cannot access another matter", async () => {
      const { fieldId, entityId } = await seedFile(stored, "b");
      expectStatus(
        await structuredDocumentEndpoint.handler(
          legalFileContext(fieldId, scopedDbA()),
        ),
        404,
      );
      const agent = await LEGAL_FILE_READERS[kind]({
        fieldId,
        scopedDb: scopedDbA(),
        workspaceId: ids.wsA1,
        organizationId: ids.orgA,
        recordAuditEvent: recorderA(),
        purpose: "agent",
      });
      expect(agent.isErr() && agent.error.status).toBe(404);
      expect(await auditRowsFor(entityId)).toEqual([]);
    });

    test("returns no text when its audit record fails", async () => {
      const { fieldId, entityId } = await seed();
      let auditAttempted = false;
      const rejectAudit: AuditRecorder = async (tx, event) => {
        auditAttempted = true;
        return await failingRecorder(tx, event);
      };
      expectStatus(
        await structuredDocumentEndpoint.handler(
          legalFileContext(fieldId, scopedDbA(), rejectAudit),
        ),
        500,
      );
      expect(auditAttempted).toBe(true);
      expect(await auditRowsFor(entityId)).toEqual([]);
    });

    test("discards parsed text when the source version is withdrawn", async () => {
      const { fieldId, entityId, entityVersionId } = await seed();
      expectStatus(
        await structuredDocumentEndpoint.handler(
          legalFileContext(fieldId, withdrawnAfterLookup(entityVersionId)),
        ),
        404,
      );
      expect(await auditRowsFor(entityId)).toEqual([]);
    });

    test(`${label} query cost stays bounded as the matter grows`, async () => {
      const { fieldId } = await seed();
      const context = legalFileContext(fieldId, scopedDbA());
      const measureWithAddedDocuments = async (count: number) => {
        const unrelated = Array.from({ length: count }, () => ({
          id: createSafeId<"entity">(),
          workspaceId: ids.wsA1,
          kind: "document" as const,
          name: "Docket entry",
        }));
        seededEntityIds.push(...unrelated.map(({ id }) => id));
        await testDb.insert(entities).values(unrelated);
        return await structuredDocumentScalingScenario.measure(context);
      };

      const small = await measureWithAddedDocuments(10);
      const large = await measureWithAddedDocuments(190);
      expect(small.statements).toBeGreaterThan(0);
      expect(small.rows).toBe(1);
      expect(
        readScalingViolations({
          small,
          large,
          budget: { maxStatements: 8, maxTransactionRoundTrips: 0 },
        }),
      ).toEqual([]);
    });
  },
);

const eInvoiceFixtures = [
  {
    format: ISDOC_FILE_FORMAT,
    // Browsers declare no type for an ISDOC file; its extension names it.
    stored: { fileName: "faktura.ISDOC", mimeType: "application/octet-stream" },
    bytes: async () => xmlBytes(isdocXml()),
    attachment: null,
  },
  {
    format: ISDOCX_FILE_FORMAT,
    stored: {
      fileName: "faktura.isdocx",
      mimeType: "application/octet-stream",
    },
    bytes: isdocxPackage,
    attachment: "delivery-note.txt",
  },
  {
    format: XML_FILE_FORMAT,
    stored: { fileName: "IT00000000001_00001.xml", mimeType: "text/xml" },
    bytes: async () => xmlBytes(fatturaPaXml()),
    attachment: "bolla.txt",
  },
] as const;

describe.each(eInvoiceFixtures)(
  "$format.label invoice delivery",
  ({ format, stored: file, bytes, attachment }) => {
    const stored = { ...file, pdfFileId: null };
    const seed = async () => await seedStored(stored, await bytes());

    test("Files and the agent receive the same invoice text and each read is audited", async () => {
      const { fieldId, entityId, entityVersionId } = await seed();
      await testDb
        .update(entities)
        .set({ currentVersionId: entityVersionId })
        .where(eq(entities.id, entityId));

      const preview = await eInvoicePreviewEndpoint.handler(
        legalFileContext(fieldId, scopedDbA()),
      );
      if (preview instanceof HttpStatusResponse) {
        panic("Expected a structured invoice preview");
      }
      expect(
        preview.type === "invoice" && preview.invoice.invoices.length,
      ).toBeGreaterThan(0);
      await expectOneContentRow(entityId, {
        action: "access",
        metadata: {
          fieldId,
          format: format.auditFormat,
          disposition: "inline",
        },
      });
      const agent = await LEGAL_FILE_READERS[format.kind]({
        fieldId,
        scopedDb: scopedDbA(),
        workspaceId: ids.wsA1,
        organizationId: ids.orgA,
        recordAuditEvent: recorderA(),
        purpose: "agent",
      });
      expect(agent.unwrap()).toEqual({
        text: xmlDocumentPreviewText(preview),
        attachments: [],
      });
      const rows = await auditRowsFor(entityId);
      expect(rows).toHaveLength(2);
      expect(rows.at(1)).toEqual(rows.at(0));
    });

    test("preview, attachment and agent reads cannot access another matter", async () => {
      const { fieldId, entityId } = await seedFile(stored, "b");
      expectStatus(
        await eInvoicePreviewEndpoint.handler(
          legalFileContext(fieldId, scopedDbA()),
        ),
        404,
      );
      const part = await readPartUrl(fieldId, "attachment:0");
      expect(part.isErr() && part.error.status).toBe(404);
      const agent = await LEGAL_FILE_READERS[format.kind]({
        fieldId,
        scopedDb: scopedDbA(),
        workspaceId: ids.wsA1,
        organizationId: ids.orgA,
        recordAuditEvent: recorderA(),
        purpose: "agent",
      });
      expect(agent.isErr() && agent.error.status).toBe(404);
      expect(await auditRowsFor(entityId)).toEqual([]);
    });

    test("returns no invoice when its audit record fails", async () => {
      const { fieldId, entityId } = await seed();
      let auditAttempted = false;
      const rejectAudit: AuditRecorder = async (tx, event) => {
        auditAttempted = true;
        return await failingRecorder(tx, event);
      };
      expectStatus(
        await eInvoicePreviewEndpoint.handler(
          legalFileContext(fieldId, scopedDbA(), rejectAudit),
        ),
        500,
      );
      expect(auditAttempted).toBe(true);
      expect(await auditRowsFor(entityId)).toEqual([]);
    });

    test("discards the parsed invoice when the source version is withdrawn", async () => {
      const { fieldId, entityId, entityVersionId } = await seed();
      expectStatus(
        await eInvoicePreviewEndpoint.handler(
          legalFileContext(fieldId, withdrawnAfterLookup(entityVersionId)),
        ),
        404,
      );
      expect(await auditRowsFor(entityId)).toEqual([]);
    });

    if (attachment !== null) {
      test("delivers an attachment through the part link as an audited download", async () => {
        const { fieldId, entityId } = await seed();
        const issued = (await readPartUrl(fieldId, "attachment:0")).unwrap();
        expect(issued.fileName).toBe(attachment);
        await expectOneContentRow(entityId, {
          action: "download",
          metadata: {
            fieldId,
            format: format.auditFormat,
            disposition: "attachment",
            part: "attachment:0",
          },
        });
        const response = (await redeemPartUrl(issued.presignedUrl)).unwrap();
        expect(response.headers.get("content-disposition")).toContain(
          "attachment",
        );
        expect(response.headers.get("content-disposition")).toContain(
          attachment,
        );
        expect(await response.text()).toBe(SAMPLE_ATTACHMENT_TEXT);
        const missing = await readPartUrl(fieldId, "attachment:1");
        expect(missing.isErr() && missing.error.status).toBe(404);
        expect(await auditRowsFor(entityId)).toHaveLength(1);
      });
    }

    test(`${format.label} preview query cost stays bounded as the matter grows`, async () => {
      const { fieldId } = await seed();
      const context = legalFileContext(fieldId, scopedDbA());
      const measureWithAddedDocuments = async (count: number) => {
        const unrelated = Array.from({ length: count }, () => ({
          id: createSafeId<"entity">(),
          workspaceId: ids.wsA1,
          kind: "document" as const,
          name: "Ledger entry",
        }));
        seededEntityIds.push(...unrelated.map(({ id }) => id));
        await testDb.insert(entities).values(unrelated);
        return await eInvoicePreviewScalingScenario.measure(context);
      };
      const small = await measureWithAddedDocuments(10);
      const large = await measureWithAddedDocuments(190);
      expect(small.statements).toBeGreaterThan(0);
      expect(
        readScalingViolations({
          small,
          large,
          budget: { maxStatements: 8, maxTransactionRoundTrips: 0 },
        }),
      ).toEqual([]);
    });
  },
);

test("plain XML is never read as an invoice: Files and the agent get its text", async () => {
  const { fieldId, entityId, entityVersionId } = await seedStored(
    { fileName: "catalog.xml", mimeType: "application/xml", pdfFileId: null },
    xmlBytes(plainXml()),
  );
  await testDb
    .update(entities)
    .set({ currentVersionId: entityVersionId })
    .where(eq(entities.id, entityId));
  const preview = await eInvoicePreviewEndpoint.handler(
    legalFileContext(fieldId, scopedDbA()),
  );
  if (preview instanceof HttpStatusResponse) {
    panic("Expected the XML text preview");
  }
  expect(preview).toMatchObject({ type: "xml", truncated: false });
  await expectOneContentRow(entityId, {
    action: "access",
    metadata: { fieldId, format: "xml", disposition: "inline" },
  });
  const agent = await LEGAL_FILE_READERS.xml({
    fieldId,
    scopedDb: scopedDbA(),
    workspaceId: ids.wsA1,
    organizationId: ids.orgA,
    recordAuditEvent: recorderA(),
    purpose: "agent",
  });
  expect(agent.unwrap().text).toBe(xmlDocumentPreviewText(preview));
});

describe("email text reading", () => {
  const stored = {
    fileName: "posta-certificata.eml",
    mimeType: EML_MIME_TYPE,
    pdfFileId: null,
  };
  const seed = async () => await seedStored(stored, await pecMessage());

  test("returns a certified email's envelope, its original message and attachments, audited once", async () => {
    const { fieldId, entityId } = await seed();
    const read = await emailReadingEndpoint.handler(
      legalFileContext(fieldId, scopedDbA()),
    );
    expect(read).toMatchObject({
      certified: {
        system: "pec",
        kind: "transport",
        sender: PEC_FIXTURE.sender,
        messageId: PEC_FIXTURE.messageId,
        includesOriginal: true,
        signature: { status: "unverified", signerName: PEC_SIGNER_NAME },
      },
      subject: PEC_FIXTURE.subject,
      to: [PEC_FIXTURE.certifiedRecipient],
      attachments: [
        { part: "attachment:0", fileName: PEC_FIXTURE.attachmentName },
      ],
    });
    if (read instanceof HttpStatusResponse) {
      panic("Expected the certified email reading");
    }
    expect(read.from).toContain(PEC_FIXTURE.sender);
    expect(read.text).toContain(PEC_FIXTURE.body);
    await expectOneContentRow(entityId, {
      action: "access",
      metadata: {
        fieldId,
        format: "certified-email",
        disposition: "inline",
        mimeType: EML_MIME_TYPE,
      },
    });
  });

  test("an ordinary email is read with its header, body and attachments, audited once", async () => {
    const seeded = await seedEmail();
    const read = await emailReadingEndpoint.handler(
      legalFileContext(seeded.fieldId, scopedDbA()),
    );
    expect(read).toMatchObject({
      certified: null,
      subject: "Smlouva o dílo",
      to: ["kancelar@example.test"],
      cc: [],
      attachments: [
        {
          part: "attachment:0",
          fileName: "poznamky.txt",
          mediaType: "text/plain",
          sizeBytes: expect.any(Number),
        },
      ],
    });
    if (read instanceof HttpStatusResponse) {
      panic("Expected the email reading");
    }
    expect(read.from).toContain("jana@example.test");
    expect(read.date).not.toBeNull();
    // The header is returned as fields; the text is the body alone.
    expect(read.text).toContain("Dobrý den, v příloze posílám návrh smlouvy.");
    expect(read.text).not.toContain("Smlouva o dílo");
    expect(read.text).not.toContain("jana@example.test");
    await expectOneContentRow(seeded.entityId, {
      action: "access",
      metadata: {
        fieldId: seeded.fieldId,
        format: "email",
        disposition: "inline",
        mimeType: EML_MIME_TYPE,
      },
    });
  });

  test("a file that is not an email is refused as unavailable and records nothing", async () => {
    const { fieldId, entityId } = await seedFile({
      fileName: "smlouva-o-dilo.pdf",
      mimeType: "application/pdf",
      pdfFileId: null,
    });
    const read = await emailReadingEndpoint.handler(
      legalFileContext(fieldId, scopedDbA()),
    );
    expect(read).toMatchObject({
      code: 422,
      response: { code: PREVIEW_UNAVAILABLE_ERROR_CODE },
    });
    expect(await auditRowsFor(entityId)).toEqual([]);
  });

  test("another matter's certified email is not found and records nothing", async () => {
    const { fieldId, entityId } = await seedFile(stored, "b");
    expectStatus(
      await emailReadingEndpoint.handler(
        legalFileContext(fieldId, scopedDbA()),
      ),
      404,
    );
    expect(await auditRowsFor(entityId)).toEqual([]);
  });

  test("returns nothing when its audit record fails", async () => {
    const { fieldId, entityId } = await seed();
    expectStatus(
      await emailReadingEndpoint.handler(
        legalFileContext(fieldId, scopedDbA(), failingRecorder),
      ),
      500,
    );
    expect(await auditRowsFor(entityId)).toEqual([]);
  });

  test("discards the reading when the source version is withdrawn", async () => {
    const { fieldId, entityId, entityVersionId } = await seed();
    expectStatus(
      await emailReadingEndpoint.handler(
        legalFileContext(fieldId, withdrawnAfterLookup(entityVersionId)),
      ),
      404,
    );
    expect(await auditRowsFor(entityId)).toEqual([]);
  });

  test("query cost stays bounded as the matter grows", async () => {
    const { fieldId } = await seed();
    const context = legalFileContext(fieldId, scopedDbA());
    const measureWithAddedDocuments = async (count: number) => {
      const unrelated = Array.from({ length: count }, () => ({
        id: createSafeId<"entity">(),
        workspaceId: ids.wsA1,
        kind: "document" as const,
        name: "Ricevuta",
      }));
      seededEntityIds.push(...unrelated.map(({ id }) => id));
      await testDb.insert(entities).values(unrelated);
      return await emailReadingScalingScenario.measure(context);
    };

    const small = await measureWithAddedDocuments(10);
    const large = await measureWithAddedDocuments(190);
    expect(small.statements).toBeGreaterThan(0);
    expect(
      readScalingViolations({
        small,
        large,
        budget: { maxStatements: 8, maxTransactionRoundTrips: 0 },
      }),
    ).toEqual([]);
  });
});

const PART_CASES = [
  {
    name: "an ASiC member",
    seed: seedAsic,
    part: "member:0",
    format: "asic-e",
    fileName: "lisa.txt",
    text: "Töölepingu lisa",
  },
  {
    name: "a data-box file",
    seed: seedDataBox,
    part: "attachment:1",
    format: "data-box",
    fileName: "pouceni.txt",
    text: "Synthetic instructions.",
  },
  {
    name: "a certified email's attachment",
    seed: async () =>
      await seedStored(
        {
          fileName: "posta-certificata.eml",
          mimeType: EML_MIME_TYPE,
          pdfFileId: null,
        },
        await pecMessage(),
      ),
    part: "attachment:0",
    format: "email",
    fileName: PEC_FIXTURE.attachmentName,
    text: PEC_FIXTURE.attachmentText,
  },
] as const;

describe("file part links", () => {
  test.each(PART_CASES)(
    "$name opens through one audited link that reads it again when redeemed",
    async ({ seed, part, format, fileName, text }) => {
      const { fieldId, entityId } = await seed();
      const issued = (await readPartUrl(fieldId, part)).unwrap();
      expect(issued).toMatchObject({ fileName });
      expect(issued.presignedUrl).toContain("/v1/file-content/fc2.");
      await expectOneContentRow(entityId, {
        action: "download",
        metadata: { fieldId, part, format, disposition: "attachment" },
      });
      const response = (await redeemPartUrl(issued.presignedUrl)).unwrap();
      expect(response.headers.get("content-disposition")).toContain(
        "attachment",
      );
      expect(await response.text()).toBe(text);
      // Issuing the link recorded the delivery; redeeming it records nothing more.
      expect(await auditRowsFor(entityId)).toHaveLength(1);
    },
  );

  test("the document a signed envelope wraps opens as its PDF", async () => {
    const { fieldId, entityId } = await seedCades();
    const issued = (await readPartUrl(fieldId, "content:0")).unwrap();
    expect(issued).toMatchObject({
      fileName: "contratto.PDF",
      mimeType: PDF_MIME_TYPE,
    });
    const response = (await redeemPartUrl(issued.presignedUrl)).unwrap();
    expect(response.headers.get("content-type")).toBe(PDF_MIME_TYPE);
    expect((await response.bytes()).subarray(0, 5)).toEqual(
      new TextEncoder().encode("%PDF-"),
    );
    expect(await auditRowsFor(entityId)).toHaveLength(1);
  });

  test("a part the file does not have is not found and records nothing", async () => {
    const { fieldId, entityId } = await seedAsic();
    for (const part of ["member:5", "attachment:0", "document:0"]) {
      const read = await readPartUrl(fieldId, part);
      expect(read.isErr() && read.error.status).toBe(404);
    }
    expect(await auditRowsFor(entityId)).toEqual([]);
  });

  test("another matter's file part is not found and records nothing", async () => {
    const { fieldId, entityId } = await seedFile(
      { fileName: "toimik.BDOC", mimeType: "application/zip", pdfFileId: null },
      "b",
    );
    const read = await readPartUrl(fieldId, "member:0");
    expect(read.isErr() && read.error.status).toBe(404);
    expect(await auditRowsFor(entityId)).toEqual([]);
  });

  test("issues no link when the delivery cannot be recorded", async () => {
    const { fieldId, entityId } = await seedDataBox();
    expect(
      await rejectionMessage(
        readPartUrl(fieldId, "attachment:0", {
          recordAuditEvent: failingRecorder,
        }),
      ),
    ).toBe("audit store unavailable");
    expect(await auditRowsFor(entityId)).toEqual([]);
  });

  test("a part read while its version is withdrawn is not delivered", async () => {
    const { fieldId, entityId, entityVersionId } = await seedAsic();
    const read = await readPartUrl(fieldId, "member:0", {
      scopedDb: withdrawnAfterLookup(entityVersionId),
    });
    expect(read.isErr() && read.error.status).toBe(404);
    expect(await auditRowsFor(entityId)).toEqual([]);
  });

  test("a link redeemed after its version is withdrawn delivers nothing", async () => {
    const { fieldId, entityVersionId } = await seedAsic();
    const issued = (await readPartUrl(fieldId, "member:0")).unwrap();
    await testDb
      .update(entityVersions)
      .set({ deletedAt: new Date("2026-02-01T00:00:00.000Z") })
      .where(eq(entityVersions.id, entityVersionId));
    const redeemed = await redeemPartUrl(issued.presignedUrl);
    expect(redeemed.isErr() && redeemed.error.status).toBe(404);
  });

  test("part link query cost stays bounded as the matter grows", async () => {
    const { fieldId } = await seedDataBox();
    const measureWithAddedDocuments = async (count: number) => {
      const unrelated = Array.from({ length: count }, () => ({
        id: createSafeId<"entity">(),
        workspaceId: ids.wsA1,
        kind: "document" as const,
        name: "Spis",
      }));
      seededEntityIds.push(...unrelated.map(({ id }) => id));
      await testDb.insert(entities).values(unrelated);
      return await runWithMeasuredQueryCounter(async (counter) => {
        const issued = (await readPartUrl(fieldId, "attachment:0")).unwrap();
        return {
          statements: counter.count,
          transactionRoundTrips: counter.transactions,
          responseBytes: Buffer.byteLength(JSON.stringify(issued)),
          rows: 1,
        };
      });
    };
    const small = await measureWithAddedDocuments(10);
    const large = await measureWithAddedDocuments(190);
    expect(small.statements).toBeGreaterThan(0);
    expect(
      readScalingViolations({
        small,
        large,
        budget: { maxStatements: 8, maxTransactionRoundTrips: 0 },
      }),
    ).toEqual([]);
  });
});

describe("archive preview byte limits", () => {
  const oversized = DOCUMENT_ARCHIVE_MAX_BYTES + 1;
  const previews = [
    { format: ASIC_E_FILE_FORMAT, endpoint: asicPreviewEndpoint },
    { format: ASIC_S_FILE_FORMAT, endpoint: asicPreviewEndpoint },
    ...SIGNED_DOSSIER_FORMATS.map((format) => ({
      format,
      endpoint: signedDossierPreviewEndpoint,
    })),
    ...STRUCTURED_DOCUMENT_FORMATS.map((format) => ({
      format,
      endpoint: structuredDocumentEndpoint,
    })),
    { format: ISDOCX_FILE_FORMAT, endpoint: eInvoicePreviewEndpoint },
  ];

  const expectArchiveLimit = (response: unknown) =>
    expect(response).toMatchObject({
      code: 422,
      response: { code: PREVIEW_UNAVAILABLE_ERROR_CODE },
    });

  test.each(previews)(
    "$format.label rejects an oversized stored size without contacting S3",
    async ({ format, endpoint }) => {
      const { fieldId, entityId } = await seedFile({
        fileName: `record${format.extensions[0]}`,
        mimeType: "application/zip",
        pdfFileId: null,
        sizeBytes: oversized,
      });

      expectArchiveLimit(
        await endpoint.handler(legalFileContext(fieldId, scopedDbA())),
      );
      expect(fake.requests).toEqual([]);
      expect(await auditRowsFor(entityId)).toEqual([]);
    },
  );

  test.each(previews)(
    "$format.label checks the object size even when the stored size is stale",
    async ({ format, endpoint }) => {
      const { fieldId, entityId } = await seedFile({
        fileName: `record${format.extensions[0]}`,
        mimeType: "application/zip",
        pdfFileId: null,
        sizeBytes: 2048,
      });
      let pulls = 0;
      let cancelled = false;
      const body = new ReadableStream<Uint8Array>(
        {
          pull(controller) {
            pulls += 1;
            controller.close();
          },
          cancel() {
            cancelled = true;
          },
        },
        { highWaterMark: 0 },
      );
      const response = await withTestFetch(
        asFetchMock(
          async () =>
            new Response(body, {
              headers: { "content-length": String(oversized) },
            }),
        ),
        async () =>
          await endpoint.handler(legalFileContext(fieldId, scopedDbA())),
      );
      expectArchiveLimit(response);
      expect(pulls).toBe(0);
      expect(cancelled).toBe(true);
      expect(await auditRowsFor(entityId)).toEqual([]);
    },
  );

  test("an archive stream cannot exceed its understated object size limit", async () => {
    const { fieldId, entityId } = await seedFile({
      fileName: "record.ofd",
      mimeType: "application/zip",
      pdfFileId: null,
    });
    const chunk = new Uint8Array(1024 * 1024);
    let transferred = 0;
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          transferred += chunk.byteLength;
          controller.enqueue(chunk);
        },
        cancel() {
          cancelled = true;
        },
      },
      { highWaterMark: 0 },
    );
    const response = await withTestFetch(
      asFetchMock(
        async () =>
          new Response(body, { headers: { "content-length": "2048" } }),
      ),
      async () =>
        await structuredDocumentEndpoint.handler(
          legalFileContext(fieldId, scopedDbA()),
        ),
    );
    expectArchiveLimit(response);
    expect(transferred).toBe(DOCUMENT_ARCHIVE_MAX_BYTES + chunk.byteLength);
    expect(cancelled).toBe(true);
    expect(await auditRowsFor(entityId)).toEqual([]);
  });

  test("propagates unrelated storage failures", async () => {
    const mimeType = "application/zip";
    const { fieldId, fileId } = await seedFile({
      fileName: "record.ofd",
      mimeType,
      pdfFileId: null,
    });
    fake.failNext({
      method: "GET",
      status: 403,
      code: "AccessDenied",
      key: fileKeyFor(fileId, mimeType),
    });

    const failure = await rejectionOf(
      loadLegalFileSource(
        {
          fieldId,
          scopedDb: scopedDbA(),
          workspaceId: ids.wsA1,
          organizationId: ids.orgA,
          recordAuditEvent: recorderA(),
        },
        ["ofd"],
      ),
    );
    expect(failure).toMatchObject({
      _tag: "S3ObjectReadError",
      status: 403,
      code: "AccessDenied",
    });
  });
});

describe("ASiC file delivery", () => {
  test("an existing generic ZIP upload exposes the same named document in Files and AI", async () => {
    const { fieldId, entityId, entityVersionId } = await seedAsic();
    await testDb
      .update(entities)
      .set({ currentVersionId: entityVersionId })
      .where(eq(entities.id, entityId));
    const view = await asicPreviewEndpoint.handler(
      legalFileContext(fieldId, scopedDbA()),
    );
    expect(view).toMatchObject({
      members: [
        { fileName: "lisa.txt", text: "Töölepingu lisa", status: "readable" },
      ],
    });
    await expectOneContentRow(entityId, {
      action: "access",
      metadata: { fieldId, format: "asic-e" },
    });
    const read = await LEGAL_FILE_READERS.asicE({
      fieldId,
      scopedDb: scopedDbA(),
      workspaceId: ids.wsA1,
      organizationId: ids.orgA,
      recordAuditEvent: recorderA(),
      purpose: "agent",
    });
    const { text } = read.unwrap();
    expect(text).toContain("lisa.txt");
    expect(text).toContain("Töölepingu lisa");
    expect(text).toContain("unverified");
  });
  test("refuses an ASiC field in another matter", async () => {
    const { fieldId } = await seedFile(
      {
        fileName: "record.asics",
        mimeType: "application/zip",
        pdfFileId: null,
      },
      "b",
    );
    expect(
      answeredStatus(
        await asicPreviewEndpoint.handler(
          legalFileContext(fieldId, scopedDbA()),
        ),
      ),
    ).toBe(404);
  });
});

describe("ZIP archive delivery", () => {
  test("an archive shows the same files in Files and AI, a locked one with its reason", async () => {
    const { fieldId, entityId, entityVersionId } = await seedZip();
    await testDb
      .update(entities)
      .set({ currentVersionId: entityVersionId })
      .where(eq(entities.id, entityId));
    const view = await zipArchivePreviewEndpoint.handler(
      legalFileContext(fieldId, scopedDbA()),
    );
    expect(view).toMatchObject({
      files: [
        {
          fileName: "vyjádření.txt",
          folder: "podání",
          part: { part: "member:0", mediaType: "text/plain" },
          text: "Vyjádření žalovaného k žalobě",
          status: "readable",
        },
        {
          fileName: "znalecký posudek.pdf",
          part: null,
          unavailable: "encrypted",
        },
        {
          fileName: "podklady.eml",
          folder: "korespondence",
          part: { part: "member:2" },
        },
      ],
    });
    await expectOneContentRow(entityId, {
      action: "access",
      metadata: { fieldId, format: "zip" },
    });
    const read = await LEGAL_FILE_READERS.zip({
      fieldId,
      scopedDb: scopedDbA(),
      workspaceId: ids.wsA1,
      organizationId: ids.orgA,
      recordAuditEvent: recorderA(),
      purpose: "agent",
    });
    const { text } = read.unwrap();
    expect(text).toContain("podání/vyjádření.txt");
    expect(text).toContain("Vyjádření žalovaného k žalobě");
    expect(text).toContain(
      "The file is encrypted, so it was not read or scanned.",
    );
  });

  test("an email in an archive lists its attachments, each opening by its path", async () => {
    const { fieldId, entityId } = await seedZip();
    const listed = await readFilePartListEndpoint.handler(
      partListContext(fieldId, "member:2", scopedDbA()),
    );
    expect(listed).toEqual({
      files: [
        {
          fileName: "plna-moc.txt",
          folder: null,
          sizeBytes: new TextEncoder().encode("Plná moc ze dne 2. 11. 2026")
            .byteLength,
          part: expect.objectContaining({
            part: "member:2/attachment:0",
            fileName: "plna-moc.txt",
          }),
          unavailable: null,
          charset: "utf-8",
        },
      ],
    });
    await expectOneContentRow(entityId, {
      action: "access",
      metadata: { fieldId, format: "zip", part: "member:2" },
    });
    const issued = (
      await readPartUrl(fieldId, "member:2/attachment:0")
    ).unwrap();
    expect(issued).toMatchObject({ fileName: "plna-moc.txt" });
    const response = (await redeemPartUrl(issued.presignedUrl)).unwrap();
    expect(await response.text()).toBe("Plná moc ze dne 2. 11. 2026");
  });

  test("a locked file and a file that holds no files open nothing, and record nothing", async () => {
    const { fieldId, entityId } = await seedZip();
    const locked = await readPartUrl(fieldId, "member:1");
    expect(locked.isErr() && locked.error.status).toBe(404);
    expect(
      answeredStatus(
        await readFilePartListEndpoint.handler(
          partListContext(fieldId, "member:0", scopedDbA()),
        ),
      ),
    ).toBe(404);
    expect(await auditRowsFor(entityId)).toEqual([]);
  });

  test("refuses another matter's archive and its parts", async () => {
    const { fieldId, entityId } = await seedFile(
      {
        fileName: "podklady-ke-sporu.zip",
        mimeType: "application/zip",
        pdfFileId: null,
      },
      "b",
    );
    expect(
      answeredStatus(
        await zipArchivePreviewEndpoint.handler(
          legalFileContext(fieldId, scopedDbA()),
        ),
      ),
    ).toBe(404);
    expect(
      answeredStatus(
        await readFilePartListEndpoint.handler(
          partListContext(fieldId, "member:2", scopedDbA()),
        ),
      ),
    ).toBe(404);
    expect(await auditRowsFor(entityId)).toEqual([]);
  });

  test("the files inside a part cost the same as a matter grows", async () => {
    const { fieldId } = await seedZip();
    const context = partListContext(fieldId, "member:2", scopedDbA());
    const small = await filePartListScalingScenario.measure(context);
    const unrelated = Array.from({ length: 80 }, () => ({
      id: createSafeId<"entity">(),
      name: "Docket entry",
      kind: "document" as const,
      workspaceId: ids.wsA1,
    }));
    seededEntityIds.push(...unrelated.map(({ id }) => id));
    await testDb.insert(entities).values(unrelated);
    const large = await filePartListScalingScenario.measure(context);
    expect(small.statements).toBeGreaterThan(0);
    expect(
      readScalingViolations({
        small,
        large,
        budget: { maxStatements: 10, maxTransactionRoundTrips: 0 },
      }),
    ).toEqual([]);
  });
});

describe("ZIP names in the organization's code page", () => {
  // "Důkazy.pdf" written by Windows set to code page 852, without the UTF-8
  // flag: its one byte above 0x7F is "ů" in 852 and "à" in 437, a tie.
  const TIED_NAME =
    encodeDosCodePage("Důkazy.pdf", "ibm852") ?? panic("852 writes the name");

  /** An archive holding the name, and an archive in it holding it too. */
  const seedTiedZip = async () =>
    await seedStored(
      {
        fileName: "dukazy-ke-sporu.zip",
        mimeType: "application/zip",
        pdfFileId: null,
      },
      makeZipArchive([
        { name: TIED_NAME, data: "%PDF-1.7", flags: 0 },
        {
          name: "spis.zip",
          data: makeZipArchive([
            { name: TIED_NAME, data: "%PDF-1.7", flags: 0 },
          ]),
          method: 0,
        },
      ]),
    );

  const practising = async (countryCode: "CZ" | "DE") =>
    await testDb
      .insert(organizationSettings)
      .values({
        organizationId: ids.orgA,
        practiceJurisdictions: [{ countryCode, isPrimary: true }],
      })
      .onConflictDoUpdate({
        target: organizationSettings.organizationId,
        set: { practiceJurisdictions: [{ countryCode, isPrimary: true }] },
      });

  /**
   * The tied name as the preview, the part list of the archive inside and
   * the text an agent reads all show it: `shown`, never `other`.
   */
  const expectShown = async (
    fieldId: SafeId<"field">,
    { shown, other }: { shown: string; other: string },
  ) => {
    expect(
      await zipArchivePreviewEndpoint.handler(
        legalFileContext(fieldId, scopedDbA()),
      ),
    ).toMatchObject({
      files: [{ fileName: shown }, { fileName: "spis.zip" }],
    });
    expect(
      await readFilePartListEndpoint.handler(
        partListContext(fieldId, "member:1", scopedDbA()),
      ),
    ).toMatchObject({ files: [{ fileName: shown }] });
    const { text } = (
      await LEGAL_FILE_READERS.zip({
        fieldId,
        scopedDb: scopedDbA(),
        workspaceId: ids.wsA1,
        organizationId: ids.orgA,
        recordAuditEvent: recorderA(),
        purpose: "agent",
      })
    ).unwrap();
    expect(text).toContain(shown);
    expect(text).not.toContain(other);
  };

  test("a tie reads in 852 for a Czech practice and in 437 for a German one", async () => {
    const before = await testDb.query.organizationSettings.findFirst({
      where: { organizationId: { eq: ids.orgA } },
      columns: { practiceJurisdictions: true },
    });
    const { fieldId, entityId, entityVersionId } = await seedTiedZip();
    await testDb
      .update(entities)
      .set({ currentVersionId: entityVersionId })
      .where(eq(entities.id, entityId));
    try {
      await practising("CZ");
      await expectShown(fieldId, { shown: "Důkazy.pdf", other: "Dàkazy.pdf" });
      await practising("DE");
      await expectShown(fieldId, { shown: "Dàkazy.pdf", other: "Důkazy.pdf" });
    } finally {
      await (before === undefined
        ? testDb
            .delete(organizationSettings)
            .where(eq(organizationSettings.organizationId, ids.orgA))
        : testDb
            .update(organizationSettings)
            .set({ practiceJurisdictions: before.practiceJurisdictions })
            .where(eq(organizationSettings.organizationId, ids.orgA)));
    }
  });
});

describe("mailbox delivery", () => {
  test("a mailbox lists its messages in Files and reads its text for AI", async () => {
    const { fieldId, entityId, entityVersionId } = await seedMbox();
    await testDb
      .update(entities)
      .set({ currentVersionId: entityVersionId })
      .where(eq(entities.id, entityId));
    const view = await mailboxPreviewEndpoint.handler(
      legalFileContext(fieldId, scopedDbA()),
    );
    expect(view).toMatchObject({
      truncated: false,
      messages: [
        {
          subject: "Spis 23 C 118/2026, podklady k jednání",
          from: expect.stringContaining("kalina@ak-kalina-vesela.cz"),
          // No folder header: the mailbox file is the folder.
          folder: "spis-23-C-118-2026",
          part: {
            part: "message:0",
            fileName: "Spis 23 C 118_2026, podklady k jednání.eml",
            mediaType: EML_MIME_TYPE,
          },
          unavailable: null,
        },
        { folder: "Spisy/23 C 118-2026,Důležité", part: { part: "message:1" } },
        { subject: "Vyjádření k žalobě", folder: "Spisy/Stavby Hradec" },
        { subject: "Plná moc a výzva", part: { part: "message:3" } },
      ],
    });
    await expectOneContentRow(entityId, {
      action: "access",
      metadata: { fieldId, format: MBOX_FILE_FORMAT.auditFormat },
    });
    const read = await LEGAL_FILE_READERS.mbox({
      fieldId,
      scopedDb: scopedDbA(),
      workspaceId: ids.wsA1,
      organizationId: ids.orgA,
      recordAuditEvent: recorderA(),
      purpose: "agent",
    });
    const { text } = read.unwrap();
    expect(text).toStartWith("Mailbox.");
    expect(text).toContain("Subject: Vyjádření k žalobě");
    expect(text).toContain("From the court's summons");
    expect(text).toContain("Attachments: plna-moc.txt, vyzva.eml");
  });

  test("a message opens as an email, and its attachments by their paths", async () => {
    const { fieldId, entityId } = await seedMbox();
    const issued = (await readPartUrl(fieldId, "message:3")).unwrap();
    expect(issued).toMatchObject({
      fileName: "Plná moc a výzva.eml",
      mimeType: EML_MIME_TYPE,
    });
    const message = await (
      await redeemPartUrl(issued.presignedUrl)
    )
      .unwrap()
      .text();
    expect(message).toBe(new TextDecoder().decode(MAILBOX.expected[3]));
    // The message alone was read, by its range; the mailbox was streamed.
    const ranges = fake.requests.flatMap(({ method, range }) =>
      method === "GET" && range !== null ? [range] : [],
    );
    expect(ranges.length).toBeGreaterThan(0);
    expect(new Set(ranges).size).toBe(1);

    const listed = await readFilePartListEndpoint.handler(
      partListContext(fieldId, "message:3", scopedDbA()),
    );
    expect(listed).toMatchObject({
      files: [
        { fileName: "plna-moc.txt", part: { part: "message:3/attachment:0" } },
        { fileName: "vyzva.eml", part: { part: "message:3/attachment:1" } },
      ],
    });
    const attachment = (
      await readPartUrl(fieldId, "message:3/attachment:0")
    ).unwrap();
    expect(
      await (await redeemPartUrl(attachment.presignedUrl)).unwrap().text(),
    ).toBe(POWER_OF_ATTORNEY);

    const reading = await emailReadingEndpoint.handler({
      ...legalFileContext(fieldId, scopedDbA()),
      query: { part: "message:3" },
    });
    expect(reading).toMatchObject({
      subject: "Plná moc a výzva",
      text: expect.stringContaining("posílám plnou moc"),
      attachments: [
        { part: "message:3/attachment:0", fileName: "plna-moc.txt" },
        { part: "message:3/attachment:1", fileName: "vyzva.eml" },
      ],
    });
    const forwarded = await emailReadingEndpoint.handler({
      ...legalFileContext(fieldId, scopedDbA()),
      query: { part: "message:3/attachment:1" },
    });
    expect(forwarded).toMatchObject({ subject: "Fwd: Výzva k zaplacení" });
    expect(
      (await auditRowsFor(entityId)).map(({ metadata }) => metadata),
    ).toContainEqual(
      expect.objectContaining({ format: "mbox", part: "message:3" }),
    );
  });

  test("a message the mailbox does not have is not found and records nothing", async () => {
    const { fieldId, entityId } = await seedMbox();
    const missing = await readPartUrl(fieldId, "message:9");
    expect(missing.isErr() && missing.error.status).toBe(404);
    expect(await auditRowsFor(entityId)).toEqual([]);
  });

  test("refuses another matter's mailbox and its messages", async () => {
    const { fieldId, entityId } = await seedMbox("b");
    expect(
      answeredStatus(
        await mailboxPreviewEndpoint.handler(
          legalFileContext(fieldId, scopedDbA()),
        ),
      ),
    ).toBe(404);
    const message = await readPartUrl(fieldId, "message:0");
    expect(message.isErr() && message.error.status).toBe(404);
    expect(await auditRowsFor(entityId)).toEqual([]);
  });
});

describe("Outlook mailbox delivery", () => {
  test("a PST lists its messages folder by folder and reads its text for AI", async () => {
    const { fieldId, entityId, entityVersionId } = await seedPst();
    await testDb
      .update(entities)
      .set({ currentVersionId: entityVersionId })
      .where(eq(entities.id, entityId));
    const view = await mailboxPreviewEndpoint.handler(
      legalFileContext(fieldId, scopedDbA()),
    );
    expect(view).toMatchObject({
      truncated: false,
      messages: [
        {
          subject: "Smlouva o převodu podílu: návrh k připomínkám",
          from: "Petra Vlková",
          folder: "Doručená pošta",
          part: {
            part: "message:0",
            fileName: "Smlouva o převodu podílu_ návrh k připomínkám.eml",
            mediaType: EML_MIME_TYPE,
          },
          unavailable: null,
        },
        { subject: "Re: Termín jednání" },
        { subject: null, fileName: "korespondence-3.eml" },
        { subject: "Zápis z porady" },
        { subject: "Plná moc" },
        {
          subject: "Fwd: Výzva k úhradě",
          folder: "Doručená pošta/Klienti/Fiktivní stavby",
        },
        { subject: "Spis ve skenech", part: null, unavailable: "tooLarge" },
        { folder: "Odeslaná pošta" },
        { subject: "Uzavření věci", folder: "Archiv/2023" },
      ],
    });
    await expectOneContentRow(entityId, {
      action: "access",
      metadata: { fieldId, format: PST_FILE_FORMAT.auditFormat },
    });
    const read = await LEGAL_FILE_READERS.pst({
      fieldId,
      scopedDb: scopedDbA(),
      workspaceId: ids.wsA1,
      organizationId: ids.orgA,
      recordAuditEvent: recorderA(),
      purpose: "agent",
    });
    const { text } = read.unwrap();
    expect(text).toStartWith("Mailbox.");
    expect(text).toContain("Subject: Re: Termín jednání");
    expect(text).toContain(
      "Attachments: navrh-smlouvy.pdf, poznámky k návrhu.txt",
    );
  });

  test("a message opens as an email, and its attachments by their paths", async () => {
    const { fieldId, entityId } = await seedPst();
    const issued = (await readPartUrl(fieldId, "message:0")).unwrap();
    expect(issued).toMatchObject({
      fileName: "Smlouva o převodu podílu_ návrh k připomínkám.eml",
      mimeType: EML_MIME_TYPE,
    });
    const message = await (
      await redeemPartUrl(issued.presignedUrl)
    )
      .unwrap()
      .text();
    expect(message).toContain("From: =?UTF-8?B?");
    expect(message).toContain("<petra.vlkova@vlkova-lisy.example>");

    const listed = await readFilePartListEndpoint.handler(
      partListContext(fieldId, "message:0", scopedDbA()),
    );
    expect(listed).toMatchObject({
      files: [
        {
          fileName: "navrh-smlouvy.pdf",
          part: { part: "message:0/attachment:0" },
        },
        {
          fileName: "poznámky k návrhu.txt",
          part: { part: "message:0/attachment:1" },
        },
      ],
    });
    const notes = (
      await readPartUrl(fieldId, "message:0/attachment:1")
    ).unwrap();
    expect(
      await (await redeemPartUrl(notes.presignedUrl)).unwrap().text(),
    ).toContain("Konkurenční doložka");

    const reading = await emailReadingEndpoint.handler({
      ...legalFileContext(fieldId, scopedDbA()),
      query: { part: "message:0" },
    });
    expect(reading).toMatchObject({
      subject: "Smlouva o převodu podílu: návrh k připomínkám",
      attachments: [
        { part: "message:0/attachment:0", fileName: "navrh-smlouvy.pdf" },
        { part: "message:0/attachment:1", fileName: "poznámky k návrhu.txt" },
      ],
    });
    expect(
      (await auditRowsFor(entityId)).map(({ metadata }) => metadata),
    ).toContainEqual(
      expect.objectContaining({ format: "pst", part: "message:0" }),
    );
  });

  test("a message over the bound, or one it does not have, is not opened and records nothing", async () => {
    const { fieldId, entityId } = await seedPst();
    const tooLarge = await readPartUrl(fieldId, "message:6");
    expect(tooLarge.isErr() && tooLarge.error.status).toBe(422);
    const missing = await readPartUrl(fieldId, "message:9");
    expect(missing.isErr() && missing.error.status).toBe(404);
    expect(await auditRowsFor(entityId)).toEqual([]);
  });

  test("refuses another matter's mailbox and its messages", async () => {
    const { fieldId, entityId } = await seedPst("b");
    expect(
      answeredStatus(
        await mailboxPreviewEndpoint.handler(
          legalFileContext(fieldId, scopedDbA()),
        ),
      ),
    ).toBe(404);
    const message = await readPartUrl(fieldId, "message:0");
    expect(message.isErr() && message.error.status).toBe(404);
    expect(await auditRowsFor(entityId)).toEqual([]);
  });
});

describe("signed container delivery", () => {
  test("an existing generic upload shows the same documents and signers in Files and AI", async () => {
    const { fieldId, entityId, entityVersionId } = await seedEAkta();
    await testDb
      .update(entities)
      .set({ currentVersionId: entityVersionId })
      .where(eq(entities.id, entityId));
    const view = await signedDossierPreviewEndpoint.handler(
      legalFileContext(fieldId, scopedDbA()),
    );
    expect(view).toMatchObject({
      signers: [{ name: "Example frame signer" }],
      documents: [
        {
          fileName: "kérelem.txt",
          text: "Kérelem szövege",
          status: "readable",
          part: { part: "document:0", mediaType: "text/plain" },
        },
        {
          fileName: "végzés.pdf",
          part: { part: "document:1", mediaType: PDF_MIME_TYPE },
        },
      ],
    });
    await expectOneContentRow(entityId, {
      action: "access",
      metadata: { fieldId, format: E_AKTA_FILE_FORMAT.auditFormat },
    });
    const read = await LEGAL_FILE_READERS.eAkta({
      fieldId,
      scopedDb: scopedDbA(),
      workspaceId: ids.wsA1,
      organizationId: ids.orgA,
      recordAuditEvent: recorderA(),
      purpose: "agent",
    });
    const { text } = read.unwrap();
    expect(text).toContain("kérelem.txt");
    expect(text).toContain("Kérelem szövege");
    expect(text).toContain("Example frame signer");
    expect(text).toContain("unverified");
  });

  test("serves the exact embedded PDF through the part link, scoped and audited", async () => {
    const pdf = await pdfBytes();
    const { fieldId, entityId } = await seedEAkta(pdf);
    const issued = (await readPartUrl(fieldId, "document:1")).unwrap();
    expect(issued).toMatchObject({
      fileName: "végzés.pdf",
      mimeType: PDF_MIME_TYPE,
    });
    const response = (await redeemPartUrl(issued.presignedUrl)).unwrap();
    expect(response.headers.get("content-type")).toBe(PDF_MIME_TYPE);
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(
      new Uint8Array(pdf),
    );
    await expectOneContentRow(entityId, {
      action: "download",
      metadata: {
        fieldId,
        format: E_AKTA_FILE_FORMAT.auditFormat,
        part: "document:1",
      },
    });
  });

  test("serves a document of any type, as its preview lists it", async () => {
    const { fieldId } = await seedEAkta();
    const issued = (await readPartUrl(fieldId, "document:0")).unwrap();
    expect(issued).toMatchObject({
      fileName: "kérelem.txt",
      mimeType: "text/plain",
    });
    const response = (await redeemPartUrl(issued.presignedUrl)).unwrap();
    expect(await response.text()).toBe("Kérelem szövege");
  });

  test("the preview and the part link refuse a signed container in another matter", async () => {
    const { fieldId, entityId } = await seedFile(
      {
        fileName: "podanie.zep",
        mimeType: "application/zip",
        pdfFileId: null,
      },
      "b",
    );
    expect(
      answeredStatus(
        await signedDossierPreviewEndpoint.handler(
          legalFileContext(fieldId, scopedDbA()),
        ),
      ),
    ).toBe(404);
    const read = await readPartUrl(fieldId, "document:0");
    expect(read.isErr() && read.error.status).toBe(404);
    expect(await auditRowsFor(entityId)).toEqual([]);
  });

  const growMatter = async () => {
    const unrelated = Array.from({ length: 80 }, () => ({
      id: createSafeId<"entity">(),
      name: "Docket entry",
      kind: "document" as const,
      workspaceId: ids.wsA1,
    }));
    seededEntityIds.push(...unrelated.map(({ id }) => id));
    await testDb.insert(entities).values(unrelated);
  };

  test("preview cost stays bounded as a matter grows", async () => {
    const { fieldId } = await seedEAkta();
    const context = legalFileContext(fieldId, scopedDbA());
    const small = await signedDossierPreviewScalingScenario.measure(context);
    await growMatter();
    const large = await signedDossierPreviewScalingScenario.measure(context);
    expect(small.statements).toBeGreaterThan(0);
    expect(small.rows).toBe(2);
    expect(
      readScalingViolations({
        small,
        large,
        budget: { maxStatements: 10, maxTransactionRoundTrips: 0 },
      }),
    ).toEqual([]);
  });
});

describe("CAdES file delivery", () => {
  test("serves the exact embedded PDF through the part link, scoped and audited", async () => {
    const bytes = await pdfBytes();
    const file = await seedCades(bytes);
    const issued = (await readPartUrl(file.fieldId, "content:0")).unwrap();
    const response = (await redeemPartUrl(issued.presignedUrl)).unwrap();
    expect(response.headers.get("content-type")).toBe(PDF_MIME_TYPE);
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(
      new Uint8Array(bytes),
    );
    await expectOneContentRow(file.entityId, {
      action: "download",
      metadata: { format: "cades", fieldId: file.fieldId, part: "content:0" },
    });
  });

  test("reads a stored generic-MIME signed file for the agent", async () => {
    const content = "Clausola terza";
    const { fieldId, entityId, entityVersionId } = await seedStored(
      {
        fileName: "contratto.txt.p7m",
        mimeType: "application/octet-stream",
        pdfFileId: null,
      },
      await wrapP7m(new TextEncoder().encode(content)),
    );
    await testDb
      .update(entities)
      .set({ currentVersionId: entityVersionId })
      .where(eq(entities.id, entityId));
    const read = await LEGAL_FILE_READERS.cades({
      fieldId,
      scopedDb: scopedDbA(),
      workspaceId: ids.wsA1,
      organizationId: ids.orgA,
      recordAuditEvent: recorderA(),
      purpose: "agent",
    });
    expect(read.unwrap().text).toContain(content);
    expect(read.unwrap().text).toContain("unverified");
  });

  test("the preview and the part link refuse files from another matter", async () => {
    const { fieldId } = await seedFile(
      {
        fileName: "contratto.p7m",
        mimeType: CADES_FILE_FORMAT.mimeType,
        pdfFileId: null,
      },
      "b",
    );
    const context = legalFileContext(fieldId, scopedDbA());
    const read = await readPartUrl(fieldId, "content:0");
    expect(read.isErr() && read.error.status).toBe(404);
    expect(answeredStatus(await cadesPreviewEndpoint.handler(context))).toBe(
      404,
    );
  });

  test.each([
    { scenario: cadesPreviewScalingScenario, seed: seedCades },
    { scenario: asicPreviewScalingScenario, seed: seedAsic },
    { scenario: zipArchiveScalingScenario, seed: seedZip },
    { scenario: mailboxScalingScenario, seed: seedMbox },
  ])(
    "$scenario.name cost stays bounded as a matter grows",
    async ({ scenario: { measure }, seed }) => {
      const { fieldId } = await seed();
      const context = legalFileContext(fieldId, scopedDbA());
      const small = await measure(context);
      const unrelated = Array.from({ length: 80 }, () => ({
        id: createSafeId<"entity">(),
        name: "Docket entry",
        kind: "document" as const,
        workspaceId: ids.wsA1,
      }));
      seededEntityIds.push(...unrelated.map(({ id }) => id));
      await testDb.insert(entities).values(unrelated);
      const large = await measure(context);
      expect(small.statements).toBeGreaterThan(0);
      expect(small.rows).toBe(1);
      expect(
        readScalingViolations({
          small,
          large,
          budget: { maxStatements: 10, maxTransactionRoundTrips: 0 },
        }),
      ).toEqual([]);
    },
  );
});

const savePartContext = (fieldId: SafeId<"field">, part: string) =>
  createTestHandlerContext<Parameters<typeof saveFilePartEndpoint.handler>[0]>({
    workspaceId: ids.wsA1,
    session: { activeOrganizationId: ids.orgA },
    user: { id: ids.userA1 },
    audit: recorderA(),
    createAuditRecorder: ({
      workspaceId,
    }: { workspaceId?: SafeId<"workspace"> | null } = {}) =>
      createAuditRecorder({
        organizationId: ids.orgA,
        workspaceId: workspaceId ?? ids.wsA1,
        userId: ids.userA1,
        request: new Request("https://api.example.test/files"),
        server: null,
      }),
    getWorkspaceAccess: async (workspaceId) =>
      await Promise.resolve(
        workspaceId === ids.wsA1
          ? { id: workspaceId, status: "active" as const }
          : null,
      ),
    scopedDb: scopedDbA(),
    safeDb: createSafeDb(testDb, [ids.wsA1], ids.orgA, ids.userA1),
    params: { workspaceId: ids.wsA1, fieldId },
    body: { part, destinationWorkspaceId: ids.wsA1, parentId: null },
    server: null,
  });

const documentsInMatterA = async () =>
  (
    await testDb
      .select({ id: entities.id })
      .from(entities)
      .where(eq(entities.workspaceId, ids.wsA1))
  ).length;

describe("saving a file part", () => {
  test("a listed part becomes a document whose creation records the part it came from", async () => {
    const source = await seedAsic();
    const saved = await saveFilePartEndpoint.handler(
      savePartContext(source.fieldId, "member:0"),
    );
    if (saved instanceof HttpStatusResponse) {
      panic(`Expected the part to be saved, got ${String(saved.code)}`);
    }
    seededEntityIds.push(saved.entityId);
    expect(saved.fileName).toBe("lisa.txt");
    const [created] = await testDb
      .select({ content: fields.content })
      .from(fields)
      .where(eq(fields.id, saved.fieldId));
    // Stored as the part link delivers it: its name, type and bytes.
    expect(created?.content).toMatchObject({
      type: "file",
      fileName: "lisa.txt",
      mimeType: "text/plain",
      sizeBytes: new TextEncoder().encode("Töölepingu lisa").byteLength,
    });
    expect(await auditRowsFor(saved.entityId)).toEqual([
      expect.objectContaining({
        workspaceId: ids.wsA1,
        userId: ids.userA1,
        metadata: expect.objectContaining({
          provenance: {
            type: "file_part",
            part: "member:0",
            sourceEntityId: source.entityId,
            sourceFieldId: source.fieldId,
            sourceWorkspaceId: ids.wsA1,
          },
        }),
      }),
    ]);
    // The copy's creation is the record; the source logs no separate delivery.
    expect(await auditRowsFor(source.entityId)).toEqual([]);
  });

  test("a part the file's preview does not list is refused and nothing is created", async () => {
    const source = await seedAsic();
    const before = await documentsInMatterA();
    for (const part of ["member:1", "attachment:0", "content:0"]) {
      expectStatus(
        await saveFilePartEndpoint.handler(
          savePartContext(source.fieldId, part),
        ),
        404,
      );
    }
    expect(await documentsInMatterA()).toBe(before);
    expect(await auditRowsFor(source.entityId)).toEqual([]);
  });

  test("another matter's file part is not saved", async () => {
    const { fieldId, entityId } = await seedFile(
      { fileName: "toimik.BDOC", mimeType: "application/zip", pdfFileId: null },
      "b",
    );
    const before = await documentsInMatterA();
    expectStatus(
      await saveFilePartEndpoint.handler(savePartContext(fieldId, "member:0")),
      404,
    );
    expect(await documentsInMatterA()).toBe(before);
    expect(await auditRowsFor(entityId)).toEqual([]);
  });
});

const readDataBox = async (fieldId: SafeId<"field">, scopedDb: ScopedDb) =>
  await readDataBoxFile({
    fieldId,
    scopedDb,
    workspaceId: ids.wsA1,
    organizationId: ids.orgA,
    recordAuditEvent: recorderA(),
  });

// Unique per test: the matter is shared, and a digest finds any equal bytes.
const signedText = () =>
  new TextEncoder().encode(
    `Smlouva o dílo, podepsané znění ${Bun.randomUUIDv7()}`,
  );

/** A current matter document whose stored bytes are `bytes`. */
const seedCurrent = async (
  stored: StoredFile,
  bytes: Uint8Array,
  side: "a" | "b" = "a",
) => {
  const seeded =
    side === "a"
      ? await seedStored(
          {
            ...stored,
            sha256Hex: sha256Hex(bytes),
            sizeBytes: bytes.byteLength,
          },
          bytes,
        )
      : await seedFile(
          {
            ...stored,
            sha256Hex: sha256Hex(bytes),
            sizeBytes: bytes.byteLength,
          },
          "b",
        );
  await testDb
    .update(entities)
    .set({ currentVersionId: seeded.entityVersionId })
    .where(eq(entities.id, seeded.entityId));
  return seeded;
};

const seedEnvelopingXades = async () =>
  await seedStored(
    { fileName: "podanie.xml", mimeType: "text/xml", pdfFileId: null },
    await envelopingXades(await pdfBytes()),
  );

const signaturePreview = async (fieldId: SafeId<"field">) => {
  const preview = await signaturePreviewEndpoint.handler(
    legalFileContext(fieldId, scopedDbA()),
  );
  if (preview instanceof HttpStatusResponse) {
    return panic(`Expected a signature preview, got ${preview.code}`);
  }
  return preview;
};

describe("detached signature delivery", () => {
  test("names the signed document in the reader's matter, bound by digest", async () => {
    const SIGNED_TEXT = signedText();
    const signed = await seedCurrent(
      { fileName: "smlouva.pdf", mimeType: PDF_MIME_TYPE, pdfFileId: null },
      SIGNED_TEXT,
    );
    // The same name and bytes in a matter the reader cannot open.
    await seedCurrent(
      { fileName: "smlouva.pdf", mimeType: PDF_MIME_TYPE, pdfFileId: null },
      SIGNED_TEXT,
      "b",
    );
    const signature = await seedCurrent(
      {
        fileName: "smlouva.pdf.p7s",
        mimeType: "application/pkcs7-signature",
        pdfFileId: null,
      },
      await detachedCms(SIGNED_TEXT),
    );
    const preview = await signaturePreview(signature.fieldId);
    expect(preview).toMatchObject({
      type: "signature",
      standard: "cades",
      packaging: "detached",
      document: null,
      signedFiles: [
        {
          entityId: signed.entityId,
          fieldId: signed.fieldId,
          fileName: "smlouva.pdf",
          binding: "digestMatches",
        },
      ],
    });
    await expectOneContentRow(signature.entityId, {
      action: "access",
      metadata: { fieldId: signature.fieldId, format: "cades-detached" },
    });
    // Reading the signature reads nothing of the signed document.
    expect(await auditRowsFor(signed.entityId)).toEqual([]);

    const agent = await LEGAL_FILE_READERS.cadesDetached({
      fieldId: signature.fieldId,
      scopedDb: scopedDbA(),
      workspaceId: ids.wsA1,
      organizationId: ids.orgA,
      recordAuditEvent: recorderA(),
      purpose: "agent",
    });
    expect(agent.unwrap().text).toContain(
      "Document in this matter: smlouva.pdf (its stored bytes match the digest the signature states; this binds the bytes, it does not verify the signature)",
    );
  });

  test("tells a renamed signed copy from a changed file of the signed name", async () => {
    const SIGNED_TEXT = signedText();
    const renamed = await seedCurrent(
      { fileName: "sken 0042.pdf", mimeType: PDF_MIME_TYPE, pdfFileId: null },
      SIGNED_TEXT,
    );
    const changed = await seedCurrent(
      { fileName: "dodatek.pdf", mimeType: PDF_MIME_TYPE, pdfFileId: null },
      new TextEncoder().encode("Smlouva o dílo, změněné znění"),
    );
    const signature = await seedCurrent(
      {
        fileName: "dodatek.p7s",
        mimeType: "application/octet-stream",
        pdfFileId: null,
      },
      await detachedCms(SIGNED_TEXT),
    );
    const preview = await signaturePreview(signature.fieldId);
    expect(preview.type === "signature" && preview.signedFiles).toEqual([
      {
        entityId: renamed.entityId,
        fieldId: renamed.fieldId,
        fileName: "sken 0042.pdf",
        binding: "digestMatches",
      },
      {
        entityId: changed.entityId,
        fieldId: changed.fieldId,
        fileName: "dodatek.pdf",
        binding: "digestDiffers",
      },
    ]);
  });

  test("compares a SHA-1 digest against the stored bytes of the named file", async () => {
    const SIGNED_TEXT = signedText();
    const signed = await seedCurrent(
      { fileName: "wniosek.pdf", mimeType: PDF_MIME_TYPE, pdfFileId: null },
      SIGNED_TEXT,
    );
    const signature = await seedCurrent(
      {
        fileName: "wniosek.pdf.sig",
        mimeType: "application/octet-stream",
        pdfFileId: null,
      },
      await detachedCms(SIGNED_TEXT, { digestAlgorithm: "SHA-1" }),
    );
    const preview = await signaturePreview(signature.fieldId);
    expect(preview.type === "signature" && preview.signedFiles).toEqual([
      {
        entityId: signed.entityId,
        fieldId: signed.fieldId,
        fileName: "wniosek.pdf",
        binding: "digestMatches",
      },
    ]);
  });

  test("finds the signed file whatever the case of its name", async () => {
    const SIGNED_TEXT = signedText();
    const signed = await seedCurrent(
      { fileName: "Odvolani.Pdf", mimeType: PDF_MIME_TYPE, pdfFileId: null },
      SIGNED_TEXT,
    );
    const signature = await seedCurrent(
      {
        fileName: "odvolani.p7s",
        mimeType: "application/octet-stream",
        pdfFileId: null,
      },
      await detachedCms(SIGNED_TEXT, { digestAlgorithm: "SHA-1" }),
    );
    const preview = await signaturePreview(signature.fieldId);
    expect(preview.type === "signature" && preview.signedFiles).toEqual([
      {
        entityId: signed.entityId,
        fieldId: signed.fieldId,
        fileName: "Odvolani.Pdf",
        binding: "digestMatches",
      },
    ]);
  });

  test("a plain .xml file is not a signature, and nothing is delivered", async () => {
    const plain = await seedStored(
      { fileName: "faktura.xml", mimeType: "text/xml", pdfFileId: null },
      new TextEncoder().encode("<faktura><castka>100</castka></faktura>"),
    );
    expect(await signaturePreview(plain.fieldId)).toEqual({
      type: "notSignature",
    });
    expect(await auditRowsFor(plain.entityId)).toEqual([]);
  });

  test("a file named as a signature that holds none is unreadable", async () => {
    const named = await seedStored(
      {
        fileName: "podpis.p7s",
        mimeType: "application/pkcs7-signature",
        pdfFileId: null,
      },
      new TextEncoder().encode("not a signature"),
    );
    expectStatus(
      await signaturePreviewEndpoint.handler(
        legalFileContext(named.fieldId, scopedDbA()),
      ),
      422,
    );
    expect(await auditRowsFor(named.entityId)).toEqual([]);
  });

  test("refuses a signature in another matter", async () => {
    const { fieldId } = await seedFile(
      {
        fileName: "podpis.xades",
        mimeType: "application/octet-stream",
        pdfFileId: null,
      },
      "b",
    );
    const context = legalFileContext(fieldId, scopedDbA());
    expect(
      answeredStatus(await signaturePreviewEndpoint.handler(context)),
    ).toBe(404);
  });

  test.each([signaturePreviewScalingScenario])(
    "$name cost stays bounded as a matter grows",
    async ({ measure }) => {
      const { fieldId } = await seedEnvelopingXades();
      const context = legalFileContext(fieldId, scopedDbA());
      const small = await measure(context);
      const unrelated = Array.from({ length: 80 }, () => ({
        id: createSafeId<"entity">(),
        name: "Docket entry",
        kind: "document" as const,
        workspaceId: ids.wsA1,
      }));
      seededEntityIds.push(...unrelated.map(({ id }) => id));
      await testDb.insert(entities).values(unrelated);
      const large = await measure(context);
      expect(small.statements).toBeGreaterThan(0);
      expect(small.rows).toBe(1);
      expect(
        readScalingViolations({
          small,
          large,
          budget: { maxStatements: 10, maxTransactionRoundTrips: 0 },
        }),
      ).toEqual([]);
    },
  );

  test("a detached signature's matter lookup stays bounded as a matter grows", async () => {
    const SIGNED_TEXT = signedText();
    await seedCurrent(
      { fileName: "smlouva.pdf", mimeType: PDF_MIME_TYPE, pdfFileId: null },
      SIGNED_TEXT,
    );
    const signature = await seedCurrent(
      {
        fileName: "smlouva.pdf.p7s",
        mimeType: "application/pkcs7-signature",
        pdfFileId: null,
      },
      await detachedCms(SIGNED_TEXT),
    );
    const context = legalFileContext(signature.fieldId, scopedDbA());
    const small = await signaturePreviewScalingScenario.measure(context);
    const unrelated = Array.from({ length: 80 }, () => ({
      id: createSafeId<"entity">(),
      name: "Docket entry",
      kind: "document" as const,
      workspaceId: ids.wsA1,
    }));
    seededEntityIds.push(...unrelated.map(({ id }) => id));
    await testDb.insert(entities).values(unrelated);
    const large = await signaturePreviewScalingScenario.measure(context);
    expect(
      readScalingViolations({
        small,
        large,
        budget: { maxStatements: 13, maxTransactionRoundTrips: 0 },
      }),
    ).toEqual([]);
  });
});

describe("data-box file preview", () => {
  test("opens an unfiled source by field and audits the read", async () => {
    const file = await seedDataBox();
    const response = (await readDataBox(file.fieldId, scopedDbA())).unwrap();
    expect(response).toMatchObject({
      kind: "message",
      annotation: FIXTURE_MESSAGE.annotation,
      files: FIXTURE_MESSAGE.files.map(({ name }) => ({
        fileName: name,
        entityId: null,
      })),
      envelope: {
        messageId: FIXTURE_MESSAGE.messageId,
        seal: { status: "unverified" },
      },
    });
    expect(response.text).toContain(FIXTURE_MESSAGE.annotation);
    await expectOneContentRow(file.entityId, {
      action: "access",
      metadata: { fieldId: file.fieldId, format: "data-box" },
    });
  });

  test("links a filed attachment only while its current file matches the embedded bytes", async () => {
    const bytes = await zfoFile();
    const message = parseDataBoxMessage(bytes).unwrap();
    const identity = dataBoxPayloadIdentity(message);
    const attachment = message.files.at(0);
    expect(attachment).toBeDefined();
    if (!attachment) {
      return;
    }
    const source = await seedStored(
      {
        fileName: "zprava.zfo",
        mimeType: DATA_BOX_MESSAGE_MIME_TYPE,
        pdfFileId: null,
      },
      bytes,
    );
    const filed = await seedFile({
      fileName: attachment.fileName,
      mimeType: attachment.mimeType,
      pdfFileId: null,
      sha256Hex: sha256Hex(attachment.bytes),
    });
    const correspondenceId = createSafeId<"correspondence">();
    try {
      await testDb
        .update(entities)
        .set({ currentVersionId: filed.entityVersionId })
        .where(eq(entities.id, filed.entityId));
      // Inserting an uploaded correspondence registers its source via the
      // same trigger used when the upload is filed.
      await testDb.insert(correspondence).values({
        id: correspondenceId,
        organizationId: ids.orgA,
        workspaceId: ids.wsA1,
        channel: "data_box",
        dataBox: message.envelope,
        direction: null,
        source: "upload",
        sourceEntityId: source.entityId,
        originalSignature: { status: "unverified" },
        messageId: message.envelope.messageId,
        contentHash: identity.contentHash,
        dedupKey: correspondenceId.replaceAll("-", "").repeat(2),
        from: { address: message.envelope.sender.boxId, name: null },
        to: [{ address: message.envelope.recipient.boxId, name: null }],
        cc: [],
        subject: message.annotation,
        receivedAt: new Date("2026-10-14T07:12:33.120Z"),
        references: [],
        bodyText: "",
      });
      await testDb.insert(correspondenceAttachments).values({
        organizationId: ids.orgA,
        workspaceId: ids.wsA1,
        correspondenceId,
        entityId: filed.entityId,
        ordinal: 0,
        filename: attachment.fileName,
        mediaType: attachment.mimeType,
        byteSize: attachment.bytes.byteLength,
        scanVerdict: "clean",
      });

      const opened = (await readDataBox(source.fieldId, scopedDbA())).unwrap();
      expect(opened).toMatchObject({
        kind: "message",
        files: message.files.map(({ fileName }, index) => ({
          fileName,
          entityId: index === 0 ? filed.entityId : null,
        })),
      });

      const editedVersionId = createSafeId<"entityVersion">();
      const editedBytes = await pdfBytes();
      const editedHash = sha256Hex(editedBytes);
      expect(editedHash).not.toBe(sha256Hex(attachment.bytes));
      await testDb.insert(entityVersions).values({
        id: editedVersionId,
        workspaceId: ids.wsA1,
        entityId: filed.entityId,
        versionNumber: 2,
      });
      await testDb.insert(fields).values({
        id: createSafeId<"field">(),
        workspaceId: ids.wsA1,
        propertyId: ids.filePropertyA1,
        entityVersionId: editedVersionId,
        content: {
          version: 1,
          type: "file",
          id: Bun.randomUUIDv7(),
          fileName: attachment.fileName,
          mimeType: attachment.mimeType,
          sizeBytes: editedBytes.byteLength,
          encrypted: false,
          sha256Hex: editedHash,
          pdfFileId: null,
        },
      });
      await testDb
        .update(entities)
        .set({ currentVersionId: editedVersionId })
        .where(eq(entities.id, filed.entityId));

      const edited = (await readDataBox(source.fieldId, scopedDbA())).unwrap();
      expect(edited).toMatchObject({
        kind: "message",
        files: message.files.map(({ fileName }) => ({
          fileName,
          entityId: null,
        })),
      });
    } finally {
      await testDb
        .update(entities)
        .set({ currentVersionId: null })
        .where(eq(entities.id, filed.entityId));
      await testDb
        .delete(correspondence)
        .where(eq(correspondence.id, correspondenceId));
    }
  });

  test("a file in another matter cannot be previewed", async () => {
    const file = await seedFile(
      {
        fileName: "jiná.zfo",
        mimeType: DATA_BOX_MESSAGE_MIME_TYPE,
        pdfFileId: null,
      },
      "b",
    );
    const result = await readDataBox(file.fieldId, scopedDbA());
    expect(result.isErr() ? result.error.status : null).toBe(404);
  });

  test("preview query cost stays bounded as the matter grows", async () => {
    const file = await seedDataBox();
    const measure = async (added: number) => {
      const newRows = Array.from({ length: added }, () => ({
        id: createSafeId<"entity">(),
        name: "Docket entry",
        kind: "document" as const,
        workspaceId: ids.wsA1,
      }));
      seededEntityIds.push(...newRows.map(({ id }) => id));
      await testDb.insert(entities).values(newRows);
      return await dataBoxPreviewScalingScenario.measure(
        createTestHandlerContext<
          Parameters<typeof dataBoxPreviewScalingScenario.definition.handler>[0]
        >({
          workspaceId: ids.wsA1,
          session: { activeOrganizationId: ids.orgA },
          user: { id: ids.userA1 },
          audit: recorderA(),
          scopedDb: scopedDbA(),
          safeDb: createSafeDb(testDb, [ids.wsA1], ids.orgA, ids.userA1),
          params: { workspaceId: ids.wsA1, fieldId: file.fieldId },
        }),
      );
    };
    const small = await measure(10);
    const large = await measure(190);
    expect(small.statements).toBeGreaterThan(0);
    expect(small.rows).toBe(FIXTURE_MESSAGE.files.length);
    expect(
      readScalingViolations({
        small,
        large,
        budget: { maxStatements: 10, maxTransactionRoundTrips: 0 },
      }),
    ).toEqual([]);
  });
});

const seedStampableDocx = async () => {
  const seeded = await seedStored(
    { fileName: "smlouva.docx", mimeType: DOCX_MIME_TYPE, pdfFileId: null },
    await docxBytes(),
  );
  await testDb
    .update(entityVersions)
    .set({
      stamp: "2026/001/001.v1",
      verificationCode: Bun.randomUUIDv7().slice(-12),
    })
    .where(eq(entityVersions.id, seeded.entityVersionId));
  return seeded;
};

const seedPdf = async () =>
  await seedStored(
    { fileName: "rozsudek.pdf", mimeType: PDF_MIME_TYPE, pdfFileId: null },
    await pdfBytes(),
  );

test("document masking exposes only the live rendition alias and follows policy changes", async () => {
  onTestFinished(() => resetWorkAdmissionForTesting());
  const { fieldId, entityId, entityVersionId } = await seedPdf();
  const id = createSafeId<"anonymizationBlacklistEntry">();
  const read = async () =>
    await readDocumentMask({
      fieldId,
      workspaceId: ids.wsA1,
      organizationId: ids.orgA,
      scopedDb: scopedDbA(),
      recordAuditEvent: recorderA(),
    });
  await testDb.insert(anonymizationBlacklistEntries).values({
    id,
    organizationId: ids.orgA,
    canonical: "North Pier Holdings",
    variants: ["ROZSUDEK", "Other subsidiary"],
    label: "organization",
    createdBy: ids.userA1,
    updatedBy: ids.userA1,
    enabled: true,
  });
  try {
    resetWorkAdmissionForTesting({
      readRssBytes: () => Number.MAX_SAFE_INTEGER,
    });
    const deferred = await read();
    expect(deferred.isErr() && deferred.error).toMatchObject({
      status: 503,
      retryable: true,
      retryAfterMs: expect.any(Number),
    });
    resetWorkAdmissionForTesting({ readRssBytes: () => 0 });
    const policy = (await read()).unwrap();
    expect(policy).toEqual({
      matches: [{ surface: "Rozsudek", label: "organization" }],
      textSha256: sha256Hex("Rozsudek"),
    });
    expect(await auditRowsFor(entityId)).toHaveLength(2);
    await testDb
      .update(anonymizationBlacklistEntries)
      .set({ enabled: false })
      .where(eq(anonymizationBlacklistEntries.id, id));
    expect((await read()).unwrap()).toEqual({
      matches: [],
      textSha256: policy.textSha256,
    });
    await testDb
      .update(entityVersions)
      .set({ deletedAt: dbClock.now() })
      .where(eq(entityVersions.id, entityVersionId));
    const withdrawn = await read();
    expect(withdrawn.isErr() && withdrawn.error.status).toBe(404);
  } finally {
    await testDb
      .delete(anonymizationBlacklistEntries)
      .where(eq(anonymizationBlacklistEntries.id, id));
  }
});

type StreamedPath = {
  name: string;
  seed: () => Promise<SeededFile>;
  /** The HTTP status the path answered with. */
  read: (seeded: SeededFile, scopedDb: ScopedDb) => Promise<number>;
};

/** A plain object answer is the JSON body of a 200. */
const answeredStatus = (answer: unknown): number => {
  if (answer instanceof Response) {
    return answer.status;
  }
  if (answer instanceof HttpStatusResponse) {
    // `instanceof` cannot name the class's code parameter, so the narrowed
    // value reads it as the class's declared bound.
    const { code }: HttpStatusResponse = answer;
    return code;
  }
  return 200;
};

const STREAMED_PATHS: readonly StreamedPath[] = [
  {
    name: "a signature preview",
    seed: seedEnvelopingXades,
    read: async ({ fieldId }, scopedDb) =>
      answeredStatus(
        await signaturePreviewEndpoint.handler(
          legalFileContext(fieldId, scopedDb),
        ),
      ),
  },
  {
    name: "an ASiC inventory",
    seed: seedAsic,
    read: async ({ fieldId }, scopedDb) =>
      answeredStatus(
        await asicPreviewEndpoint.handler(legalFileContext(fieldId, scopedDb)),
      ),
  },
  {
    name: "a signed document preview",
    seed: seedCades,
    read: async ({ fieldId }, scopedDb) =>
      answeredStatus(
        await cadesPreviewEndpoint.handler(legalFileContext(fieldId, scopedDb)),
      ),
  },
  {
    name: "a signed document's content",
    seed: seedCades,
    read: async ({ fieldId }, scopedDb) => {
      const result = await readPartUrl(fieldId, "content:0", { scopedDb });
      return result.isErr() ? result.error.status : 200;
    },
  },
  {
    name: "a data-box preview",
    seed: seedDataBox,
    read: async ({ fieldId }, scopedDb) => {
      const result = await readDataBox(fieldId, scopedDb);
      return result.isErr() ? result.error.status : 200;
    },
  },
  {
    name: "an email preview",
    seed: seedEmail,
    read: async ({ fieldId }, scopedDb) =>
      answeredStatus(
        await readEmailHtmlPreviewHandler({
          scopedDb,
          fieldId,
          organizationId: ids.orgA,
          workspaceId: ids.wsA1,
          recordAuditEvent: recorderA(),
        }),
      ),
  },
  {
    name: "an email attachment",
    seed: seedEmail,
    read: async ({ fieldId }, scopedDb) => {
      const result = await readPartUrl(fieldId, "attachment:0", { scopedDb });
      return result.isErr() ? result.error.status : 200;
    },
  },
  {
    name: "a print PDF",
    seed: seedPdf,
    read: async ({ fieldId }, scopedDb) =>
      answeredStatus(
        await printPdfHandler({
          scopedDb,
          fieldId,
          organizationId: ids.orgA,
          workspaceId: ids.wsA1,
          recordAuditEvent: recorderA(),
        }),
      ),
  },
  {
    name: "a marked PDF download",
    seed: seedPdf,
    read: async ({ fieldId }, scopedDb) => {
      const result = await Result.gen(async function* () {
        return yield* readMarkedDownload({
          fieldId,
          mode: "highlights",
          organizationId: ids.orgA,
          recordAuditEvent: recorderA(),
          requestSignal: new AbortController().signal,
          safeDb: asTestRaw<SafeDb>(
            createSafeDb(testDb, [ids.wsA1], ids.orgA, ids.userA1),
          ),
          scopedDb,
          userId: ids.userA1,
          workspaceId: ids.wsA1,
        });
      });
      if (Result.isError(result)) {
        return result.error instanceof HandlerError ? result.error.status : 500;
      }
      return answeredStatus(result.value);
    },
  },
  {
    name: "a stamped download",
    seed: seedStampableDocx,
    read: async ({ fieldId }, scopedDb) =>
      answeredStatus(
        await stampedDownloadHandler({
          scopedDb,
          fieldId,
          organizationId: ids.orgA,
          workspaceId: ids.wsA1,
          recordAuditEvent: recorderA(),
          metadata: "keep",
        }),
      ),
  },
  {
    name: "a download without metadata",
    seed: seedPdf,
    read: async ({ fieldId }, scopedDb) =>
      answeredStatus(
        await readScrubbedDownload({
          scopedDb,
          fieldId,
          organizationId: ids.orgA,
          workspaceId: ids.wsA1,
          recordAuditEvent: recorderA(),
        }),
      ),
  },
  {
    name: "a document properties read",
    seed: async () =>
      await seedStored(
        { fileName: "smlouva.docx", mimeType: DOCX_MIME_TYPE, pdfFileId: null },
        await docxBytes(),
      ),
    read: async ({ fieldId }, scopedDb) =>
      answeredStatus(
        await readDocumentProperties({
          canUpdateEntity: false,
          scopedDb,
          fieldId,
          organizationId: ids.orgA,
          workspaceId: ids.wsA1,
          recordAuditEvent: recorderA(),
        }),
      ),
  },
];

describe("a version withdrawn while its bytes are prepared", () => {
  test.each(STREAMED_PATHS)(
    "$name of a live version commits one row",
    async ({ seed, read }) => {
      const seeded = await seed();

      expect(await read(seeded, scopedDbA())).toBe(200);
      expect(await auditRowsFor(seeded.entityId)).toHaveLength(1);
    },
  );

  test.each(STREAMED_PATHS)(
    "$name answers 404 and records nothing",
    async ({ seed, read }) => {
      const seeded = await seed();

      expect(
        await read(seeded, withdrawnAfterLookup(seeded.entityVersionId)),
      ).toBe(404);
      expect(await auditRowsFor(seeded.entityId)).toEqual([]);
    },
  );
});
