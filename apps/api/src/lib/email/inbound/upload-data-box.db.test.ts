import { panic, Result } from "better-result";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import { asc, eq } from "drizzle-orm";

import { RESOURCE_TYPE } from "@stll/api-contract";
import { DATA_BOX_MESSAGE_MIME_TYPE } from "@stll/api-contract/data-box";
import { compareCodeUnit } from "@stll/collation";
import { sha256Hex } from "@stll/sha256/bun";

import { member, organization, user } from "@/api/db/auth-schema";
import {
  correspondence,
  correspondenceAttachments,
  correspondenceFilers,
  correspondenceSources,
  entities,
  organizationSettings,
  workspaceMembers,
  workspaces,
} from "@/api/db/schema";
import { createScopedDb, markRlsDatabase } from "@/api/db/scoped";
import { createSafeId, type SafeId } from "@/api/lib/branded-types";
import { parseDataBoxMessage } from "@/api/lib/email/correspondence/data-box/zfo";
import { readCorrespondenceChannel } from "@/api/lib/email/correspondence/provenance";
import { fileUploadedMail } from "@/api/lib/email/inbound/upload";
import type { createEntityFromBuffer } from "@/api/lib/entities/create-from-buffer";
import { fileSecurityRejection } from "@/api/lib/file-scan/rejection";
import { FileScanRejectedError } from "@/api/lib/file-scan/scan-upload";
import type { scanUpload } from "@/api/lib/file-scan/scan-upload";
import { recordNewOrganizationAccessState } from "@/api/lib/usage/organization-access-state";
import {
  FIXTURE_MESSAGE,
  messageXml,
  sealContent,
  zfoFile,
} from "@/api/tests/fixtures/zfo";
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

const toArrayBuffer = (bytes: Uint8Array) => new Uint8Array(bytes).buffer;

const passingScan: typeof scanUpload = async ({
  bytes,
  fileName,
  declaredMimeType,
}) =>
  Result.ok(
    testScannedFile({
      bytes: toArrayBuffer(new Uint8Array(bytes)),
      mimeType: declaredMimeType,
      path: fileName,
    }),
  );

const rejectingScan: typeof scanUpload = async () => {
  const rejection = fileSecurityRejection({
    verdict: "reject",
    findings: [{ rule: "test-rule", severity: "reject", message: "rejected" }],
  });
  if (rejection === null) {
    throw new Error("expected a rejection");
  }
  return Result.err(
    new FileScanRejectedError({
      message: rejection.message,
      rejection,
      inspectionFailures: [],
    }),
  );
};

type DocumentWrites = {
  failAfter: number | null;
  written: number;
  /** Runs once, before the first document is stored. */
  beforeFirst?: () => Promise<void>;
  /** Fails the transaction that already linked the document. */
  failLinked?: boolean;
};

/**
 * Stores a document row and runs its link in the same transaction, as the
 * real writer does, without object storage.
 */
const fakeDocumentWriter =
  (writes: DocumentWrites): typeof createEntityFromBuffer =>
  async ({
    scopedDb,
    workspaceId: documentWorkspaceId,
    userId,
    fileName,
    parentId,
    afterCreate,
  }) => {
    if (writes.failAfter !== null && writes.written >= writes.failAfter) {
      throw new Error("Simulated storage outage");
    }
    const { beforeFirst } = writes;
    delete writes.beforeFirst;
    await beforeFirst?.();
    const value = {
      entityId: createSafeId<"entity">(),
      entityVersionId: createSafeId<"entityVersion">(),
      fieldId: createSafeId<"field">(),
      fileName,
      renamed: false,
    };
    await scopedDb(async (tx) => {
      await tx.insert(entities).values({
        id: value.entityId,
        workspaceId: documentWorkspaceId,
        name: fileName,
        createdBy: userId,
        parentId: parentId ?? null,
      });
      await afterCreate?.(tx, value);
      if (writes.failLinked === true) {
        throw new Error("Simulated failure after the link");
      }
    });
    writes.written += 1;
    return Result.ok(value);
  };

type StoreZfoOptions = {
  createdBy: SafeId<"user">;
  fileWorkspaceId?: SafeId<"workspace">;
  parentId?: SafeId<"entity"> | null;
};

const storeZfoFile = async ({
  createdBy,
  fileWorkspaceId = workspaceId,
  parentId = null,
}: StoreZfoOptions) => {
  const entityId = createSafeId<"entity">();
  await db.insert(entities).values({
    id: entityId,
    workspaceId: fileWorkspaceId,
    name: "zprava.zfo",
    createdBy,
    parentId,
  });
  return entityId;
};

type ProcessOptions = {
  entityId: SafeId<"entity">;
  bytes: Uint8Array;
  fileWorkspaceId?: SafeId<"workspace">;
  writes?: DocumentWrites;
  scan?: typeof scanUpload;
};

const processUpload = async ({
  entityId,
  bytes,
  fileWorkspaceId = workspaceId,
  writes = { failAfter: null, written: 0 },
  scan = passingScan,
}: ProcessOptions) =>
  await fileUploadedMail({
    bytes: toArrayBuffer(bytes),
    mimeType: DATA_BOX_MESSAGE_MIME_TYPE,
    // These fixture files have no stored version; no generation is fenced.
    sourceFileId: "unversioned-file",
    scope: { organizationId, workspaceId: fileWorkspaceId, entityId },
    database: db,
    scopedDbForUploader: (scope) =>
      createScopedDb(
        markRlsDatabase(db),
        [scope.workspaceId],
        scope.organizationId,
        scope.userId,
      ),
    createDocument: fakeDocumentWriter(writes),
    scanAttachment: scan,
  });

const records = async () =>
  await fixtureScoped()(
    async (tx) =>
      await tx
        .select()
        .from(correspondence)
        .where(eq(correspondence.organizationId, organizationId)),
  );

const attachmentsOf = async (correspondenceId: SafeId<"correspondence">) =>
  await fixtureScoped()(
    async (tx) =>
      await tx
        .select({
          ordinal: correspondenceAttachments.ordinal,
          filename: correspondenceAttachments.filename,
          mediaType: correspondenceAttachments.mediaType,
          parentId: entities.parentId,
        })
        .from(correspondenceAttachments)
        .innerJoin(
          entities,
          eq(entities.id, correspondenceAttachments.entityId),
        )
        .where(eq(correspondenceAttachments.correspondenceId, correspondenceId))
        .orderBy(asc(correspondenceAttachments.ordinal)),
  );

if (!databaseUrl || !runPostgresTests) {
  describe.skip("uploaded data-box messages filed as correspondence", () => {
    test("requires STELLA_RUN_POSTGRES_TESTS=true and DATABASE_URL", () => {
      expect(runPostgresTests && Boolean(databaseUrl)).toBe(false);
    });
  });
} else {
  describe("uploaded data-box messages filed as correspondence", () => {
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
          email: "uploader@example.test",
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
        name: "Data-box uploads",
        slug: `data-box-uploads-${organizationId}`,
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
          reference: "DATABOX-1",
        },
        {
          id: otherWorkspaceId,
          organizationId,
          name: "Other matter",
          reference: "DATABOX-2",
        },
      ]);
      await db.insert(workspaceMembers).values([
        {
          id: createSafeId<"workspaceMember">(),
          workspaceId,
          userId: uploaderId,
        },
        {
          id: createSafeId<"workspaceMember">(),
          workspaceId: otherWorkspaceId,
          userId: uploaderId,
        },
      ]);
    });

    afterAll(() => {
      announcements.stop();
    });

    beforeEach(async () => {
      await announcements.take();
      await db
        .delete(workspaceMembers)
        .where(eq(workspaceMembers.userId, outsiderId));
      await fixtureScoped()(
        async (tx) =>
          await tx
            .delete(correspondence)
            .where(eq(correspondence.organizationId, organizationId)),
      );
      for (const id of [workspaceId, otherWorkspaceId]) {
        await db.delete(entities).where(eq(entities.workspaceId, id));
      }
    });

    test("a .zfo is one data-box record whose files are stored beside it", async () => {
      const folderId = createSafeId<"entity">();
      await db.insert(entities).values({
        id: folderId,
        workspaceId,
        name: "Court",
        createdBy: uploaderId,
      });
      const entityId = await storeZfoFile({
        createdBy: uploaderId,
        parentId: folderId,
      });
      const outcome = await processUpload({
        entityId,
        bytes: await zfoFile(),
      });
      expect(outcome.isOk() && outcome.value.status).toBe("filed");

      const [record, ...others] = await records();
      expect(others).toHaveLength(0);
      expect(record).toMatchObject({
        channel: "data_box",
        direction: null,
        source: "upload",
        sourceEntityId: entityId,
        originalSignature: { status: "unverified" },
        messageId: FIXTURE_MESSAGE.messageId,
        subject: FIXTURE_MESSAGE.annotation,
        from: { address: "abc2def", name: FIXTURE_MESSAGE.senderName },
        to: [{ address: "xyz9876", name: FIXTURE_MESSAGE.recipientName }],
        bodyText: "",
        dataBox: {
          messageId: FIXTURE_MESSAGE.messageId,
          status: "accepted_by_login",
          sender: { boxId: "abc2def", fileMark: "12 C 345/2026" },
        },
      });
      if (record === undefined) {
        throw new Error("expected the data-box record");
      }
      expect(record.receivedAt.toISOString()).toBe("2026-10-14T07:12:33.120Z");
      expect(await attachmentsOf(record.id)).toEqual([
        {
          ordinal: 0,
          filename: "usneseni.pdf",
          mediaType: "application/pdf",
          parentId: folderId,
        },
        {
          ordinal: 1,
          filename: "pouceni.txt",
          mediaType: "text/plain",
          parentId: folderId,
        },
      ]);
    });

    test("the organization's own boxes decide the direction", async () => {
      const cases = [
        { boxIds: ["abc2def"], direction: "out", basis: "organization_sender" },
        {
          boxIds: ["xyz9876"],
          direction: "in",
          basis: "organization_recipient",
        },
        { boxIds: ["abc2def", "xyz9876"], direction: "in", basis: "unknown" },
      ] as const;
      for (const [index, { boxIds, direction, basis }] of cases.entries()) {
        // db-await-in-loop: one filing per organization box setting, in order
        await db
          .insert(organizationSettings)
          .values({
            id: createSafeId<"organizationSettings">(),
            organizationId,
            dataBoxIds: [...boxIds],
          })
          .onConflictDoUpdate({
            target: organizationSettings.organizationId,
            set: { dataBoxIds: [...boxIds] },
          });
        const messageId = `98765432${index}`;
        const outcome = await processUpload({
          entityId: await storeZfoFile({ createdBy: uploaderId }),
          bytes: await zfoFile({ messageId }),
        });
        expect(outcome.isOk() && outcome.value.status).toBe("filed");
        const record = (await records()).find(
          (candidate) => candidate.messageId === messageId,
        );
        expect(record?.direction).toBeNull();
        expect(record?.dataBox).not.toHaveProperty("directionBasis");
        if (record === undefined) {
          panic("Expected filed data-box record");
        }
        const projected = readCorrespondenceChannel(record, boxIds);
        expect([
          projected.direction,
          projected.dataBox?.directionBasis,
        ]).toEqual([direction, basis]);
      }
      await db
        .delete(organizationSettings)
        .where(eq(organizationSettings.organizationId, organizationId));
    });

    test("a batch with copies of one message converges per matter", async () => {
      const bytes = await zfoFile();
      const first = await storeZfoFile({ createdBy: uploaderId });
      const copy = await storeZfoFile({ createdBy: uploaderId });
      const elsewhere = await storeZfoFile({
        createdBy: uploaderId,
        fileWorkspaceId: otherWorkspaceId,
      });
      const other = await storeZfoFile({ createdBy: uploaderId });
      const outcomes = [
        await processUpload({ entityId: first, bytes }),
        await processUpload({ entityId: copy, bytes }),
        await processUpload({ entityId: first, bytes }),
        await processUpload({
          entityId: elsewhere,
          bytes,
          fileWorkspaceId: otherWorkspaceId,
        }),
        await processUpload({
          entityId: other,
          bytes: await zfoFile({ messageId: "1234567891" }),
        }),
      ];
      expect(
        outcomes.map((outcome) => outcome.isOk() && outcome.value.status),
      ).toEqual(["filed", "duplicate", "duplicate", "filed", "filed"]);

      const filed = await records();
      expect(
        filed
          .map((record) => [record.workspaceId, record.messageId])
          .toSorted((left, right) =>
            compareCodeUnit(left.join(":"), right.join(":")),
          ),
      ).toEqual(
        [
          [workspaceId, "1234567890"],
          [workspaceId, "1234567891"],
          [otherWorkspaceId, "1234567890"],
        ].toSorted((left, right) =>
          compareCodeUnit(left.join(":"), right.join(":")),
        ),
      );
      const original = filed.find(
        (record) =>
          record.workspaceId === workspaceId &&
          record.messageId === "1234567890",
      );
      if (original === undefined) {
        throw new Error("expected the first file's record");
      }
      expect(original.sourceEntityId).toBe(first);
      // The copy stored no second set of documents.
      expect(await attachmentsOf(original.id)).toHaveLength(2);
      expect(
        await fixtureScoped()(
          async (tx) =>
            await tx
              .select({ id: correspondenceFilers.id })
              .from(correspondenceFilers)
              .where(eq(correspondenceFilers.correspondenceId, original.id)),
        ),
      ).toHaveLength(1);
    });

    test("exports of one message before and after acceptance converge on its record", async () => {
      const deliveredExport = await zfoFile({
        messageStatus: "4",
        acceptanceTime: "",
      });
      const acceptedExport = await zfoFile();
      const delivered = parseDataBoxMessage(deliveredExport);
      const accepted = parseDataBoxMessage(acceptedExport);
      if (delivered.isErr() || accepted.isErr()) {
        throw new Error("Expected both exports to parse");
      }
      // Only the delivery state differs between the two exports.
      expect(delivered.value.envelope).toMatchObject({
        status: "delivered",
        acceptedAt: null,
      });
      expect(accepted.value.envelope).toMatchObject({
        status: "accepted_by_login",
        acceptedAt: expect.any(String),
      });
      const {
        status: _deliveredStatus,
        acceptedAt: _deliveredAcceptedAt,
        seal: _deliveredSeal,
        ...deliveredMessage
      } = delivered.value.envelope;
      const {
        status: _acceptedStatus,
        acceptedAt: _acceptedAcceptedAt,
        seal: _acceptedSeal,
        ...acceptedMessage
      } = accepted.value.envelope;
      expect(acceptedMessage).toEqual(deliveredMessage);

      const first = await storeZfoFile({ createdBy: uploaderId });
      const copy = await storeZfoFile({ createdBy: uploaderId });
      const outcomes = [
        await processUpload({ entityId: first, bytes: deliveredExport }),
        await processUpload({ entityId: copy, bytes: acceptedExport }),
      ];
      expect(
        outcomes.map((outcome) => outcome.isOk() && outcome.value.status),
      ).toEqual(["filed", "duplicate"]);
      const [record, ...others] = await records();
      if (record === undefined) {
        throw new Error("expected the message's record");
      }
      expect(others).toEqual([]);
      expect(record.sourceEntityId).toBe(first);
      const linked = await fixtureScoped()(
        async (tx) =>
          await tx
            .select({ entityId: correspondenceSources.entityId })
            .from(correspondenceSources)
            .where(eq(correspondenceSources.correspondenceId, record.id)),
      );
      expect(linked.map(({ entityId }) => entityId).toSorted()).toEqual(
        [first, copy].toSorted(),
      );
      // The copy stored no second set of documents.
      expect(await attachmentsOf(record.id)).toHaveLength(2);
    });

    test.each([0, 1])(
      "a failed write after %i attachments leaves the original count until replay completes",
      async (failAfter) => {
        const entityId = await storeZfoFile({ createdBy: uploaderId });
        const bytes = await zfoFile();
        const writes = { failAfter, written: 0 };
        const failed = await processUpload({ entityId, bytes, writes });
        expect(failed.isErr()).toBe(true);
        const [record] = await records();
        if (record === undefined) {
          throw new Error("expected the partially filed record");
        }
        expect(record.dataBox?.expectedAttachmentCount).toBe(
          FIXTURE_MESSAGE.files.length,
        );
        expect(await attachmentsOf(record.id)).toHaveLength(failAfter);

        const replayed = await processUpload({ entityId, bytes });
        expect(replayed.isOk() && replayed.value.status).toBe("duplicate");
        expect(
          (await attachmentsOf(record.id)).map(({ ordinal }) => ordinal),
        ).toEqual([0, 1]);
      },
    );

    test("a copy resumes missing ordinals across distinct exports of one message", async () => {
      const firstExport = await zfoFile();
      const secondExport = await sealContent(
        new TextEncoder().encode(messageXml()),
        {
          certificateCommonName: "Second test data-box seal",
          signedAt: new Date("2026-10-15T08:30:00.000Z"),
        },
      );
      expect(sha256Hex(firstExport)).not.toBe(sha256Hex(secondExport));
      const firstParsed = parseDataBoxMessage(firstExport);
      const secondParsed = parseDataBoxMessage(secondExport);
      expect(firstParsed.isOk()).toBe(true);
      expect(secondParsed.isOk()).toBe(true);
      if (firstParsed.isErr() || secondParsed.isErr()) {
        throw new Error("Expected both sealed exports to parse");
      }
      expect(firstParsed.value.envelope.seal).not.toEqual(
        secondParsed.value.envelope.seal,
      );
      expect(firstParsed.value.envelope.seal.signedAt).not.toBe(
        secondParsed.value.envelope.seal.signedAt,
      );
      expect(firstParsed.value.envelope.seal.signerName).not.toBe(
        secondParsed.value.envelope.seal.signerName,
      );
      expect(firstParsed.value.envelope.seal.serialNumber).not.toBe(
        secondParsed.value.envelope.seal.serialNumber,
      );
      const { seal: firstSeal, ...firstAssertions } =
        firstParsed.value.envelope;
      const { seal: secondSeal, ...secondAssertions } =
        secondParsed.value.envelope;
      expect(secondAssertions).toEqual(firstAssertions);
      expect(firstSeal).not.toEqual(secondSeal);
      const first = await storeZfoFile({ createdBy: uploaderId });
      const copy = await storeZfoFile({ createdBy: uploaderId });
      const failed = await processUpload({
        entityId: first,
        bytes: firstExport,
        writes: { failAfter: 1, written: 0 },
      });
      expect(failed.isErr()).toBe(true);
      const [record] = await records();
      if (record === undefined) {
        throw new Error("expected the partially filed record");
      }
      expect(
        (await attachmentsOf(record.id)).map(({ ordinal }) => ordinal),
      ).toEqual([0]);

      const resumed = await processUpload({
        entityId: copy,
        bytes: secondExport,
      });
      expect(resumed.isOk() && resumed.value.status).toBe("duplicate");
      const replayedCopy = await processUpload({
        entityId: copy,
        bytes: secondExport,
      });
      expect(replayedCopy.isOk() && replayedCopy.value.status).toBe(
        "duplicate",
      );
      expect(
        (await attachmentsOf(record.id)).map(({ ordinal }) => ordinal),
      ).toEqual([0, 1]);
    });

    test.each(["written", "missing", "reordered", "removed"] as const)(
      "refuses a %s attachment payload change under the same asserted message ID",
      async (change) => {
        const originalFiles = FIXTURE_MESSAGE.files;
        let changedFiles: typeof originalFiles;
        if (change === "reordered") {
          changedFiles = originalFiles.toReversed();
        } else if (change === "removed") {
          changedFiles = originalFiles.slice(0, 1);
        } else {
          const changedOrdinal = change === "written" ? 0 : 1;
          changedFiles = originalFiles.map((file, ordinal) =>
            ordinal === changedOrdinal
              ? {
                  ...file,
                  content: new TextEncoder().encode("Different payload"),
                }
              : file,
          );
        }
        const firstExport = await zfoFile();
        const conflictingExport = await zfoFile({ files: changedFiles });
        expect(sha256Hex(firstExport)).not.toBe(sha256Hex(conflictingExport));
        const first = await storeZfoFile({ createdBy: uploaderId });
        const copy = await storeZfoFile({ createdBy: outsiderId });
        await db.insert(workspaceMembers).values({
          id: createSafeId<"workspaceMember">(),
          workspaceId,
          userId: outsiderId,
        });
        const failed = await processUpload({
          entityId: first,
          bytes: firstExport,
          writes: { failAfter: 1, written: 0 },
        });
        expect(failed.isErr()).toBe(true);
        const [record] = await records();
        if (record === undefined) {
          throw new Error("Expected the partially filed record");
        }
        const originalAttachments = await attachmentsOf(record.id);
        expect(originalAttachments.map(({ ordinal }) => ordinal)).toEqual([0]);
        const originalRecords = await records();
        const originalSources = await fixtureScoped()(
          async (tx) =>
            await tx
              .select()
              .from(correspondenceSources)
              .where(eq(correspondenceSources.correspondenceId, record.id))
              .orderBy(asc(correspondenceSources.entityId)),
        );
        const originalFilers = await fixtureScoped()(
          async (tx) =>
            await tx
              .select()
              .from(correspondenceFilers)
              .where(eq(correspondenceFilers.correspondenceId, record.id))
              .orderBy(asc(correspondenceFilers.id)),
        );
        expect(originalSources.map(({ entityId }) => entityId)).toEqual([
          first,
        ]);
        expect(
          originalFilers.map(({ filedByUserId }) => filedByUserId),
        ).toEqual([uploaderId]);
        const writes = { failAfter: null, written: 0 };
        const refused = await processUpload({
          entityId: copy,
          bytes: conflictingExport,
          writes,
        });
        expect(refused.isOk() && refused.value).toEqual({
          status: "skipped",
          reason: "invalid_content",
        });
        expect(writes.written).toBe(0);
        expect(await records()).toEqual(originalRecords);
        expect(
          await fixtureScoped()(
            async (tx) =>
              await tx
                .select()
                .from(correspondenceSources)
                .where(eq(correspondenceSources.correspondenceId, record.id))
                .orderBy(asc(correspondenceSources.entityId)),
          ),
        ).toEqual(originalSources);
        expect(
          await fixtureScoped()(
            async (tx) =>
              await tx
                .select()
                .from(correspondenceFilers)
                .where(eq(correspondenceFilers.correspondenceId, record.id))
                .orderBy(asc(correspondenceFilers.id)),
          ),
        ).toEqual(originalFilers);
        expect(await attachmentsOf(record.id)).toEqual(originalAttachments);
        const resumed = await processUpload({
          entityId: first,
          bytes: firstExport,
        });
        expect(resumed.isOk() && resumed.value.status).toBe("duplicate");
        expect(
          (await attachmentsOf(record.id)).map(({ ordinal }) => ordinal),
        ).toEqual([0, 1]);

        await db.delete(entities).where(eq(entities.id, first));
        expect(await records()).toEqual([]);
        expect(
          await fixtureScoped()(
            async (tx) =>
              await tx
                .select()
                .from(correspondenceSources)
                .where(eq(correspondenceSources.correspondenceId, record.id)),
          ),
        ).toEqual([]);
        expect(
          await fixtureScoped()(
            async (tx) =>
              await tx
                .select()
                .from(correspondenceFilers)
                .where(eq(correspondenceFilers.correspondenceId, record.id)),
          ),
        ).toEqual([]);
        expect(await attachmentsOf(record.id)).toEqual([]);
        expect(
          await db
            .select({ id: entities.id })
            .from(entities)
            .where(eq(entities.id, copy)),
        ).toEqual([{ id: copy }]);
      },
    );

    test("a copy resumes missing attachments after the initial source is deleted", async () => {
      const bytes = await zfoFile();
      const first = await storeZfoFile({ createdBy: uploaderId });
      const copy = await storeZfoFile({ createdBy: uploaderId });
      const writes = { failAfter: 1, written: 0 };
      const failed = await processUpload({ entityId: first, bytes, writes });
      expect(failed.isErr()).toBe(true);
      const copyPending = await processUpload({
        entityId: copy,
        bytes,
        writes: { failAfter: 0, written: 0 },
      });
      expect(copyPending.isErr()).toBe(true);
      await db.delete(entities).where(eq(entities.id, first));
      const resumed = await processUpload({ entityId: copy, bytes });
      expect(resumed.isOk() && resumed.value.status).toBe("duplicate");
      const [record] = await records();
      expect(record?.sourceEntityId).toBe(copy);
      if (record === undefined) {
        throw new TypeError("Expected surviving data-box correspondence");
      }
      expect(await attachmentsOf(record.id)).toHaveLength(
        FIXTURE_MESSAGE.files.length,
      );
    });

    test("the record and each newly linked file reach the open views once", async () => {
      const entityId = await storeZfoFile({ createdBy: uploaderId });
      const bytes = await zfoFile();
      const linked = FIXTURE_MESSAGE.files.map(() => workspaceId);
      expect((await processUpload({ entityId, bytes })).isOk()).toBe(true);
      expect(await announcements.take()).toEqual([workspaceId, ...linked]);

      // Every file is linked already, so only the record is announced.
      expect((await processUpload({ entityId, bytes })).isOk()).toBe(true);
      expect(await announcements.take()).toEqual([workspaceId]);
    });

    test("a file linked by an overlapping attempt is not announced again", async () => {
      const entityId = await storeZfoFile({ createdBy: uploaderId });
      const bytes = await zfoFile();
      const overlapped = await processUpload({
        entityId,
        bytes,
        writes: {
          failAfter: null,
          written: 0,
          beforeFirst: async () => {
            const winner = await processUpload({ entityId, bytes });
            expect(winner.isOk()).toBe(true);
            expect(await announcements.take()).toEqual([
              workspaceId,
              workspaceId,
              ...FIXTURE_MESSAGE.files.map(() => workspaceId),
            ]);
          },
        },
      });
      expect(overlapped.isOk()).toBe(true);
      expect(await announcements.take()).toEqual([]);
    });

    test("a link that rolls back is not announced", async () => {
      const entityId = await storeZfoFile({ createdBy: uploaderId });
      const failed = await processUpload({
        entityId,
        bytes: await zfoFile(),
        writes: { failAfter: null, written: 0, failLinked: true },
      });
      expect(failed.isErr()).toBe(true);
      const [record] = await records();
      expect(record).toBeDefined();
      expect(await announcements.take()).toEqual([workspaceId]);
    });

    test("an unreadable or rejected message files nothing", async () => {
      const unreadable = await storeZfoFile({ createdBy: uploaderId });
      const unreadableOutcome = await processUpload({
        entityId: unreadable,
        bytes: new TextEncoder().encode("<not a sealed message/>"),
      });
      expect(unreadableOutcome.isOk() && unreadableOutcome.value).toEqual({
        status: "skipped",
        reason: "data_box_not_signed_data",
      });

      const rejected = await storeZfoFile({ createdBy: uploaderId });
      const rejectedOutcome = await processUpload({
        entityId: rejected,
        bytes: await zfoFile(),
        scan: rejectingScan,
      });
      expect(rejectedOutcome.isOk() && rejectedOutcome.value).toEqual({
        status: "skipped",
        reason: "attachment_rejected",
      });
      expect(await records()).toEqual([]);
      expect(await announcements.take()).toEqual([]);
    });

    test("an uploader without matter access files nothing", async () => {
      const entityId = await storeZfoFile({ createdBy: outsiderId });
      const outcome = await processUpload({
        entityId,
        bytes: await zfoFile(),
      });
      expect(outcome.isOk() && outcome.value).toEqual({
        status: "skipped",
        reason: "no_matter_access",
      });
      expect(await records()).toEqual([]);
      expect(await announcements.take()).toEqual([]);
    });
  });
}
