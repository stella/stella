import { Result } from "better-result";
import { describe, expect, test } from "bun:test";
import { eq, sql } from "drizzle-orm";

import { waitForExternalState } from "@stll/property-testing/external-state";

import { member, organization, user } from "@/api/db/auth-schema";
import type { Transaction } from "@/api/db/root";
import {
  correspondence,
  correspondenceAllowedSenders,
  matterInboundAddresses,
  workspaces,
} from "@/api/db/schema";
import { createScopedDb, markRlsDatabase } from "@/api/db/scoped";
import { createBackgroundAuditRecorder } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import { createCorrespondence } from "@/api/lib/email/correspondence/create";
import { generateInboundAddressToken } from "@/api/lib/email/inbound/address";
import type { MailAuthentication } from "@/api/lib/email/inbound/authentication";
import type { PersistInboundDeliveryOptions } from "@/api/lib/email/inbound/ingest";
import { inboundRefusalNotices } from "@/api/lib/email/inbound/refusal-notice";
import {
  createInboundMailStore,
  type FileInboundCandidateOptions,
} from "@/api/lib/email/inbound/store";
import { getPgErrorCode } from "@/api/lib/pg-error";
import { withGatedTestClients } from "@/api/tests/gated-test-database";
import {
  mintAuthProviderId,
  mintAuthProviderIdValue,
} from "@/api/tests/helpers/auth-provider-id";
import { deleteOrganizationsForTest } from "@/api/tests/helpers/organization-deletion";

const databaseUrl = process.env["DATABASE_URL"];
const runPostgresTests = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";

if (!databaseUrl || !runPostgresTests) {
  describe.skip("shared mailbox filing locks (postgres)", () => {
    test("requires STELLA_RUN_POSTGRES_TESTS=true and DATABASE_URL", () => {
      expect(true).toBe(true);
    });
  });
} else {
  describe("shared mailbox filing locks (postgres)", () => {
    test("two deliveries into distinct matters both file while one approval is contested", async () => {
      await withGatedTestClients(databaseUrl, async ({ openClient }) => {
        const { db: setupDb } = openClient();
        const { db: firstDb } = openClient();
        const { db: secondDb } = openClient();
        const { db: observerDb } = openClient();
        const organizationId = mintAuthProviderId<"organization">();
        const adminId = mintAuthProviderId<"user">();
        const firstWorkspaceId = createSafeId<"workspace">();
        const secondWorkspaceId = createSafeId<"workspace">();
        const fixtureScoped = createScopedDb(
          markRlsDatabase(setupDb),
          [firstWorkspaceId, secondWorkspaceId],
          organizationId,
          adminId,
        );
        const allowedSenderId = createSafeId<"correspondenceAllowedSender">();
        const firstToken = generateInboundAddressToken({ userId: null });
        const secondToken = generateInboundAddressToken({ userId: null });
        const sender = "office@example.test";
        const approverEmail = `approver-${Bun.randomUUIDv7()}@example.test`;
        const receivedAt = "2026-09-26T12:00:00.000Z";
        const firstAtCandidate = Promise.withResolvers<undefined>();
        const secondAtCandidate = Promise.withResolvers<undefined>();
        const secondTransactionStarted = Promise.withResolvers<number>();
        const releaseCandidates = Promise.withResolvers<undefined>();
        const activeDeliveries: Promise<unknown>[] = [];

        const authentication = {
          source: "provider",
          evidence: "identifiers",
          fromDomain: "example.test",
          spf: {
            result: "pass",
            domain: "example.test",
            alignment: "strict",
          },
          dkim: [],
          dmarc: "pass",
        } as const satisfies MailAuthentication;
        const delivery = {
          status: "candidate",
          sender,
          authentication,
          attachments: [],
          covering: null,
          recordKey: "not filed before",
          message: {
            direction: "out",
            channel: "email",
            dataBox: null,
            certifiedEmail: null,
            messageId: `<${Bun.randomUUIDv7()}@example.test>`,
            contentHash: "a".repeat(64),
            from: { address: sender, name: null },
            to: [{ address: "matter@example.test", name: null }],
            cc: [],
            subject: "Shared mailbox delivery",
            sentAt: receivedAt,
            receivedAt,
            inReplyTo: null,
            references: [],
            bodyText: "A filed message",
            bodyHtml: null,
            source: "delivery",
            intake: "direct",
            originalSignature: null,
            authenticatedSender: {
              address: sender,
              spf: "pass",
              dkim: "none",
              dmarc: "pass",
              alignedIdentifier: "example.test",
            },
          },
        } satisfies Extract<
          PersistInboundDeliveryOptions["delivery"],
          { status: "candidate" }
        >;

        try {
          await setupDb.insert(user).values({
            id: adminId,
            name: "Mailbox approver",
            email: approverEmail,
            emailVerified: true,
          });
          await setupDb.insert(organization).values({
            id: organizationId,
            name: "Concurrent mailbox filing",
            slug: `mailbox-lock-${Bun.randomUUIDv7()}`,
            createdAt: new Date(),
          });
          await setupDb.insert(member).values({
            id: mintAuthProviderIdValue(),
            organizationId,
            userId: adminId,
            role: "owner",
            createdAt: new Date(),
          });
          await setupDb.insert(workspaces).values([
            {
              id: firstWorkspaceId,
              organizationId,
              name: "First matter",
              reference: "LOCK-1",
            },
            {
              id: secondWorkspaceId,
              organizationId,
              name: "Second matter",
              reference: "LOCK-2",
            },
          ]);
          await fixtureScoped(
            async (tx) =>
              await tx.insert(matterInboundAddresses).values([
                {
                  organizationId,
                  workspaceId: firstWorkspaceId,
                  token: firstToken,
                },
                {
                  organizationId,
                  workspaceId: secondWorkspaceId,
                  token: secondToken,
                },
              ]),
          );
          await fixtureScoped(
            async (tx) =>
              await tx.insert(correspondenceAllowedSenders).values({
                id: allowedSenderId,
                organizationId,
                address: sender,
                kind: "shared_mailbox",
                scope: "organization",
                approvedBy: adminId,
                approvedByDisplay: {
                  status: "active",
                  name: "Mailbox approver",
                  email: approverEmail,
                },
              }),
          );

          const fileCandidate = async ({
            tx,
            workspaceId,
            filer,
            delivery: candidate,
          }: FileInboundCandidateOptions<Transaction>) => {
            const result = await createCorrespondence({
              safeDb: async (work) =>
                await Result.tryPromise(
                  async () =>
                    await createScopedDb(
                      markRlsDatabase(tx),
                      [workspaceId],
                      organizationId,
                      adminId,
                    )(work),
                ),
              organizationId,
              workspaceId,
              filer,
              parsed: candidate.message,
              attachments: [],
              recordAuditEvent: createBackgroundAuditRecorder({
                organizationId,
                workspaceId,
                userId: `mailbox:${allowedSenderId}`,
                execution: {
                  performer: {
                    type: "service",
                    id: `mailbox:${allowedSenderId}`,
                    name: null,
                  },
                  trigger: { type: "webhook", source: "inbound_mail" },
                },
              }),
            });
            if (result.type === "error") {
              throw result.error;
            }
            if (result.type !== "ok") {
              throw new Error(`Filing failed: ${result.type}`);
            }
            return Result.ok({
              status: result.created
                ? ("filed" as const)
                : ("duplicate" as const),
              correspondenceId: result.id,
            });
          };

          const firstStore = createInboundMailStore({
            database: {
              transaction: async (work) =>
                await firstDb.transaction(async (tx) => {
                  await tx.execute(sql`SET LOCAL statement_timeout = '5s'`);
                  return await work(tx);
                }),
            },
            notices: inboundRefusalNotices,
            fileCandidate: async (
              candidate: FileInboundCandidateOptions<Transaction>,
            ) => {
              firstAtCandidate.resolve(undefined);
              await releaseCandidates.promise;
              return await fileCandidate(candidate);
            },
          });
          const secondStore = createInboundMailStore({
            database: {
              transaction: async (work) =>
                await secondDb.transaction(async (tx) => {
                  await tx.execute(sql`SET LOCAL statement_timeout = '5s'`);
                  const [session] = await tx.execute<{ pid: number }>(
                    sql`SELECT pg_backend_pid() AS pid`,
                  );
                  if (!session) {
                    throw new Error("Second database session is unavailable");
                  }
                  secondTransactionStarted.resolve(session.pid);
                  return await work(tx);
                }),
            },
            notices: inboundRefusalNotices,
            fileCandidate: async (
              candidate: FileInboundCandidateOptions<Transaction>,
            ) => {
              secondAtCandidate.resolve(undefined);
              await releaseCandidates.promise;
              return await fileCandidate(candidate);
            },
          });

          const first = firstStore({
            token: firstToken,
            attempt: "retryable",
            deliveryKey: Bun.randomUUIDv7(),
            receivedAt,
            delivery,
          }).then((result) => result.unwrap());
          activeDeliveries.push(first);
          await firstAtCandidate.promise;
          const second = secondStore({
            token: secondToken,
            attempt: "retryable",
            deliveryKey: Bun.randomUUIDv7(),
            receivedAt,
            delivery,
          }).then((result) => result.unwrap());
          activeDeliveries.push(second);
          const secondPid = await secondTransactionStarted.promise;
          // The second delivery either reaches its candidate here or waits on
          // the first one's lock, which only the server's lock graph shows.
          let secondReachedCandidate = false;
          void secondAtCandidate.promise.then(() => {
            secondReachedCandidate = true;
            return undefined;
          });
          await waitForExternalState({
            description:
              "the second delivery waits on a lock or reaches its candidate",
            intervalMs: 20,
            read: async () =>
              secondReachedCandidate ||
              (
                await observerDb.execute<{ blocked: boolean }>(sql`
                  SELECT cardinality(pg_blocking_pids(${secondPid})) > 0 AS blocked
                `)
              ).at(0)?.blocked === true,
          });
          releaseCandidates.resolve(undefined);
          const outcomes = await Promise.allSettled([first, second]);
          expect(
            outcomes.map((outcome) =>
              outcome.status === "rejected"
                ? getPgErrorCode(outcome.reason)
                : null,
            ),
          ).toEqual([null, null]);
          expect(outcomes).toMatchObject([
            { status: "fulfilled", value: { status: "filed" } },
            { status: "fulfilled", value: { status: "filed" } },
          ]);
          const rows = await fixtureScoped(
            async (tx) =>
              await tx
                .select({ workspaceId: correspondence.workspaceId })
                .from(correspondence)
                .where(eq(correspondence.organizationId, organizationId)),
          );
          expect(rows.map(({ workspaceId }) => workspaceId).toSorted()).toEqual(
            [firstWorkspaceId, secondWorkspaceId].toSorted(),
          );
        } finally {
          releaseCandidates.resolve(undefined);
          await Promise.allSettled(activeDeliveries);
          await deleteOrganizationsForTest(setupDb, [organizationId]);
          await setupDb.delete(user).where(eq(user.id, adminId));
        }
      });
    }, 20_000);
  });
}
