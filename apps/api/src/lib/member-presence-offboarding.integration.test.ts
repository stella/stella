import { panic } from "better-result";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { and, eq } from "drizzle-orm";

import { DESKTOP_HANDOFF_MIN_SUPPORTED_PROTOCOL } from "@stll/api-contract/desktop-handoff";

import { member, organization, user } from "@/api/db/auth-schema";
import type { Transaction } from "@/api/db/root";
import { billingDraftUserSettings, desktopPresence } from "@/api/db/schema";
import { createScopedDb, markRlsDatabase } from "@/api/db/scoped";
import readEndpoint from "@/api/handlers/desktop-presence/read";
import { reportDesktopPresence } from "@/api/handlers/desktop-presence/service";
import { HttpStatusResponse } from "@/api/http/status";
import { removeOrganizationMemberInTransaction } from "@/api/lib/member-assignment-offboarding";
import { recordNewOrganizationAccessState } from "@/api/lib/usage/organization-access-state";
import { mintAuthProviderId } from "@/api/tests/helpers/auth-provider-id";
import {
  createTestHandlerContext,
  NO_AUDIT,
  NO_DB,
} from "@/api/tests/helpers/handler-context";
import { deleteOrganizationsForTest } from "@/api/tests/helpers/organization-deletion";
import { letRemovedMemberReturn } from "@/api/tests/helpers/removed-member-return";
import { testTransaction } from "@/api/tests/helpers/test-transaction";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";

let fixture: Awaited<ReturnType<typeof getRlsFixture>>;

beforeAll(
  async () => {
    fixture = await getRlsFixture();
  },
  { timeout: 30_000 },
);
afterAll(async () => {
  await releaseRlsFixture();
});

test("organization removal clears only the departing member's presence and rejoining starts unreported", async () => {
  const { testDb: db } = fixture;
  const organizationId = mintAuthProviderId<"organization">();
  const otherOrganizationId = mintAuthProviderId<"organization">();
  const actorUserId = mintAuthProviderId<"user">();
  const userId = mintAuthProviderId<"user">();
  const memberId = Bun.randomUUIDv7();
  const desktopId = Bun.randomUUIDv7();
  const scopedDb = async <T>(run: (tx: Transaction) => Promise<T>) =>
    await db.transaction(async (tx) => await run(testTransaction(tx)));
  const readPresence = async () => {
    const result = await readEndpoint.handler(
      createTestHandlerContext<Parameters<typeof readEndpoint.handler>[0]>({
        audit: NO_AUDIT,
        safeDb: NO_DB,
        scopedDb,
        user: { id: userId },
        session: { activeOrganizationId: organizationId },
      }),
    );
    expect(result).not.toBeInstanceOf(HttpStatusResponse);
    if (result instanceof HttpStatusResponse) {
      return panic(`Expected presence success, received status ${result.code}`);
    }
    return result;
  };
  await db.insert(user).values(
    [actorUserId, userId].map((id) => ({
      id,
      name: "Presence member",
      email: `${id}@example.test`,
    })),
  );
  try {
    await db.insert(organization).values(
      [organizationId, otherOrganizationId].map((id) => ({
        id,
        name: "Presence organization",
        slug: id,
        createdAt: new Date(),
      })),
    );
    await Promise.all(
      [organizationId, otherOrganizationId].map(
        async (id) =>
          await recordNewOrganizationAccessState(db, {
            organizationId: id,
            now: new Date(),
          }),
      ),
    );
    await db.insert(member).values([
      {
        id: memberId,
        organizationId,
        userId,
        role: "member",
        createdAt: new Date(),
      },
      {
        id: Bun.randomUUIDv7(),
        organizationId,
        userId: actorUserId,
        role: "owner",
        createdAt: new Date(),
      },
      {
        id: Bun.randomUUIDv7(),
        organizationId: otherOrganizationId,
        userId,
        role: "member",
        createdAt: new Date(),
      },
    ]);
    const settingsOwners = [
      { organizationId, userId },
      { organizationId, userId: actorUserId },
      { organizationId: otherOrganizationId, userId },
    ];
    await Promise.all(
      settingsOwners.map(
        async (owner) =>
          await createScopedDb(
            markRlsDatabase(db),
            [],
            owner.organizationId,
            owner.userId,
          )(async (tx) => {
            await tx.insert(billingDraftUserSettings).values({
              ...owner,
              preference: "Keep my billing preference",
              consentAt: new Date(),
            });
          }),
      ),
    );
    const report = {
      desktopId,
      version: "1.0.0",
      protocol: DESKTOP_HANDOFF_MIN_SUPPORTED_PROTOCOL,
    };
    await Promise.all(
      [
        { organizationId, userId },
        { organizationId, userId: actorUserId },
        { organizationId: otherOrganizationId, userId },
      ].map(
        async (owner) =>
          await reportDesktopPresence({ scopedDb, ...owner, report }),
      ),
    );
    await reportDesktopPresence({
      scopedDb,
      organizationId,
      userId,
      report: { ...report, desktopId: Bun.randomUUIDv7() },
    });
    expect((await readPresence()).type).toBe("current");
    await scopedDb(
      async (tx) =>
        await removeOrganizationMemberInTransaction(tx, {
          organizationId,
          memberId,
          userId,
          actor: { type: "user", userId: actorUserId },
        }),
    );
    const remainingSettings = await Promise.all(
      settingsOwners.map(
        async (owner) =>
          await createScopedDb(
            markRlsDatabase(db),
            [],
            owner.organizationId,
            owner.userId,
          )(async (tx) => await tx.$count(billingDraftUserSettings)),
      ),
    );
    expect(remainingSettings).toEqual([0, 1, 1]);
    expect(
      await db.$count(
        desktopPresence,
        and(
          eq(desktopPresence.organizationId, organizationId),
          eq(desktopPresence.userId, userId),
        ),
      ),
    ).toBe(0);
    expect(
      await db.$count(desktopPresence, eq(desktopPresence.userId, actorUserId)),
    ).toBe(1);
    expect(
      await db.$count(
        desktopPresence,
        eq(desktopPresence.organizationId, otherOrganizationId),
      ),
    ).toBe(1);
    await letRemovedMemberReturn(db, { organizationId, userId });
    await db.insert(member).values({
      id: Bun.randomUUIDv7(),
      organizationId,
      userId,
      role: "member",
      createdAt: new Date(),
    });
    expect(await readPresence()).toEqual({ type: "none" });
    await reportDesktopPresence({ scopedDb, organizationId, userId, report });
    expect((await readPresence()).type).toBe("current");
  } finally {
    await deleteOrganizationsForTest(db, [organizationId]);
    await deleteOrganizationsForTest(db, [otherOrganizationId]);
    await db.delete(user).where(eq(user.id, userId));
    await db.delete(user).where(eq(user.id, actorUserId));
  }
});
