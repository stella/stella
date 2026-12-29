import { S3Client } from "@aws-sdk/client-s3";
import { panic, Result } from "better-result";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import { eq, inArray } from "drizzle-orm";

import {
  API_FILE_SECURITY_REJECTED_ERROR_CODE,
  RESOURCE_TYPE,
} from "@stll/api-contract";
import { CORRESPONDENCE_DROP_REASONS } from "@stll/api-contract/correspondence";
import {
  NOTIFICATION_ENTITY_TYPE,
  NOTIFICATION_KIND,
} from "@stll/api-contract/notifications";
import { compareCodeUnit } from "@stll/collation";
import { createTestClock } from "@stll/test-kit";

import { member, organization, user } from "@/api/db/auth-schema";
import {
  correspondence,
  correspondenceAllowedSenders,
  correspondenceDropLogs,
  matterInboundAddresses,
  notifications,
  workspaceMembers,
  workspaces,
} from "@/api/db/schema";
import { createScopedDb, markRlsDatabase } from "@/api/db/scoped";
import { createSafeId } from "@/api/lib/branded-types";
import { generateInboundAddressToken } from "@/api/lib/email/inbound/address";
import { createInboundMailPersistence } from "@/api/lib/email/inbound/persistence";
import {
  createSesS3ObjectDeleter,
  createSesS3ObjectReader,
  receiveAndDeleteSesInboundMail,
  SesInboundError,
} from "@/api/lib/email/inbound/ses";
import {
  drainInboundMailQueue,
  INBOUND_MAIL_RECEIVES,
} from "@/api/lib/email/inbound/sqs";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import {
  FileScanFailedError,
  FileScanRejectedError,
  scanUpload,
} from "@/api/lib/file-scan/scan-upload";
import { logger } from "@/api/lib/observability/logger";
import { recordNewOrganizationAccessState } from "@/api/lib/usage/organization-access-state";
import {
  type GatedTestDb,
  openGatedTestDatabase,
} from "@/api/tests/gated-test-database";
import {
  mintAuthProviderId,
  mintAuthProviderIdValue,
} from "@/api/tests/helpers/auth-provider-id";
import { type FakeS3, startFakeS3 } from "@/api/tests/helpers/fake-s3";
import { createFakeSqsQueue } from "@/api/tests/helpers/fake-sqs";
import { recordMatterAnnouncements } from "@/api/tests/helpers/matter-announcements";
import { deleteOrganizationsForTest } from "@/api/tests/helpers/organization-deletion";

const databaseUrl = process.env["DATABASE_URL"];
const runPostgresTests = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";

const topicArn = "arn:aws:sns:eu-west-1:123456789012:inbound-mail";
const queueUrl = "https://sqs.eu-west-1.amazonaws.com/123456789012/inbound";
const bucket = "inbound-bucket";
const keyPrefix = "mail/";
const inboundDomain = "inbound.example.test";
const organizationId = mintAuthProviderId<"organization">();
const memberId = mintAuthProviderId<"user">();
/** In the organization; a test gives them the matter. */
const colleagueId = mintAuthProviderId<"user">();
const workspaceId = createSafeId<"workspace">();
const clock = createTestClock();
const token = generateInboundAddressToken({ userId: null });

const message = (from: string, messageId: string) =>
  new TextEncoder().encode(
    `From: ${from}\r\nTo: Counsel <counsel@outside.test>\r\nSubject: Status update\r\nDate: Sat, 26 Sep 2026 12:00:00 +0000\r\nMessage-ID: <${messageId}@example.test>\r\nContent-Type: text/plain; charset=UTF-8\r\n\r\nThe signed document is ready.\r\n`,
  );

const messageWithAttachment = (from: string, messageId: string, name: string) =>
  new TextEncoder().encode(
    [
      `From: ${from}`,
      "To: Counsel <counsel@outside.test>",
      "Subject: Status update",
      "Date: Sat, 26 Sep 2026 12:00:00 +0000",
      `Message-ID: <${messageId}@example.test>`,
      "MIME-Version: 1.0",
      "Content-Type: multipart/mixed; boundary=parts",
      "",
      "--parts",
      "Content-Type: text/plain; charset=UTF-8",
      "",
      "The document is attached.",
      "--parts",
      `Content-Type: text/plain; name=${name}`,
      `Content-Disposition: attachment; filename="${name}"`,
      "",
      "One",
      "--parts--",
      "",
    ].join("\r\n"),
  );

/** `original`, forwarded by `from` as an attachment. */
const forwarded = (from: string, messageId: string, original: Uint8Array) =>
  new TextEncoder().encode(
    [
      `From: ${from}`,
      "To: Matter <matter@example.test>",
      "Subject: Fwd: Status update",
      "Date: Sat, 26 Sep 2026 12:00:00 +0000",
      `Message-ID: <${messageId}@example.test>`,
      "MIME-Version: 1.0",
      "Content-Type: multipart/mixed; boundary=outer",
      "",
      "--outer",
      "Content-Type: message/rfc822",
      'Content-Disposition: attachment; filename="original.eml"',
      "Content-Transfer-Encoding: base64",
      "",
      original.toBase64(),
      "--outer--",
      "",
    ].join("\r\n"),
  );

type SesStatus = "PASS" | "FAIL" | "GRAY" | "PROCESSING_FAILED";
type NotificationOptions = {
  deliveryId: string;
  from?: string;
  authentication?: SesStatus;
  scan?: SesStatus;
};

const notification = ({
  deliveryId,
  from = "member@example.test",
  authentication = "PASS",
  scan = "PASS",
}: NotificationOptions) =>
  JSON.stringify({
    Type: "Notification",
    MessageId: `sns-${deliveryId}`,
    TopicArn: topicArn,
    Message: JSON.stringify({
      notificationType: "Received",
      mail: {
        messageId: deliveryId,
        source: from,
        timestamp: "2026-09-26T12:00:00.000Z",
        commonHeaders: { from: [`Sender <${from}>`] },
      },
      receipt: {
        recipients: [`${token}@${inboundDomain}`],
        action: {
          type: "S3",
          bucketName: bucket,
          objectKey: `${keyPrefix}${deliveryId}`,
        },
        spfVerdict: { status: authentication },
        dkimVerdict: { status: authentication },
        dmarcVerdict: { status: authentication },
        virusVerdict: { status: scan },
      },
    }),
  });

let db: GatedTestDb;
const fixtureScoped = () =>
  createScopedDb(markRlsDatabase(db), [workspaceId], organizationId, memberId);
let s3: FakeS3;

const records = async () =>
  await fixtureScoped()(
    async (tx) =>
      await tx
        .select()
        .from(correspondence)
        .where(eq(correspondence.organizationId, organizationId)),
  );
const drops = async () =>
  await fixtureScoped()(
    async (tx) =>
      await tx
        .select()
        .from(correspondenceDropLogs)
        .where(eq(correspondenceDropLogs.organizationId, organizationId)),
  );

const notices = async () =>
  await db
    .select()
    .from(notifications)
    .where(eq(notifications.organizationId, organizationId));

let announcements: ReturnType<typeof recordMatterAnnouncements>;

type DrainHarnessOptions = {
  beforeDelete?: () => Promise<void>;
  abortCommit?: () => boolean;
} & Pick<
  Parameters<typeof createInboundMailPersistence>[0],
  "createDocument" | "scanAttachment"
>;

const drainHarness = ({
  beforeDelete,
  abortCommit,
  ...attachmentPorts
}: DrainHarnessOptions = {}) => {
  const queue = createFakeSqsQueue();
  const objectClient = new S3Client({
    region: "eu-west-1",
    endpoint: s3.endpoint,
    forcePathStyle: true,
    credentials: { accessKeyId: "AKIDFAKES3", secretAccessKey: "fake-s3" },
    maxAttempts: 1,
  });
  const objects = createSesS3ObjectReader({ client: objectClient, bucket });
  const deleteObject = createSesS3ObjectDeleter({
    client: objectClient,
    bucket,
  });
  const persist = createInboundMailPersistence({
    database: {
      transaction: async (work) =>
        await db.transaction(async (tx) => {
          const outcome = await work(tx);
          if (abortCommit?.()) {
            return tx.rollback();
          }
          return outcome;
        }),
    },
    scopedDbForMatter: (scope) =>
      createScopedDb(
        markRlsDatabase(db),
        [scope.workspaceId],
        scope.organizationId,
        scope.userId,
      ),
    ...attachmentPorts,
  });
  const drain = async () =>
    await drainInboundMailQueue({
      client: queue.client,
      queueUrl,
      topicArn,
      signal: new AbortController().signal,
      logger,
      receive: async (event, attempt) =>
        await receiveAndDeleteSesInboundMail({
          attempt,
          event,
          bucket,
          keyPrefix,
          inboundDomain,
          // The bounded reader's size cut-off is covered in ses.test.ts; a
          // 25 MiB object is not worth streaming through the fake store here.
          readObject: async (options) =>
            options.key.endsWith("oversized")
              ? Result.err(
                  new SesInboundError({
                    message: "Inbound message exceeds size limit",
                    reason: "message-too-large",
                  }),
                )
              : await objects(options),
          persist,
          deleteObject: async (options) => {
            await beforeDelete?.();
            await deleteObject(options);
          },
        }),
    });
  return { queue, drain };
};

if (!databaseUrl || !runPostgresTests) {
  describe.skip("inbound mail queue drain against the database", () => {
    test("requires STELLA_RUN_POSTGRES_TESTS=true and DATABASE_URL", () => {
      expect(runPostgresTests && Boolean(databaseUrl)).toBe(false);
    });
  });
} else {
  describe("inbound mail queue drain against the database", () => {
    const gated = openGatedTestDatabase(databaseUrl);
    db = gated.db;
    gated.cleanUp(async () => {
      await deleteOrganizationsForTest(db, [organizationId]);
      await db.delete(user).where(inArray(user.id, [memberId, colleagueId]));
    });

    beforeAll(async () => {
      s3 = startFakeS3();
      announcements = recordMatterAnnouncements(RESOURCE_TYPE.CORRESPONDENCE);
      await db.insert(user).values([
        {
          id: memberId,
          name: "Member",
          email: "member@example.test",
          emailVerified: true,
        },
        {
          id: colleagueId,
          name: "Colleague",
          email: "colleague@example.test",
          emailVerified: true,
        },
      ]);
      await db.insert(organization).values({
        id: organizationId,
        name: "Inbound queue",
        slug: `inbound-queue-${organizationId}`,
        createdAt: new Date(clock.now()),
      });
      await recordNewOrganizationAccessState(db, {
        organizationId,
        now: new Date(clock.now()),
      });
      await db.insert(member).values(
        [memberId, colleagueId].map((userId) => ({
          id: mintAuthProviderIdValue(),
          organizationId,
          userId,
          role: "member",
          createdAt: new Date(clock.now()),
        })),
      );
      await db.insert(workspaces).values({
        id: workspaceId,
        organizationId,
        name: "Matter",
        reference: "QUEUE-1",
      });
      await db.insert(workspaceMembers).values({
        id: createSafeId<"workspaceMember">(),
        workspaceId,
        userId: memberId,
      });
      await fixtureScoped()(
        async (tx) =>
          await tx.insert(matterInboundAddresses).values({
            id: createSafeId<"matterInboundAddress">(),
            organizationId,
            workspaceId,
            token,
          }),
      );
    }, 60_000);

    afterAll(() => {
      announcements.stop();
      s3.stop();
    });

    beforeEach(async () => {
      await announcements.take();
      await db
        .delete(notifications)
        .where(eq(notifications.organizationId, organizationId));
      await fixtureScoped()(
        async (tx) =>
          await tx
            .delete(correspondenceDropLogs)
            .where(eq(correspondenceDropLogs.organizationId, organizationId)),
      );
      await fixtureScoped()(
        async (tx) =>
          await tx
            .delete(correspondence)
            .where(eq(correspondence.organizationId, organizationId)),
      );
      await fixtureScoped()(
        async (tx) =>
          await tx
            .delete(correspondenceAllowedSenders)
            .where(
              eq(correspondenceAllowedSenders.organizationId, organizationId),
            ),
      );
    });

    test("filed, duplicate and dropped deliveries are acknowledged once durable", async () => {
      const { queue, drain } = drainHarness();
      s3.put(
        bucket,
        `${keyPrefix}filed`,
        message("Member <member@example.test>", "filed"),
      );
      s3.put(
        bucket,
        `${keyPrefix}outsider`,
        message("Outsider <outsider@outside.test>", "outsider"),
      );
      // SNS delivers at least once: the same notification can arrive twice.
      queue.enqueue(notification({ deliveryId: "filed" }));
      queue.enqueue(notification({ deliveryId: "filed" }));
      queue.enqueue(
        notification({ deliveryId: "outsider", from: "outsider@outside.test" }),
      );
      queue.enqueue(notification({ deliveryId: "oversized" }));

      const drained = await drain();
      expect(drained.isOk() && drained.value).toMatchObject({
        filed: 1,
        alreadyCompleted: 1,
        dropped: 2,
        retry: 0,
        poison: 0,
        stoppedBecause: "drained",
      });
      expect(queue.remaining()).toEqual([]);
      expect(s3.objects.has(`${bucket}/${keyPrefix}filed`)).toBe(false);
      expect(s3.objects.has(`${bucket}/${keyPrefix}outsider`)).toBe(false);
      expect(await records()).toMatchObject([
        { workspaceId, authenticatedSenderAddress: "member@example.test" },
      ]);
      expect((await drops()).map(({ reason }) => reason).toSorted()).toEqual(
        CORRESPONDENCE_DROP_REASONS.filter(
          (reason) =>
            reason === "message_too_large" || reason === "unauthorized_sender",
        ).toSorted(),
      );
    });

    test("a filed, repeated or refused delivery reaches the open views of its matter", async () => {
      const { queue, drain } = drainHarness();
      for (const [deliveryId, from] of [
        ["announced", "member@example.test"],
        ["announced-again", "member@example.test"],
        ["refused", "outsider@outside.test"],
      ] as const) {
        s3.put(bucket, `${keyPrefix}${deliveryId}`, message(from, "announced"));
        queue.enqueue(notification({ deliveryId, from }));
        // db-await-in-loop: each delivery is settled before the next arrives
        expect((await drain()).unwrap()).toMatchObject({ retry: 0 });
        // db-await-in-loop: the announcements of this delivery alone
        expect(await announcements.take()).toEqual([workspaceId]);
      }
      expect(await records()).toHaveLength(1);
      expect(await drops()).toHaveLength(1);
    });

    test.each([
      ["PASS", "filed"],
      ["FAIL", "dropped"],
      ["GRAY", "dropped"],
      ["PROCESSING_FAILED", "retry"],
    ] as const)("virus verdict %s settles as %s", async (scan, outcome) => {
      const deliveryId = `scan-${scan}`;
      let deleted = false;
      const { queue, drain } = drainHarness({
        beforeDelete: async () => {
          // A separate transaction must see the committed tenant record while
          // the raw object and unacknowledged queue delivery still exist.
          expect(queue.remaining()).toHaveLength(1);
          expect(s3.objects.has(`${bucket}/${keyPrefix}${deliveryId}`)).toBe(
            true,
          );
          if (outcome === "dropped") {
            expect(await drops()).toMatchObject([
              {
                workspaceId,
                organizationId,
                reason: "attachment_rejected",
                senderAddress: "member@example.test",
              },
            ]);
          } else {
            expect(await records()).toHaveLength(1);
          }
          deleted = true;
        },
      });
      s3.put(
        bucket,
        `${keyPrefix}${deliveryId}`,
        message("member@example.test", deliveryId),
      );
      queue.enqueue(notification({ deliveryId, scan }));
      const result = (await drain()).unwrap();
      expect(result).toMatchObject({
        filed: outcome === "filed" ? 1 : 0,
        dropped: outcome === "dropped" ? 1 : 0,
        retry: outcome === "retry" ? 1 : 0,
      });
      expect(deleted).toBe(outcome !== "retry");
      expect(queue.remaining()).toHaveLength(outcome === "retry" ? 1 : 0);
      expect(s3.objects.has(`${bucket}/${keyPrefix}${deliveryId}`)).toBe(
        outcome === "retry",
      );
      expect(await records()).toHaveLength(outcome === "filed" ? 1 : 0);
      expect(await drops()).toHaveLength(outcome === "dropped" ? 1 : 0);
    });

    test("a member is told once an hour that their emails were refused, an outsider never", async () => {
      const { queue, drain } = drainHarness();
      for (const [deliveryId, from] of [
        ["blocked", "member@example.test"],
        ["blocked-again", "member@example.test"],
        ["blocked-outsider", "outsider@outside.test"],
      ] as const) {
        s3.put(
          bucket,
          `${keyPrefix}${deliveryId}`,
          messageWithAttachment(from, deliveryId, "setup.exe"),
        );
        // SNS delivers at least once: the same notification can arrive twice.
        queue.enqueue(notification({ deliveryId, from }));
        queue.enqueue(notification({ deliveryId, from }));
      }
      expect((await drain()).unwrap()).toMatchObject({ dropped: 3, retry: 0 });
      const listed = await drops();
      expect(
        listed
          .map(({ senderAddress, reason, attachmentName }) => [
            senderAddress,
            reason,
            attachmentName,
          ])
          .toSorted((left, right) =>
            compareCodeUnit(left.join(" "), right.join(" ")),
          ),
      ).toEqual([
        ["member@example.test", "attachment_rejected", "setup.exe"],
        ["member@example.test", "attachment_rejected", "setup.exe"],
        ["outsider@outside.test", "unauthorized_sender", null],
      ]);
      const told = await notices();
      expect(told).toMatchObject([
        {
          userId: memberId,
          kind: NOTIFICATION_KIND.INBOUND_EMAIL_REFUSED,
          metadata: { actorName: "Member" },
          workspaceId,
          entityType: NOTIFICATION_ENTITY_TYPE.CORRESPONDENCE_DROP,
        },
      ]);
      expect(
        listed.find(({ id }) => id === told.at(0)?.entityId)?.senderAddress,
      ).toBe("member@example.test");
    });

    type ScannerState = "down" | "rejecting" | "up";

    /** Attachment ports whose state a test sets, and the documents stored. */
    const attachmentPorts = (initial: {
      scanner: ScannerState;
      storage: "down" | "up";
    }) => {
      const state = { ...initial };
      const stored: string[] = [];
      const ports = {
        scanAttachment: async (file) => {
          switch (state.scanner) {
            case "down":
              return Result.err(
                new FileScanFailedError({ message: "Scanner unavailable" }),
              );
            case "rejecting":
              return Result.err(
                new FileScanRejectedError({
                  message: "File rejected",
                  rejection: {
                    code: API_FILE_SECURITY_REJECTED_ERROR_CODE,
                    message: "File rejected",
                    hint: "Send another file",
                    issues: [],
                  },
                  inspectionFailures: [],
                }),
              );
            case "up":
              return await scanUpload(file);
            default:
              state.scanner satisfies never;
              return panic("Unhandled scanner state");
          }
        },
        createDocument: async ({ fileName }) => {
          if (state.storage === "down") {
            return await Promise.reject(
              new HandlerError({ status: 500, message: "Storage unavailable" }),
            );
          }
          stored.push(fileName);
          return await Promise.resolve(
            Result.ok({
              entityId: createSafeId<"entity">(),
              entityVersionId: createSafeId<"entityVersion">(),
              fieldId: createSafeId<"field">(),
              fileName,
              renamed: false,
            }),
          );
        },
      } satisfies DrainHarnessOptions;
      return { state, stored, ports };
    };

    const putMail = (deliveryId: string, from = "member@example.test") =>
      s3.put(
        bucket,
        `${keyPrefix}${deliveryId}`,
        messageWithAttachment(from, deliveryId, `${deliveryId}.txt`),
      );
    const isRawKept = (deliveryId: string) =>
      s3.objects.has(`${bucket}/${keyPrefix}${deliveryId}`);

    /**
     * Offers each message until its last receive, after which the redrive
     * moves it to the holding queue: a new harness and its fresh queue stand
     * for sending it back from there.
     */
    const exhaust = async ({
      deliveryIds,
      ports,
    }: {
      deliveryIds: readonly string[];
      ports: DrainHarnessOptions;
    }) => {
      const { queue, drain } = drainHarness(ports);
      for (const deliveryId of deliveryIds) {
        putMail(deliveryId);
        queue.enqueue(notification({ deliveryId }));
      }
      for (let receive = 1; receive < INBOUND_MAIL_RECEIVES; receive += 1) {
        // db-await-in-loop: each redelivery follows the one before
        expect((await drain()).unwrap()).toMatchObject({
          retry: deliveryIds.length,
        });
        // db-await-in-loop: nothing may be listed between two deliveries
        expect([await drops(), await notices()]).toEqual([[], []]);
        queue.expireLeases();
      }
      expect((await drain()).unwrap()).toMatchObject({
        kept: deliveryIds.length,
        retry: 0,
        dropped: 0,
      });
      expect(queue.remaining()).toHaveLength(deliveryIds.length);
      expect(deliveryIds.every(isRawKept)).toBe(true);
    };
    const repair = async (deliveryId: string, ports: DrainHarnessOptions) => {
      const { queue, drain } = drainHarness(ports);
      queue.enqueue(notification({ deliveryId }));
      const drained = (await drain()).unwrap();
      return { drained, isAcknowledged: queue.remaining().length === 0 };
    };

    test("an email nobody could check is kept and listed, and its repair files it and takes the notice back", async () => {
      const { state, stored, ports } = attachmentPorts({
        scanner: "down",
        storage: "up",
      });
      await exhaust({ deliveryIds: ["unscanned"], ports });
      expect(await records()).toEqual([]);
      expect(await drops()).toMatchObject([
        {
          senderAddress: "member@example.test",
          reason: "check_unavailable",
          attachmentName: "unscanned.txt",
        },
      ]);
      expect(await notices()).toMatchObject([{ userId: memberId }]);

      state.scanner = "up";
      expect(await repair("unscanned", ports)).toMatchObject({
        drained: { filed: 1, kept: 0 },
        isAcknowledged: true,
      });
      expect(await records()).toHaveLength(1);
      expect(stored).toEqual(["unscanned.txt"]);
      expect([await drops(), await notices()]).toEqual([[], []]);
      expect(isRawKept("unscanned")).toBe(false);
    });

    test("a repair that finds the email itself refused settles its entry without telling again", async () => {
      const { state, ports } = attachmentPorts({
        scanner: "down",
        storage: "up",
      });
      await exhaust({ deliveryIds: ["infected"], ports });
      const told = await notices();
      expect(told).toHaveLength(1);
      state.scanner = "rejecting";
      expect(await repair("infected", ports)).toMatchObject({
        drained: { dropped: 1, kept: 0 },
        isAcknowledged: true,
      });
      expect(await records()).toEqual([]);
      expect(await drops()).toMatchObject([{ reason: "attachment_rejected" }]);
      expect(await notices()).toEqual(told);
      expect(isRawKept("infected")).toBe(false);
    });

    test("a notice outlives the first of two repaired emails and goes with the last", async () => {
      const { state, ports } = attachmentPorts({
        scanner: "down",
        storage: "up",
      });
      await exhaust({ deliveryIds: ["first", "second"], ports });
      state.scanner = "up";
      for (const [deliveryId, left] of [
        ["first", ["second.txt"]],
        ["second", []],
      ] as const) {
        // db-await-in-loop: the two repairs follow each other
        await repair(deliveryId, ports);
        // db-await-in-loop: read after each repair
        const listed = await drops();
        expect(listed.map(({ attachmentName }) => attachmentName)).toEqual([
          ...left,
        ]);
        // db-await-in-loop: read after each repair
        expect((await notices()).map(({ entityId }) => entityId)).toEqual(
          listed.map(({ id }) => id),
        );
      }
      expect(await records()).toHaveLength(2);
    });

    test.each(["down", "rejecting"] as const)(
      "a filed email that waits for its attachments is never listed as refused (scanner %s)",
      async (scanner) => {
        const { state, stored, ports } = attachmentPorts({
          scanner: "up",
          storage: "down",
        });
        const { queue, drain } = drainHarness(ports);
        putMail("incomplete");
        queue.enqueue(notification({ deliveryId: "incomplete" }));
        expect((await drain()).unwrap()).toMatchObject({ retry: 1 });
        expect(await records()).toHaveLength(1);
        state.scanner = scanner;
        for (let receive = 2; receive < INBOUND_MAIL_RECEIVES; receive += 1) {
          queue.expireLeases();
          // db-await-in-loop: each redelivery follows the one before
          expect((await drain()).unwrap()).toMatchObject({ dropped: 0 });
        }
        queue.expireLeases();
        expect((await drain()).unwrap()).toMatchObject({ dropped: 0, kept: 1 });
        expect(queue.remaining()).toHaveLength(1);
        expect(isRawKept("incomplete")).toBe(true);
        expect([await drops(), await notices()]).toEqual([[], []]);

        state.scanner = "up";
        state.storage = "up";
        expect(await repair("incomplete", ports)).toMatchObject({
          drained: { duplicate: 1, kept: 0 },
          isAcknowledged: true,
        });
        expect(await records()).toHaveLength(1);
        expect(stored).toEqual(["incomplete.txt"]);
        expect(isRawKept("incomplete")).toBe(false);
      },
    );

    /** Files `original` as `from` forwards it, and leaves it incomplete. */
    const fileIncomplete = async () => {
      const { state, stored, ports } = attachmentPorts({
        scanner: "up",
        storage: "down",
      });
      const original = messageWithAttachment(
        "client@outside.test",
        "original",
        "contract.txt",
      );
      const harness = drainHarness(ports);
      const forward = (deliveryId: string, from: string) => {
        s3.put(
          bucket,
          `${keyPrefix}${deliveryId}`,
          forwarded(from, deliveryId, original),
        );
        harness.queue.enqueue(notification({ deliveryId, from }));
      };
      forward("incomplete", "member@example.test");
      expect((await harness.drain()).unwrap()).toMatchObject({ retry: 1 });
      expect(await records()).toHaveLength(1);
      return { state, stored, ports, forward, ...harness };
    };

    /** Takes the member's access to the matter; the result gives it back. */
    const leaveMatter = async () => {
      await db
        .delete(workspaceMembers)
        .where(eq(workspaceMembers.workspaceId, workspaceId));
      return async () => {
        await db.insert(workspaceMembers).values({
          id: createSafeId<"workspaceMember">(),
          workspaceId,
          userId: memberId,
        });
      };
    };

    test.each([
      ["its sender leaves the matter", leaveMatter],
      [
        "its address is revoked",
        async () => {
          const setRevokedAt = async (revokedAt: Date | null) => {
            await fixtureScoped()(
              async (tx) =>
                await tx
                  .update(matterInboundAddresses)
                  .set({ revokedAt })
                  .where(eq(matterInboundAddresses.token, token)),
            );
          };
          await setRevokedAt(new Date("2026-09-26T13:00:00.000Z"));
          return async () => await setRevokedAt(null);
        },
      ],
    ] as const)(
      "a filed email that waits for its attachments is kept when %s",
      async (_change, withdraw) => {
        const { state, stored, ports, queue, drain } = await fileIncomplete();
        const restore = await withdraw();
        try {
          state.storage = "up";
          queue.expireLeases();
          expect((await drain()).unwrap()).toMatchObject({
            kept: 1,
            dropped: 0,
          });
          expect(isRawKept("incomplete")).toBe(true);
          expect(stored).toEqual([]);
          expect([await drops(), await notices()]).toEqual([[], []]);
        } finally {
          await restore();
        }
        expect(await repair("incomplete", ports)).toMatchObject({
          drained: { duplicate: 1 },
          isAcknowledged: true,
        });
        expect(stored).toEqual(["contract.txt"]);
        expect(await records()).toHaveLength(1);
      },
    );

    test.each([
      ["a colleague", "colleague@example.test"],
      ["a colleague's alias", "colleague-alias@example.test"],
      ["a shared mailbox", "office@example.test"],
    ])(
      "an email filed again by %s is kept when they lose the right to file",
      async (_sender, from) => {
        const { forward, queue, drain } = await fileIncomplete();
        const colleagueMembershipId = createSafeId<"workspaceMember">();
        await db.insert(workspaceMembers).values({
          id: colleagueMembershipId,
          workspaceId,
          userId: colleagueId,
        });
        await fixtureScoped()(
          async (tx) =>
            await tx.insert(correspondenceAllowedSenders).values([
              {
                organizationId,
                address: "colleague-alias@example.test",
                kind: "verified_alias",
                scope: "organization",
                ownerUserId: colleagueId,
              },
              {
                organizationId,
                address: "office@example.test",
                kind: "shared_mailbox",
                scope: "organization",
                approvedBy: memberId,
                approvedByDisplay: {
                  status: "active",
                  name: "Member",
                  email: "member@example.test",
                },
              },
            ]),
        );
        forward("filed-again", from);
        expect((await drain()).unwrap()).toMatchObject({ retry: 1 });
        await db
          .delete(workspaceMembers)
          .where(eq(workspaceMembers.id, colleagueMembershipId));
        await fixtureScoped()(
          async (tx) =>
            await tx
              .update(correspondenceAllowedSenders)
              .set({ revokedAt: new Date("2026-09-26T13:00:00.000Z") })
              .where(
                eq(correspondenceAllowedSenders.organizationId, organizationId),
              ),
        );
        queue.expireLeases();
        expect((await drain()).unwrap()).toMatchObject({
          kept: 1,
          retry: 1,
          dropped: 0,
        });
        expect(isRawKept("filed-again")).toBe(true);
        expect(await records()).toHaveLength(1);
        expect(await drops()).toEqual([]);
      },
    );

    test("a stranger's copy of a filed email is refused, not kept", async () => {
      const { forward, queue, drain } = await fileIncomplete();
      // The filer's alias vouches for no other address.
      await fixtureScoped()(
        async (tx) =>
          await tx.insert(correspondenceAllowedSenders).values({
            organizationId,
            address: "member-alias@example.test",
            kind: "verified_alias",
            scope: "organization",
            ownerUserId: memberId,
          }),
      );
      forward("copy", "outsider@outside.test");
      expect((await drain()).unwrap()).toMatchObject({ dropped: 1, kept: 0 });
      expect(queue.remaining()).toHaveLength(1);
      expect(isRawKept("copy")).toBe(false);
      expect(await drops()).toMatchObject([
        {
          senderAddress: "outsider@outside.test",
          reason: "unauthorized_sender",
        },
      ]);
      expect(await notices()).toEqual([]);
    });

    test.each([
      ["may still file", async () => async () => {}],
      ["has left the matter", leaveMatter],
    ] as const)(
      "an unchecked email leaves the list once another copy of it is filed and its sender %s",
      async (_sender, change) => {
        const { state, ports } = attachmentPorts({
          scanner: "down",
          storage: "up",
        });
        const original = messageWithAttachment(
          "client@outside.test",
          "twice-forwarded",
          "contract.txt",
        );
        const forward = (deliveryId: string) =>
          s3.put(
            bucket,
            `${keyPrefix}${deliveryId}`,
            forwarded("member@example.test", deliveryId, original),
          );
        forward("first-copy");
        const { queue, drain } = drainHarness(ports);
        queue.enqueue(notification({ deliveryId: "first-copy" }));
        for (let receive = 1; receive <= INBOUND_MAIL_RECEIVES; receive += 1) {
          // db-await-in-loop: each redelivery follows the one before
          await drain();
          queue.expireLeases();
        }
        expect([await drops(), await notices()]).toMatchObject([
          [{ reason: "check_unavailable" }],
          [{ userId: memberId }],
        ]);

        state.scanner = "up";
        forward("second-copy");
        expect(await repair("second-copy", ports)).toMatchObject({
          drained: { filed: 1 },
        });
        state.scanner = "down";
        queue.expireLeases();
        const restore = await change();
        const drained = await drain();
        await restore();
        expect(drained.unwrap()).toMatchObject({ kept: 1, dropped: 0 });
        expect(await records()).toHaveLength(1);
        expect([await drops(), await notices()]).toEqual([[], []]);
      },
    );

    test("an email of a sender who may not file is never kept", async () => {
      const { state, stored, ports } = attachmentPorts({
        scanner: "up",
        storage: "up",
      });
      const { queue, drain } = drainHarness(ports);
      putMail("known");
      queue.enqueue(notification({ deliveryId: "known" }));
      expect((await drain()).unwrap()).toMatchObject({ filed: 1 });
      expect(stored).toHaveLength(1);

      state.scanner = "down";
      const from = "outsider@outside.test";
      putMail("stranger", from);
      queue.enqueue(notification({ deliveryId: "stranger", from }));
      for (let receive = 1; receive < INBOUND_MAIL_RECEIVES; receive += 1) {
        // db-await-in-loop: each redelivery follows the one before
        expect((await drain()).unwrap()).toMatchObject({ retry: 1 });
        queue.expireLeases();
      }
      expect((await drain()).unwrap()).toMatchObject({ dropped: 1, kept: 0 });
      expect(queue.remaining()).toEqual([]);
      expect(isRawKept("stranger")).toBe(false);
      expect(await drops()).toMatchObject([
        { reason: "unauthorized_sender", attachmentName: null },
      ]);
      expect(await notices()).toEqual([]);
    });

    test("a check that answers on a later delivery files the email and tells nobody", async () => {
      const { state, stored, ports } = attachmentPorts({
        scanner: "down",
        storage: "up",
      });
      const { queue, drain } = drainHarness(ports);
      putMail("scanned-late");
      queue.enqueue(notification({ deliveryId: "scanned-late" }));
      expect((await drain()).unwrap()).toMatchObject({ retry: 1, filed: 0 });
      state.scanner = "up";
      queue.expireLeases();
      // The answer to the delete is lost, so the filed email comes once more.
      queue.failDeletes(1);
      expect((await drain()).unwrap()).toMatchObject({ retry: 0, filed: 1 });
      queue.expireLeases();
      expect((await drain()).unwrap()).toMatchObject({ alreadyCompleted: 1 });
      expect(queue.remaining()).toEqual([]);
      expect(await records()).toHaveLength(1);
      expect(stored).toHaveLength(1);
      expect([await drops(), await notices()]).toEqual([[], []]);
    });

    test("an inconclusive scan retries until its drop transaction commits", async () => {
      let abortCommit = true;
      const { queue, drain } = drainHarness({ abortCommit: () => abortCommit });
      const deliveryId = "gray-commit-failed";
      s3.put(
        bucket,
        `${keyPrefix}${deliveryId}`,
        message("member@example.test", deliveryId),
      );
      queue.enqueue(notification({ deliveryId, scan: "GRAY" }));
      expect((await drain()).unwrap()).toMatchObject({ retry: 1, dropped: 0 });
      expect(await drops()).toHaveLength(0);
      expect(await records()).toHaveLength(0);
      expect(await announcements.take()).toEqual([]);
      expect(s3.objects.has(`${bucket}/${keyPrefix}${deliveryId}`)).toBe(true);
      expect(queue.remaining()).toHaveLength(1);
      abortCommit = false;
      queue.expireLeases();
      expect((await drain()).unwrap()).toMatchObject({ retry: 0, dropped: 1 });
      expect(await drops()).toHaveLength(1);
      expect(await records()).toHaveLength(0);
      expect(s3.objects.has(`${bucket}/${keyPrefix}${deliveryId}`)).toBe(false);
      expect(queue.remaining()).toEqual([]);
    });

    test("retryable failures stay on the queue without a record or drop", async () => {
      const { queue, drain } = drainHarness();
      s3.put(
        bucket,
        `${keyPrefix}dns-unavailable`,
        message("Member <member@example.test>", "dns-unavailable"),
      );
      s3.put(
        bucket,
        `${keyPrefix}temporarily-unreadable`,
        message("Member <member@example.test>", "temporarily-unreadable"),
      );
      s3.failNext({
        method: "GET",
        key: `${keyPrefix}temporarily-unreadable`,
        code: "AccessDenied",
        status: 403,
      });
      queue.enqueue(notification({ deliveryId: "temporarily-unreadable" }));
      queue.enqueue(
        notification({
          deliveryId: "dns-unavailable",
          authentication: "PROCESSING_FAILED",
        }),
      );

      const drained = await drain();
      expect(drained.isOk() && drained.value).toMatchObject({
        retry: 2,
        filed: 0,
        dropped: 0,
      });
      expect(queue.remaining()).toHaveLength(2);
      expect(s3.objects.has(`${bucket}/${keyPrefix}dns-unavailable`)).toBe(
        true,
      );
      expect(await records()).toHaveLength(0);
      expect(await drops()).toHaveLength(0);

      // Once object access recovers, the redelivered notification files normally.
      s3.put(
        bucket,
        `${keyPrefix}temporarily-unreadable`,
        message("Member <member@example.test>", "temporarily-unreadable"),
      );
      queue.expireLeases();
      const retried = await drain();
      expect(retried.isOk() && retried.value).toMatchObject({
        filed: 1,
        retry: 1,
      });
      expect(queue.remaining()).toEqual([
        expect.objectContaining({ receiveCount: 2 }),
      ]);
      expect(await records()).toHaveLength(1);
    });

    test("a failed raw deletion preserves the queue delivery and retries without refiling", async () => {
      const { queue, drain } = drainHarness();
      s3.put(
        bucket,
        `${keyPrefix}delete-failed`,
        message("Member <member@example.test>", "delete-failed"),
      );
      queue.enqueue(notification({ deliveryId: "delete-failed" }));
      s3.failNext({
        method: "DELETE",
        key: `${keyPrefix}delete-failed`,
        code: "AccessDenied",
        status: 403,
      });
      const first = await drain();
      expect(first.isOk() && first.value).toMatchObject({ retry: 1 });
      expect(queue.remaining()).toHaveLength(1);
      expect(s3.objects.has(`${bucket}/${keyPrefix}delete-failed`)).toBe(true);
      expect(await records()).toHaveLength(1);
      queue.expireLeases();
      const second = await drain();
      expect(second.isOk() && second.value).toMatchObject({ retry: 0 });
      expect(queue.remaining()).toEqual([]);
      expect(s3.objects.has(`${bucket}/${keyPrefix}delete-failed`)).toBe(false);
      expect(await records()).toHaveLength(1);
    });

    test("a lost acknowledgement converges to one record on redelivery", async () => {
      const { queue, drain } = drainHarness();
      s3.put(
        bucket,
        `${keyPrefix}unacknowledged`,
        message("Member <member@example.test>", "unacknowledged"),
      );
      queue.enqueue(notification({ deliveryId: "unacknowledged" }));
      queue.failDeletes(1);

      const first = await drain();
      expect(first.isOk() && first.value).toMatchObject({
        filed: 1,
        deleteFailed: 1,
      });
      expect(queue.remaining()).toHaveLength(1);
      expect(s3.objects.has(`${bucket}/${keyPrefix}unacknowledged`)).toBe(
        false,
      );
      queue.expireLeases();
      const second = await drain();
      expect(second.isOk() && second.value).toMatchObject({
        alreadyCompleted: 1,
        deleteFailed: 0,
      });
      expect(queue.remaining()).toEqual([]);
      expect(await records()).toHaveLength(1);
    });
  });
}
