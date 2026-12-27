import { panic, Result } from "better-result";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { and, eq, inArray } from "drizzle-orm";

import { createTestClock } from "@stll/test-kit";

import { member } from "@/api/db/auth-schema";
import type { Transaction } from "@/api/db/root";
import { legalHolds, pdfSigningSessions } from "@/api/db/schema";
import { deletePdfSigningSessions } from "@/api/lib/account-deletion-steps";
import { createSafeId } from "@/api/lib/branded-types";
import { hashPdfSigningToken } from "@/api/lib/files/pdf-signing/sessions";
import {
  clearMemberAssignments,
  removeOrganizationMemberInTransaction,
} from "@/api/lib/member-assignment-offboarding";
import { openAccountDeletion } from "@/api/tests/helpers/account-deletion";
import { testTransaction } from "@/api/tests/helpers/test-transaction";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";

let fixture: Awaited<ReturnType<typeof getRlsFixture>>;

beforeAll(async () => {
  fixture = await getRlsFixture();
});
afterAll(async () => {
  await releaseRlsFixture();
});

const DEPARTURES = {
  "leaves the organization": async (tx: Transaction) => {
    const { ids } = fixture;
    const [membership] = await tx
      .select({ id: member.id })
      .from(member)
      .where(
        and(eq(member.organizationId, ids.orgA), eq(member.userId, ids.userA1)),
      );
    await removeOrganizationMemberInTransaction(tx, {
      organizationId: ids.orgA,
      memberId: (membership ?? panic("The member is in the organization")).id,
      userId: ids.userA1,
      actor: { type: "user", userId: ids.userA2 },
    });
  },
  "deletes their account": async (tx: Transaction) => {
    const { ids } = fixture;
    await openAccountDeletion({
      tx,
      organizationIds: [ids.orgA],
      userId: ids.userA1,
    });
    await clearMemberAssignments({
      tx,
      scope: { type: "account" },
      userId: ids.userA1,
      actor: { type: "user", userId: ids.userA1 },
    });
    await deletePdfSigningSessions({ tx, currentUserId: ids.userA1 });
  },
} as const;

describe("the signing sessions of a user who", () => {
  test.each(Object.entries(DEPARTURES))(
    "%s go, except a held matter's, which stay with their tokens expired",
    async (_departure, depart) => {
      const { ids, testDb } = fixture;
      const clock = createTestClock();
      // After any real run of this test, so only the departure expires it.
      const future = new Date("2099-03-01T09:00:00.000Z");
      const heldSessionId = createSafeId<"pdfSigningSession">();
      const otherSessionId = createSafeId<"pdfSigningSession">();
      const sessionIds = [heldSessionId, otherSessionId];
      const rollback = new Error("Every row of this test is rolled back");
      const outcome = await Result.tryPromise({
        try: async () =>
          await testDb.transaction(async (raw) => {
            const tx = testTransaction(raw);
            await tx.insert(pdfSigningSessions).values([
              {
                id: heldSessionId,
                workspaceId: ids.wsA1,
                entityId: ids.entityA1,
                propertyId: ids.filePropertyA1,
                baseVersionId: ids.entityVersionA1,
                createdBy: ids.userA1,
                handoffTokenHash: hashPdfSigningToken("held-matter-handoff"),
                handoffExpiresAt: future,
                tokenExpiresAt: future,
                reason: "Approval of the supply agreement",
              },
              {
                id: otherSessionId,
                workspaceId: ids.wsA2,
                entityId: ids.entityA2,
                propertyId: ids.propertyA2,
                baseVersionId: ids.entityVersionA2,
                createdBy: ids.userA1,
                handoffTokenHash: hashPdfSigningToken("other-matter-handoff"),
                handoffExpiresAt: future,
                tokenExpiresAt: future,
              },
            ]);
            await tx.insert(legalHolds).values([
              {
                id: createSafeId<"legalHold">(),
                organizationId: ids.orgA,
                scopeType: "matter",
                workspaceId: ids.wsA1,
                placedBy: ids.userA2,
                reason: "Preserve the supply dispute record",
              },
              {
                id: createSafeId<"legalHold">(),
                organizationId: ids.orgA,
                scopeType: "matter",
                workspaceId: ids.wsA2,
                placedBy: ids.userA2,
                reason: "Preserve the closed enquiry",
                releasedBy: ids.userA2,
                placedAt: new Date(clock.now()),
                releasedAt: new Date(clock.now()),
                releaseReason: "The enquiry ended without a dispute",
              },
            ]);

            await depart(tx);

            const kept = await tx
              .select({
                id: pdfSigningSessions.id,
                createdBy: pdfSigningSessions.createdBy,
                reason: pdfSigningSessions.reason,
                status: pdfSigningSessions.status,
                handoffExpiresAt: pdfSigningSessions.handoffExpiresAt,
                tokenExpiresAt: pdfSigningSessions.tokenExpiresAt,
              })
              .from(pdfSigningSessions)
              .where(inArray(pdfSigningSessions.id, sessionIds));
            expect(kept).toMatchObject([
              {
                id: heldSessionId,
                createdBy: ids.userA1,
                reason: "Approval of the supply agreement",
                status: "cancelled",
              },
            ]);
            const [session] = kept;
            expect(session?.handoffExpiresAt.getTime()).toBeLessThan(
              future.getTime(),
            );
            expect(session?.tokenExpiresAt.getTime()).toBeLessThan(
              future.getTime(),
            );
            throw rollback;
          }),
        catch: (cause) => cause,
      });
      expect(Result.isError(outcome) ? outcome.error : outcome).toBe(rollback);
    },
  );
});
