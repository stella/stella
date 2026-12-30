import { describe, expect, test } from "bun:test";
import { and, eq } from "drizzle-orm";

import { createTestClock } from "@stll/test-kit";

import { member, organization, session, user } from "@/api/db/auth-schema";
import { rootDb } from "@/api/db/root";
import { PROFESSIONAL_USE_ACCEPTANCE_SOURCE } from "@/api/db/schema";
import { recordAccountProfessionalUse } from "@/api/lib/auth/professional-use";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import {
  resolveServerStartedMember,
  type ServerStartedChatWork,
} from "@/api/lib/chat/server-started-member";
import { recordNewOrganizationAccessState } from "@/api/lib/usage/organization-access-state";
import {
  mintAuthProviderId,
  mintAuthProviderIdValue,
} from "@/api/tests/helpers/auth-provider-id";
import { deleteOrganizationsForTest } from "@/api/tests/helpers/organization-deletion";

// The member lookup reads through the root pool, so the fixture is written
// through it too.
const db = rootDb;
const databaseUrl = process.env["DATABASE_URL"];
const enabled = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";
const clock = createTestClock();

const seedMember = async ({ accepted }: { accepted: boolean }) => {
  const organizationId = mintAuthProviderId<"organization">();
  const userId = mintAuthProviderId<"user">();
  await db.insert(organization).values({
    id: organizationId,
    name: "Queued turn fixture",
    slug: organizationId,
    createdAt: new Date(clock.now()),
  });
  await recordNewOrganizationAccessState(db, {
    organizationId,
    now: new Date(clock.now()),
  });
  await db.insert(user).values({
    id: userId,
    name: "Fixture member",
    email: `${userId}@example.test`,
    emailVerified: true,
  });
  if (accepted) {
    const recorded = await recordAccountProfessionalUse({
      userId,
      source: PROFESSIONAL_USE_ACCEPTANCE_SOURCE.interactive,
    });
    expect(recorded.isOk()).toBe(true);
  }
  await db.insert(member).values({
    id: mintAuthProviderIdValue(),
    organizationId,
    userId,
    role: "member",
    createdAt: new Date(clock.now()),
  });
  return {
    organizationId,
    userId,
    cleanUp: async () => {
      await deleteOrganizationsForTest(db, [organizationId]);
      await db.delete(user).where(eq(user.id, userId));
    },
  };
};

const QUEUED_SEND = {
  type: "queued-send",
  threadId: createSafeId<"chatThread">(),
  queuedMessageId: createSafeId<"chatMessage">(),
} satisfies ServerStartedChatWork;

const resolve = async (
  owner: {
    organizationId: SafeId<"organization">;
    userId: SafeId<"user">;
  },
  work: ServerStartedChatWork = QUEUED_SEND,
) =>
  await resolveServerStartedMember({
    ...owner,
    work,
    signal: new AbortController().signal,
  });

if (!databaseUrl || !enabled) {
  describe.skip("server-started member (postgres)", () => {
    test("requires STELLA_RUN_POSTGRES_TESTS=true and DATABASE_URL", () => {});
  });
} else {
  describe("server-started member (postgres)", () => {
    test("a current member is proved again from their membership", async () => {
      const owner = await seedMember({ accepted: true });
      try {
        const resolved = await resolve(owner);
        expect(resolved.isOk()).toBe(true);
        const value = resolved.isOk() ? resolved.value : null;
        expect(value?.type).toBe("member");
        if (value?.type === "member") {
          expect(value.caller.user.id).toBe(owner.userId);
          expect(value.caller.session.activeOrganizationId).toBe(
            owner.organizationId,
          );
          // No browser session stands behind the turn.
          expect(value.caller.session.id.startsWith("chat-queue:")).toBe(true);
          expect(value.caller.session.originConsentId).toBeNull();
        }
      } finally {
        await owner.cleanUp();
      }
    });

    test("queued work still belongs to the member after the browser session expires", async () => {
      const owner = await seedMember({ accepted: true });
      try {
        await db.insert(session).values({
          id: mintAuthProviderIdValue(),
          token: mintAuthProviderIdValue(),
          userId: owner.userId,
          activeOrganizationId: owner.organizationId,
          updatedAt: new Date(0),
          expiresAt: new Date(1),
        });
        const result = await resolve(owner);
        expect(result.isOk() && result.value.type).toBe("member");
      } finally {
        await owner.cleanUp();
      }
    });

    test("a turn continued after its task stopped is the member's, from that turn", async () => {
      const owner = await seedMember({ accepted: true });
      const turnId = createSafeId<"chatTurn">();
      try {
        const resolved = await resolve(owner, {
          type: "turn-handover",
          threadId: createSafeId<"chatThread">(),
          turnId,
        });
        const value = resolved.isOk() ? resolved.value : null;
        expect(value?.type).toBe("member");
        if (value?.type === "member") {
          expect(value.caller.user.id).toBe(owner.userId);
          expect(value.caller.session.id).toBe(`chat-turn-handover:${turnId}`);
        }
      } finally {
        await owner.cleanUp();
      }
    });

    test("a chat continued after its usage limit reset is the member's, from the stopped turn", async () => {
      const owner = await seedMember({ accepted: true });
      const turnId = createSafeId<"chatTurn">();
      try {
        const resolved = await resolve(owner, {
          type: "limit-resume",
          threadId: createSafeId<"chatThread">(),
          turnId,
        });
        const value = resolved.isOk() ? resolved.value : null;
        expect(value?.type).toBe("member");
        if (value?.type === "member") {
          expect(value.caller.user.id).toBe(owner.userId);
          expect(value.caller.session.id).toBe(`chat-limit-resume:${turnId}`);
        }
      } finally {
        await owner.cleanUp();
      }
    });

    test("a member removed since queueing is refused", async () => {
      const owner = await seedMember({ accepted: true });
      try {
        await db
          .delete(member)
          .where(
            and(
              eq(member.organizationId, owner.organizationId),
              eq(member.userId, owner.userId),
            ),
          );
        const resolved = await resolve(owner);
        expect(resolved.isOk() ? resolved.value.type : "error").toBe(
          "unavailable",
        );
      } finally {
        await owner.cleanUp();
      }
    });

    test("an account that has not accepted professional use is refused", async () => {
      const owner = await seedMember({ accepted: false });
      try {
        const resolved = await resolve(owner);
        expect(resolved.isOk() ? resolved.value.type : "error").toBe(
          "unavailable",
        );
      } finally {
        await owner.cleanUp();
      }
    });
  });
}
