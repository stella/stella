import { Result } from "better-result";
import { beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";

import { API_FILE_SECURITY_REJECTED_ERROR_CODE } from "@stll/api-contract";
import { compareCodeUnit } from "@stll/collation";

import { member, organization, user } from "@/api/db/auth-schema";
import {
  correspondence,
  correspondenceAllowedSenderMatters,
  correspondenceAllowedSenders,
  correspondenceAttachments,
  correspondenceCoverings,
  correspondenceDropLogs,
  correspondenceFilers,
  entities,
  matterInboundAddresses,
  workspaceMembers,
  workspaces,
} from "@/api/db/schema";
import { createScopedDb, markRlsDatabase } from "@/api/db/scoped";
import { reassignActiveTaskAssignmentsAndDropMemberships } from "@/api/lib/account-deletion-steps";
import { createSafeId } from "@/api/lib/branded-types";
import { generateInboundAddressToken } from "@/api/lib/email/inbound/address";
import type { MailVerifier } from "@/api/lib/email/inbound/authentication";
import {
  type InboundDeliveryStore,
  InboundPersistenceError,
  ingestInboundMail,
} from "@/api/lib/email/inbound/ingest";
import { INBOUND_MAIL_LIMITS } from "@/api/lib/email/inbound/limits";
import { parseInboundMessage } from "@/api/lib/email/inbound/message";
import { createInboundMailPersistence } from "@/api/lib/email/inbound/persistence";
import {
  receiveSesInboundMail,
  SesInboundError,
} from "@/api/lib/email/inbound/ses";
import { FileScanRejectedError } from "@/api/lib/file-scan/scan-upload";
import { recordNewOrganizationAccessState } from "@/api/lib/usage/organization-access-state";
import {
  type GatedTestDb,
  openGatedTestDatabase,
} from "@/api/tests/gated-test-database";
import {
  mintAuthProviderId,
  mintAuthProviderIdValue,
} from "@/api/tests/helpers/auth-provider-id";
import { deleteOrganizationsForTest } from "@/api/tests/helpers/organization-deletion";
import { testScannedFile } from "@/api/tests/helpers/scanned-file";

type InboundPersistenceOptions = Parameters<
  typeof createInboundMailPersistence
>[0];

const databaseUrl = process.env["DATABASE_URL"];
const runPostgresTests = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";

const organizationId = mintAuthProviderId<"organization">();
const memberId = mintAuthProviderId<"user">();
const colleagueId = mintAuthProviderId<"user">();
const adminId = mintAuthProviderId<"user">();
const snapshotUserId = mintAuthProviderId<"user">();
const workspaceId = createSafeId<"workspace">();
const otherWorkspaceId = createSafeId<"workspace">();
const mailboxId = createSafeId<"correspondenceAllowedSender">();
const token = generateInboundAddressToken({ userId: null });
const otherToken = generateInboundAddressToken({ userId: null });
const receivedAt = "2026-09-26T12:00:00.000Z";
let db: GatedTestDb;
const fixtureScoped = () =>
  createScopedDb(
    markRlsDatabase(db),
    [workspaceId, otherWorkspaceId],
    organizationId,
    adminId,
  );
const fixture = async (name: string) =>
  new Uint8Array(
    await Bun.file(new URL(`fixtures/${name}`, import.meta.url)).arrayBuffer(),
  );
const encode = (value: string) => new TextEncoder().encode(value);
const decode = (value: Uint8Array) => new TextDecoder().decode(value);
const verify: MailVerifier = async ({ fromAddress }) => {
  const domain = fromAddress.split("@").at(1) ?? "";
  return Result.ok({
    source: "provider",
    evidence: "identifiers",
    fromDomain: domain,
    spf: { result: "pass", domain, alignment: "strict" },
    dkim: [],
    dmarc: "pass",
  });
};
const scopedDbForMatter: InboundPersistenceOptions["scopedDbForMatter"] = (
  scope,
) =>
  createScopedDb(
    markRlsDatabase(db),
    [scope.workspaceId],
    scope.organizationId,
    scope.userId,
  );
/** Files attachments as real rows; `beforeWrite` may fail one of them. */
const persistWithDocuments = (beforeWrite: () => void) =>
  createInboundMailPersistence({
    database: db,
    scopedDbForMatter,
    scanAttachment: async ({ bytes, declaredMimeType, fileName }) =>
      Result.ok(
        testScannedFile({
          bytes:
            bytes instanceof ArrayBuffer ? bytes : new Uint8Array(bytes).buffer,
          mimeType: declaredMimeType,
          path: fileName,
        }),
      ),
    createDocument: async ({
      scopedDb,
      workspaceId: documentWorkspaceId,
      fileName,
      afterCreate,
    }) => {
      beforeWrite();
      const document = {
        entityId: createSafeId<"entity">(),
        entityVersionId: createSafeId<"entityVersion">(),
        fieldId: createSafeId<"field">(),
        fileName,
        renamed: false,
      };
      await scopedDb(async (tx) => {
        await tx.insert(entities).values({
          id: document.entityId,
          workspaceId: documentWorkspaceId,
          name: fileName,
        });
        await afterCreate?.(tx, document);
      });
      return Result.ok(document);
    },
  });
const deliver = async (
  raw: Uint8Array,
  recipientToken = token,
  verifier = verify,
  persist: InboundDeliveryStore = createInboundMailPersistence({
    database: db,
    scopedDbForMatter,
  }),
) =>
  await ingestInboundMail({
    attempt: "retryable",
    raw,
    envelope: {
      mailFrom: "member@example.test",
      recipients: [`${recipientToken}@inbound.example.test`],
      remoteIp: "192.0.2.1",
      helo: "mail.example.test",
    },
    receivedAt,
    inboundDomain: "inbound.example.test",
    verify: verifier,
    scan: "pass",
    persist,
  });
const coverings = async () =>
  await fixtureScoped()(
    async (tx) =>
      await tx
        .select()
        .from(correspondenceCoverings)
        .where(eq(correspondenceCoverings.organizationId, organizationId)),
  );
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
const drops = async () =>
  await fixtureScoped()(
    async (tx) =>
      await tx
        .select()
        .from(correspondenceDropLogs)
        .where(eq(correspondenceDropLogs.organizationId, organizationId)),
  );

if (!databaseUrl || !runPostgresTests) {
  describe.skip("inbound mail persisted under forced RLS", () => {
    test("requires STELLA_RUN_POSTGRES_TESTS=true and DATABASE_URL", () => {
      expect(runPostgresTests && Boolean(databaseUrl)).toBe(false);
    });
  });
} else {
  describe("inbound mail persisted under forced RLS", () => {
    const gated = openGatedTestDatabase(databaseUrl);
    db = gated.db;
    gated.cleanUp(async () => {
      await deleteOrganizationsForTest(db, [organizationId]);
      for (const id of [memberId, colleagueId, adminId, snapshotUserId]) {
        await db.delete(user).where(eq(user.id, id));
      }
    });

    beforeAll(async () => {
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
        {
          id: adminId,
          name: "Admin",
          email: "admin@example.test",
          emailVerified: true,
        },
      ]);
      await db.insert(organization).values({
        id: organizationId,
        name: "Inbound integration",
        slug: `inbound-${organizationId}`,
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
          userId: memberId,
          role: "member",
          createdAt: new Date(),
        },
        {
          id: mintAuthProviderIdValue(),
          organizationId,
          userId: colleagueId,
          role: "member",
          createdAt: new Date(),
        },
        {
          id: mintAuthProviderIdValue(),
          organizationId,
          userId: adminId,
          role: "owner",
          createdAt: new Date(),
        },
      ]);
      await db.insert(workspaces).values([
        {
          id: workspaceId,
          organizationId,
          name: "Matter",
          reference: "MAIL-1",
        },
        {
          id: otherWorkspaceId,
          organizationId,
          name: "Other matter",
          reference: "MAIL-2",
        },
      ]);
      await db.insert(workspaceMembers).values([
        {
          id: createSafeId<"workspaceMember">(),
          workspaceId,
          userId: memberId,
        },
        {
          id: createSafeId<"workspaceMember">(),
          workspaceId,
          userId: colleagueId,
        },
      ]);
      await fixtureScoped()(
        async (tx) =>
          await tx.insert(matterInboundAddresses).values([
            {
              id: createSafeId<"matterInboundAddress">(),
              organizationId,
              workspaceId,
              token,
            },
            {
              id: createSafeId<"matterInboundAddress">(),
              organizationId,
              workspaceId: otherWorkspaceId,
              token: otherToken,
            },
          ]),
      );
      await fixtureScoped()(
        async (tx) =>
          await tx.insert(correspondenceAllowedSenders).values({
            id: mailboxId,
            organizationId,
            address: "office@example.test",
            kind: "shared_mailbox",
            scope: "matters",
            approvedBy: adminId,
            approvedByDisplay: {
              status: "active",
              name: "Admin",
              email: "admin@example.test",
            },
          }),
      );
      await fixtureScoped()(
        async (tx) =>
          await tx.insert(correspondenceAllowedSenderMatters).values({
            id: createSafeId<"correspondenceAllowedSenderMatter">(),
            organizationId,
            workspaceId,
            allowedSenderId: mailboxId,
          }),
      );
    }, 60_000);

    beforeEach(async () => {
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
      await db.delete(entities).where(eq(entities.workspaceId, workspaceId));
    });
    test("oversized provider deliveries acknowledge only after replay-safe token-scoped drops", async () => {
      const persist = createInboundMailPersistence({
        database: db,
        scopedDbForMatter: (scope) =>
          createScopedDb(
            markRlsDatabase(db),
            [scope.workspaceId],
            scope.organizationId,
            scope.userId,
          ),
      });
      const event = {
        notificationType: "Received",
        mail: {
          messageId: "oversized-delivery",
          source: "member@example.test",
          timestamp: receivedAt,
        },
        receipt: {
          recipients: [
            `${token}@inbound.example.test`,
            `${token}@inbound.example.test`,
          ],
          action: {
            type: "S3",
            bucketName: "inbound-bucket",
            objectKey: "mail/oversized-delivery",
          },
          spfVerdict: { status: "PASS" },
          dkimVerdict: { status: "PASS" },
          dmarcVerdict: { status: "PASS" },
          virusVerdict: { status: "PASS" },
        },
      };
      const options = {
        attempt: "retryable" as const,
        event,
        inboundDomain: "inbound.example.test",
        bucket: "inbound-bucket",
        keyPrefix: "mail/",
        readObject: async () =>
          Result.err(
            new SesInboundError({
              message: "Inbound message exceeds size limit",
              reason: "message-too-large",
            }),
          ),
        persist,
      };
      const uncommitted = await receiveSesInboundMail({
        ...options,
        persist: async () =>
          Result.err(
            new InboundPersistenceError({
              message: "Injected persistence outage",
            }),
          ),
      });
      expect(uncommitted.isErr()).toBe(true);
      if (uncommitted.isErr()) {
        expect(uncommitted.error.reason).toBe("persistence-unavailable");
      }
      expect(await drops()).toHaveLength(0);
      for (let replay = 0; replay < 2; replay += 1) {
        const result = await receiveSesInboundMail(options);
        expect(result.isOk() && result.value.deliveries).toEqual([
          { status: "dropped", reason: "message_too_large" },
        ]);
      }
      expect(await drops()).toMatchObject([
        { workspaceId, reason: "message_too_large", senderAddress: "" },
      ]);
      expect(await drops()).toHaveLength(1);
      expect(await records()).toHaveLength(0);
      const unknown = await receiveSesInboundMail({
        ...options,
        event: {
          ...event,
          receipt: {
            ...event.receipt,
            recipients: [
              `${generateInboundAddressToken({ userId: null })}@inbound.example.test`,
            ],
          },
        },
      });
      expect(unknown.isOk() && unknown.value.deliveries).toEqual([
        { status: "dropped", reason: "unknown_recipient" },
      ]);
      expect(await drops()).toHaveLength(1);
      const other = await receiveSesInboundMail({
        ...options,
        event: {
          ...event,
          receipt: {
            ...event.receipt,
            recipients: [`${otherToken}@inbound.example.test`],
          },
        },
      });
      expect(other.isOk() && other.value.deliveries).toEqual([
        { status: "dropped", reason: "message_too_large" },
      ]);
      expect((await drops()).map((row) => row.workspaceId).toSorted()).toEqual(
        [workspaceId, otherWorkspaceId].toSorted(),
      );
    });

    test("member CC files an outgoing record with user provenance", async () => {
      const result = await deliver(await fixture("member-cc.eml"));
      expect(result.isOk() && result.value).toMatchObject([
        { status: "filed" },
      ]);
      expect(await records()).toMatchObject([
        {
          workspaceId,
          direction: "out",
          intake: "direct",
          authenticatedSenderAddress: "member@example.test",
          originalSignature: null,
          from: { address: "member@example.test" },
          subject: "Status update",
          dmarc: "pass",
          spf: "pass",
          handlingState: "new",
        },
      ]);
      expect(await filers()).toMatchObject([
        {
          filedByUserId: memberId,
          filedByAllowedSenderId: null,
          filedByDisplay: {
            status: "active",
            name: "Member",
            email: "member@example.test",
          },
        },
      ]);
    });

    test("ingested actor snapshots survive profile changes and stay erased on replay", async () => {
      const display = {
        status: "active",
        name: "Snapshot owner",
        email: "snapshot@example.test",
      } as const;
      await db.insert(user).values({
        id: snapshotUserId,
        name: display.name,
        email: display.email,
        emailVerified: true,
      });
      await db.insert(member).values({
        id: mintAuthProviderIdValue(),
        organizationId,
        userId: snapshotUserId,
        role: "member",
        createdAt: new Date(),
      });
      await db.insert(workspaceMembers).values({
        id: createSafeId<"workspaceMember">(),
        workspaceId,
        userId: snapshotUserId,
      });
      const snapshotMailboxId = createSafeId<"correspondenceAllowedSender">();
      await fixtureScoped()(
        async (tx) =>
          await tx.insert(correspondenceAllowedSenders).values([
            {
              organizationId,
              address: "snapshot-alias@example.test",
              kind: "verified_alias",
              scope: "organization",
              ownerUserId: snapshotUserId,
            },
            {
              id: snapshotMailboxId,
              organizationId,
              address: "snapshot-office@example.test",
              kind: "shared_mailbox",
              scope: "organization",
              approvedBy: snapshotUserId,
              approvedByDisplay: display,
            },
          ]),
      );
      const source = decode(await fixture("member-cc.eml"));
      const deliveries = [
        display.email,
        "snapshot-alias@example.test",
        "snapshot-office@example.test",
      ].map((address) =>
        encode(source.replaceAll("member@example.test", () => address)),
      );
      for (const raw of deliveries) {
        const result = await deliver(raw);
        expect(result.isOk() && result.value).toMatchObject([
          { status: "filed" },
        ]);
      }
      const initialFilers = await filers();
      expect(initialFilers).toHaveLength(3);
      expect(
        initialFilers.filter(
          ({ filedByUserId }) => filedByUserId === snapshotUserId,
        ),
      ).toHaveLength(2);
      for (const row of initialFilers) {
        expect(row.filedByDisplay).toEqual(
          row.filedByUserId === snapshotUserId ? display : null,
        );
      }
      const approvalDisplay = async () =>
        (
          await fixtureScoped()(
            async (tx) =>
              await tx
                .select({
                  display: correspondenceAllowedSenders.approvedByDisplay,
                })
                .from(correspondenceAllowedSenders)
                .where(eq(correspondenceAllowedSenders.id, snapshotMailboxId)),
          )
        ).at(0)?.display;
      await db
        .update(user)
        .set({ name: "Changed profile" })
        .where(eq(user.id, snapshotUserId));
      for (const raw of deliveries) {
        const replay = await deliver(raw);
        expect(replay.isOk() && replay.value).toMatchObject([
          { status: "duplicate" },
        ]);
      }
      expect(await filers()).toEqual(initialFilers);
      expect(await approvalDisplay()).toEqual(display);

      await db.transaction(async (tx) => {
        await reassignActiveTaskAssignmentsAndDropMemberships({
          tx,
          currentUserId: snapshotUserId,
          deletionRequestId: createSafeId<"accountDeletionRequest">(),
          reassignments: [],
        });
      });
      const erasedFilers = await filers();
      for (const row of erasedFilers) {
        expect(row.filedByDisplay).toEqual(
          row.filedByUserId === snapshotUserId ? { status: "deleted" } : null,
        );
      }
      expect(await approvalDisplay()).toEqual({ status: "deleted" });
      for (const [index, raw] of deliveries.entries()) {
        const replay = await deliver(raw);
        expect(replay.isOk() && replay.value).toMatchObject(
          index < 2 ? [{ status: "kept" }] : [{ status: "duplicate" }],
        );
      }
      expect(await drops()).toEqual([]);
      expect(await filers()).toEqual(erasedFilers);
      expect(await approvalDisplay()).toEqual({ status: "deleted" });
    });

    test("forged From and missing DMARC create only replay-safe drops", async () => {
      const forged = await fixture("forged-from.eml");
      for (let attempt = 0; attempt < 2; attempt += 1) {
        expect((await deliver(forged)).isOk()).toBe(true);
      }
      expect(await drops()).toMatchObject([
        { senderAddress: "", reason: "malformed_message" },
      ]);
      const noDmarc: MailVerifier = async ({ fromAddress }) => {
        const domain = fromAddress.split("@").at(1) ?? "";
        return Result.ok({
          source: "provider",
          evidence: "identifiers",
          fromDomain: domain,
          spf: { result: "pass", domain, alignment: "strict" },
          dkim: [],
          dmarc: "none",
        });
      };
      expect(
        (await deliver(await fixture("member-cc.eml"), token, noDmarc)).isOk(),
      ).toBe(true);
      expect((await drops()).map(({ reason }) => reason).toSorted()).toEqual([
        "authentication_failed",
        "malformed_message",
      ]);
      expect(await records()).toHaveLength(0);
    });

    test("an invalid Date header files with unknown sent time and replays without retrying forever", async () => {
      const raw = encode(
        decode(await fixture("member-cc.eml")).replace(
          /^Date:.*$/mu,
          "Date: not-a-date",
        ),
      );
      const first = await deliver(raw);
      const replay = await deliver(raw);
      expect(first.isOk() && first.value).toMatchObject([{ status: "filed" }]);
      expect(replay.isOk() && replay.value).toMatchObject([
        { status: "duplicate" },
      ]);
      expect(await records()).toMatchObject([
        { sentAt: null, intake: "direct" },
      ]);
      expect(await drops()).toHaveLength(0);
    });

    test.each(["member-cc.eml", "attached-forward.eml"])(
      "an authenticated outsider's %s is rejected without a record",
      async (name) => {
        const raw = encode(
          decode(await fixture(name)).replaceAll(
            "member@example.test",
            "outsider@outside.test",
          ),
        );
        const result = await deliver(raw);
        expect(result.isOk() && result.value).toEqual([
          { status: "dropped", reason: "unauthorized_sender" },
        ]);
        expect(await records()).toHaveLength(0);
        expect(await coverings()).toHaveLength(0);
        expect(await drops()).toMatchObject([
          {
            senderAddress: "outsider@outside.test",
            reason: "unauthorized_sender",
          },
        ]);
      },
    );

    test("one forward delivered twice at once files its original and its covering once", async () => {
      const raw = await fixture("attached-forward.eml");
      const outcomes = await Promise.all([deliver(raw), deliver(raw)]);
      expect(outcomes.every((outcome) => outcome.isOk())).toBe(true);
      expect(await records()).toHaveLength(2);
      expect(await coverings()).toHaveLength(1);
    });

    test("a covering that cannot be filed leaves no original either, and the next try files both", async () => {
      const raw = await fixture("attached-forward.eml");
      const persist = createInboundMailPersistence({
        database: db,
        scopedDbForMatter,
      });
      const refusing: InboundDeliveryStore = async (options) => {
        const { delivery } = options;
        if (delivery.status !== "candidate" || delivery.covering === null) {
          return await persist(options);
        }
        const { covering } = delivery;
        return await persist({
          ...options,
          delivery: {
            ...delivery,
            covering: {
              ...covering,
              message: { ...covering.message, contentHash: "not a hash" },
            },
          },
        });
      };
      expect((await deliver(raw, token, verify, refusing)).isErr()).toBe(true);
      expect(await records()).toHaveLength(0);
      expect(await coverings()).toHaveLength(0);

      expect((await deliver(raw)).isOk()).toBe(true);
      expect(await records()).toHaveLength(2);
      expect(await coverings()).toHaveLength(1);
    });

    test("a forward refused for its own file is listed, though a colleague filed the same original before", async () => {
      const original = await fixture("attached-forward.eml");
      expect((await deliver(original)).isOk()).toBe(true);
      const withFile = encode(
        decode(original)
          .replace(
            "Member <member@example.test>",
            "Colleague <colleague@example.test>",
          )
          .replace(
            "Please file this message.",
            'Please file this message.\n--outer\nContent-Disposition: attachment; filename="refused.txt"\n\nRefused',
          ),
      );
      const persist = createInboundMailPersistence({
        database: db,
        scopedDbForMatter,
        scanAttachment: async () =>
          Result.err(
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
          ),
      });
      const refused = await deliver(withFile, token, verify, persist);
      expect(refused.isOk() && refused.value).toEqual([
        { status: "dropped", reason: "attachment_rejected" },
      ]);
      expect(await drops()).toMatchObject([
        {
          senderAddress: "colleague@example.test",
          attachmentName: "refused.txt",
        },
      ]);
      expect(await records()).toHaveLength(2);
    });

    test("a forward is filed with as many files of its own as a message may have", async () => {
      const files = Array.from(
        { length: INBOUND_MAIL_LIMITS.attachmentCount },
        (_, index) =>
          `--outer\nContent-Type: text/plain\nContent-Disposition: attachment; filename="file-${index}.txt"\n\nFile ${index}\n`,
      ).join("");
      const filed = await deliver(
        encode(
          decode(await fixture("attached-forward.eml")).replace(
            "--outer--",
            () => `${files}--outer--`,
          ),
        ),
        token,
        verify,
        persistWithDocuments(() => undefined),
      );
      expect(filed.isOk() && filed.value).toMatchObject([{ status: "filed" }]);
      expect(await drops()).toHaveLength(0);
      const links = await coverings();
      expect(links).toHaveLength(1);
      const attached = await fixtureScoped()(
        async (tx) =>
          await tx
            .select({ on: correspondenceAttachments.correspondenceId })
            .from(correspondenceAttachments)
            .where(
              eq(correspondenceAttachments.organizationId, organizationId),
            ),
      );
      expect(attached).toHaveLength(INBOUND_MAIL_LIMITS.attachmentCount);
      expect(new Set(attached.map(({ on }) => on))).toEqual(
        new Set(links.map(({ coveringId }) => coveringId)),
      );
    });

    test("the same words sent with two originals, or by themselves, are filed each time", async () => {
      const raw = decode(await fixture("attached-forward.eml"))
        .replace("Message-ID: <forward-wrapper@example.test>\n", "")
        .replace("Date: Sat, 26 Sep 2026 12:00:00 +0000\n", "");
      const other = raw
        .replace("<original@outside.test>", "<another@outside.test>")
        .replace("Original body.", "Another body.");
      const alone = [
        "From: Member <member@example.test>",
        "To: Matter <matter@example.test>",
        "Subject: Fwd: Original subject",
        "Content-Type: text/plain; charset=UTF-8",
        "",
        "Please file this message.",
      ].join("\n");
      for (const message of [raw, other, alone, raw, other, alone]) {
        expect((await deliver(encode(message))).isOk()).toBe(true);
      }
      const links = await coverings();
      expect(links).toHaveLength(2);
      expect(new Set(links.map(({ originalId }) => originalId)).size).toBe(2);
      // Two originals, what came with each, and the message sent alone.
      expect(await records()).toHaveLength(5);
    });

    test("a stored covering forwarded again becomes an original of its own, never a chain", async () => {
      const first = await fixture("attached-forward.eml");
      const note = [
        "From: Member <member@example.test>",
        "To: Matter <matter@example.test>",
        "Subject: Fwd: Original subject",
        "Date: Sat, 26 Sep 2026 12:00:00 +0000",
        "Message-ID: <forward-wrapper@example.test>",
        "Content-Type: text/plain; charset=UTF-8",
        "",
        "Please file this message.",
      ].join("\r\n");
      const again = encode(
        [
          "From: Colleague <colleague@example.test>",
          "To: Matter <matter@example.test>",
          "Subject: Fwd: Fwd: Original subject",
          "Date: Sat, 26 Sep 2026 13:00:00 +0000",
          "Message-ID: <forwarded-covering@example.test>",
          'Content-Type: multipart/mixed; boundary="again"',
          "",
          "--again",
          "Content-Type: text/plain; charset=UTF-8",
          "",
          "What the member wrote.",
          "--again",
          "Content-Type: message/rfc822",
          "",
          note,
          "--again--",
          "",
        ].join("\r\n"),
      );
      for (const raw of [first, again, encode(note), first, again]) {
        expect((await deliver(raw)).isOk()).toBe(true);
      }
      // One message, stored as a covering, as an original and by itself.
      const alike = (await records()).filter(
        ({ bodyText }) => bodyText === "Please file this message.",
      );
      expect(new Set(alike.map(({ messageId }) => messageId)).size).toBe(1);
      expect(
        alike.map(({ intake }) => intake ?? "none").toSorted(compareCodeUnit),
      ).toEqual(["direct", "direct", "forwarded_attachment"]);
      const links = await coverings();
      expect(links).toHaveLength(2);
      const originals = new Set(links.map(({ originalId }) => originalId));
      expect(originals.size).toBe(2);
      expect(
        links.filter(({ coveringId }) => originals.has(coveringId)),
      ).toEqual([]);
    });

    test("a covering's missing file is completed by the next try, each file on its own record", async () => {
      const file = (name: string) =>
        [
          `Content-Type: text/plain; name=${name}`,
          `Content-Disposition: attachment; filename="${name}"`,
          "",
          name,
        ].join("\r\n");
      const raw = encode(
        [
          "From: Member <member@example.test>",
          "To: Matter <matter@example.test>",
          "Subject: Fwd: Original",
          "Date: Sat, 26 Sep 2026 12:00:00 +0000",
          "Message-ID: <covering-files@example.test>",
          'Content-Type: multipart/mixed; boundary="outer"',
          "",
          "--outer",
          file("from-the-forwarder.txt"),
          "--outer",
          "Content-Type: message/rfc822",
          "",
          "From: Author <author@outside.test>",
          "To: Member <member@example.test>",
          "Subject: Original",
          "Message-ID: <covered-files@outside.test>",
          'Content-Type: multipart/mixed; boundary="inner"',
          "",
          "--inner",
          file("from-the-author.txt"),
          "--inner--",
          "--outer--",
          "",
        ].join("\r\n"),
      );
      let writes = 0;
      const persist = persistWithDocuments(() => {
        writes += 1;
        if (writes === 2) {
          throw new Error("injected document failure");
        }
      });
      const filed = async () =>
        await fixtureScoped()(
          async (tx) =>
            await tx
              .select({
                filename: correspondenceAttachments.filename,
                intake: correspondence.intake,
              })
              .from(correspondenceAttachments)
              .innerJoin(
                correspondence,
                eq(
                  correspondence.id,
                  correspondenceAttachments.correspondenceId,
                ),
              )
              .orderBy(correspondenceAttachments.filename),
        );
      const original = {
        filename: "from-the-author.txt",
        intake: "forwarded_attachment" as const,
      };
      expect((await deliver(raw, token, verify, persist)).isErr()).toBe(true);
      expect(await filed()).toEqual([original]);
      for (let again = 0; again < 2; again += 1) {
        expect((await deliver(raw, token, verify, persist)).isOk()).toBe(true);
        expect(await filed()).toEqual([
          original,
          { filename: "from-the-forwarder.txt", intake: "direct" },
        ]);
      }
    });

    test("forwarded original converges to one record and two filers, each with their own covering", async () => {
      const original = await fixture("attached-forward.eml");
      const colleague = encode(
        decode(original).replace(
          "Member <member@example.test>",
          "Colleague <colleague@example.test>",
        ),
      );
      expect(decode(colleague)).not.toBe(decode(original));
      const statuses = [];
      for (const raw of [original, colleague, original, colleague]) {
        const outcome = await deliver(raw);
        statuses.push(
          outcome.isOk() ? outcome.value.map(({ status }) => status) : "failed",
        );
      }
      // The colleague's own words are new, though the original is there already.
      expect(statuses).toEqual([
        ["filed"],
        ["filed"],
        ["duplicate"],
        ["duplicate"],
      ]);
      const filed = (await records()).toSorted((left, right) =>
        compareCodeUnit(left.from.address, right.from.address),
      );
      expect(filed).toMatchObject([
        {
          direction: "in",
          intake: "forwarded_attachment",
          authenticatedSenderAddress: "member@example.test",
          originalSignature: { status: "unverified" },
          from: { address: "author@outside.test" },
          bodyText: "Original body.",
        },
        ...["colleague@example.test", "member@example.test"].map((address) => ({
          intake: "direct",
          authenticatedSenderAddress: address,
          originalSignature: null,
          from: { address },
          bodyText: "Please file this message.",
        })),
      ]);
      const [covered, ...sent] = filed.map(({ id }) => id);
      const links = await coverings();
      expect(links).toMatchObject(sent.map(() => ({ originalId: covered })));
      expect(links.map(({ coveringId }) => coveringId).toSorted()).toEqual(
        sent.toSorted(),
      );
      const filedUserIds = (await filers())
        .filter(({ correspondenceId }) => correspondenceId === covered)
        .map(({ filedByUserId }) => filedByUserId);
      expect(filedUserIds).toHaveLength(2);
      expect(new Set(filedUserIds)).toEqual(new Set([colleagueId, memberId]));
    });

    test("a fabricated inline original remains asserted content beside its authenticated delivery", async () => {
      const forged = encode(
        decode(await fixture("inline-forward-cs.eml"))
          .replace(
            "Author <author@outside.test>",
            "Judge <judge@court.example>",
          )
          .replace("Original body.", "Fabricated order."),
      );
      const result = await deliver(forged);
      expect(result.isOk() && result.value).toMatchObject([
        { status: "filed" },
      ]);
      expect(
        (await records()).toSorted((left, right) =>
          compareCodeUnit(left.from.address, right.from.address),
        ),
      ).toMatchObject([
        {
          intake: "forwarded_inline",
          from: { address: "judge@court.example" },
          bodyText: "Fabricated order.",
          originalSignature: { status: "unverified" },
          authenticatedSenderAddress: "member@example.test",
          alignedIdentifier: "example.test",
          dmarc: "pass",
        },
        {
          intake: "direct",
          from: { address: "member@example.test" },
          bodyText: "Prosím založit.",
          originalSignature: null,
        },
      ]);
      expect(await filers()).toMatchObject([
        { filedByUserId: memberId },
        { filedByUserId: memberId },
      ]);
    });

    test("direct mail and a matching asserted original keep distinct delivery provenance", async () => {
      const direct = encode(
        [
          "From: Member <member@example.test>",
          "To: Matter <matter@example.test>",
          "Subject: Same content",
          "Date: Sat, 26 Sep 2026 12:00:00 +0000",
          "Message-ID: <same-content@example.test>",
          "Content-Type: text/plain; charset=UTF-8",
          "",
          "Same content.",
        ].join("\r\n"),
      );
      const forwarded = encode(
        [
          "From: Colleague <colleague@example.test>",
          "To: Matter <matter@example.test>",
          "Subject: Fwd: Same content",
          'Content-Type: multipart/mixed; boundary="dedup"',
          "",
          "--dedup",
          "Content-Type: message/rfc822",
          "",
          decode(direct),
          "--dedup--",
          "",
        ].join("\r\n"),
      );
      const directParsed = (await parseInboundMessage(direct)).unwrap();
      const forwardedParsed = (await parseInboundMessage(forwarded)).unwrap();
      expect(forwardedParsed.forwardSource).toBe("attached");
      expect(forwardedParsed.message.messageId).toBe(
        directParsed.message.messageId,
      );
      expect(forwardedParsed.message.contentHash).toBe(
        directParsed.message.contentHash,
      );
      for (const raw of [direct, forwarded, direct, forwarded]) {
        expect((await deliver(raw)).isOk()).toBe(true);
      }
      expect(
        (await records())
          .map(({ intake }) => intake)
          .toSorted((left, right) => compareCodeUnit(left ?? "", right ?? "")),
      ).toEqual(["direct", "forwarded_attachment"]);
      expect(await filers()).toHaveLength(2);
    });

    test("attachment retry links each ordinal once with real entity rows", async () => {
      const raw = encode(
        [
          "From: Member <member@example.test>",
          "To: Matter <matter@example.test>",
          "Subject: Two attachments",
          "Date: Sat, 26 Sep 2026 12:00:00 +0000",
          "Message-ID: <attachments@example.test>",
          "MIME-Version: 1.0",
          'Content-Type: multipart/mixed; boundary="parts"',
          "",
          "--parts",
          "Content-Type: text/plain; charset=UTF-8",
          "",
          "Body.",
          "--parts",
          "Content-Type: text/plain; name=one.txt",
          'Content-Disposition: attachment; filename="one.txt"',
          "",
          "One",
          "--parts",
          "Content-Type: text/plain; name=two.txt",
          'Content-Disposition: attachment; filename="two.txt"',
          "",
          "Two",
          "--parts--",
          "",
        ].join("\r\n"),
      );
      const expectedAttachments = (await parseInboundMessage(raw))
        .unwrap()
        .message.attachments.map(({ fileName }, ordinal) => ({
          ordinal,
          filename: fileName,
        }));
      expect(expectedAttachments).toHaveLength(2);
      let writes = 0;
      let failSecond = true;
      const persist = persistWithDocuments(() => {
        writes += 1;
        if (failSecond && writes === 2) {
          throw new Error("injected document failure");
        }
      });
      const ingest = async () => await deliver(raw, token, verify, persist);
      expect((await ingest()).isErr()).toBe(true);
      const firstPersisted = await fixtureScoped()(
        async (tx) => await tx.select().from(correspondenceAttachments),
      );
      expect(firstPersisted).toMatchObject(expectedAttachments.slice(0, 1));
      const reordered = encode(
        decode(raw).replace(
          '--parts\r\nContent-Type: text/plain; name=one.txt\r\nContent-Disposition: attachment; filename="one.txt"\r\n\r\nOne\r\n--parts\r\nContent-Type: text/plain; name=two.txt\r\nContent-Disposition: attachment; filename="two.txt"\r\n\r\nTwo',
          '--parts\r\nContent-Type: text/plain; name=two.txt\r\nContent-Disposition: attachment; filename="two.txt"\r\n\r\nTwo\r\n--parts\r\nContent-Type: text/plain; name=one.txt\r\nContent-Disposition: attachment; filename="one.txt"\r\n\r\nOne',
        ),
      );
      expect(decode(reordered)).not.toBe(decode(raw));
      failSecond = false;
      expect((await deliver(reordered, token, verify, persist)).isOk()).toBe(
        true,
      );
      expect((await ingest()).isOk()).toBe(true);
      const completedAttachments = await fixtureScoped()(
        async (tx) =>
          await tx
            .select()
            .from(correspondenceAttachments)
            .orderBy(correspondenceAttachments.ordinal),
      );
      expect(completedAttachments).toMatchObject(expectedAttachments);
      expect(completedAttachments.slice(0, 1)).toEqual(firstPersisted);
      expect(
        await db
          .select()
          .from(entities)
          .where(eq(entities.workspaceId, workspaceId)),
      ).toHaveLength(2);
      expect(await records()).toHaveLength(1);
    });

    test("approved mailbox has mailbox provenance and is limited to its matter", async () => {
      const raw = encode(
        decode(await fixture("member-cc.eml")).replaceAll(
          "member@example.test",
          "office@example.test",
        ),
      );
      const allowed = await deliver(raw);
      expect(allowed.isOk() && allowed.value).toMatchObject([
        { status: "filed" },
      ]);
      expect(await filers()).toMatchObject([
        {
          filedByUserId: null,
          filedByAllowedSenderId: mailboxId,
          filedByDisplay: null,
        },
      ]);
      const denied = await deliver(raw, otherToken);
      expect(denied.isOk() && denied.value).toEqual([
        { status: "dropped", reason: "unauthorized_sender" },
      ]);
      expect(await records()).toHaveLength(1);
      expect(await drops()).toMatchObject([
        { workspaceId: otherWorkspaceId, reason: "unauthorized_sender" },
      ]);
    });
  });
}
