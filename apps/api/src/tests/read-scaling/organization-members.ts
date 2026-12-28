import { sql } from "drizzle-orm";

import { member, session, user } from "@/api/db/auth-schema";
import { mintAuthProviderId } from "@/api/tests/helpers/auth-provider-id";
import type { seedEntityReadScaling } from "@/api/tests/read-scaling/entity-fixture";

type ReadFixture = Awaited<ReturnType<typeof seedEntityReadScaling>>;

const seeded = new WeakMap<ReadFixture, Promise<void>>();

/**
 * The fixture's organization with its user as owner and `size` more members,
 * on the fixture's own connection, where its session-local tables live. The
 * organization readers are measured on that connection, so they read the
 * population they are measured against. Seeded once per fixture.
 */
export const seedOrganizationMembers = async (
  fixture: ReadFixture,
): Promise<void> => {
  const existing = seeded.get(fixture);
  if (existing !== undefined) {
    await existing;
    return;
  }
  const seeding = (async () => {
    const memberUserIds = Array.from({ length: fixture.size }, () =>
      mintAuthProviderId<"user">(),
    );
    await fixture.db.insert(user).values(
      memberUserIds.map((id, index) => ({
        id,
        name: `Scaling member ${index}`,
        email: `${id}@example.test`,
        emailVerified: true,
      })),
    );
    await fixture.db.insert(member).values(
      [
        { userId: fixture.userId, role: "owner" },
        ...memberUserIds.map((userId) => ({ userId, role: "member" })),
      ].map(({ userId, role }) => ({
        id: Bun.randomUUIDv7(),
        organizationId: fixture.organizationId,
        userId,
        role,
        createdAt: sql`now()`,
      })),
    );
  })();
  seeded.set(fixture, seeding);
  await seeding;
};

/** A live browser session of the fixture's user, for a member lookup to read. */
export const seedMemberSession = async (
  fixture: ReadFixture,
): Promise<string> => {
  const sessionId = Bun.randomUUIDv7();
  await fixture.db.insert(session).values({
    id: sessionId,
    token: sessionId,
    userId: fixture.userId,
    activeOrganizationId: fixture.organizationId,
    updatedAt: sql`now()`,
    expiresAt: sql`now() + interval '1 day'`,
  });
  return sessionId;
};
