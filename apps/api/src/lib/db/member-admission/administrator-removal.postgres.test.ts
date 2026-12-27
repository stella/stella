import { panic } from "better-result";
import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { and, eq, sql } from "drizzle-orm";
import * as v from "valibot";

import { waitForExternalState } from "@stll/property-testing/external-state";
import { rejectionOf } from "@stll/property-testing/rejection";
import { createTestClock } from "@stll/test-kit";

import {
  invitation,
  member,
  organizationMemberRemoval,
  organizationSsoPendingMember,
  scimUser,
  ssoProvider,
} from "@/api/db/auth-schema";
import { rootDb } from "@/api/db/root";
import { env } from "@/api/env";
import { getAuth } from "@/api/lib/auth";
import { getAuthEndpointUrl } from "@/api/lib/auth/auth-paths";
import type { SafeId } from "@/api/lib/branded-types";
import { updateOrganizationSsoRequirement } from "@/api/lib/db/sso-management";
import {
  approveOrganizationSsoPendingMember,
  provisionSsoMemberByProviderRecord,
} from "@/api/lib/db/sso-provisioning";
import { removeOrganizationMemberInTransaction } from "@/api/lib/member-assignment-offboarding";
import { brandPersistedUserId } from "@/api/lib/safe-id-boundaries";
import { withGatedTestClients } from "@/api/tests/gated-test-database";
import type { GatedTestDb } from "@/api/tests/gated-test-database";
import { auditRecorderDouble } from "@/api/tests/helpers/audit-recorder-double";
import { sendAuthRequest } from "@/api/tests/helpers/auth-request";
import { signInHuman } from "@/api/tests/helpers/human-session";
import type { HumanBrowser } from "@/api/tests/helpers/human-session";
import { deleteOrganizationsForTest } from "@/api/tests/helpers/organization-deletion";
import {
  createDirectory,
  SCIM_PATCH_SCHEMA,
  scimRequest,
  userResource,
} from "@/api/tests/helpers/scim-directory";
import type { Directory } from "@/api/tests/helpers/scim-directory";
import {
  fixtureOidcConfig,
  IDP_ORIGIN,
  unique,
} from "@/api/tests/helpers/sso-identity-provider";

const databaseUrl = process.env["DATABASE_URL"];
const runPostgresTests = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";

// timeout: real email-code sign-ins and organization writes on Postgres.
setDefaultTimeout(120_000);

const clock = createTestClock();
const organizationIds = new Set<string>();

afterAll(async () => {
  for (const id of organizationIds) {
    await deleteOrganizationsForTest(rootDb, [id]);
  }
});

const createFirm = async () => {
  const directory = await createDirectory("removal-race");
  organizationIds.add(directory.organizationId);
  const saved = await updateOrganizationSsoRequirement(rootDb, {
    organizationId: directory.organizationId,
    requirement: "optional",
    provisioningMode: "jit_active",
    seatLimit: null,
    recordAuditEvent: auditRecorderDouble(),
  });
  if (saved.isErr()) {
    panic(saved.error.message);
  }
  return directory;
};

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

type Person = { userId: SafeId<"user">; email: string };

type Arrival = {
  person: Person;
  /** Sends the person in by this way; the answer says how it ended. */
  join: () => Promise<string>;
};

const personIn = async ({ domain }: Directory) =>
  await signInHuman(`person-${unique()}@${domain}`);

/** The ways in, each ready to be used for one person who is not a member. */
const WAYS_IN = {
  "a company sign-in": async (firm) => {
    const person = await personIn(firm);
    const ssoProviderRecordId = Bun.randomUUIDv7();
    await rootDb.insert(ssoProvider).values({
      id: ssoProviderRecordId,
      providerId: `sso_${unique()}`,
      organizationId: firm.organizationId,
      issuer: IDP_ORIGIN,
      domain: "example.test",
      oidcConfig: fixtureOidcConfig(),
    });
    return {
      person,
      join: async () =>
        (
          await provisionSsoMemberByProviderRecord(rootDb, {
            ssoProviderRecordId,
            userId: person.userId,
          })
        ).status,
    };
  },
  "an approval": async (firm) => {
    const person = await personIn(firm);
    const pendingId = Bun.randomUUIDv7();
    await rootDb.insert(organizationSsoPendingMember).values({
      id: pendingId,
      organizationId: firm.organizationId,
      userId: person.userId,
      email: person.email,
      status: "pending",
      reason: "admin_approval",
    });
    return {
      person,
      join: async () => {
        const answer = await approveOrganizationSsoPendingMember(rootDb, {
          organizationId: firm.organizationId,
          pendingId,
          reviewedBy: firm.owner.userId,
          recordAuditEvent: auditRecorderDouble(),
        });
        return answer.isOk() ? "approved" : answer.error.reason;
      },
    };
  },
  "a change in the directory": async (firm) => {
    const email = `person-${unique()}@${firm.domain}`;
    const created = await scimRequest(
      firm.token,
      "POST",
      "Users",
      userResource(email),
    );
    const { id: scimId } = v.parse(
      v.object({ id: v.string() }),
      await created.json(),
    );
    const [entry] = await rootDb
      .select({ userId: scimUser.userId })
      .from(scimUser)
      .where(eq(scimUser.id, scimId));
    const userId = brandPersistedUserId(
      entry?.userId ?? panic("The directory stored no user"),
    );
    await rootDb.delete(member).where(eq(member.userId, userId));
    return {
      person: { userId, email },
      join: async () => {
        const { status } = await scimRequest(
          firm.token,
          "PATCH",
          `Users/${scimId}`,
          {
            schemas: [SCIM_PATCH_SCHEMA],
            Operations: [
              { op: "replace", path: "displayName", value: "Jana Nová" },
            ],
          },
        );
        return String(status);
      },
    };
  },
  "an invitation": async (firm) => {
    const person = await personIn(firm);
    const invited = await post(firm.owner, "organization/invite-member", {
      organizationId: firm.organizationId,
      email: person.email,
      role: "member",
    });
    if (invited.status !== 200) {
      panic(`The invitation was answered with ${invited.status}`);
    }
    const [row] = await rootDb
      .select({ id: invitation.id })
      .from(invitation)
      .where(eq(invitation.email, person.email));
    const invitationId = row?.id ?? panic("The invitation was not stored");
    return {
      person,
      join: async () => {
        const { status } = await post(
          person,
          "organization/accept-invitation",
          { invitationId },
        );
        return String(status);
      },
    };
  },
} as const satisfies Record<string, (firm: Directory) => Promise<Arrival>>;

/** How a way in was answered, and the person's requests it leaves. */
type Ending = {
  answer: string;
  requests: Awaited<ReturnType<typeof stateOf>>["requests"];
};

type WayIn = {
  name: keyof typeof WAYS_IN;
  prepare: (firm: Directory) => Promise<Arrival>;
  /** `waits`: whether it lets an uncommitted removal finish first. */
  afterRemoval: Ending & { waits: boolean };
  beforeRemoval: Ending;
};

const wayIn = (
  name: WayIn["name"],
  endings: Pick<WayIn, "afterRemoval" | "beforeRemoval">,
): WayIn => ({ name, prepare: WAYS_IN[name], ...endings });

const ways = [
  wayIn("a company sign-in", {
    afterRemoval: { waits: true, answer: "pending", requests: ["pending"] },
    beforeRemoval: { answer: "activated", requests: [] },
  }),
  wayIn("an approval", {
    afterRemoval: { waits: true, answer: "pending_not_found", requests: [] },
    beforeRemoval: { answer: "approved", requests: ["approved"] },
  }),
  wayIn("a change in the directory", {
    // It still finds the member, so its next change is the one that asks.
    afterRemoval: { waits: false, answer: "200", requests: [] },
    beforeRemoval: { answer: "200", requests: [] },
  }),
  wayIn("an invitation", {
    afterRemoval: { waits: true, answer: "400", requests: [] },
    beforeRemoval: { answer: "200", requests: [] },
  }),
];

const addMember = async (
  { organizationId }: Directory,
  { userId }: Person,
): Promise<string> => {
  const id = Bun.randomUUIDv7();
  await rootDb.insert(member).values({
    id,
    organizationId,
    userId,
    role: "member",
    createdAt: new Date(clock.now()),
  });
  return id;
};

const stateOf = async ({ organizationId }: Directory, { userId }: Person) => ({
  memberships: await rootDb.$count(
    member,
    and(eq(member.organizationId, organizationId), eq(member.userId, userId)),
  ),
  removals: await rootDb.$count(
    organizationMemberRemoval,
    and(
      eq(organizationMemberRemoval.organizationId, organizationId),
      eq(organizationMemberRemoval.userId, userId),
    ),
  ),
  requests: (
    await rootDb
      .select({ status: organizationSsoPendingMember.status })
      .from(organizationSsoPendingMember)
      .where(
        and(
          eq(organizationSsoPendingMember.organizationId, organizationId),
          eq(organizationSsoPendingMember.userId, userId),
        ),
      )
  ).map(({ status }) => status),
});

type Settled = { done: boolean };

const track = <T>(run: () => Promise<T>) => {
  const settled: Settled = { done: false };
  const finish = async () => {
    try {
      return await run();
    } finally {
      settled.done = true;
    }
  };
  return { work: finish(), settled };
};

/** Resolves once a backend waits for `holderPid`, or `other` has settled. */
const waitsOrSettles = async (
  db: GatedTestDb,
  holderPid: number,
  other: Settled,
) =>
  await waitForExternalState({
    description: "the second change waits for the first or finishes",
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

/** An administrator's removal that has written everything but not committed. */
const holdRemoval = async (
  { organizationId, owner }: Directory,
  { userId }: Person,
  memberId: string,
) => {
  const held = Promise.withResolvers<number>();
  const proceed = Promise.withResolvers<undefined>();
  const removal = rootDb.transaction(async (tx) => {
    await removeOrganizationMemberInTransaction(tx, {
      organizationId,
      memberId,
      userId,
      actor: { type: "user", userId: owner.userId },
    });
    const [row] = await tx.execute<{ pid: number }>(
      sql`SELECT pg_backend_pid() AS pid`,
    );
    held.resolve(row?.pid ?? panic("Postgres names no backend"));
    await proceed.promise;
  });
  return {
    pid: await Promise.race([
      held.promise,
      removal.then(() => panic("The removal finished early")),
    ]),
    commit: async () => {
      proceed.resolve(undefined);
      await removal;
    },
  };
};

/** Holds the lock every membership insert takes first. */
const holdMemberInserts = async (
  db: GatedTestDb,
  { organizationId }: Directory,
) => {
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

describe.skipIf(!runPostgresTests || databaseUrl === undefined)(
  "an administrator's removal beside a way in",
  () => {
    const url = databaseUrl ?? "";

    test.each(ways)(
      "$name during the removal leaves the person out",
      async ({ prepare, afterRemoval }) => {
        const firm = await createFirm();
        const { person, join } = await prepare(firm);
        const memberId = await addMember(firm, person);

        await withGatedTestClients(url, async ({ openClient }) => {
          const observer = openClient().db;
          const removal = await holdRemoval(firm, person, memberId);
          const joining = track(join);
          const waiting = await waitsOrSettles(
            observer,
            removal.pid,
            joining.settled,
          );
          expect(waiting.pid !== null).toBe(afterRemoval.waits);
          await removal.commit();
          expect(await joining.work).toBe(afterRemoval.answer);
        });

        expect(await stateOf(firm, person)).toEqual({
          memberships: 0,
          removals: 1,
          requests: afterRemoval.requests,
        });
      },
    );

    test.each(ways)(
      "the removal during $name finds nobody to remove, and keeps nobody out",
      async ({ prepare, beforeRemoval }) => {
        const firm = await createFirm();
        const { person, join } = await prepare(firm);

        await withGatedTestClients(url, async ({ openClient }) => {
          const observer = openClient().db;
          const inserts = await holdMemberInserts(openClient().db, firm);
          const joining = track(join);
          const waiting = await waitsOrSettles(
            observer,
            inserts.pid,
            joining.settled,
          );
          const removal = track(
            async () =>
              (
                await post(firm.owner, "organization/remove-member", {
                  organizationId: firm.organizationId,
                  memberIdOrEmail: person.email,
                })
              ).status,
          );
          await waitsOrSettles(
            observer,
            waiting.pid ?? panic("The way in did not wait"),
            removal.settled,
          );
          await inserts.release();
          expect(await joining.work).toBe(beforeRemoval.answer);

          expect(await removal.work).toBe(400);
        });

        expect(await stateOf(firm, person)).toEqual({
          memberships: 1,
          removals: 0,
          requests: beforeRemoval.requests,
        });
      },
    );

    test("a removal of a membership that ended leaves the one that followed it, and no record", async () => {
      const firm = await createFirm();
      const person = await personIn(firm);
      const ended = await addMember(firm, person);
      await rootDb.delete(member).where(eq(member.id, ended));
      await addMember(firm, person);

      const removal = await holdRemoval(firm, person, ended);
      await removal.commit();

      expect(await stateOf(firm, person)).toEqual({
        memberships: 1,
        removals: 0,
        requests: [],
      });
    });

    test("a second removal of the same membership leaves the request made after the first", async () => {
      const firm = await createFirm();
      const { person, join } = await WAYS_IN["a company sign-in"](firm);
      const memberId = await addMember(firm, person);
      const first = await holdRemoval(firm, person, memberId);
      await first.commit();
      expect(await join()).toBe("pending");

      const second = await holdRemoval(firm, person, memberId);
      await second.commit();

      expect(await stateOf(firm, person)).toEqual({
        memberships: 0,
        removals: 1,
        requests: ["pending"],
      });
    });

    test("a membership written during the removal without asking is refused", async () => {
      const firm = await createFirm();
      const person = await personIn(firm);
      const memberId = await addMember(firm, person);

      await withGatedTestClients(url, async ({ openClient }) => {
        const observer = openClient().db;
        const removal = await holdRemoval(firm, person, memberId);
        const inserting = track(
          async () => await rejectionOf(addMember(firm, person)),
        );
        const waiting = await waitsOrSettles(
          observer,
          removal.pid,
          inserting.settled,
        );
        expect(waiting.pid).toEqual(expect.any(Number));
        await removal.commit();

        expect(await inserting.work).toMatchObject({
          cause: { constraint: "member_organization_removal" },
        });
      });

      expect(await stateOf(firm, person)).toEqual({
        memberships: 0,
        removals: 1,
        requests: [],
      });
    });
  },
);
