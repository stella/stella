import { panic, Result, TaggedError } from "better-result";
import { and, eq, isNull, sql } from "drizzle-orm";

import { RESOURCE_TYPE, resourceRef } from "@stll/api-contract";
import type {
  CorrespondenceOriginalSignature,
  EmailFilingRefusal,
  ParsedCorrespondence,
} from "@stll/api-contract/correspondence";
import { DATA_BOX_MESSAGE_MIME_TYPE } from "@stll/api-contract/data-box";
import {
  type EMAIL_MIME_TYPES,
  EML_MIME_TYPE,
  MSG_MIME_TYPE,
  type TNEF_MIME_TYPE,
} from "@stll/api-contract/mime-types";
import { sha256Hex as hashSha256Hex } from "@stll/sha256/bun";

import { member, user } from "@/api/db/auth-schema";
import { safeDbFromScoped, type ScopedDb } from "@/api/db/safe-db";
import {
  correspondenceAttachments,
  entities,
  entityVersions,
  fields,
  workspaces,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import {
  AUDIT_ACTION,
  AUDIT_RESOURCE_TYPE,
  type AuditRecorder,
  createBackgroundAuditRecorder,
} from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";
import {
  withAggregateRowQuery,
  withAggregateTransaction,
} from "@/api/lib/db/aggregate-lock";
import {
  createCorrespondence,
  retireCorrespondenceSource,
} from "@/api/lib/email/correspondence/create";
import { dataBoxPayloadIdentity } from "@/api/lib/email/correspondence/data-box/payload-hash";
import {
  type DataBoxMessageParseError,
  parseDataBoxMessage,
  type ParsedDataBoxMessage,
} from "@/api/lib/email/correspondence/data-box/zfo";
import { verifyOriginalSignature } from "@/api/lib/email/inbound/authentication";
import { PARSE_DROP_REASON } from "@/api/lib/email/inbound/ingest";
import {
  correspondenceFromMessage,
  type EmailFileFormat,
  parseEmailFile,
} from "@/api/lib/email/inbound/message";
import {
  finishCorrespondenceAttachments,
  StaleCorrespondenceAttachmentError,
} from "@/api/lib/email/inbound/persistence";
import { normalizeEmail } from "@/api/lib/email/normalized-email";
import { createEntityFromBuffer } from "@/api/lib/entities/create-from-buffer";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import {
  FileScanRejectedError,
  scanUpload,
} from "@/api/lib/file-scan/scan-upload";
import { observeScanFailures } from "@/api/lib/file-scan/scan-upload-handler";
import { readCertifiedEmailMessage } from "@/api/lib/files/email-to-html";
import { FILE_SIZE_LIMIT_BYTES } from "@/api/lib/limits";
import { logger } from "@/api/lib/observability/logger";
import { broadcastWorkspaceResourceUpdated } from "@/api/lib/resource-realtime";
import { createRootScopedDb } from "@/api/lib/root-scoped-db";
import { brandPersistedUserId } from "@/api/lib/safe-id-boundaries";
import { sanitizeFilename } from "@/api/lib/sanitize-filename";
import { TENANT_SYSTEM_ACTOR } from "@/api/lib/system-audit/actors";

const UPLOADED_MAIL_FORMATS = {
  [EML_MIME_TYPE]: "eml",
  [MSG_MIME_TYPE]: "msg",
  [DATA_BOX_MESSAGE_MIME_TYPE]: "zfo",
} as const satisfies Record<
  // A TNEF stream is read where it is filed, never uploaded as mail.
  | Exclude<keyof typeof EMAIL_MIME_TYPES, typeof TNEF_MIME_TYPE>
  | typeof DATA_BOX_MESSAGE_MIME_TYPE,
  EmailFileFormat | "zfo"
>;

const isUploadedMailMimeType = (
  mimeType: string,
): mimeType is keyof typeof UPLOADED_MAIL_FORMATS =>
  Object.hasOwn(UPLOADED_MAIL_FORMATS, mimeType);

const UNVERIFIED_SIGNATURE = {
  status: "unverified",
} as const satisfies CorrespondenceOriginalSignature;

type UploadedMailSkipReason =
  | "not_email"
  | "source_missing"
  | "source_changed"
  | "no_uploader"
  | "correspondence_attachment"
  | (typeof PARSE_DROP_REASON)[keyof typeof PARSE_DROP_REASON]
  | `data_box_${DataBoxMessageParseError["reason"]}`
  | "no_sender"
  | "no_matter_access"
  | "invalid_content";

/** Terminal outcomes: a permanent refusal is a skip, never an error. */
type UploadedMailOutcome =
  | {
      status: "filed" | "duplicate";
      correspondenceId: SafeId<"correspondence">;
    }
  | { status: "skipped"; reason: UploadedMailSkipReason };

/**
 * Filing or completion failed. Retry the same source generation; any already
 * committed record and attachment ordinals are resumed idempotently.
 */
export class UploadedMailUnavailableError extends TaggedError(
  "UploadedMailUnavailableError",
)<{
  message: string;
  cause?: unknown;
}> {}

const unavailable = (cause: unknown) =>
  new UploadedMailUnavailableError({
    message: "Uploaded correspondence could not be filed",
    cause,
  });

type UploadedMailScope = {
  organizationId: SafeId<"organization">;
  workspaceId: SafeId<"workspace">;
  entityId: SafeId<"entity">;
};

type UploaderScope = {
  organizationId: SafeId<"organization">;
  workspaceId: SafeId<"workspace">;
  userId: SafeId<"user">;
};

type FileUploadedMailOptions = {
  bytes: ArrayBuffer;
  mimeType: string;
  /** The stored file the job read; a job for another generation is stale. */
  sourceFileId: string;
  scope: UploadedMailScope;
  /** The filing job's connection; it reads only the file's uploader. */
  database: {
    transaction: <T>(work: (tx: Transaction) => Promise<T>) => Promise<T>;
  };
  scopedDbForUploader?: (scope: UploaderScope) => ScopedDb;
  scopedDbForSource?: (scope: UploadedMailScope) => ScopedDb;
  verifyOriginal?: typeof verifyOriginalSignature;
  createDocument?: typeof createEntityFromBuffer;
  scanAttachment?: typeof scanUpload;
  createRecord?: typeof createCorrespondence;
};

const scopedDbForUploaderDefault = ({
  organizationId,
  workspaceId,
  userId,
}: UploaderScope) =>
  createRootScopedDb({ organizationId, userId, workspaceIds: [workspaceId] });

const scopedDbForSourceDefault = ({
  organizationId,
  workspaceId,
}: UploadedMailScope) =>
  createRootScopedDb({
    organizationId,
    userId: null,
    workspaceIds: [workspaceId],
  });

type ReadUploadedSourceOptions = {
  database: FileUploadedMailOptions["database"];
  scope: UploadedMailScope;
  sourceFileId: string;
};

// The current version's author files its email; an entity without versions
// falls back to its creator. Membership scopes that attribution, and the
// immutable file id fences stale jobs.
const readUploader = async ({
  database,
  scope: { entityId, workspaceId, organizationId },
  sourceFileId,
}: ReadUploadedSourceOptions) =>
  await withAggregateTransaction(database, async (tx) => {
    const uploaderId = sql<string | null>`CASE
      WHEN ${entities.currentVersionId} IS NULL THEN ${entities.createdBy}
      ELSE ${entityVersions.createdBy}
    END`;
    const [file] = await tx
      .select({
        createdBy: uploaderId,
        createdAt: entities.createdAt,
        currentVersionId: entities.currentVersionId,
        sourceMatches: sql<boolean>`EXISTS (
          SELECT 1 FROM ${fields}
          WHERE ${fields.workspaceId} = ${workspaceId}
            AND ${fields.entityVersionId} = ${entities.currentVersionId}
            AND ${fields.content}->>'type' = 'file'
            AND ${fields.content}->>'id' = ${sourceFileId}
        )`,
        uploaderEmail: user.email,
      })
      .from(entities)
      .innerJoin(
        workspaces,
        and(
          eq(workspaces.id, entities.workspaceId),
          eq(workspaces.organizationId, organizationId),
        ),
      )
      .leftJoin(
        entityVersions,
        and(
          eq(entityVersions.id, entities.currentVersionId),
          eq(entityVersions.workspaceId, workspaceId),
        ),
      )
      .leftJoin(
        member,
        and(
          eq(member.userId, uploaderId),
          eq(member.organizationId, organizationId),
        ),
      )
      .leftJoin(user, and(eq(user.id, member.userId), isNull(user.deletedAt)))
      .where(
        and(eq(entities.id, entityId), eq(entities.workspaceId, workspaceId)),
      )
      .limit(1);
    return file ?? null;
  });

type RetireUploadedMailSourceOptions = ReadUploadedSourceOptions & {
  scopedDbForSource?: (scope: UploadedMailScope) => ScopedDb;
};

/** Retire extraction for this generation while retaining filed user history. */
export const retireUploadedMailSource = async ({
  database,
  scope,
  sourceFileId,
  scopedDbForSource = scopedDbForSourceDefault,
}: RetireUploadedMailSourceOptions): Promise<
  Result<UploadedMailOutcome, UploadedMailUnavailableError>
> => {
  const read = await Result.tryPromise({
    try: async () => await readUploader({ database, scope, sourceFileId }),
    catch: unavailable,
  });
  if (read.isErr()) {
    return read;
  }
  const file = read.value;
  if (file === null) {
    return skipped("source_missing");
  }
  if (file.currentVersionId !== null && !file.sourceMatches) {
    return skipped("source_changed");
  }
  return await retireUploadedMailVersion({
    scope,
    expectedSourceVersionId: file.currentVersionId,
    scopedDbForSource,
  });
};

type RetireUploadedMailVersionOptions = {
  scope: UploadedMailScope;
  expectedSourceVersionId: SafeId<"entityVersion"> | null;
  scopedDbForSource: NonNullable<FileUploadedMailOptions["scopedDbForSource"]>;
};

const sourceAuditOptions = (
  scope: UploadedMailScope,
): Parameters<typeof createBackgroundAuditRecorder>[0] => {
  const actor = TENANT_SYSTEM_ACTOR.uploadedMail;
  return {
    organizationId: scope.organizationId,
    workspaceId: scope.workspaceId,
    userId: actor,
    execution: {
      performer: {
        type: "service",
        id: actor,
        name: "Uploaded correspondence",
      },
      trigger: { type: "system", source: actor, sourceId: scope.entityId },
    },
  };
};

const retireUploadedMailVersion = async ({
  scope,
  expectedSourceVersionId,
  scopedDbForSource,
}: RetireUploadedMailVersionOptions): Promise<
  Result<UploadedMailOutcome, UploadedMailUnavailableError>
> => {
  const retired = await retireCorrespondenceSource({
    safeDb: safeDbFromScoped(scopedDbForSource(scope)),
    organizationId: scope.organizationId,
    workspaceId: scope.workspaceId,
    sourceEntityId: scope.entityId,
    expectedSourceVersionId,
    recordAuditEvent: createBackgroundAuditRecorder(sourceAuditOptions(scope)),
  });
  switch (retired.type) {
    case "ok":
      return skipped("not_email");
    case "source_changed":
      return skipped("source_changed");
    case "error":
      return Result.err(unavailable(retired.error));
    default:
      retired satisfies never;
      return panic("Unhandled correspondence retirement result");
  }
};

// An inbound attachment is part of its delivered record, not an upload.
const isCorrespondenceAttachment = async (
  scopedDb: ScopedDb,
  { entityId, workspaceId }: UploadedMailScope,
) =>
  await scopedDb(async (tx) => {
    const links = await tx
      .select({ id: correspondenceAttachments.id })
      .from(correspondenceAttachments)
      .where(
        and(
          eq(correspondenceAttachments.workspaceId, workspaceId),
          eq(correspondenceAttachments.entityId, entityId),
        ),
      )
      .limit(1);
    return links.length > 0;
  });

// The file's own DKIM signature is optional provenance, checked exactly like
// an attached original; proof that cannot be established stays unverified.
const uploadedSignature = async ({
  bytes,
  format,
  verifyOriginal,
}: {
  bytes: ArrayBuffer;
  format: EmailFileFormat;
  verifyOriginal: typeof verifyOriginalSignature;
}): Promise<CorrespondenceOriginalSignature> => {
  switch (format) {
    case "eml": {
      const verified = await verifyOriginal(new Uint8Array(bytes));
      return verified.isOk() ? verified.value : UNVERIFIED_SIGNATURE;
    }
    case "msg":
      return UNVERIFIED_SIGNATURE;
    default:
      format satisfies never;
      return panic("Unhandled email file format");
  }
};

const skipped = (
  reason: UploadedMailSkipReason,
): Result<UploadedMailOutcome, UploadedMailUnavailableError> => {
  if (reason !== "not_email") {
    logger.info("correspondence.upload.skipped", { reason });
  }
  return Result.ok({ status: "skipped", reason });
};

type CreatedCorrespondence = Awaited<ReturnType<typeof createCorrespondence>>;

const filingOutcome = (
  created: CreatedCorrespondence,
): Result<UploadedMailOutcome, UploadedMailUnavailableError> => {
  switch (created.type) {
    case "ok":
      return Result.ok({
        status: created.created ? "filed" : "duplicate",
        correspondenceId: created.id,
      });
    case "error":
      if (HandlerError.is(created.error) && created.error.status === 403) {
        return skipped("no_matter_access");
      }
      return Result.err(unavailable(created.error));
    case "source_changed":
      return skipped("source_changed");
    case "invalid_content":
      return skipped("invalid_content");
    case "invalid_authentication":
      return panic("Uploaded correspondence failed provenance admission");
    default:
      created satisfies never;
      return panic("Unhandled correspondence result");
  }
};

/** The uploaded file and its uploader, once both are established. */
type UploadedFiling = {
  bytes: ArrayBuffer;
  scope: UploadedMailScope;
  userId: SafeId<"user">;
  scopedDb: ScopedDb;
  receivedAt: string;
  recordAuditEvent: AuditRecorder;
  expectedSourceVersionId: SafeId<"entityVersion"> | null;
};

type DataBoxCorrespondenceOptions = {
  message: ParsedDataBoxMessage;
  sourceEntityId: SafeId<"entity">;
  uploadedAt: string;
};

/**
 * The one field mapping from a data-box message to a correspondence record.
 * Its addresses are box IDs and its subject is the annotation. Direction is
 * derived from current organization settings when the record is read.
 */
const dataBoxCorrespondence = ({
  message: { annotation, envelope, files },
  sourceEntityId,
  uploadedAt,
}: DataBoxCorrespondenceOptions): Extract<
  ParsedCorrespondence,
  { source: "upload" }
> => ({
  source: "upload",
  sourceEntityId,
  originalSignature: UNVERIFIED_SIGNATURE,
  channel: "data_box",
  // Persist the original count with the record before any document write.
  // A failed or superseded attempt can leave only some ordinals linked.
  dataBox: { ...envelope, expectedAttachmentCount: files.length },
  certifiedEmail: null,
  direction: null,
  messageId: envelope.messageId,
  contentHash: dataBoxPayloadIdentity({ annotation, envelope, files })
    .contentHash,
  from: { address: envelope.sender.boxId, name: envelope.sender.name },
  to: [{ address: envelope.recipient.boxId, name: envelope.recipient.name }],
  cc: [],
  subject: annotation,
  sentAt: null,
  receivedAt: envelope.deliveredAt ?? uploadedAt,
  inReplyTo: null,
  references: [],
  bodyText: "",
  bodyHtml: null,
});

// The message's files are stored in the `.zfo` file's folder.
const readSourceFolder = async ({ scopedDb, scope }: UploadedFiling) =>
  await scopedDb(async (tx) => {
    const [file] = await tx
      .select({ parentId: entities.parentId })
      .from(entities)
      .where(
        and(
          eq(entities.id, scope.entityId),
          eq(entities.workspaceId, scope.workspaceId),
        ),
      )
      .limit(1);
    return file?.parentId ?? null;
  });

type FileUploadedDataBoxMessageOptions = {
  filing: UploadedFiling;
  createDocument: typeof createEntityFromBuffer;
  scanAttachment: typeof scanUpload;
  createRecord: typeof createCorrespondence;
};

/**
 * Files a `.zfo` data-box message. Its files are scanned before anything is
 * written and stored as documents beside the `.zfo` file, linked as the
 * record's attachments. The message ID keys the record in the matter, so a
 * replay or another file of the same message converges on it.
 */
const fileUploadedDataBoxMessage = async ({
  filing,
  createDocument,
  scanAttachment,
  createRecord,
}: FileUploadedDataBoxMessageOptions): Promise<
  Result<UploadedMailOutcome, UploadedMailUnavailableError>
> => {
  const { bytes, scope, userId, scopedDb, recordAuditEvent } = filing;
  const parsed = parseDataBoxMessage(new Uint8Array(bytes));
  if (parsed.isErr()) {
    return skipped(`data_box_${parsed.error.reason}`);
  }
  const scannedFiles = [];
  for (const file of parsed.value.files) {
    const scanned = await scanAttachment({
      bytes: file.bytes,
      fileName: sanitizeFilename(file.fileName),
      declaredMimeType: file.mimeType,
    });
    if (scanned.isErr()) {
      observeScanFailures(scanned.error);
      return FileScanRejectedError.is(scanned.error)
        ? skipped("attachment_rejected")
        : Result.err(unavailable(scanned.error));
    }
    scannedFiles.push(scanned.value);
  }
  const content = dataBoxCorrespondence({
    message: parsed.value,
    sourceEntityId: scope.entityId,
    uploadedAt: filing.receivedAt,
  });
  const created = await createRecord({
    safeDb: safeDbFromScoped(scopedDb),
    organizationId: scope.organizationId,
    workspaceId: scope.workspaceId,
    filer: { type: "user", userId },
    parsed: content,
    attachments: [],
    expectedSourceVersionId: filing.expectedSourceVersionId,
    recordAuditEvent,
  });
  const outcome = filingOutcome(created);
  if (created.type !== "ok") {
    return outcome;
  }
  const correspondenceId = created.id;
  const parentId = await Result.tryPromise({
    try: async () => await readSourceFolder(filing),
    catch: unavailable,
  });
  if (parentId.isErr()) {
    return parentId;
  }
  const finished = await finishCorrespondenceAttachments({
    correspondenceId,
    scope: {
      organizationId: scope.organizationId,
      workspaceId: scope.workspaceId,
      userId,
    },
    scannedFiles,
    scopedDb,
    recordAuditEvent,
    createDocument,
    parentId: parentId.value,
    generation: {
      type: "upload",
      sourceEntityId: scope.entityId,
      sourceVersionId: filing.expectedSourceVersionId,
      contentHash: created.contentHash,
    },
  });
  if (
    finished.isErr() &&
    StaleCorrespondenceAttachmentError.is(finished.error)
  ) {
    return skipped("source_changed");
  }
  return finished.isErr() ? Result.err(unavailable(finished.error)) : outcome;
};

/**
 * Files an email file, a certified email (Italian PEC) `.eml` file or a
 * data-box `.zfo` file stored in a matter as correspondence linked to that
 * file. The uploader is the filer and must hold
 * matter access when this runs. An email file keeps its attachments inside
 * the file; the record links the file instead of storing them again, and
 * replays converge on the file's one record.
 */
const attemptUploadedMail = async ({
  bytes,
  sourceFileId,
  mimeType,
  scope,
  scopedDbForUploader = scopedDbForUploaderDefault,
  file,
  verifyOriginal = verifyOriginalSignature,
  createDocument = createEntityFromBuffer,
  scanAttachment = scanUpload,
  createRecord = createCorrespondence,
}: FileUploadedMailOptions & {
  file: Awaited<ReturnType<typeof readUploader>>;
}): Promise<Result<UploadedMailOutcome, UploadedMailUnavailableError>> => {
  if (!isUploadedMailMimeType(mimeType)) {
    return skipped("not_email");
  }
  const format = UPLOADED_MAIL_FORMATS[mimeType];
  if (file === null) {
    return skipped("source_missing");
  }
  if (file.currentVersionId !== null && !file.sourceMatches) {
    return skipped("source_changed");
  }
  if (file.createdBy === null || file.uploaderEmail === null) {
    return skipped("no_uploader");
  }
  const userId = brandPersistedUserId(file.createdBy);
  const scopedDb = scopedDbForUploader({
    organizationId: scope.organizationId,
    workspaceId: scope.workspaceId,
    userId,
  });
  const attached = await Result.tryPromise({
    try: async () => await isCorrespondenceAttachment(scopedDb, scope),
    catch: unavailable,
  });
  if (attached.isErr()) {
    return attached;
  }
  if (attached.value) {
    return skipped("correspondence_attachment");
  }
  const recordAuditEvent = createBackgroundAuditRecorder({
    organizationId: scope.organizationId,
    workspaceId: scope.workspaceId,
    userId,
    execution: {
      performer: { type: "user", id: userId },
      trigger: {
        type: "system",
        source: "uploaded_mail",
        sourceId: scope.entityId,
      },
    },
  });
  if (format === "zfo") {
    return await fileUploadedDataBoxMessage({
      filing: {
        bytes,
        scope,
        userId,
        scopedDb,
        receivedAt: file.createdAt.toISOString(),
        recordAuditEvent,
        expectedSourceVersionId: file.currentVersionId,
      },
      createDocument,
      scanAttachment,
      createRecord,
    });
  }
  // Check the outer file before parsing a potentially smaller PEC original.
  if (bytes.byteLength > FILE_SIZE_LIMIT_BYTES.document) {
    return skipped("message_too_large");
  }
  // A certified email (Italian PEC) files on its own channel. Its record is
  // the original message it carries, or the provider's notice without one.
  // A file the reader cannot split into parts files as the email it parses
  // as, or is refused by that parse.
  const certifiedRead =
    format === "eml" ? await readCertifiedEmailMessage(bytes) : null;
  const certified = certifiedRead?.isOk() ? certifiedRead.value : null;
  const messageBytes = certified?.original ?? bytes;
  const parsed = await parseEmailFile({ bytes: messageBytes, format });
  if (parsed.isErr()) {
    return skipped(PARSE_DROP_REASON[parsed.error.reason]);
  }
  const { from } = parsed.value;
  if (from === null) {
    return skipped("no_sender");
  }
  const content = correspondenceFromMessage({
    message: { ...parsed.value, from },
    provenance: {
      source: "upload",
      sourceEntityId: scope.entityId,
      originalSignature: await uploadedSignature({
        bytes: messageBytes,
        format,
        verifyOriginal,
      }),
    },
    sender: normalizeEmail(file.uploaderEmail),
    receivedAt: file.createdAt.toISOString(),
  });
  const created = await createRecord({
    safeDb: safeDbFromScoped(scopedDb),
    organizationId: scope.organizationId,
    workspaceId: scope.workspaceId,
    filer: { type: "user", userId },
    parsed:
      certified === null
        ? content
        : {
            ...content,
            channel: "pec",
            certifiedEmail: certified.envelope,
            // The certification is part of what is filed: a replacement
            // carrying the same message under other certification data
            // refreshes the record.
            contentHash: hashSha256Hex(
              JSON.stringify([content.contentHash, certified.envelope]),
            ),
          },
    attachments: [],
    expectedSourceVersionId: file.currentVersionId,
    uploadedEmailFileId: sourceFileId,
    recordAuditEvent,
  });
  if (created.type === "ok" && created.clearedVersionId) {
    broadcastWorkspaceResourceUpdated(
      scope.workspaceId,
      resourceRef({
        type: RESOURCE_TYPE.ENTITY_VERSION,
        id: created.clearedVersionId,
      }),
    );
  }
  return filingOutcome(created);
};

const filingRefusal = (
  outcome: UploadedMailOutcome,
): EmailFilingRefusal | null => {
  if (outcome.status !== "skipped") {
    return null;
  }
  const { reason } = outcome;
  if (reason === "no_uploader") {
    return "no_matter_access";
  }
  if (reason === "invalid_content") {
    return "malformed_message";
  }
  return reason === "no_sender" ||
    reason === "message_too_large" ||
    reason === "malformed_message" ||
    reason === "no_matter_access"
    ? reason
    : null;
};

// Store only the reason on the matching file, never a sender, parser error or
// message text. Successful replays clear it in the filing transaction.
const reconcileFilingNotice = async (
  {
    scope,
    sourceFileId,
    scopedDbForSource = scopedDbForSourceDefault,
  }: FileUploadedMailOptions,
  versionId: SafeId<"entityVersion">,
  outcome: UploadedMailOutcome,
) => {
  const reason = filingRefusal(outcome);
  const refusal = reason === null ? null : { sourceFileId, reason };
  const updated = await scopedDbForSource(scope)(async (tx) => {
    const recordAuditEvent = createBackgroundAuditRecorder(
      sourceAuditOptions(scope),
    );
    // The document before its version, as `lockRunDocument` explains.
    const document = await withAggregateRowQuery({
      tx,
      aggregate: "entity",
      id: { id: scope.entityId, workspaceId: scope.workspaceId },
      mode: "share",
      select: (lockTx) =>
        lockTx
          .select({ id: entities.id, workspaceId: entities.workspaceId })
          .from(entities),
    });
    if (document.status !== "locked") {
      return undefined;
    }
    const [row] = await tx
      .update(entityVersions)
      .set({ emailFilingRefusal: refusal })
      .where(
        and(
          eq(entityVersions.id, versionId),
          eq(entityVersions.entityId, scope.entityId),
          eq(entityVersions.workspaceId, scope.workspaceId),
          isNull(entityVersions.deletedAt),
          reason === null
            ? sql`${entityVersions.emailFilingRefusal}->>'sourceFileId' = ${sourceFileId}`
            : sql`${entityVersions.emailFilingRefusal} IS DISTINCT FROM ${JSON.stringify(refusal)}::text::jsonb`,
          sql`EXISTS (
            SELECT 1 FROM ${entities}
            WHERE ${entities.id} = ${scope.entityId}
              AND ${entities.workspaceId} = ${scope.workspaceId}
              AND ${entities.currentVersionId} = ${versionId}
          )`,
        ),
      )
      .returning({ id: entityVersions.id });
    if (row !== undefined) {
      await recordAuditEvent(tx, {
        action: AUDIT_ACTION.UPDATE,
        resourceType: AUDIT_RESOURCE_TYPE.ENTITY_VERSION,
        resourceId: row.id,
        workspaceId: scope.workspaceId,
        metadata: { entityId: scope.entityId, emailFilingRefusal: reason },
      });
    }
    return row;
  });
  if (updated !== undefined) {
    broadcastWorkspaceResourceUpdated(
      scope.workspaceId,
      resourceRef({ type: RESOURCE_TYPE.ENTITY_VERSION, id: updated.id }),
    );
  }
};

/** Every terminal non-filing result reconciles the attempted source generation. */
export const fileUploadedMail = async (
  options: FileUploadedMailOptions,
): Promise<Result<UploadedMailOutcome, UploadedMailUnavailableError>> => {
  const read = await Result.tryPromise({
    try: async () => await readUploader(options),
    catch: unavailable,
  });
  if (read.isErr()) {
    return read;
  }
  const file = read.value;
  const outcome = await attemptUploadedMail({ ...options, file });
  if (
    outcome.isErr() ||
    file === null ||
    (file.currentVersionId !== null && !file.sourceMatches)
  ) {
    return outcome;
  }
  const result = outcome.value;
  if (result.status !== "skipped") {
    return outcome;
  }
  // Refusals, including access denial, retire under the captured version token.
  const retired = await retireUploadedMailVersion({
    scope: options.scope,
    expectedSourceVersionId: file.currentVersionId,
    scopedDbForSource: options.scopedDbForSource ?? scopedDbForSourceDefault,
  });
  if (
    retired.isErr() ||
    (retired.value.status === "skipped" &&
      retired.value.reason === "source_changed")
  ) {
    return retired;
  }
  const versionId = file.currentVersionId;
  if (
    versionId !== null &&
    (options.mimeType === EML_MIME_TYPE || options.mimeType === MSG_MIME_TYPE)
  ) {
    const notice = await Result.tryPromise({
      try: async () => await reconcileFilingNotice(options, versionId, result),
      catch: unavailable,
    });
    if (notice.isErr()) {
      return notice;
    }
  }
  return outcome;
};
