import { panic } from "better-result";
import { inArray } from "drizzle-orm";

import type { createTestState } from "@stll/test-state";

import { member, organization, user } from "@/api/db/auth-schema";
import {
  ORGANIZATION_ACCESS_STATE,
  organizationAccessStates,
  workspaceMembers,
  workspaces,
} from "@/api/db/schema";
import { createSafeDb, createScopedDb, markRlsDatabase } from "@/api/db/scoped";
import type { env } from "@/api/env";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { LEGAL_LISTS_FEATURE_ID } from "@/api/lib/feature-access/registry";
import { withGatedTestClients } from "@/api/tests/gated-test-database";
import { auditRecorderDouble } from "@/api/tests/helpers/audit-recorder-double";
import {
  mintAuthProviderId,
  mintAuthProviderIdValue,
} from "@/api/tests/helpers/auth-provider-id";
import {
  grantedFeatureSnapshot,
  organizationFeatureGrants,
} from "@/api/tests/helpers/feature-grants";
import { deleteOrganizationsForTest } from "@/api/tests/helpers/organization-deletion";

type FeatureId = Parameters<typeof grantedFeatureSnapshot>[1][number];
type ListTestState = ReturnType<typeof createTestState<typeof env>>;

const CREATED_AT = new Date("2026-01-05T09:00:00Z");

const seedFixture = async (
  openClient: Parameters<
    Parameters<typeof withGatedTestClients>[1]
  >[0]["openClient"],
  features: readonly FeatureId[],
) => {
  const captured: { query: string; params: unknown[] }[] = [];
  const db = markRlsDatabase(
    openClient({
      logger: {
        logQuery: (query, params) => {
          captured.push({ query, params });
        },
      },
    }).db,
  );
  const seedMatter = async (
    people: readonly { name: string; email: string }[],
  ) => {
    const organizationId = mintAuthProviderId<"organization">();
    const workspaceId = createSafeId<"workspace">();
    const users = people.map((person) => ({
      ...person,
      id: mintAuthProviderId<"user">(),
    }));
    await db.insert(organization).values({
      id: organizationId,
      name: "List fixture",
      slug: organizationId,
      createdAt: CREATED_AT,
    });
    // An organization of several people needs one.
    await db.insert(organizationAccessStates).values({
      organizationId,
      state: ORGANIZATION_ACCESS_STATE.selfManagedKeys,
    });
    await db
      .insert(user)
      .values(users.map((person) => ({ ...person, emailVerified: true })));
    await db.insert(member).values(
      users.map(({ id }) => ({
        id: mintAuthProviderIdValue(),
        organizationId,
        userId: id,
        role: "owner",
        createdAt: CREATED_AT,
      })),
    );
    await db.insert(workspaces).values({
      id: workspaceId,
      organizationId,
      name: "List matter",
      reference: Bun.randomUUIDv7(),
    });
    await db
      .insert(workspaceMembers)
      .values(users.map(({ id }) => ({ workspaceId, userId: id })));
    return { organizationId, workspaceId, users };
  };
  const address = () => `${Bun.randomUUIDv7()}@example.test`;
  const matter = await seedMatter([
    { name: "Anna Dvorak", email: address() },
    { name: "Boris Klein", email: address() },
    { name: " ", email: address() },
  ]);
  const other = await seedMatter([{ name: "Clara Weiss", email: address() }]);

  const audited: unknown[] = [];
  type Person = { id: SafeId<"user"> };
  /** The request of a person signed in to `scope`, addressing `matter`. */
  const context = (scope: typeof matter, { id }: Person) => ({
    audit: auditRecorderDouble((events) => {
      audited.push(...events.map(({ changes }) => changes));
    }),
    scopedDb: createScopedDb(db, [scope.workspaceId], scope.organizationId, id),
    workspaceId: matter.workspaceId,
    session: { activeOrganizationId: scope.organizationId },
    user: { id },
    safeDb: createSafeDb(db, [scope.workspaceId], scope.organizationId, id),
    featureAccessSnapshot: grantedFeatureSnapshot(
      { organizationId: scope.organizationId, userId: id },
      features,
    ),
  });
  return { db, matter, other, context, audited, captured };
};

export type ListFixture = Awaited<ReturnType<typeof seedFixture>>;

/** Two organizations with a matter each, on the gated test database. */
export const withListFixture = async (
  testState: ListTestState,
  run: (fixture: ListFixture) => Promise<void>,
  features: readonly FeatureId[] = [LEGAL_LISTS_FEATURE_ID],
) =>
  await withGatedTestClients(
    process.env["DATABASE_URL"] ?? panic("DATABASE_URL required"),
    async ({ openClient }) => {
      const fixture = await seedFixture(openClient, features);
      const { db, matter, other } = fixture;
      testState.setConfig("FEATURE_LEGAL_LISTS", true);
      testState.setConfig("API_FEATURE_ACCESS_GRANTS", {
        ...organizationFeatureGrants(matter.organizationId, features),
      });
      try {
        await run(fixture);
      } finally {
        await deleteOrganizationsForTest(db, [
          matter.organizationId,
          other.organizationId,
        ]);
        await db.delete(user).where(
          inArray(
            user.id,
            [...matter.users, ...other.users].map(({ id }) => id),
          ),
        );
      }
    },
  );

export const fixturePerson = (matter: ListFixture["matter"], index: number) =>
  matter.users.at(index) ?? panic("Fixture person missing");
