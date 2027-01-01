import { eq, inArray } from "drizzle-orm";

import { member, organization, user } from "@/api/db/auth-schema";
import {
  accountAuditLogs,
  auditLogs,
  ORGANIZATION_ACCESS_STATE,
  organizationAccessStates,
} from "@/api/db/schema";
import type { SafeId } from "@/api/lib/branded-types";
import { withGatedTestClients } from "@/api/tests/gated-test-database";
import { mintAuthProviderId } from "@/api/tests/helpers/auth-provider-id";
import {
  initAgentAuthTestDb,
  releaseAgentAuthTestDb,
} from "@/api/tests/helpers/mock-agent-auth-db";
import { deleteOrganizationsForTest } from "@/api/tests/helpers/organization-deletion";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import type { TestDatabase } from "@/api/tests/security/test-utils";

type Person = {
  organizationId: SafeId<"organization">;
  userId: SafeId<"user">;
};

/** Two firms, each with an owner; the first one also has a lawyer. */
const seedFirms = async (db: TestDatabase) => {
  const first = mintAuthProviderId<"organization">();
  const second = mintAuthProviderId<"organization">();
  const people = {
    owner: { organizationId: first, userId: mintAuthProviderId<"user">() },
    lawyer: { organizationId: first, userId: mintAuthProviderId<"user">() },
    neighbour: { organizationId: second, userId: mintAuthProviderId<"user">() },
  } satisfies Record<string, Person>;
  const createdAt = new Date();
  const slugs = {
    first: `first-${first}`.toLowerCase(),
    second: `second-${second}`.toLowerCase(),
  };
  await db.insert(user).values(
    Object.values(people).map((person) => ({
      id: person.userId,
      name: "Example Person",
      email: `${person.userId}@example.test`,
      emailVerified: true,
      createdAt,
      updatedAt: createdAt,
    })),
  );
  await db.insert(organization).values([
    { id: first, name: "First firm", slug: slugs.first, createdAt },
    { id: second, name: "Second firm", slug: slugs.second, createdAt },
  ]);
  await db.insert(organizationAccessStates).values(
    [first, second].map((id) => ({
      organizationId: id,
      state: ORGANIZATION_ACCESS_STATE.selfManagedKeys,
    })),
  );
  await db.insert(member).values(
    Object.entries(people).map(([name, person]) => ({
      id: Bun.randomUUIDv7(),
      ...person,
      role: name === "lawyer" ? "member" : "owner",
      createdAt,
    })),
  );

  /** The organizations a person belongs to, as the switcher lists them. */
  const memberships = async (who: Person) =>
    new Set(
      await db
        .select({
          id: organization.id,
          name: organization.name,
          slug: organization.slug,
          role: member.role,
        })
        .from(member)
        .innerJoin(organization, eq(organization.id, member.organizationId))
        .where(eq(member.userId, who.userId)),
    );
  const organizationEvents = async () =>
    await db
      .select({
        userId: auditLogs.userId,
        action: auditLogs.action,
        resourceId: auditLogs.resourceId,
        changes: auditLogs.changes,
      })
      .from(auditLogs)
      .where(inArray(auditLogs.organizationId, [first, second]));
  const accountEvents = async (who: Person) =>
    await db
      .select({
        eventType: accountAuditLogs.eventType,
        resourceId: accountAuditLogs.resourceId,
      })
      .from(accountAuditLogs)
      .where(eq(accountAuditLogs.userId, who.userId));
  return {
    db,
    people,
    slugs,
    memberships,
    organizationEvents,
    accountEvents,
  };
};

/** Runs `exercise` with the account database backed by the in-process Postgres. */
export const withFirms = async (
  exercise: (firms: Awaited<ReturnType<typeof seedFirms>>) => Promise<void>,
) => {
  const db = await initAgentAuthTestDb();
  try {
    await exercise(await seedFirms(db));
  } finally {
    await releaseAgentAuthTestDb();
  }
};

/** The same firms in the migrated Postgres the handlers reach themselves,
 *  seeded and read back over a connection of their own. */
export const withPostgresFirms = async (
  databaseUrl: string,
  exercise: (firms: Awaited<ReturnType<typeof seedFirms>>) => Promise<void>,
) =>
  await withGatedTestClients(databaseUrl, async ({ openClient }) => {
    const { db } = openClient({ max: 1 });
    const firms = await seedFirms(asTestRaw<TestDatabase>(db));
    const people = Object.values(firms.people);
    try {
      await exercise(firms);
    } finally {
      await deleteOrganizationsForTest(db, [
        ...new Set(people.map(({ organizationId }) => organizationId)),
      ]);
      await db.delete(user).where(
        inArray(
          user.id,
          people.map(({ userId }) => userId),
        ),
      );
    }
  });
