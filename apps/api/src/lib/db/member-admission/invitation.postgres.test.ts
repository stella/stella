import { panic } from "better-result";
import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { and, eq, sql } from "drizzle-orm";

import { waitForExternalState } from "@stll/property-testing/external-state";
import { createTestClock } from "@stll/test-kit";

import {
  invitation,
  member,
  organizationSsoPolicy,
  session,
  user,
} from "@/api/db/auth-schema";
import { rootDb } from "@/api/db/root";
import { searchHistoryEntries, searchHistoryOwners } from "@/api/db/schema";
import { env } from "@/api/env";
import { envBase } from "@/api/env-base";
import {
  assertUserIsNotSoleOrgOwner,
  deleteSearchHistory,
  revokeAuthCredentialsAndInvitations,
} from "@/api/lib/account-deletion-steps";
import { getAuth } from "@/api/lib/auth";
import { getAuthEndpointUrl } from "@/api/lib/auth/auth-paths";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { lockAccountRow } from "@/api/lib/db/account-row";
import { withAggregateTransaction } from "@/api/lib/db/aggregate-lock";
import {
  admitMember,
  lockAdmission,
} from "@/api/lib/db/member-admission/admit-member";
import { LIMITS } from "@/api/lib/limits";
import { brandPersistedOrganizationId } from "@/api/lib/safe-id-boundaries";
import { withGatedTestClients } from "@/api/tests/gated-test-database";
import type { GatedTestDb } from "@/api/tests/gated-test-database";
import {
  mintAuthProviderId,
  mintAuthProviderIdValue,
} from "@/api/tests/helpers/auth-provider-id";
import { sendAuthRequest } from "@/api/tests/helpers/auth-request";
import {
  createHumanSession,
  signInHuman,
} from "@/api/tests/helpers/human-session";
import type { HumanBrowser } from "@/api/tests/helpers/human-session";
import { deleteOrganizationsForTest } from "@/api/tests/helpers/organization-deletion";

const databaseUrl = process.env["DATABASE_URL"];
const runPostgresTests = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";

// timeout: real email-code sign-ins and organization writes on Postgres.
setDefaultTimeout(120_000);

const clock = createTestClock();
const organizationIds = new Set<string>();
const colleagueIds = new Set<SafeId<"user">>();

afterAll(async () => {
  for (const id of organizationIds) {
    await deleteOrganizationsForTest(rootDb, [id]);
  }
  for (const id of colleagueIds) {
    await rootDb.delete(user).where(eq(user.id, id));
  }
});

const createFirm = async () => {
  const { browser, organizationId } = await createHumanSession({
    email: `owner-${Bun.randomUUIDv7()}@stella.dev`,
    orgName: "Invitations",
    orgSlugPrefix: "invitations",
  });
  organizationIds.add(organizationId);
  return {
    owner: browser,
    organizationId: brandPersistedOrganizationId(organizationId),
  };
};

type Firm = Awaited<ReturnType<typeof createFirm>>;

const post = async (browser: HumanBrowser, path: string, body: object) =>
  await sendAuthRequest(
    getAuth(),
    new Request(getAuthEndpointUrl(path), {
      method: "POST",
      headers: {
        cookie: browser.cookieHeader(),
        "content-type": "application/json",
        origin: new URL(env.FRONTEND_URL).origin,
      },
      body: JSON.stringify(body),
    }),
  );

/** A signed-in person with an open invitation. */
const invitePerson = async ({ owner, organizationId }: Firm) => {
  const person = await signInHuman(`invited-${Bun.randomUUIDv7()}@stella.dev`);
  const invited = await post(owner, "organization/invite-member", {
    organizationId,
    email: person.email,
    role: "member",
  });
  expect(invited.status).toBe(200);
  const [row] = await rootDb
    .select({ id: invitation.id })
    .from(invitation)
    .where(eq(invitation.email, person.email));
  return {
    person,
    invitationId: row?.id ?? panic("The invitation was not stored"),
  };
};

type Invited = Awaited<ReturnType<typeof invitePerson>>;

/** A signed-in person who belongs to the firm already. */
const addColleague = async (
  { organizationId }: Firm,
  role: "owner" | "admin",
) => {
  const colleague = await signInHuman(
    `colleague-${Bun.randomUUIDv7()}@stella.dev`,
  );
  await rootDb.insert(member).values({
    id: mintAuthProviderIdValue(),
    organizationId,
    userId: colleague.userId,
    role,
    createdAt: new Date(clock.now()),
  });
  return colleague;
};

/** Members who never sign in, to reach a member limit. */
const addColleagues = async ({ organizationId }: Firm, total: number) => {
  const colleagues = Array.from({ length: total }, () =>
    mintAuthProviderId<"user">(),
  );
  for (const id of colleagues) {
    colleagueIds.add(id);
  }
  await rootDb.insert(user).values(
    colleagues.map((id) => ({
      id,
      name: "Colleague",
      email: `colleague-${id.toLowerCase()}-${Bun.randomUUIDv7()}@example.test`,
    })),
  );
  await rootDb.insert(member).values(
    colleagues.map((userId) => ({
      id: mintAuthProviderIdValue(),
      organizationId,
      userId,
      role: "member" as const,
      createdAt: new Date(clock.now()),
    })),
  );
};

const membershipIdOf = async (
  { organizationId }: Firm,
  userId: SafeId<"user">,
) =>
  (
    await rootDb
      .select({ id: member.id })
      .from(member)
      .where(
        and(
          eq(member.organizationId, organizationId),
          eq(member.userId, userId),
        ),
      )
  ).at(0)?.id ?? panic("The person is not a member");

const accepting = ({ person, invitationId }: Invited) => ({
  browser: person,
  path: "organization/accept-invitation",
  body: { invitationId },
});

/** The browser once its short-lived copy of the session has expired. */
const withoutSessionCopy = (browser: HumanBrowser): HumanBrowser => ({
  ...browser,
  cookieHeader: () =>
    browser
      .cookieHeader()
      .split("; ")
      .filter((cookie) => !cookie.includes("session_data"))
      .join("; "),
});

/** Leaves the person's session an hour, so that the next request renews it. */
const makeSessionDue = async ({ userId }: HumanBrowser) => {
  await rootDb
    .update(session)
    .set({
      expiresAt: sql`now() + interval '1 hour'`,
      updatedAt: sql`now() - interval '3 days'`,
      lastSeenAt: null,
    })
    .where(eq(session.userId, userId));
};

const tokenOf = async ({ userId }: HumanBrowser) =>
  (
    await rootDb
      .select({ token: session.token })
      .from(session)
      .where(eq(session.userId, userId))
  ).at(0)?.token ?? panic("The person has no session");

const tracked = (request: () => Promise<number>) => {
  const settled = { done: false };
  const run = async () => {
    try {
      return await request();
    } finally {
      settled.done = true;
    }
  };
  return { status: run(), settled };
};

const accept = (invited: Invited) => {
  const { browser, path, body } = accepting(invited);
  return tracked(async () => (await post(browser, path, body)).status);
};

/**
 * Holds the lock `enforce_organization_member_capacity` takes before a member
 * is written: an acceptance stops there with its checks behind it.
 */
const holdMemberInserts = async (db: GatedTestDb, { organizationId }: Firm) => {
  const held = Promise.withResolvers<number>();
  const proceed = Promise.withResolvers<undefined>();
  const holder = db.transaction(async (tx) => {
    const [row] = await tx.execute<{ pid: number }>(
      sql`SELECT pg_backend_pid() AS pid, pg_advisory_xact_lock(1843841690, hashtext(${organizationId}))`,
    );
    held.resolve(row?.pid ?? panic("Postgres names no backend"));
    await proceed.promise;
  });
  return {
    pid: await held.promise,
    release: async () => {
      proceed.resolve(undefined);
      await holder;
    },
  };
};

const statusOf = async (invitationId: string) =>
  (
    await rootDb
      .select({ status: invitation.status })
      .from(invitation)
      .where(eq(invitation.id, invitationId))
  ).at(0)?.status;

const membershipsOf = async (
  { organizationId }: Firm,
  userId: SafeId<"user">,
) =>
  await rootDb.$count(
    member,
    and(eq(member.organizationId, organizationId), eq(member.userId, userId)),
  );

/** Resolves once a backend waits for `holderPid`, or `other` has settled. */
const waitsOrSettles = async (
  db: GatedTestDb,
  holderPid: number,
  other: { done: boolean },
) =>
  await waitForExternalState({
    description: "the acceptance waits for the held transaction or finishes",
    intervalMs: 10,
    timeoutMs: 20_000,
    read: async () => {
      if (other.done) {
        return { pid: null };
      }
      const [row] = await db.execute<{ pid: number }>(
        sql`SELECT pid FROM pg_stat_activity WHERE ${holderPid} = ANY(pg_blocking_pids(pid)) LIMIT 1`,
      );
      return row;
    },
  });

describe.skipIf(!runPostgresTests || databaseUrl === undefined)(
  "accepting an invitation beside another admission",
  () => {
    const url = databaseUrl ?? "";

    test("a person admitted another way at the same moment joins once, and neither fails", async () => {
      const firm = await createFirm();
      const invited = await invitePerson(firm);
      await withGatedTestClients(url, async ({ openClient }) => {
        const observer = openClient().db;
        const held = Promise.withResolvers<number>();
        const proceed = Promise.withResolvers<undefined>();
        const admission = withAggregateTransaction(
          openClient().db,
          async (tx) => {
            const locked = await lockAdmission(tx, {
              organizationId: firm.organizationId,
              userId: invited.person.userId,
              heldBy: { type: "account" },
            });
            const [row] = await tx
              .select({ pid: sql<number>`pg_backend_pid()` })
              .from(member)
              .limit(1);
            held.resolve(row?.pid ?? panic("Postgres names no backend"));
            await proceed.promise;
            return await admitMember(tx, {
              admission: locked,
              route: { type: "company_sign_in", ssoProviderId: "sso_test" },
              now: new Date(clock.now()),
            });
          },
        );
        const pid = await held.promise;
        const accepted = accept(invited);
        await waitsOrSettles(observer, pid, accepted.settled);
        proceed.resolve(undefined);

        const [admitted, status] = await Promise.allSettled([
          admission,
          accepted.status,
        ]);
        expect(admitted).toEqual({
          status: "fulfilled",
          value: {
            status: "admitted",
            memberId: expect.any(String),
            role: "member",
          },
        });
        expect(status).toEqual({ status: "fulfilled", value: 200 });
      });
      expect(await membershipsOf(firm, invited.person.userId)).toBe(1);
      expect(await statusOf(invited.invitationId)).toBe("accepted");
    });

    test("another admission that comes during the acceptance finds the person a member", async () => {
      const firm = await createFirm();
      const invited = await invitePerson(firm);
      await withGatedTestClients(url, async ({ openClient }) => {
        const observer = openClient().db;
        const inserts = await holdMemberInserts(openClient().db, firm);
        const accepted = accept(invited);
        const waiting = await waitsOrSettles(
          observer,
          inserts.pid,
          accepted.settled,
        );
        const settled = { done: false };
        const admission = withAggregateTransaction(
          openClient().db,
          async (tx) =>
            await admitMember(tx, {
              admission: await lockAdmission(tx, {
                organizationId: firm.organizationId,
                userId: invited.person.userId,
                heldBy: { type: "account" },
              }),
              route: { type: "company_sign_in", ssoProviderId: "sso_test" },
              now: new Date(clock.now()),
            }),
        ).finally(() => {
          settled.done = true;
        });
        await waitsOrSettles(
          observer,
          waiting.pid ?? panic("The acceptance did not wait"),
          settled,
        );
        await inserts.release();

        const [admitted, status] = await Promise.allSettled([
          admission,
          accepted.status,
        ]);
        expect(status).toEqual({ status: "fulfilled", value: 200 });
        expect(admitted).toMatchObject({
          status: "fulfilled",
          value: { status: "already_member", role: "member" },
        });
      });
      expect(await membershipsOf(firm, invited.person.userId)).toBe(1);
      expect(await statusOf(invited.invitationId)).toBe("accepted");
    });

    test.each(["cancelled first", "accepted first"] as const)(
      "an invitation cancelled while it is accepted ends one way, %s",
      async (order) => {
        const firm = await createFirm();
        const invited = await invitePerson(firm);
        const statuses = await withGatedTestClients(
          url,
          async ({ openClient }) => {
            const observer = openClient().db;
            const held = Promise.withResolvers<number>();
            const proceed = Promise.withResolvers<undefined>();
            const holder = openClient().db.transaction(async (tx) => {
              const [row] = await tx.execute<{ pid: number }>(
                sql`SELECT pg_backend_pid() AS pid FROM organization WHERE id = ${firm.organizationId} FOR UPDATE`,
              );
              held.resolve(row?.pid ?? panic("Postgres names no backend"));
              await proceed.promise;
            });
            const holderPid = await held.promise;
            const cancel = () =>
              tracked(async () => {
                const response = await post(
                  firm.owner,
                  "organization/cancel-invitation",
                  {
                    invitationId: invited.invitationId,
                  },
                );
                return response.status;
              });
            const first =
              order === "cancelled first" ? cancel() : accept(invited);
            const waiting = await waitsOrSettles(
              observer,
              holderPid,
              first.settled,
            );
            const second =
              order === "cancelled first" ? accept(invited) : cancel();
            await waitsOrSettles(
              observer,
              waiting.pid ?? holderPid,
              second.settled,
            );
            proceed.resolve(undefined);
            await holder;
            return [await first.status, await second.status];
          },
        );

        expect(statuses).toEqual([200, 400]);
        const cancelled = order === "cancelled first";
        expect(await statusOf(invited.invitationId)).toBe(
          cancelled ? "canceled" : "accepted",
        );
        expect(await membershipsOf(firm, invited.person.userId)).toBe(
          cancelled ? 0 : 1,
        );
      },
    );

    test("an invitation accepted while its sender's account is deleted is gone, and the deletion completes", async () => {
      const firm = await createFirm();
      const sender = await addColleague(firm, "admin");
      const invited = await invitePerson({ ...firm, owner: sender });
      await rootDb.insert(searchHistoryOwners).values({
        organizationId: firm.organizationId,
        userId: sender.userId,
      });
      await rootDb.insert(searchHistoryEntries).values({
        id: createSafeId<"searchHistoryEntry">(),
        organizationId: firm.organizationId,
        userId: sender.userId,
        kind: "search",
        lookupKey: Bun.randomUUIDv7(),
        ciphertext: Buffer.from("history"),
        iv: Buffer.alloc(12),
      });

      await withGatedTestClients(url, async ({ openClient }) => {
        const observer = openClient().db;
        const held = Promise.withResolvers<number>();
        const proceed = Promise.withResolvers<undefined>();
        // The deletion's own steps, in its order.
        const deletion = rootDb.transaction(async (tx) => {
          const [row] = await tx.execute<{ pid: number }>(
            sql`SELECT pg_backend_pid() AS pid`,
          );
          await lockAccountRow(tx, sender.userId);
          await revokeAuthCredentialsAndInvitations({
            tx,
            currentUserId: sender.userId,
            email: sender.email,
          });
          held.resolve(row?.pid ?? panic("Postgres names no backend"));
          await proceed.promise;
          await deleteSearchHistory(tx, sender.userId);
          return "deleted";
        });
        const pid = await held.promise;
        const accepted = accept(invited);
        await waitsOrSettles(observer, pid, accepted.settled);
        proceed.resolve(undefined);

        expect(await Promise.allSettled([deletion, accepted.status])).toEqual([
          { status: "fulfilled", value: "deleted" },
          { status: "fulfilled", value: 400 },
        ]);
      });
      expect(await membershipsOf(firm, invited.person.userId)).toBe(0);
    });

    test("an owner's role change waits for the deletion of their account", async () => {
      const firm = await createFirm();
      const leaving = await addColleague(firm, "owner");
      const memberId = await membershipIdOf(firm, leaving.userId);

      await withGatedTestClients(url, async ({ openClient }) => {
        const observer = openClient().db;
        const held = Promise.withResolvers<number>();
        const proceed = Promise.withResolvers<undefined>();
        // Keeps the deletion between the membership and its organization.
        const holder = openClient().db.transaction(async (tx) => {
          const [row] = await tx.execute<{ pid: number }>(
            sql`SELECT pg_backend_pid() AS pid FROM member WHERE id = ${memberId} FOR UPDATE`,
          );
          held.resolve(row?.pid ?? panic("Postgres names no backend"));
          await proceed.promise;
        });
        const holderPid = await held.promise;
        const settled = { done: false };
        const deletion = rootDb
          .transaction(async (tx) => {
            await lockAccountRow(tx, leaving.userId);
            await assertUserIsNotSoleOrgOwner(tx, leaving.userId);
            return "checked";
          })
          .finally(() => {
            settled.done = true;
          });
        const waiting = await waitsOrSettles(observer, holderPid, settled);
        const changed = tracked(async () => {
          const response = await post(
            firm.owner,
            "organization/update-member-role",
            {
              organizationId: firm.organizationId,
              memberId,
              role: "admin",
            },
          );
          return response.status;
        });
        await waitsOrSettles(
          observer,
          waiting.pid ?? panic("The deletion did not wait"),
          changed.settled,
        );
        proceed.resolve(undefined);
        await holder;

        expect(await Promise.allSettled([deletion, changed.status])).toEqual([
          { status: "fulfilled", value: "checked" },
          { status: "fulfilled", value: 200 },
        ]);
      });
    });

    describe.each([
      {
        state: "stored",
        age: async () => await Promise.resolve(),
        renewed: false,
      },
      { state: "due for renewal", age: makeSessionDue, renewed: true },
    ])("with a session that is $state", ({ age, renewed }) =>
      test.each([
        {
          action: "joining",
          status: 200,
          prepare: async (firm: Firm) => accepting(await invitePerson(firm)),
        },
        {
          action: "accepting as a member",
          status: 200,
          prepare: async (firm: Firm) => {
            const invited = await invitePerson(firm);
            await rootDb.insert(member).values({
              id: mintAuthProviderIdValue(),
              organizationId: firm.organizationId,
              userId: invited.person.userId,
              role: "member",
              createdAt: new Date(clock.now()),
            });
            return accepting(invited);
          },
        },
        {
          action: "accepting beyond the seat limit",
          status: 403,
          prepare: async (firm: Firm) => {
            const invited = await invitePerson(firm);
            await rootDb.insert(organizationSsoPolicy).values({
              organizationId: firm.organizationId,
              requirement: "optional",
              seatLimit: 1,
            });
            return accepting(invited);
          },
        },
        {
          action: "accepting beyond the most members there can be",
          status: 403,
          prepare: async (firm: Firm) => {
            const invited = await invitePerson(firm);
            await addColleagues(firm, LIMITS.organizationMembersCount - 1);
            return accepting(invited);
          },
        },
        {
          action: "declining",
          status: 200,
          prepare: async (firm: Firm) => {
            const { person, invitationId } = await invitePerson(firm);
            return {
              browser: person,
              path: "organization/reject-invitation",
              body: { invitationId },
            };
          },
        },
        {
          action: "cancelling",
          status: 200,
          prepare: async (firm: Firm) => {
            const { invitationId } = await invitePerson(firm);
            return {
              browser: firm.owner,
              path: "organization/cancel-invitation",
              body: { invitationId },
            };
          },
        },
        {
          action: "inviting",
          status: 200,
          prepare: async (firm: Firm) =>
            await Promise.resolve({
              browser: firm.owner,
              path: "organization/invite-member",
              body: {
                organizationId: firm.organizationId,
                email: `invited-${Bun.randomUUIDv7()}@stella.dev`,
                role: "member",
              },
            }),
        },
        {
          action: "changing a role",
          status: 200,
          prepare: async (firm: Firm) => {
            const colleague = await addColleague(firm, "admin");
            const memberId = await membershipIdOf(firm, colleague.userId);
            return {
              browser: firm.owner,
              path: "organization/update-member-role",
              body: {
                organizationId: firm.organizationId,
                memberId,
                role: "member",
              },
            };
          },
        },
      ])(
        "$action finishes when the pool has one connection left",
        async ({ status, prepare }) => {
          const { browser, path, body } = await prepare(await createFirm());
          await age(browser);
          const asking = withoutSessionCopy(browser);
          const token = await tokenOf(browser);
          // A request that waits for a second connection while it holds one
          // would wait for itself.
          const taken = await Promise.all(
            Array.from(
              { length: envBase.DATABASE_ROOT_POOL_MAX - 1 },
              async () => await rootDb.$client.reserve(),
            ),
          );
          const run = tracked(
            async () => (await post(asking, path, body)).status,
          );
          const finished = await waitForExternalState({
            description: "the request finishes on one connection",
            timeoutMs: 15_000,
            read: async () => await Promise.resolve(run.settled.done),
            onTimeout: () => false,
          });
          for (const connection of taken) {
            await connection.release();
          }

          expect({ finished, status: await run.status }).toEqual({
            finished: true,
            status,
          });
          expect((await tokenOf(browser)) !== token).toBe(renewed);
        },
      ),
    );

    test("two people accepting the last place leave the organization at its limit", async () => {
      const firm = await createFirm();
      const first = await invitePerson(firm);
      const second = await invitePerson(firm);
      await addColleagues(firm, LIMITS.organizationMembersCount - 2);

      await withGatedTestClients(url, async ({ openClient }) => {
        const observer = openClient().db;
        const inserts = await holdMemberInserts(openClient().db, firm);
        const firstAccepted = accept(first);
        const waiting = await waitsOrSettles(
          observer,
          inserts.pid,
          firstAccepted.settled,
        );
        const secondAccepted = accept(second);
        await waitsOrSettles(
          observer,
          waiting.pid ?? panic("The first acceptance did not wait"),
          secondAccepted.settled,
        );
        await inserts.release();

        expect(await firstAccepted.status).toBe(200);
        expect(await secondAccepted.status).toBe(403);
      });
      expect(
        await rootDb.$count(
          member,
          eq(member.organizationId, firm.organizationId),
        ),
      ).toBe(LIMITS.organizationMembersCount);
      expect(await statusOf(second.invitationId)).toBe("pending");
    });
  },
);
