import { panic, TaggedError } from "better-result";
import {
  afterAll,
  beforeAll,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { and, asc, eq, sql } from "drizzle-orm";
import * as v from "valibot";

import { rejectionOf } from "@stll/property-testing/rejection";
import { STARTER_SKILLS } from "@stll/skills/starter-skills";

import {
  member,
  organizationMemberRemoval,
  organizationSsoPendingMember,
  scimUser,
  ssoProvider,
  user,
} from "@/api/db/auth-schema";
import {
  agentSkills,
  auditLogs,
  ORGANIZATION_ACCESS_STATE,
  organizationAccessStates,
  usageEntitlements,
  usagePolicies,
} from "@/api/db/schema";
import { env } from "@/api/env";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { getAuth } from "@/api/lib/auth";
import { getAuthEndpointUrl } from "@/api/lib/auth/auth-paths";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { leadingRows } from "@/api/lib/db/leading-rows";
import {
  deleteOrganizationSsoProvider,
  updateOrganizationSsoRequirement,
} from "@/api/lib/db/sso-management";
import {
  approveOrganizationSsoPendingMember,
  listOrganizationPendingSsoMembers,
  provisionSsoMemberByProviderRecord,
  provisionSsoMemberOnSignIn,
  rejectOrganizationSsoPendingMember,
  toPendingMemberSummary,
} from "@/api/lib/db/sso-provisioning";
import { LIMITS } from "@/api/lib/limits";
import { brandPersistedUserId } from "@/api/lib/safe-id-boundaries";
import { auditRecorderDouble } from "@/api/tests/helpers/audit-recorder-double";
import { mintAuthProviderId } from "@/api/tests/helpers/auth-provider-id";
import { sendAuthRequest } from "@/api/tests/helpers/auth-request";
import {
  initAgentAuthTestDb,
  releaseAgentAuthTestDb,
} from "@/api/tests/helpers/mock-agent-auth-db";
import {
  createDirectory,
  SCIM_PATCH_SCHEMA,
  scimRequest,
  userResource,
} from "@/api/tests/helpers/scim-directory";
import type { Directory } from "@/api/tests/helpers/scim-directory";
import {
  createIdentityProvider,
  fixtureOidcConfig,
  IDP_ORIGIN,
  registerProvider,
  sessionOf,
  signInWithSso,
  unique,
  verifiedClaims,
} from "@/api/tests/helpers/sso-identity-provider";
import type { TestDatabase } from "@/api/tests/security/test-utils";

// timeout: every test signs an owner in by email code and drives requests
// through the real auth stack on an in-process database.
setDefaultTimeout(120_000);

let db: TestDatabase;

beforeAll(async () => {
  db = await initAgentAuthTestDb();
});

afterAll(async () => {
  await releaseAgentAuthTestDb();
});

type Person = { userId: SafeId<"user">; email: string };

const PERSON_NAME = "Jana Malá";

const createPerson = async (domain: string): Promise<Person> => {
  const userId = mintAuthProviderId<"user">();
  const email = `person-${unique()}@${domain}`;
  await db
    .insert(user)
    .values({ id: userId, name: PERSON_NAME, email, emailVerified: true });
  return { userId, email };
};

const setMode = async (
  { organizationId }: Directory,
  provisioningMode: "admin_approval" | "jit_active",
) => {
  const saved = await updateOrganizationSsoRequirement(db, {
    organizationId,
    requirement: "optional",
    provisioningMode,
    seatLimit: null,
    recordAuditEvent: auditRecorderDouble(),
  });
  if (saved.isErr()) {
    panic(saved.error.message);
  }
};

/** The organization's one identity provider, connected on first use. */
const providerOf = async ({ organizationId }: Directory) => {
  const [existing] = await db
    .select({ id: ssoProvider.id, providerId: ssoProvider.providerId })
    .from(ssoProvider)
    .where(eq(ssoProvider.organizationId, organizationId));
  if (existing !== undefined) {
    return existing;
  }
  const created = {
    id: Bun.randomUUIDv7(),
    providerId: `sso_${unique()}`,
  };
  await db.insert(ssoProvider).values({
    ...created,
    organizationId,
    issuer: IDP_ORIGIN,
    domain: "example.test",
    oidcConfig: fixtureOidcConfig(),
  });
  return created;
};

const signIn = async (directory: Directory, { userId }: Person) =>
  await provisionSsoMemberByProviderRecord(db, {
    ssoProviderRecordId: (await providerOf(directory)).id,
    userId,
  });

/** Signs the person in under approval, and answers the request they leave. */
const askToJoin = async (directory: Directory, person: Person) => {
  await setMode(directory, "admin_approval");
  const asked = await signIn(directory, person);
  return asked.status === "pending"
    ? asked.pendingId
    : panic(`the sign-in left no request: ${asked.status}`);
};

const review = ({ organizationId, owner }: Directory, pendingId: string) => ({
  organizationId,
  pendingId,
  reviewedBy: brandPersistedUserId(owner.userId),
  recordAuditEvent: auditRecorderDouble(),
});

const membershipsOf = async (
  { organizationId }: Directory,
  userId: SafeId<"user">,
) =>
  await db
    .select({ id: member.id, role: member.role })
    .from(member)
    .where(
      and(eq(member.organizationId, organizationId), eq(member.userId, userId)),
    );

const requestsOf = async (
  { organizationId }: Directory,
  userId: SafeId<"user">,
) =>
  await db
    .select({
      name: organizationSsoPendingMember.name,
      email: organizationSsoPendingMember.email,
      reason: organizationSsoPendingMember.reason,
      status: organizationSsoPendingMember.status,
      requestedThrough: organizationSsoPendingMember.requestedThrough,
    })
    .from(organizationSsoPendingMember)
    .where(
      and(
        eq(organizationSsoPendingMember.organizationId, organizationId),
        eq(organizationSsoPendingMember.userId, userId),
      ),
    );

const removalsOf = async ({ organizationId }: Directory) =>
  await db
    .select({ userId: organizationMemberRemoval.userId })
    .from(organizationMemberRemoval)
    .where(eq(organizationMemberRemoval.organizationId, organizationId));

const skillsOf = async (
  { organizationId }: Directory,
  userId: SafeId<"user">,
) =>
  (
    await db
      .select({ slug: agentSkills.slug })
      .from(agentSkills)
      .where(
        and(
          eq(agentSkills.organizationId, organizationId),
          eq(agentSkills.userId, userId),
        ),
      )
      .orderBy(asc(agentSkills.slug))
  ).map(({ slug }) => slug);

const createdSchema = v.object({ id: v.string() });

const createInDirectory = async (directory: Directory) => {
  const response = await scimRequest(
    directory.token,
    "POST",
    "Users",
    userResource(`person-${unique()}@${directory.domain}`),
  );
  expect(response.status).toBe(201);
  const { id: scimId } = v.parse(createdSchema, await response.json());
  const [row] = await db
    .select({ userId: scimUser.userId })
    .from(scimUser)
    .where(eq(scimUser.id, scimId));
  return {
    scimId,
    userId: brandPersistedUserId(row?.userId ?? panic("no directory entry")),
  };
};

/** An administrator removes the person through the route the settings use. */
const removeByAdministrator = async (
  directory: Directory,
  userId: SafeId<"user">,
) => {
  const [membership] = await membershipsOf(directory, userId);
  const headers = directory.owner.headers();
  headers.set("content-type", "application/json");
  headers.set("origin", new URL(env.FRONTEND_URL).origin);
  const response = await sendAuthRequest(
    getAuth(),
    new Request(getAuthEndpointUrl("organization/remove-member"), {
      method: "POST",
      headers,
      body: JSON.stringify({
        organizationId: directory.organizationId,
        memberIdOrEmail: membership?.id ?? panic("no membership to remove"),
      }),
    }),
  );
  expect(response.status).toBe(200);
  expect(await membershipsOf(directory, userId)).toEqual([]);
};

const fillWithMembers = async (
  { organizationId }: Directory,
  total: number,
) => {
  const present = await db.$count(
    member,
    eq(member.organizationId, organizationId),
  );
  const people = Array.from({ length: total - present }, () => {
    const id = mintAuthProviderId<"user">();
    return { id, name: "Colleague", email: `${id}@colleagues.test` };
  });
  await db.insert(user).values(people);
  await db.insert(member).values(
    people.map(({ id }) => ({
      id: Bun.randomUUIDv7(),
      organizationId,
      userId: id,
      role: "member",
      createdAt: new Date(0),
    })),
  );
};

const fill = async (directory: Directory) => {
  await fillWithMembers(directory, LIMITS.organizationMembersCount);
};

/** A plan whose member bound the organization already meets. */
const boundByPlan = async ({ organizationId }: Directory) => {
  const evaluation = {
    state: ORGANIZATION_ACCESS_STATE.evaluationPeriod,
    evaluationStartedAt: new Date("2026-01-01T00:00:00.000Z"),
    evaluationEndsAt: new Date("2099-01-01T00:00:00.000Z"),
  };
  await db
    .insert(organizationAccessStates)
    .values({ organizationId, ...evaluation })
    .onConflictDoUpdate({
      target: organizationAccessStates.organizationId,
      set: evaluation,
    });
  const usagePolicyId = createSafeId<"usagePolicy">();
  await db.insert(usagePolicies).values({
    id: usagePolicyId,
    policyKey: `admission_${unique()}`,
    displayName: "Admission fixture",
    monthlyUsageUnits: 7,
    priceBasis: "flat",
    maxMembers: 1,
  });
  await db.insert(usageEntitlements).values({
    id: createSafeId<"usageEntitlement">(),
    organizationId,
    usagePolicyId,
    status: "active",
    seats: 1,
    currentPeriodStart: new Date("2026-01-01T00:00:00.000Z"),
    currentPeriodEnd: new Date("2099-01-01T00:00:00.000Z"),
    source: "manual",
  });
};

const ROUTES = [
  {
    route: "company sign-in",
    join: async (directory: Directory) => {
      const person = await createPerson(directory.domain);
      await setMode(directory, "jit_active");
      await signIn(directory, person);
      return person.userId;
    },
    audit: { change: "member-added", route: "company_sign_in" },
  },
  {
    route: "the directory",
    join: async (directory: Directory) =>
      (await createInDirectory(directory)).userId,
    audit: { change: "member-added", route: "directory" },
  },
  {
    route: "approval",
    join: async (directory: Directory) => {
      const person = await createPerson(directory.domain);
      const pendingId = await askToJoin(directory, person);
      (
        await approveOrganizationSsoPendingMember(
          db,
          review(directory, pendingId),
        )
      ).unwrap();
      return person.userId;
    },
    // The reviewer's decision is the entry; the settings tests assert it.
    audit: null,
  },
] as const;

describe("joining an organization", () => {
  test.each([...ROUTES])(
    "a new member starts with the starter skills and one audit entry: $route",
    async ({ join, audit }) => {
      const directory = await createDirectory("admission-start");

      const userId = await join(directory);

      const [membership, ...others] = await membershipsOf(directory, userId);
      expect(others).toEqual([]);
      expect(membership?.role).toBe("member");
      expect(await skillsOf(directory, userId)).toEqual(
        STARTER_SKILLS.map(({ slug }) => slug).toSorted(),
      );
      const entries = await db
        .select({ action: auditLogs.action, metadata: auditLogs.metadata })
        .from(auditLogs)
        .where(
          and(
            eq(auditLogs.organizationId, directory.organizationId),
            eq(
              auditLogs.resourceType,
              AUDIT_RESOURCE_TYPE.ORGANIZATION_SETTINGS,
            ),
            eq(auditLogs.resourceId, directory.organizationId),
          ),
        );
      const added = entries.filter(
        ({ metadata }) => metadata?.["change"] === "member-added",
      );
      expect(added).toEqual(
        audit === null
          ? []
          : [
              {
                action: AUDIT_ACTION.UPDATE,
                metadata: expect.objectContaining({
                  ...audit,
                  userId,
                  memberId: membership?.id,
                }),
              },
            ],
      );
    },
  );

  test("joining closes the request the person left open", async () => {
    const directory = await createDirectory("admission-request");
    const person = await createPerson(directory.domain);
    await askToJoin(directory, person);

    await setMode(directory, "jit_active");
    expect((await signIn(directory, person)).status).toBe("activated");

    expect(await membershipsOf(directory, person.userId)).toHaveLength(1);
    expect(
      await listOrganizationPendingSsoMembers(db, directory.organizationId),
    ).toEqual({ type: "complete", rows: [] });
  });

  test("a sign-in through a provider removed meanwhile leaves nothing", async () => {
    const directory = await createDirectory("admission-provider");
    const person = await createPerson(directory.domain);
    await setMode(directory, "jit_active");
    const provider = await providerOf(directory);
    await db.delete(ssoProvider).where(eq(ssoProvider.id, provider.id));

    expect(
      await provisionSsoMemberOnSignIn(db, {
        organizationId: directory.organizationId,
        userId: person.userId,
        route: { type: "company_sign_in", ssoProviderId: provider.id },
      }),
    ).toEqual({ status: "provider_removed" });
    expect(await membershipsOf(directory, person.userId)).toEqual([]);
    expect(await requestsOf(directory, person.userId)).toEqual([]);
  });
});

describe("one directory request that changes two people", () => {
  // The directory settles the people of a request in the order of their ids.
  test.each([
    { first: "removed", second: "added", returning: 1 },
    { first: "added", second: "removed", returning: 0 },
  ])("the first is $first, the second $second", async ({ returning }) => {
    const directory = await createDirectory("admission-group");
    const { organizationId, token } = directory;
    const people = await Promise.all(
      [0, 1].map(async () => {
        const email = `person-${unique()}@${directory.domain}`;
        const created = await scimRequest(
          token,
          "POST",
          "Users",
          userResource(email),
        );
        expect(created.status).toBe(201);
        const { id: scimId } = v.parse(
          v.object({ id: v.string() }),
          await created.json(),
        );
        const [row] = await db
          .select({ userId: scimUser.userId })
          .from(scimUser)
          .where(eq(scimUser.id, scimId));
        return { scimId, userId: (row ?? panic("No SCIM User")).userId };
      }),
    );
    people.sort((left, right) => (left.userId < right.userId ? -1 : 1));
    const added = people[returning] ?? panic("Nobody to add");
    const removed = people[1 - returning] ?? panic("Nobody to remove");
    // One is switched off in the directory and a member again; the other is
    // active there and has left.
    const switchedOff = await scimRequest(
      token,
      "PATCH",
      `Users/${removed.scimId}`,
      {
        schemas: [SCIM_PATCH_SCHEMA],
        Operations: [{ op: "replace", path: "active", value: false }],
      },
    );
    expect(switchedOff.status).toBeLessThan(300);
    await db.insert(member).values({
      id: Bun.randomUUIDv7(),
      organizationId,
      userId: removed.userId,
      role: "member",
      createdAt: new Date(0),
    });
    await db
      .delete(member)
      .where(
        and(
          eq(member.organizationId, organizationId),
          eq(member.userId, added.userId),
        ),
      );

    const group = await scimRequest(token, "POST", "Groups", {
      schemas: ["urn:ietf:params:scim:schemas:core:2.0:Group"],
      displayName: `group-${unique()}`,
      members: people.map(({ scimId }) => ({ value: scimId })),
    });

    expect(group.status, await group.text()).toBe(201);
    expect(
      await membershipsOf(directory, brandPersistedUserId(added.userId)),
    ).toHaveLength(1);
    expect(
      await membershipsOf(directory, brandPersistedUserId(removed.userId)),
    ).toEqual([]);
  });
});

describe("an organization without room", () => {
  test.each([
    { limit: "the most members there can be", reach: fill },
    { limit: "the plan's member bound", reach: boundByPlan },
  ])(
    "takes no further member by company sign-in: $limit",
    async ({ reach }) => {
      const directory = await createDirectory("admission-full-sign-in");
      const person = await createPerson(directory.domain);
      await setMode(directory, "jit_active");
      await reach(directory);

      expect((await signIn(directory, person)).status).toBe("pending");
      expect(await membershipsOf(directory, person.userId)).toEqual([]);
    },
  );

  test("keeps a request in the person's own name for auto-connect", async () => {
    const directory = await createDirectory("admission-full-connect");
    const person = await createPerson(directory.domain);
    await setMode(directory, "jit_active");
    await fill(directory);

    const outcome = await provisionSsoMemberOnSignIn(db, {
      organizationId: directory.organizationId,
      userId: person.userId,
      route: { type: "auto_connect" },
    });

    expect(outcome.status).toBe("pending");
    expect(await membershipsOf(directory, person.userId)).toEqual([]);
    expect(await requestsOf(directory, person.userId)).toEqual([
      {
        name: PERSON_NAME,
        email: person.email,
        reason: "member_limit_reached",
        status: "pending",
        requestedThrough: "auto_connect",
      },
    ]);
  });

  test("takes no further member from the directory", async () => {
    const directory = await createDirectory("admission-full-directory");
    await fill(directory);

    const response = await scimRequest(
      directory.token,
      "POST",
      "Users",
      userResource(`person-${unique()}@${directory.domain}`),
    );

    expect(response.status).toBe(403);
    expect(
      await db.$count(
        member,
        eq(member.organizationId, directory.organizationId),
      ),
    ).toBe(LIMITS.organizationMembersCount);
  });

  test("keeps the request open when an administrator approves it", async () => {
    const directory = await createDirectory("admission-full-approval");
    const person = await createPerson(directory.domain);
    const pendingId = await askToJoin(directory, person);
    await fill(directory);

    const approved = await approveOrganizationSsoPendingMember(
      db,
      review(directory, pendingId),
    );

    expect(approved.isErr() && approved.error.reason).toBe(
      "member_limit_reached",
    );
    expect(await membershipsOf(directory, person.userId)).toEqual([]);
    expect(await requestsOf(directory, person.userId)).toMatchObject([
      { status: "pending" },
    ]);
  });
});

describe("answering a request to join", () => {
  test("a request whose provider was removed is declined, not approved", async () => {
    const directory = await createDirectory("review-provider");
    const person = await createPerson(directory.domain);
    const pendingId = await askToJoin(directory, person);
    const { providerId } = await providerOf(directory);
    (
      await deleteOrganizationSsoProvider(db, {
        organizationId: directory.organizationId,
        providerId,
        recordAuditEvent: auditRecorderDouble(),
      })
    ).unwrap();

    const approved = await approveOrganizationSsoPendingMember(
      db,
      review(directory, pendingId),
    );

    expect(approved.isErr() && approved.error.reason).toBe("provider_removed");
    expect(await membershipsOf(directory, person.userId)).toEqual([]);
    (
      await rejectOrganizationSsoPendingMember(db, review(directory, pendingId))
    ).unwrap();
  });

  test("a request stored before the route was recorded stays approvable", async () => {
    const directory = await createDirectory("review-earlier");
    const person = await createPerson(directory.domain);
    const pendingId = await askToJoin(directory, person);
    await db
      .update(organizationSsoPendingMember)
      .set({ requestedThrough: null, ssoProviderId: null })
      .where(eq(organizationSsoPendingMember.id, pendingId));

    (
      await approveOrganizationSsoPendingMember(
        db,
        review(directory, pendingId),
      )
    ).unwrap();

    expect(await membershipsOf(directory, person.userId)).toHaveLength(1);
  });

  test.each([
    { answer: "approve", act: approveOrganizationSsoPendingMember },
    { answer: "decline", act: rejectOrganizationSsoPendingMember },
  ])(
    "someone who is no administrator any more cannot $answer it",
    async ({ act }) => {
      const directory = await createDirectory("review-reviewer");
      const person = await createPerson(directory.domain);
      const pendingId = await askToJoin(directory, person);
      const former = await createPerson(directory.domain);
      const reviewedBy = { ...review(directory, pendingId) };
      reviewedBy.reviewedBy = former.userId;

      const asOutsider = await act(db, reviewedBy);
      await db.insert(member).values({
        id: Bun.randomUUIDv7(),
        organizationId: directory.organizationId,
        userId: former.userId,
        role: "member",
        createdAt: new Date(0),
      });
      const asMember = await act(db, reviewedBy);

      for (const answered of [asOutsider, asMember]) {
        expect(answered.isErr() && answered.error.reason).toBe(
          "reviewer_not_allowed",
        );
      }
      expect(await membershipsOf(directory, person.userId)).toEqual([]);
      expect(await requestsOf(directory, person.userId)).toMatchObject([
        { status: "pending" },
      ]);
    },
  );
});

class AuditUnavailable extends TaggedError("AuditUnavailable")<{
  message: string;
}> {}

describe("after an administrator removed someone", () => {
  test("an unrelated change in the directory does not add them again", async () => {
    const directory = await createDirectory("removal-directory");
    const { scimId, userId } = await createInDirectory(directory);
    expect(await membershipsOf(directory, userId)).toHaveLength(1);
    await removeByAdministrator(directory, userId);

    const changed = await scimRequest(
      directory.token,
      "PATCH",
      `Users/${scimId}`,
      {
        schemas: [SCIM_PATCH_SCHEMA],
        Operations: [
          { op: "replace", path: "displayName", value: "Jana Nová" },
        ],
      },
    );

    expect(changed.status).toBe(200);
    expect(await membershipsOf(directory, userId)).toEqual([]);
    expect(await requestsOf(directory, userId)).toMatchObject([
      { status: "pending" },
    ]);
  });

  test("the next company sign-in asks for approval, also under automatic joining", async () => {
    const directory = await createDirectory("removal-sign-in");
    const person = await createPerson(directory.domain);
    await setMode(directory, "jit_active");
    expect((await signIn(directory, person)).status).toBe("activated");
    await removeByAdministrator(directory, person.userId);

    expect((await signIn(directory, person)).status).toBe("pending");
    expect(await membershipsOf(directory, person.userId)).toEqual([]);
  });

  test("automatic joining by domain asks for approval as well", async () => {
    const directory = await createDirectory("removal-connect");
    const person = await createPerson(directory.domain);
    await setMode(directory, "jit_active");
    const connect = async () =>
      await provisionSsoMemberOnSignIn(db, {
        organizationId: directory.organizationId,
        userId: person.userId,
        route: { type: "auto_connect" },
      });
    expect((await connect()).status).toBe("activated");
    await removeByAdministrator(directory, person.userId);

    expect((await connect()).status).toBe("pending");
    expect(await membershipsOf(directory, person.userId)).toEqual([]);
    expect(await requestsOf(directory, person.userId)).toMatchObject([
      { status: "pending", requestedThrough: "auto_connect" },
    ]);
  });

  test("an approval lets them back in, and later sign-ins find them a member", async () => {
    const directory = await createDirectory("removal-approval");
    const person = await createPerson(directory.domain);
    await setMode(directory, "jit_active");
    await signIn(directory, person);
    await removeByAdministrator(directory, person.userId);
    const asked = await signIn(directory, person);
    const pendingId =
      asked.status === "pending"
        ? asked.pendingId
        : panic(`the sign-in left no request: ${asked.status}`);

    (
      await approveOrganizationSsoPendingMember(
        db,
        review(directory, pendingId),
      )
    ).unwrap();

    expect(await membershipsOf(directory, person.userId)).toHaveLength(1);
    expect((await signIn(directory, person)).status).toBe("already_member");
  });

  test("the administrator who decides sees who removed them and when", async () => {
    const directory = await createDirectory("removal-shown");
    const person = await createPerson(directory.domain);
    await setMode(directory, "jit_active");
    await signIn(directory, person);
    await removeByAdministrator(directory, person.userId);
    await signIn(directory, person);

    const [owner] = await db
      .select({ name: user.name })
      .from(user)
      .where(eq(user.id, directory.owner.userId));
    expect(
      leadingRows(
        await listOrganizationPendingSsoMembers(db, directory.organizationId),
      ).map(toPendingMemberSummary),
    ).toMatchObject([
      {
        userId: person.userId,
        reason: "admin_approval",
        removal: { removedAt: expect.any(String), removedByName: owner?.name },
      },
    ]);
  });

  test("an approval that is refused leaves them out", async () => {
    const directory = await createDirectory("removal-refused");
    const person = await createPerson(directory.domain);
    await setMode(directory, "jit_active");
    await signIn(directory, person);
    await removeByAdministrator(directory, person.userId);
    const asked = await signIn(directory, person);
    const pendingId =
      asked.status === "pending"
        ? asked.pendingId
        : panic(`the sign-in left no request: ${asked.status}`);
    await fill(directory);

    const approved = await approveOrganizationSsoPendingMember(
      db,
      review(directory, pendingId),
    );

    expect(approved.isErr() && approved.error.reason).toBe(
      "member_limit_reached",
    );
    expect(await membershipsOf(directory, person.userId)).toEqual([]);
    expect(await removalsOf(directory)).toEqual([{ userId: person.userId }]);
  });

  test("the directory asks once, and a declined request stays declined", async () => {
    const directory = await createDirectory("removal-asked-once");
    const { scimId, userId } = await createInDirectory(directory);
    await removeByAdministrator(directory, userId);
    const change = async (value: string) =>
      (
        await scimRequest(directory.token, "PATCH", `Users/${scimId}`, {
          schemas: [SCIM_PATCH_SCHEMA],
          Operations: [{ op: "replace", path: "displayName", value }],
        })
      ).status;
    expect(await change("Jana Nová")).toBe(200);
    const [asked] = leadingRows(
      await listOrganizationPendingSsoMembers(db, directory.organizationId),
    );
    (
      await rejectOrganizationSsoPendingMember(
        db,
        review(directory, asked?.id ?? panic("the directory did not ask")),
      )
    ).unwrap();

    expect(await change("Jana Novotná")).toBe(200);

    expect(await requestsOf(directory, userId)).toMatchObject([
      { status: "rejected", requestedThrough: "directory" },
    ]);
    expect(await membershipsOf(directory, userId)).toEqual([]);
  });

  test("whoever the directory removes may come back through it", async () => {
    const directory = await createDirectory("removal-by-directory");
    const { scimId, userId } = await createInDirectory(directory);
    const setActive = async (value: boolean) =>
      (
        await scimRequest(directory.token, "PATCH", `Users/${scimId}`, {
          schemas: [SCIM_PATCH_SCHEMA],
          Operations: [{ op: "replace", path: "active", value }],
        })
      ).status;

    expect(await setActive(false)).toBe(200);
    expect(await membershipsOf(directory, userId)).toEqual([]);
    expect(await removalsOf(directory)).toEqual([]);
    expect(await setActive(true)).toBe(200);
    expect(await membershipsOf(directory, userId)).toHaveLength(1);
  });

  test("the database takes no membership a server writes without the administrator's decision", async () => {
    const directory = await createDirectory("removal-insert");
    const person = await createPerson(directory.domain);
    await setMode(directory, "jit_active");
    await signIn(directory, person);
    await removeByAdministrator(directory, person.userId);

    const refused = await rejectionOf(
      db.insert(member).values({
        id: Bun.randomUUIDv7(),
        organizationId: directory.organizationId,
        userId: person.userId,
        role: "member",
        createdAt: new Date(0),
      }),
    );

    expect(refused).toMatchObject({
      cause: { constraint: "member_organization_removal" },
    });
    expect(await membershipsOf(directory, person.userId)).toEqual([]);
  });

  test("a company sign-in whose membership the database refuses signs the person in without the organization", async () => {
    const directory = await createDirectory("removal-unseen");
    await setMode(directory, "jit_active");
    const domain = `removal-unseen-${unique()}.test`;
    const { providerId } = await registerProvider(
      db,
      directory.organizationId,
      [domain],
    );
    const email = `person-${unique()}@${domain}`;
    const idp = await createIdentityProvider();
    const claims = verifiedClaims(`removal-unseen-${unique()}`, email);
    // The server reads no record, and the database holds one when it inserts.
    await db.execute(sql`
      CREATE FUNCTION test_removal_unseen() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        INSERT INTO organization_member_removal (organization_id, user_id, removed_at)
        VALUES (NEW.organization_id, NEW.user_id, now());
        RETURN NEW;
      END;
      $$`);
    await db.execute(sql`
      CREATE TRIGGER test_removal_unseen BEFORE INSERT ON member
      FOR EACH ROW EXECUTE FUNCTION test_removal_unseen()`);

    try {
      // Better Auth has committed the session before the membership is written,
      // so the person is signed in, as somebody without this organization.
      const answer = await signInWithSso(idp, providerId, claims);
      const session = await sessionOf(answer.cookieHeader());
      expect(session?.user.email).toBe(email);
      expect(session?.session.activeOrganizationId ?? null).toBeNull();
      const opened = await answer.send(
        new Request(getAuthEndpointUrl("organization/set-active"), {
          method: "POST",
          headers: {
            "content-type": "application/json",
            origin: new URL(env.FRONTEND_URL).origin,
          },
          body: JSON.stringify({ organizationId: directory.organizationId }),
        }),
      );
      expect(opened.status).toBe(403);
      const after = await sessionOf(answer.cookieHeader());
      expect(after?.session.activeOrganizationId ?? null).toBeNull();
    } finally {
      await db.execute(sql`DROP TRIGGER test_removal_unseen ON member`);
      await db.execute(sql`DROP FUNCTION test_removal_unseen()`);
    }

    const [person] = await db
      .select({ id: user.id })
      .from(user)
      .where(eq(user.email, email));
    const userId = brandPersistedUserId(
      person?.id ?? panic("No account was created"),
    );
    expect(await membershipsOf(directory, userId)).toEqual([]);

    // Nothing but the refused membership stood in the way.
    const again = await signInWithSso(idp, providerId, claims);
    expect(again.location.searchParams.get("error")).toBeNull();
    expect(await membershipsOf(directory, userId)).toHaveLength(1);
  });
});

describe("a membership whose audit entry cannot be written", () => {
  const recordAuditEvent = async () => {
    await Promise.reject(
      new AuditUnavailable({ message: "the audit entry was refused" }),
    );
  };

  test("is not kept when it came by approval", async () => {
    const directory = await createDirectory("audit-approval");
    const person = await createPerson(directory.domain);
    const pendingId = await askToJoin(directory, person);

    expect(
      await rejectionOf(
        approveOrganizationSsoPendingMember(db, {
          ...review(directory, pendingId),
          recordAuditEvent,
        }),
      ),
    ).toBeInstanceOf(AuditUnavailable);

    expect(await membershipsOf(directory, person.userId)).toEqual([]);
    expect(await skillsOf(directory, person.userId)).toEqual([]);
    expect(await requestsOf(directory, person.userId)).toMatchObject([
      { status: "pending" },
    ]);
  });

  test("is not kept when it came by auto-connect", async () => {
    const directory = await createDirectory("audit-connect");
    const person = await createPerson(directory.domain);
    await setMode(directory, "jit_active");

    expect(
      await rejectionOf(
        provisionSsoMemberOnSignIn(db, {
          organizationId: directory.organizationId,
          userId: person.userId,
          route: { type: "auto_connect" },
          recordOutcome: recordAuditEvent,
        }),
      ),
    ).toBeInstanceOf(AuditUnavailable);

    expect(await membershipsOf(directory, person.userId)).toEqual([]);
    expect(await skillsOf(directory, person.userId)).toEqual([]);
  });
});
