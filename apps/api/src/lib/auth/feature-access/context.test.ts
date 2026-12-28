import { panic } from "better-result";
import { afterAll, expect, test } from "bun:test";

import { dbClock } from "@stll/test-kit/db";
import { createTestState } from "@stll/test-state";

import { member, user } from "@/api/db/auth-schema";
import { featureEnrolments } from "@/api/db/schema";
import { resolveScopedFeatureIds } from "@/api/db/scoped-feature-access";
import { env } from "@/api/env";
import {
  resolveFeatureAccess,
  resolveFeatureAccessSnapshot,
} from "@/api/lib/auth/feature-access/context";
import type { SafeId } from "@/api/lib/branded-types";
import { LEGAL_LISTS_FEATURE_ID } from "@/api/lib/feature-access/registry";
import type { FeatureRegistry } from "@/api/lib/feature-access/registry";
import {
  mintAuthProviderId,
  mintAuthProviderIdValue,
} from "@/api/tests/helpers/auth-provider-id";
import {
  transactionDouble,
  transactionScopedDb,
} from "@/api/tests/helpers/test-transaction";
import {
  createTestIds,
  setupRlsTestData,
} from "@/api/tests/security/rls-helpers";
import { getTestDb, releaseTestDb } from "@/api/tests/security/test-utils";
import type { TestDatabase } from "@/api/tests/security/test-utils";

const testState = createTestState({ file: import.meta.path, config: env });

const ids = createTestIds();
const organizationId = ids.orgA;

const NAMED = "fixture-named";
const FIRM = "fixture-firm";
/** Enrolments are stored by name, so this feature is a registered one. */
const SELF_SERVE = "time-billing";
const registry = {
  [NAMED]: { enrolment: "invitation" },
  [FIRM]: { enrolment: "invitation" },
  [SELF_SERVE]: { enrolment: "self-serve" },
} as const satisfies FeatureRegistry;

const NOTHING = { [NAMED]: "hidden", [FIRM]: "hidden", [SELF_SERVE]: "hidden" };

let database: TestDatabase;

// timeout: migrates and seeds the shared test database on a first run.
testState.beforeAll(async () => {
  database = await getTestDb();
  await setupRlsTestData(database, ids);
}, 30_000);

afterAll(async () => {
  await releaseTestDb();
});

type Person = { userId: SafeId<"user">; email: string };

type NewPersonOptions = {
  memberOf?: SafeId<"organization">[];
  emailVerified?: boolean;
  deleted?: boolean;
  /** Organizations in which they turned the self-serve feature on. */
  enrolledIn?: SafeId<"organization">[];
};

const newPerson = async ({
  memberOf = [organizationId],
  emailVerified = true,
  deleted = false,
  enrolledIn = [],
}: NewPersonOptions = {}): Promise<Person> => {
  const userId = mintAuthProviderId<"user">();
  const email = `${userId.toLowerCase()}@example.test`;
  await database.insert(user).values({
    id: userId,
    name: "Colleague",
    email,
    emailVerified,
    deletedAt: deleted ? dbClock.fromNow(-60_000) : null,
  });
  for (const memberOrganizationId of memberOf) {
    await database.insert(member).values({
      id: mintAuthProviderIdValue(),
      organizationId: memberOrganizationId,
      userId,
      role: "member",
      createdAt: dbClock.now(),
    });
  }
  for (const enrolledOrganizationId of enrolledIn) {
    await database.insert(featureEnrolments).values({
      userId,
      organizationId: enrolledOrganizationId,
      featureId: SELF_SERVE,
    });
  }
  return { userId, email };
};

/** The first feature is granted to one person, the second to the firm. */
const grantsTo = ({ email }: Person) => ({
  [NAMED]: [{ type: "member" as const, organizationId, email }],
  [FIRM]: [{ type: "organization" as const, organizationId }],
});

/** What each feature is for `person`, while `named` holds the grant. */
const featuresOf = async (person: Person, named = person) => {
  const { decisions } = await transactionScopedDb(database)(
    async (tx) =>
      await resolveFeatureAccessSnapshot({
        tx,
        organizationId,
        userId: person.userId,
        registry,
        grants: grantsTo(named),
      }),
  );
  return Object.fromEntries(
    [...decisions].map(([featureId, { status }]): [string, string] => [
      featureId,
      status,
    ]),
  );
};

/** The invitation features a database scope finds for itself for `person`. */
const invitedFeaturesOf = async ({ userId }: Person) => {
  testState.setConfig("FEATURE_LEGAL_LISTS", true);
  testState.setConfig("API_FEATURE_ACCESS_GRANTS", {
    [LEGAL_LISTS_FEATURE_ID]: [{ type: "organization", organizationId }],
  });
  return await transactionScopedDb(database)(
    async (tx) => await resolveScopedFeatureIds({ tx, organizationId, userId }),
  );
};

test("a member has what they, or their firm, were granted and what they turned on", async () => {
  const enrolled = await newPerson({ enrolledIn: [organizationId] });
  expect(await featuresOf(enrolled)).toEqual({
    [NAMED]: "enabled",
    [FIRM]: "enabled",
    [SELF_SERVE]: "enabled",
  });

  // A colleague shares only what the whole firm was granted.
  const colleague = await newPerson();
  expect(await featuresOf(colleague, enrolled)).toEqual({
    ...NOTHING,
    [FIRM]: "enabled",
  });
});

test("a feature turned on in another firm stays off in this one", async () => {
  const person = await newPerson({
    memberOf: [organizationId, ids.orgB],
    enrolledIn: [ids.orgB],
  });

  expect((await featuresOf(person))[SELF_SERVE]).toBe("hidden");
});

type WithoutFeatures = { who: string; options: NewPersonOptions };

const WITHOUT_FEATURES: WithoutFeatures[] = [
  { who: "left the firm", options: { memberOf: [ids.orgB] } },
  { who: "ended their account", options: { deleted: true } },
  { who: "never confirmed their address", options: { emailVerified: false } },
];

test.each(WITHOUT_FEATURES)(
  "someone who $who has no feature",
  async ({ options }) => {
    const person = await newPerson({
      enrolledIn: [organizationId],
      ...options,
    });

    expect(await featuresOf(person)).toEqual(NOTHING);
    expect(await invitedFeaturesOf(person)).toEqual([]);
  },
);

test("a database scope without a snapshot has the features the firm was granted", async () => {
  expect(await invitedFeaturesOf(await newPerson())).toEqual([
    LEGAL_LISTS_FEATURE_ID,
  ]);
});

test("an unknown feature is hidden from a member who has every other one", async () => {
  const person = await newPerson({ enrolledIn: [organizationId] });
  const accessTo = async (featureId: string) =>
    await transactionScopedDb(database)(
      async (tx) =>
        await resolveFeatureAccess({
          tx,
          organizationId,
          userId: person.userId,
          featureId,
          registry,
          grants: grantsTo(person),
        }),
    );

  expect(await accessTo(NAMED)).toMatchObject({ status: "enabled" });
  expect(await accessTo("unknown-feature")).toEqual({ status: "hidden" });
});

test("without a person, or without features, nobody is looked up", async () => {
  const tx = transactionDouble({ select: () => panic("Nobody to look up") });
  const grants = {
    [FIRM]: [{ type: "organization" as const, organizationId }],
  };

  const nobody = await resolveFeatureAccessSnapshot({
    tx,
    organizationId,
    userId: null,
    registry,
    grants,
  });
  expect([...nobody.decisions.values()]).toEqual(
    Object.keys(registry).map(() => ({ status: "hidden" })),
  );

  const nothing = await resolveFeatureAccessSnapshot({
    tx,
    organizationId,
    userId: ids.userA1,
    registry: {},
    grants: {},
  });
  expect(nothing.decisions.size).toBe(0);
});
