import { Result } from "better-result";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import { and, eq, sql } from "drizzle-orm";
import { dkimSign } from "mailauth";
import { generateKeyPairSync } from "node:crypto";

import { RESOURCE_TYPE } from "@stll/api-contract";
import { EML_MIME_TYPE, MSG_MIME_TYPE } from "@stll/api-contract/mime-types";
import { compareCodeUnit } from "@stll/collation";
import { rejectionOf } from "@stll/property-testing/rejection";

import { member, organization, user } from "@/api/db/auth-schema";
import { safeDbFromScoped } from "@/api/db/safe-db";
import {
  correspondence,
  correspondenceAttachments,
  correspondenceFilers,
  entities,
  entityVersions,
  fields,
  properties,
  workspaceMembers,
  workspaces,
} from "@/api/db/schema";
import { createScopedDb, markRlsDatabase } from "@/api/db/scoped";
import { createSafeId, type SafeId } from "@/api/lib/branded-types";
import { createCorrespondence } from "@/api/lib/email/correspondence/create";
import { readCorrespondenceProvenance } from "@/api/lib/email/correspondence/provenance";
import {
  createOriginalSignatureVerifier,
  type verifyOriginalSignature,
} from "@/api/lib/email/inbound/authentication";
import {
  emlBytes,
  emlFile,
  GOLDEN_MESSAGE,
  msgFile,
} from "@/api/lib/email/inbound/email-file.test-fixture";
import { INBOUND_MAIL_LIMITS } from "@/api/lib/email/inbound/limits";
import {
  correspondenceFromMessage,
  parseEmailFile,
} from "@/api/lib/email/inbound/message";
import {
  fileUploadedMail,
  UploadedMailUnavailableError,
} from "@/api/lib/email/inbound/upload";
import { enqueueUploadedMailFiling } from "@/api/lib/email/inbound/upload-enqueue";
import { processUploadedMailJob } from "@/api/lib/email/inbound/upload-queue";
import { toArrayBuffer } from "@/api/lib/files/outlook-msg.test-fixture";
import { recordNewOrganizationAccessState } from "@/api/lib/usage/organization-access-state";
import {
  PEC_FIXTURE,
  pecDeliveryReceipt,
  pecMessage,
} from "@/api/tests/fixtures/pec";
import {
  type GatedTestDb,
  openGatedTestDatabase,
} from "@/api/tests/gated-test-database";
import {
  mintAuthProviderId,
  mintAuthProviderIdValue,
} from "@/api/tests/helpers/auth-provider-id";
import { recordMatterAnnouncements } from "@/api/tests/helpers/matter-announcements";
import { deleteOrganizationsForTest } from "@/api/tests/helpers/organization-deletion";
import { testScannedFile } from "@/api/tests/helpers/scanned-file";

const databaseUrl = process.env["DATABASE_URL"];
const runPostgresTests = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";

const organizationId = mintAuthProviderId<"organization">();
const uploaderId = mintAuthProviderId<"user">();
const outsiderId = mintAuthProviderId<"user">();
const workspaceId = createSafeId<"workspace">();
const otherWorkspaceId = createSafeId<"workspace">();
let db: GatedTestDb;
let announcements: ReturnType<typeof recordMatterAnnouncements>;
const fixtureScoped = () =>
  createScopedDb(
    markRlsDatabase(db),
    [workspaceId, otherWorkspaceId],
    organizationId,
    uploaderId,
  );

const unverifiedOriginal: typeof verifyOriginalSignature = async () =>
  Result.ok({ status: "unverified" });

type StoreEmailFileOptions = {
  createdBy: SafeId<"user">;
  fileWorkspaceId?: SafeId<"workspace">;
};

const storeEmailFile = async ({
  createdBy,
  fileWorkspaceId = workspaceId,
}: StoreEmailFileOptions) => {
  const entityId = createSafeId<"entity">();
  await db.insert(entities).values({
    id: entityId,
    workspaceId: fileWorkspaceId,
    name: "letter.eml",
    createdBy,
  });
  return entityId;
};

type StoreVersionedEmailFileOptions = {
  entityCreatedBy: SafeId<"user">;
  versionCreatedBy: SafeId<"user">;
};

/** An email file whose current version was added by another member. */
const storeVersionedEmailFile = async ({
  entityCreatedBy,
  versionCreatedBy,
}: StoreVersionedEmailFileOptions) => {
  const entityId = await storeEmailFile({ createdBy: entityCreatedBy });
  const propertyId = createSafeId<"property">();
  const versionId = createSafeId<"entityVersion">();
  const sourceFileId = `source-${versionId}`;
  await db.insert(properties).values({
    id: propertyId,
    workspaceId,
    name: `File ${propertyId}`,
    status: "fresh",
    content: { version: 1, type: "file" },
    tool: { version: 1, type: "manual-input" },
  });
  await db.insert(entityVersions).values({
    id: versionId,
    workspaceId,
    entityId,
    versionNumber: 1,
    createdBy: versionCreatedBy,
  });
  await db.insert(fields).values({
    id: createSafeId<"field">(),
    workspaceId,
    entityVersionId: versionId,
    propertyId,
    content: {
      type: "file",
      id: sourceFileId,
      mimeType: EML_MIME_TYPE,
      fileName: "letter.eml",
      sizeBytes: 128,
      pdfFileId: null,
      sha256Hex: "a".repeat(64),
      encrypted: false,
      version: 1,
    },
  });
  await db
    .update(entities)
    .set({ currentVersionId: versionId })
    .where(eq(entities.id, entityId));
  return { entityId, sourceFileId };
};

type ProcessUploadOptions = {
  entityId: SafeId<"entity">;
  bytes: ArrayBuffer;
  mimeType?: string;
  sourceFileId?: string;
  verifyOriginal?: typeof verifyOriginalSignature;
};

const processUpload = async ({
  entityId,
  bytes,
  mimeType = EML_MIME_TYPE,
  // Unversioned fixture files fence no generation.
  sourceFileId = "unversioned-file",
  verifyOriginal = unverifiedOriginal,
}: ProcessUploadOptions) =>
  await fileUploadedMail({
    bytes,
    mimeType,
    sourceFileId,
    scope: { organizationId, workspaceId, entityId },
    database: db,
    scopedDbForUploader: (scope) =>
      createScopedDb(
        markRlsDatabase(db),
        [scope.workspaceId],
        scope.organizationId,
        scope.userId,
      ),
    verifyOriginal,
  });

const records = async () =>
  await fixtureScoped()(
    async (tx) =>
      await tx
        .select()
        .from(correspondence)
        .where(eq(correspondence.organizationId, organizationId)),
  );
const filers = async () =>
  await fixtureScoped()(
    async (tx) =>
      await tx
        .select()
        .from(correspondenceFilers)
        .where(eq(correspondenceFilers.organizationId, organizationId)),
  );

const causeChainText = (error: unknown): string => {
  const parts: string[] = [];
  let current: unknown = error;
  while (current instanceof Error) {
    parts.push(current.message);
    current = current.cause;
  }
  return parts.join(" | ");
};

const signedEml = async () => {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
  });
  const raw = Buffer.from(emlBytes(GOLDEN_MESSAGE));
  const signed = await dkimSign(raw, {
    signTime: "2026-06-02T10:00:00.000Z",
    signatureData: [
      {
        signingDomain: "example.com",
        selector: "case",
        privateKey: privateKey.export({ type: "pkcs8", format: "pem" }),
      },
    ],
  });
  expect(signed.errors).toEqual([]);
  const publicKeyRecord = publicKey
    .export({ type: "spki", format: "der" })
    .toBase64();
  const verifyOriginal = createOriginalSignatureVerifier(() => ({
    resolve: async (domain: string, rrtype: string) =>
      domain === "case._domainkey.example.com" && rrtype === "TXT"
        ? [[`v=DKIM1; k=rsa; p=${publicKeyRecord}`]]
        : [],
    cancel: () => {},
  }));
  return {
    bytes: Buffer.concat([Buffer.from(signed.signatures), raw]),
    verifyOriginal,
  };
};

if (!databaseUrl || !runPostgresTests) {
  describe.skip("uploaded email files filed as correspondence", () => {
    test("requires STELLA_RUN_POSTGRES_TESTS=true and DATABASE_URL", () => {
      expect(runPostgresTests && Boolean(databaseUrl)).toBe(false);
    });
  });
} else {
  describe("uploaded email files filed as correspondence", () => {
    const gated = openGatedTestDatabase(databaseUrl);
    db = gated.db;
    gated.cleanUp(async () => {
      await deleteOrganizationsForTest(db, [organizationId]);
      for (const id of [uploaderId, outsiderId]) {
        await db.delete(user).where(eq(user.id, id));
      }
    });

    beforeAll(async () => {
      announcements = recordMatterAnnouncements(RESOURCE_TYPE.CORRESPONDENCE);
      await db.insert(user).values([
        {
          id: uploaderId,
          name: "Uploader",
          email: "Uploader@Example.test",
          emailVerified: true,
        },
        {
          id: outsiderId,
          name: "Outsider",
          email: "outsider@example.test",
          emailVerified: true,
        },
      ]);
      await db.insert(organization).values({
        id: organizationId,
        name: "Uploaded mail",
        slug: `uploaded-mail-${organizationId}`,
        createdAt: new Date(),
      });
      await recordNewOrganizationAccessState(db, {
        organizationId,
        now: new Date(),
      });
      await db.insert(member).values([
        {
          id: mintAuthProviderIdValue(),
          organizationId,
          userId: uploaderId,
          role: "member",
          createdAt: new Date(),
        },
        {
          id: mintAuthProviderIdValue(),
          organizationId,
          userId: outsiderId,
          role: "member",
          createdAt: new Date(),
        },
      ]);
      await db.insert(workspaces).values([
        {
          id: workspaceId,
          organizationId,
          name: "Matter",
          reference: "UPLOAD-1",
        },
        {
          id: otherWorkspaceId,
          organizationId,
          name: "Other matter",
          reference: "UPLOAD-2",
        },
      ]);
      await db.insert(workspaceMembers).values({
        id: createSafeId<"workspaceMember">(),
        workspaceId,
        userId: uploaderId,
      });
    }, 60_000);

    afterAll(() => {
      announcements.stop();
    });

    beforeEach(async () => {
      await announcements.take();
      await fixtureScoped()(
        async (tx) =>
          await tx
            .delete(correspondence)
            .where(eq(correspondence.organizationId, organizationId)),
      );
      await db.delete(entities).where(eq(entities.workspaceId, workspaceId));
      await db
        .delete(entities)
        .where(eq(entities.workspaceId, otherWorkspaceId));
    });

    test("an uploaded PEC transport envelope files on the pec channel as its original message", async () => {
      const entityId = await storeEmailFile({ createdBy: uploaderId });
      const outcome = await processUpload({
        entityId,
        bytes: (await pecMessage()).slice().buffer,
      });
      expect(outcome.isOk() && outcome.value.status).toBe("filed");
      const [record, ...others] = await records();
      expect(others).toHaveLength(0);
      expect(record).toMatchObject({
        channel: "pec",
        dataBox: null,
        certifiedEmail: {
          system: "pec",
          kind: "transport",
          sender: PEC_FIXTURE.sender,
          messageId: PEC_FIXTURE.messageId,
          includesOriginal: true,
          signature: { status: "unverified" },
        },
        source: "upload",
        sourceEntityId: entityId,
        direction: "in",
        // The record is the sender's own message, not the provider's wrapper.
        subject: PEC_FIXTURE.subject,
        from: { address: PEC_FIXTURE.sender, name: null },
        to: [{ address: PEC_FIXTURE.certifiedRecipient, name: null }],
        messageId: PEC_FIXTURE.originalMessageId,
        bodyText: PEC_FIXTURE.body,
      });
    });

    test("an uploaded PEC summary receipt files the provider's notice on the pec channel", async () => {
      const entityId = await storeEmailFile({ createdBy: uploaderId });
      const outcome = await processUpload({
        entityId,
        bytes: (await pecDeliveryReceipt("sintetica")).slice().buffer,
      });
      expect(outcome.isOk() && outcome.value.status).toBe("filed");
      const [record] = await records();
      expect(record).toMatchObject({
        channel: "pec",
        certifiedEmail: {
          kind: "delivery",
          receiptType: "summary",
          deliveredTo: PEC_FIXTURE.certifiedRecipient,
          includesOriginal: false,
        },
        subject: `CONSEGNA: ${PEC_FIXTURE.subject}`,
      });
    });

    test("an uploaded .eml is one record linked to its file, with no copied attachments", async () => {
      const entityId = await storeEmailFile({ createdBy: uploaderId });
      const outcome = await processUpload({
        entityId,
        bytes: emlFile(GOLDEN_MESSAGE),
      });
      expect(outcome.isOk() && outcome.value.status).toBe("filed");

      const [record, ...others] = await records();
      expect(others).toHaveLength(0);
      expect(record).toMatchObject({
        workspaceId,
        source: "upload",
        sourceEntityId: entityId,
        intake: null,
        authenticatedSenderAddress: null,
        spf: null,
        dkim: null,
        dmarc: null,
        alignedIdentifier: null,
        originalSignature: { status: "unverified" },
        channel: "email",
        dataBox: null,
        certifiedEmail: null,
        direction: "in",
        subject: "Settlement offer",
        from: { address: "jane.lawyer@example.com", name: null },
        to: [{ address: "client@example.org", name: null }],
        cc: [{ address: "copy@example.org", name: null }],
        messageId: "<offer@example.com>",
        inReplyTo: "<request@example.org>",
        bodyText: "Please find the offer attached.",
      });
      if (record === undefined) {
        throw new Error("expected the uploaded record");
      }
      expect(record.sentAt?.toISOString()).toBe("2026-06-02T10:00:00.000Z");
      expect(readCorrespondenceProvenance(record)).toEqual({
        source: "upload",
        sourceEntityId: entityId,
        originalSignature: { status: "unverified" },
      });
      expect(await filers()).toMatchObject([
        {
          correspondenceId: record.id,
          filedByUserId: uploaderId,
          filedByAllowedSenderId: null,
          filedByDisplay: {
            status: "active",
            name: "Uploader",
            email: "Uploader@Example.test",
          },
        },
      ]);
      expect(
        await fixtureScoped()(
          async (tx) =>
            await tx
              .select({ id: correspondenceAttachments.id })
              .from(correspondenceAttachments)
              .where(eq(correspondenceAttachments.correspondenceId, record.id)),
        ),
      ).toHaveLength(0);

      // The uploader reads the record through the matter's row policies, and
      // the file itself stays in the matter.
      const visible = await createScopedDb(
        markRlsDatabase(db),
        [workspaceId],
        organizationId,
        uploaderId,
      )(
        async (tx) =>
          await tx
            .select({ id: correspondence.id })
            .from(correspondence)
            .where(eq(correspondence.workspaceId, workspaceId)),
      );
      expect(visible).toEqual([{ id: record.id }]);
      expect(
        await db
          .select({ id: entities.id })
          .from(entities)
          .where(eq(entities.id, entityId)),
      ).toEqual([{ id: entityId }]);
    });

    test("a replayed upload converges on the file's one record and filer", async () => {
      const entityId = await storeEmailFile({ createdBy: uploaderId });
      const first = await processUpload({
        entityId,
        bytes: emlFile(GOLDEN_MESSAGE),
      });
      if (first.isErr() || first.value.status !== "filed") {
        throw new Error("expected the first run to file the record");
      }
      for (let replay = 0; replay < 2; replay += 1) {
        const again = await processUpload({
          entityId,
          bytes: emlFile(GOLDEN_MESSAGE),
        });
        expect(again.isOk() && again.value).toEqual({
          status: "duplicate",
          correspondenceId: first.value.correspondenceId,
        });
      }
      expect(await records()).toHaveLength(1);
      expect(await filers()).toHaveLength(1);
    });

    test("a delivered message and an uploaded file of it stay separate records", async () => {
      const parsed = await parseEmailFile({
        bytes: emlFile(GOLDEN_MESSAGE),
        format: "eml",
      });
      if (parsed.isErr() || parsed.value.from === null) {
        throw new Error("expected the fixture to parse with a sender");
      }
      const delivered = await createCorrespondence({
        safeDb: safeDbFromScoped(
          createScopedDb(
            markRlsDatabase(db),
            [workspaceId],
            organizationId,
            uploaderId,
          ),
        ),
        workspaceId,
        organizationId,
        filer: { type: "user", userId: uploaderId },
        parsed: correspondenceFromMessage({
          message: { ...parsed.value, from: parsed.value.from },
          provenance: {
            source: "delivery",
            intake: "direct",
            originalSignature: null,
            authenticatedSender: {
              address: "uploader@example.test",
              spf: "pass",
              dkim: "none",
              dmarc: "pass",
              alignedIdentifier: "example.test",
            },
          } as const,
          sender: "uploader@example.test",
          receivedAt: "2026-06-02T10:05:00.000Z",
        }),
        attachments: [],
        recordAuditEvent: async () => {},
      });
      expect(delivered.type).toBe("ok");

      const entityId = await storeEmailFile({ createdBy: uploaderId });
      const uploaded = await processUpload({
        entityId,
        bytes: emlFile(GOLDEN_MESSAGE),
      });
      expect(uploaded.isOk() && uploaded.value.status).toBe("filed");
      const stored = await records();
      expect(stored.map(({ source }) => source).toSorted()).toEqual([
        "delivery",
        "upload",
      ]);
      expect(new Set(stored.map(({ contentHash }) => contentHash)).size).toBe(
        1,
      );
    });

    test("two copies of one email file keep a record each", async () => {
      // Each copy is its own item in Files and owns its record, so deleting
      // one copy never removes the other's.
      const first = await storeEmailFile({ createdBy: uploaderId });
      const second = await storeEmailFile({ createdBy: uploaderId });
      for (const entityId of [first, second]) {
        const outcome = await processUpload({
          entityId,
          bytes: emlFile(GOLDEN_MESSAGE),
        });
        expect(outcome.isOk() && outcome.value.status).toBe("filed");
      }
      const stored = await records();
      expect(
        stored
          .map(({ sourceEntityId }) => sourceEntityId)
          .toSorted((left, right) => compareCodeUnit(left ?? "", right ?? "")),
      ).toEqual([first, second].toSorted(compareCodeUnit));
      expect(new Set(stored.map(({ dedupKey }) => dedupKey)).size).toBe(2);
    });

    test("an uploader's own message is filed as outgoing", async () => {
      const entityId = await storeEmailFile({ createdBy: uploaderId });
      const outcome = await processUpload({
        entityId,
        bytes: emlFile({ ...GOLDEN_MESSAGE, from: "uploader@example.test" }),
      });
      expect(outcome.isOk() && outcome.value.status).toBe("filed");
      expect(await records()).toMatchObject([{ direction: "out" }]);
    });

    test("an Outlook file yields the same record fields as its RFC 5322 twin", async () => {
      const emlEntity = await storeEmailFile({ createdBy: uploaderId });
      const msgEntity = await storeEmailFile({ createdBy: uploaderId });
      await processUpload({
        entityId: emlEntity,
        bytes: emlFile(GOLDEN_MESSAGE),
      });
      const msgOutcome = await processUpload({
        entityId: msgEntity,
        bytes: msgFile(GOLDEN_MESSAGE),
        mimeType: MSG_MIME_TYPE,
      });
      expect(msgOutcome.isOk() && msgOutcome.value.status).toBe("filed");
      const content = async (sourceEntityId: SafeId<"entity">) =>
        fixtureScoped()(
          async (tx) =>
            await tx
              .select({
                direction: correspondence.direction,
                subject: correspondence.subject,
                from: correspondence.from,
                to: correspondence.to,
                cc: correspondence.cc,
                sentAt: correspondence.sentAt,
                messageId: correspondence.messageId,
                inReplyTo: correspondence.inReplyTo,
                references: correspondence.references,
                bodyText: correspondence.bodyText,
                bodyHtml: correspondence.bodyHtml,
                contentHash: correspondence.contentHash,
                originalSignature: correspondence.originalSignature,
              })
              .from(correspondence)
              .where(
                and(
                  eq(correspondence.workspaceId, workspaceId),
                  eq(correspondence.sourceEntityId, sourceEntityId),
                ),
              ),
        );
      const [emlRecord] = await content(emlEntity);
      const [msgRecord] = await content(msgEntity);
      expect(emlRecord).toBeDefined();
      expect(msgRecord).toEqual(emlRecord);
    });

    test("a DKIM signature over the uploaded bytes is recorded as verified", async () => {
      const { bytes, verifyOriginal } = await signedEml();
      const signedEntity = await storeEmailFile({ createdBy: uploaderId });
      await processUpload({
        entityId: signedEntity,
        bytes: toArrayBuffer(bytes),
        verifyOriginal,
      });
      const tamperedEntity = await storeEmailFile({ createdBy: uploaderId });
      await processUpload({
        entityId: tamperedEntity,
        bytes: toArrayBuffer(
          Buffer.from(
            bytes
              .toString("utf-8")
              .replace("Please find the offer", "Please ignore the offer"),
          ),
        ),
        verifyOriginal,
      });
      const signatures = new Map(
        (await records()).map(({ sourceEntityId, originalSignature }) => [
          sourceEntityId,
          originalSignature,
        ]),
      );
      expect(signatures.get(signedEntity)).toEqual({
        status: "verified",
        domain: "example.com",
      });
      expect(signatures.get(tamperedEntity)).toEqual({ status: "unverified" });
    });

    test("an Outlook file is always unverified", async () => {
      const entityId = await storeEmailFile({ createdBy: uploaderId });
      const verifyOriginal: typeof verifyOriginalSignature = async () =>
        Result.ok({ status: "verified", domain: "example.com" });
      await processUpload({
        entityId,
        bytes: msgFile(GOLDEN_MESSAGE),
        mimeType: MSG_MIME_TYPE,
        verifyOriginal,
      });
      expect(await records()).toMatchObject([
        { originalSignature: { status: "unverified" } },
      ]);
    });

    test("an uploader without matter access files nothing", async () => {
      const entityId = await storeEmailFile({ createdBy: outsiderId });
      const outcome = await processUpload({
        entityId,
        bytes: emlFile(GOLDEN_MESSAGE),
      });
      expect(outcome.isOk() && outcome.value).toEqual({
        status: "skipped",
        reason: "no_matter_access",
      });
      expect(await records()).toHaveLength(0);
      expect(await filers()).toHaveLength(0);
      expect(await announcements.take()).toEqual([]);
    });

    test("a filed and a repeated upload each reach the open views of the matter once", async () => {
      const entityId = await storeEmailFile({ createdBy: uploaderId });
      for (const status of ["filed", "duplicate"] as const) {
        // db-await-in-loop: the repeat must follow the first filing
        const outcome = await processUpload({
          entityId,
          bytes: emlFile(GOLDEN_MESSAGE),
        });
        expect(outcome.isOk() && outcome.value.status).toBe(status);
        expect(await announcements.take()).toEqual([workspaceId]);
      }
    });

    test("an uploaded version is filed under the member who added that version", async () => {
      const { entityId, sourceFileId } = await storeVersionedEmailFile({
        entityCreatedBy: outsiderId,
        versionCreatedBy: uploaderId,
      });
      const outcome = await processUpload({
        entityId,
        sourceFileId,
        bytes: emlFile(GOLDEN_MESSAGE),
      });
      expect(outcome.isOk() && outcome.value.status).toBe("filed");
      expect(await filers()).toMatchObject([{ filedByUserId: uploaderId }]);
    });

    test("an uploaded version added by a member without matter access files nothing", async () => {
      const { entityId, sourceFileId } = await storeVersionedEmailFile({
        entityCreatedBy: uploaderId,
        versionCreatedBy: outsiderId,
      });
      const outcome = await processUpload({
        entityId,
        sourceFileId,
        bytes: emlFile(GOLDEN_MESSAGE),
      });
      expect(outcome.isOk() && outcome.value).toEqual({
        status: "skipped",
        reason: "no_matter_access",
      });
      expect(await records()).toHaveLength(0);
      expect(await filers()).toHaveLength(0);
    });

    test("a transient failure is retried by the job and converges on one record", async () => {
      const entityId = await storeEmailFile({ createdBy: uploaderId });
      const scopedDbForUploader: Parameters<
        typeof fileUploadedMail
      >[0]["scopedDbForUploader"] = (scope) =>
        createScopedDb(
          markRlsDatabase(db),
          [scope.workspaceId],
          scope.organizationId,
          scope.userId,
        );
      const queued: Parameters<typeof processUploadedMailJob>[0]["data"][] = [];
      await enqueueUploadedMailFiling({
        file: {
          sourceFileId: "file_1",
          storageMimeType: EML_MIME_TYPE,
          mimeType: EML_MIME_TYPE,
        },
        scope: { organizationId, workspaceId, entityId },
        queue: {
          add: async (_name, data) => {
            queued.push(data);
          },
          getJob: async () => undefined,
        },
      });
      const [job] = queued;
      if (job === undefined) {
        throw new Error("expected a filing job");
      }
      const attempt = async (
        uploaderDb: NonNullable<typeof scopedDbForUploader>,
      ) =>
        await processUploadedMailJob({
          data: job,
          database: db,
          readFile: async () =>
            testScannedFile({
              bytes: emlFile(GOLDEN_MESSAGE),
              mimeType: EML_MIME_TYPE,
            }),
          fileMail: async (options) =>
            await fileUploadedMail({
              ...options,
              scopedDbForUploader: uploaderDb,
              verifyOriginal: unverifiedOriginal,
            }),
        });

      expect(
        await rejectionOf(
          attempt(() => async () => {
            throw new Error("connection reset");
          }),
        ),
      ).toBeInstanceOf(UploadedMailUnavailableError);
      expect(await records()).toHaveLength(0);

      const retry = async () => await attempt(scopedDbForUploader);
      expect(await retry()).toMatchObject({ status: "filed" });
      expect(await retry()).toMatchObject({ status: "duplicate" });
      expect(await records()).toMatchObject([
        { source: "upload", sourceEntityId: entityId },
      ]);
      expect(await filers()).toHaveLength(1);
    });

    test("an uploaded file with a blocked attachment type is still filed", async () => {
      const entityId = await storeEmailFile({ createdBy: uploaderId });
      const outcome = await processUpload({
        entityId,
        bytes: emlFile({
          ...GOLDEN_MESSAGE,
          attachments: [
            {
              fileName: "invoice.html",
              mimeType: "text/html",
              bytes: new TextEncoder().encode("<p>Invoice</p>"),
            },
          ],
        }),
      });
      expect(outcome.isOk() && outcome.value.status).toBe("filed");
      expect(await records()).toHaveLength(1);
    });

    test("deleting the file deletes its record", async () => {
      const entityId = await storeEmailFile({ createdBy: uploaderId });
      await processUpload({ entityId, bytes: emlFile(GOLDEN_MESSAGE) });
      expect(await records()).toHaveLength(1);

      await db.transaction(async (tx) => {
        await tx.execute(sql`SELECT
          set_config('app.correspondence_source_organization_id', 'outer-organization', true),
          set_config('app.correspondence_source_workspace_id', ${otherWorkspaceId}, true),
          set_config('app.correspondence_source_record_id', ${createSafeId<"correspondence">()}, true),
          set_config('app.correspondence_source_entity_id', ${createSafeId<"entity">()}, true)
        `);
        const scope = sql`SELECT
          current_setting('app.correspondence_source_organization_id', true) AS organization_id,
          current_setting('app.correspondence_source_workspace_id', true) AS workspace_id,
          current_setting('app.correspondence_source_record_id', true) AS record_id,
          current_setting('app.correspondence_source_entity_id', true) AS entity_id
        `;
        const before = await tx.execute(scope);
        await tx.delete(entities).where(eq(entities.id, entityId));
        expect(await tx.execute(scope)).toEqual(before);
      });

      expect(await records()).toHaveLength(0);
      expect(await filers()).toHaveLength(0);
    });

    test.each([
      [
        "an unreadable Outlook container",
        new TextEncoder().encode("not a compound file"),
        MSG_MIME_TYPE,
        "malformed_message",
      ],
      [
        "an RFC 5322 file with two From headers",
        new TextEncoder().encode(
          "From: a@example.com\r\nFrom: b@example.com\r\nSubject: x\r\n\r\nBody",
        ),
        EML_MIME_TYPE,
        "malformed_message",
      ],
      [
        "an RFC 5322 file without a sender",
        new TextEncoder().encode("Subject: Draft\r\n\r\nBody"),
        EML_MIME_TYPE,
        "no_sender",
      ],
      [
        "an RFC 5322 file above the inbound size limit",
        new Uint8Array(INBOUND_MAIL_LIMITS.rawBytes + 1),
        EML_MIME_TYPE,
        "message_too_large",
      ],
    ] as const)(
      "%s files nothing and leaves the file in place",
      async (_label, bytes, mimeType, reason) => {
        const entityId = await storeEmailFile({ createdBy: uploaderId });
        const outcome = await processUpload({
          entityId,
          bytes: toArrayBuffer(bytes),
          mimeType,
        });
        expect(outcome.isOk() && outcome.value).toEqual({
          status: "skipped",
          reason,
        });
        expect(await records()).toHaveLength(0);
        expect(await announcements.take()).toEqual([]);
        expect(
          await db
            .select({ id: entities.id })
            .from(entities)
            .where(eq(entities.id, entityId)),
        ).toHaveLength(1);
      },
    );

    test("an email file attached to a delivered record is not filed again", async () => {
      const entityId = await storeEmailFile({ createdBy: uploaderId });
      const deliveredId = createSafeId<"correspondence">();
      await fixtureScoped()(
        async (tx) =>
          await tx.insert(correspondence).values({
            id: deliveredId,
            organizationId,
            workspaceId,
            direction: "in",
            channel: "email",
            source: "delivery",
            intake: "direct",
            authenticatedSenderAddress: "uploader@example.test",
            originalSignature: null,
            contentHash: "a".repeat(64),
            dedupKey: "b".repeat(64),
            from: { address: "uploader@example.test", name: null },
            to: [],
            cc: [],
            subject: "Delivered",
            receivedAt: new Date(),
            references: [],
            bodyText: "Delivered",
            spf: "pass",
            dkim: "none",
            dmarc: "pass",
          }),
      );
      await fixtureScoped()(
        async (tx) =>
          await tx.insert(correspondenceAttachments).values({
            organizationId,
            workspaceId,
            correspondenceId: deliveredId,
            entityId,
            ordinal: 0,
            filename: "letter.eml",
            mediaType: EML_MIME_TYPE,
            byteSize: 1,
            scanVerdict: "clean",
          }),
      );
      const outcome = await processUpload({
        entityId,
        bytes: emlFile(GOLDEN_MESSAGE),
      });
      expect(outcome.isOk() && outcome.value).toEqual({
        status: "skipped",
        reason: "correspondence_attachment",
      });
      expect(await records()).toHaveLength(1);
    });

    const recordRow = () => ({
      id: createSafeId<"correspondence">(),
      organizationId,
      workspaceId,
      direction: "in" as const,
      channel: "email" as const,
      contentHash: "a".repeat(64),
      dedupKey: Bun.randomUUIDv7().replaceAll("-", "").repeat(2),
      from: { address: "sender@example.test", name: null },
      to: [],
      cc: [],
      subject: "Constraint",
      receivedAt: new Date(),
      references: [],
      bodyText: "Constraint",
    });
    const deliveryAuthentication = {
      intake: "direct" as const,
      authenticatedSenderAddress: "sender@example.test",
      originalSignature: null,
      spf: "pass" as const,
      dkim: "none" as const,
      dmarc: "pass" as const,
    };
    const uploadProvenance = (sourceEntityId: SafeId<"entity"> | null) => ({
      source: "upload" as const,
      sourceEntityId,
      originalSignature: { status: "unverified" as const },
    });

    test.each([
      [
        "a delivery without transport authentication",
        () => ({
          source: "delivery" as const,
          intake: "direct" as const,
          originalSignature: null,
        }),
        "correspondence_provenance_check",
      ],
      [
        "a delivery naming a source file",
        (entityId: SafeId<"entity">) => ({
          source: "delivery" as const,
          ...deliveryAuthentication,
          sourceEntityId: entityId,
        }),
        "correspondence_provenance_check",
      ],
      [
        "an upload without its file",
        () => uploadProvenance(null),
        "correspondence_provenance_check",
      ],
      [
        "an upload carrying transport authentication",
        (entityId: SafeId<"entity">) => ({
          ...uploadProvenance(entityId),
          spf: "pass" as const,
          dkim: "none" as const,
          dmarc: "pass" as const,
        }),
        "correspondence_provenance_check",
      ],
      [
        "an upload with a delivery intake",
        (entityId: SafeId<"entity">) => ({
          ...uploadProvenance(entityId),
          intake: "direct" as const,
        }),
        "correspondence_provenance_check",
      ],
      [
        "an upload without signature provenance",
        (entityId: SafeId<"entity">) => ({
          ...uploadProvenance(entityId),
          originalSignature: null,
        }),
        "correspondence_original_signature_check",
      ],
    ] as const)(
      "the schema refuses %s",
      async (_label, provenance, constraint) => {
        const entityId = await storeEmailFile({ createdBy: uploaderId });
        const written = await Result.tryPromise(
          async () =>
            await fixtureScoped()(
              async (tx) =>
                await tx
                  .insert(correspondence)
                  .values({ ...recordRow(), ...provenance(entityId) }),
            ),
        );
        expect(Result.isError(written)).toBe(true);
        expect(
          causeChainText(Result.isError(written) ? written.error : null),
        ).toContain(constraint);
      },
    );

    test("the schema refuses a second record for one file and a file from another matter", async () => {
      const entityId = await storeEmailFile({ createdBy: uploaderId });
      await fixtureScoped()(
        async (tx) =>
          await tx
            .insert(correspondence)
            .values({ ...recordRow(), ...uploadProvenance(entityId) }),
      );
      const otherEntityId = await storeEmailFile({ createdBy: uploaderId });
      const otherRecord = recordRow();
      await fixtureScoped()(
        async (tx) =>
          await tx.insert(correspondence).values({
            ...otherRecord,
            ...uploadProvenance(otherEntityId),
          }),
      );
      // Insertion with a new dedup key is a source-generation transition.
      // Updating another record isolates the source-pointer uniqueness guard.
      const duplicate = await Result.tryPromise(
        async () =>
          await fixtureScoped()(
            async (tx) =>
              await tx
                .update(correspondence)
                .set({ sourceEntityId: entityId })
                .where(eq(correspondence.id, otherRecord.id)),
          ),
      );
      expect(
        causeChainText(Result.isError(duplicate) ? duplicate.error : null),
      ).toContain("correspondence_ws_source_entity_uidx");

      const foreignEntityId = await storeEmailFile({
        createdBy: uploaderId,
        fileWorkspaceId: otherWorkspaceId,
      });
      const foreign = await Result.tryPromise(
        async () =>
          await fixtureScoped()(
            async (tx) =>
              await tx.insert(correspondence).values({
                ...recordRow(),
                ...uploadProvenance(foreignEntityId),
              }),
          ),
      );
      expect(
        causeChainText(Result.isError(foreign) ? foreign.error : null),
      ).toContain("correspondence_source_entity_workspace_fk");
    });
  });
}
