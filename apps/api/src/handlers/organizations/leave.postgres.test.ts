import { panic } from "better-result";
import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { and, eq, sql } from "drizzle-orm";
import * as v from "valibot";

import { TIME_ENTRY_ACTIVITY_GROUP } from "@stll/api-contract";
import {
  API_VALIDATION_ERROR_CODE,
  MEMBER_REMOVAL_BUSY_CODE,
  ORGANIZATION_LEAVE_REFUSAL_CODE,
} from "@stll/api-contract/error";
import { MATTER_STEWARD_HANDOVER_REQUIRED_CODE } from "@stll/api-contract/matter-visibility";
import {
  PAGE_MEMBER_CHANGED_CODE,
  PAGE_ORGANIZATION_HEADER,
} from "@stll/api-contract/page-member";

import { member, session } from "@/api/db/auth-schema";
import { rootDb } from "@/api/db/root";
import {
  auditLogs,
  entities,
  organizationSettings,
  taskAssignees,
  timeEntries,
  workspaceMembers,
  workspaces,
} from "@/api/db/schema";
import { organizationsRoute } from "@/api/handlers/organizations/routes";
import { getAuth } from "@/api/lib/auth";
import { UNPRICED_TIME_ENTRY_CURRENCY } from "@/api/lib/billing-constants";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { cents } from "@/api/lib/money";
import { brandPersistedOrganizationId } from "@/api/lib/safe-id-boundaries";
import { signInHuman } from "@/api/tests/helpers/human-session";
import type { HumanBrowser } from "@/api/tests/helpers/human-session";
import { deleteOrganizationsForTest } from "@/api/tests/helpers/organization-deletion";
import { serveRoutesForTest } from "@/api/tests/helpers/serve-routes";

// timeout: real email-code sign-ins and organization writes use migrated Postgres.
setDefaultTimeout(120_000);

/** Reads, 50 ms apart, that the second departure gets to reach the first one's lock. */
const BLOCKED_DEPARTURE_READS = 600;

const runPostgresTests = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";
const server = serveRoutesForTest(organizationsRoute);
const organizationIds = new Set<string>();
/** Simultaneous departures refuse one owner, by rule or by lock contention. */
const simultaneousRefusal = v.object({
  code: v.picklist([
    ORGANIZATION_LEAVE_REFUSAL_CODE.onlyOwner,
    MEMBER_REMOVAL_BUSY_CODE,
  ]),
});

afterAll(async () => {
  await server.stop();
  for (const id of organizationIds) {
    await deleteOrganizationsForTest(rootDb, [id]);
  }
});

const signIn = async (label: string) =>
  await signInHuman(`leave-${label}-${Bun.randomUUIDv7()}@stella.dev`);

const createOrganization = async (owner: HumanBrowser) => {
  const org = await getAuth().api.createOrganization({
    body: { name: "Linden Chambers", slug: `leave-${Bun.randomUUIDv7()}` },
    headers: owner.headers(),
  });
  organizationIds.add(org.id);
  await owner.setActiveOrganization(org.id);
  return brandPersistedOrganizationId(org.id);
};

type JoinOptions = {
  owner: HumanBrowser;
  organizationId: SafeId<"organization">;
  role: "owner" | "member" | "external";
};

const join = async (
  browser: HumanBrowser,
  { owner, organizationId, role }: JoinOptions,
) => {
  const added = await getAuth().api.addMember({
    body: { organizationId, userId: browser.userId, role },
    headers: owner.headers(),
  });
  await browser.setActiveOrganization(organizationId);
  return added.id;
};

const leave = async (
  browser: HumanBrowser,
  { shown, body }: { shown?: string; body?: Record<string, string> },
) =>
  await server.fetch(
    new Request("http://localhost/organizations/leave", {
      method: "POST",
      headers: {
        cookie: browser.cookieHeader(),
        ...(body === undefined ? {} : { "content-type": "application/json" }),
        ...(shown === undefined ? {} : { [PAGE_ORGANIZATION_HEADER]: shown }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
  );

/** The cookies a browser holds after adopting a response's `set-cookie`. */
const cookiesAfter = (browser: HumanBrowser, response: Response) => {
  const pairs = [
    ...browser.cookieHeader().split("; "),
    ...response.headers
      .getSetCookie()
      .map((cookie) => cookie.split(";").at(0) ?? ""),
  ];
  const jar = new Map(
    pairs.map((pair) => {
      const separator = pair.indexOf("=");
      return [pair.slice(0, separator), pair.slice(separator + 1)];
    }),
  );
  return new Headers({
    cookie: [...jar].map(([name, value]) => `${name}=${value}`).join("; "),
  });
};

const membersOf = async (organizationId: SafeId<"organization">) =>
  (
    await rootDb
      .select({ userId: member.userId })
      .from(member)
      .where(eq(member.organizationId, organizationId))
  )
    .map(({ userId }) => userId)
    .toSorted();

const membershipAudit = async (organizationId: SafeId<"organization">) =>
  (
    await rootDb
      .select({ userId: auditLogs.userId, metadata: auditLogs.metadata })
      .from(auditLogs)
      .where(eq(auditLogs.organizationId, organizationId))
  ).filter(({ metadata }) => {
    const change = metadata?.["change"];
    return change === "member-left" || change === "member-removed";
  });

type SeedMatterOptions = {
  organizationId: SafeId<"organization">;
  assigned: readonly SafeId<"user">[];
  visibility: "all_members" | "assigned_only";
};

const seedMatterWithTask = async (
  assignee: SafeId<"user">,
  { organizationId, assigned, visibility }: SeedMatterOptions,
) => {
  const workspaceId = createSafeId<"workspace">();
  const taskId = createSafeId<"entity">();
  await rootDb.transaction(async (tx) => {
    await tx.insert(workspaces).values({
      id: workspaceId,
      organizationId,
      name: "Harbour lease",
      reference: workspaceId,
      visibility,
    });
    await tx
      .insert(workspaceMembers)
      .values(assigned.map((userId) => ({ workspaceId, userId })));
    await tx.insert(entities).values({
      id: taskId,
      workspaceId,
      kind: "task",
      name: "Review the lease",
    });
    await tx.insert(taskAssignees).values({
      entityId: taskId,
      workspaceId,
      userId: assignee,
      role: "assignee",
    });
  });
  return { workspaceId, taskId };
};

const assigneeCount = async (taskId: SafeId<"entity">) =>
  await rootDb.$count(taskAssignees, eq(taskAssignees.entityId, taskId));

describe.skipIf(!runPostgresTests)("leaving an organization (postgres)", () => {
  for (const role of ["member", "external"] as const) {
    test(`${role} leaves and keeps only their other organization`, async () => {
      const owner = await signIn("owner");
      const leaver = await signIn("leaver");
      const colleague = await signIn("colleague");
      const organizationId = await createOrganization(owner);
      const otherOrganizationId = await createOrganization(owner);
      await owner.setActiveOrganization(organizationId);
      await join(leaver, {
        owner,
        organizationId: otherOrganizationId,
        role: "member",
      });
      const memberId = await join(leaver, { owner, organizationId, role });
      const colleagueMemberId = await join(colleague, {
        owner,
        organizationId,
        role: "member",
      });
      const secondDevice = await signInHuman(leaver.email);
      await secondDevice.setActiveOrganization(organizationId);
      const elsewhere = await signInHuman(leaver.email);
      await elsewhere.setActiveOrganization(otherOrganizationId);
      const task = await seedMatterWithTask(leaver.userId, {
        organizationId,
        assigned: [owner.userId, leaver.userId],
        visibility: "all_members",
      });
      const otherTask = await seedMatterWithTask(leaver.userId, {
        organizationId: otherOrganizationId,
        assigned: [owner.userId, leaver.userId],
        visibility: "all_members",
      });

      const response = await leave(leaver, {
        shown: organizationId,
        // A named person is never read from the request.
        body: {
          expectedOrganizationId: organizationId,
          userId: colleague.userId,
          memberId: colleagueMemberId,
        },
      });
      expect(response.status, await response.clone().text()).toBe(200);

      expect(await membersOf(organizationId)).toEqual(
        [owner.userId, colleague.userId].toSorted(),
      );
      expect(await membersOf(otherOrganizationId)).toEqual(
        [owner.userId, leaver.userId].toSorted(),
      );
      expect(await assigneeCount(task.taskId)).toBe(0);
      expect(await assigneeCount(otherTask.taskId)).toBe(1);
      expect(await membershipAudit(organizationId)).toEqual([
        {
          userId: leaver.userId,
          metadata: {
            change: "member-left",
            memberId,
            userId: leaver.userId,
          },
        },
      ]);
      expect(await membershipAudit(otherOrganizationId)).toEqual([]);

      // The browser that left stays signed in without an organization, read
      // from the cookies the response set.
      const current = await getAuth().api.getSession({
        headers: cookiesAfter(leaver, response),
      });
      expect(current?.user.id).toBe(leaver.userId);
      expect(current?.session.activeOrganizationId ?? null).toBeNull();
      // The second device lost its session; the one in the other
      // organization was not touched.
      const sessions = await rootDb
        .select({ active: session.activeOrganizationId })
        .from(session)
        .where(eq(session.userId, leaver.userId));
      expect(
        sessions.map(({ active }) => active ?? "no organization").toSorted(),
      ).toEqual(["no organization", otherOrganizationId].toSorted());

      // Cached cookies from before the departure open nothing.
      for (const browser of [leaver, secondDevice]) {
        const refused = await leave(browser, {
          shown: organizationId,
        });
        expect(refused.status).toBe(401);
      }

      const returning = await signInHuman(leaver.email);
      const listed = await getAuth().api.listOrganizations({
        headers: returning.headers(),
      });
      expect(listed.map(({ id }) => id)).toEqual([otherOrganizationId]);
      const reselected = await getAuth().api.setActiveOrganization({
        body: { organizationId },
        headers: returning.headers(),
        asResponse: true,
      });
      expect(reselected.status).toBe(403);
    });
  }

  test("the only owner is refused and nothing changes", async () => {
    const owner = await signIn("owner");
    const colleague = await signIn("colleague");
    const organizationId = await createOrganization(owner);
    await join(colleague, { owner, organizationId, role: "member" });
    const task = await seedMatterWithTask(owner.userId, {
      organizationId,
      assigned: [owner.userId],
      visibility: "all_members",
    });
    const response = await leave(owner, {
      shown: organizationId,
    });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      code: ORGANIZATION_LEAVE_REFUSAL_CODE.onlyOwner,
    });
    expect(await membersOf(organizationId)).toEqual(
      [owner.userId, colleague.userId].toSorted(),
    );
    expect(await assigneeCount(task.taskId)).toBe(1);
    expect(await membershipAudit(organizationId)).toEqual([]);
  });

  test("a running timer in a locked month keeps the member", async () => {
    const owner = await signIn("owner");
    const leaver = await signIn("leaver");
    const organizationId = await createOrganization(owner);
    await join(leaver, { owner, organizationId, role: "member" });
    await rootDb
      .insert(organizationSettings)
      .values({ organizationId, timeLockedThroughMonth: "2026-10-31" })
      .onConflictDoUpdate({
        target: organizationSettings.organizationId,
        set: { timeLockedThroughMonth: "2026-10-31" },
      });
    const timerId = createSafeId<"timeEntry">();
    await rootDb.insert(timeEntries).values({
      id: timerId,
      organizationId,
      workspaceId: null,
      activityGroup: TIME_ENTRY_ACTIVITY_GROUP.INTERNAL,
      userId: leaver.userId,
      dateWorked: "2026-10-15",
      timezoneId: "UTC",
      durationMinutes: 0,
      billedMinutes: 0,
      rateAtEntry: cents(0),
      billable: false,
      currency: UNPRICED_TIME_ENTRY_CURRENCY,
      narrative: "",
      source: "timer",
      timerStartedAt: new Date("2026-10-15T09:00:00Z"),
    });

    const response = await leave(leaver, {
      shown: organizationId,
    });

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      code: ORGANIZATION_LEAVE_REFUSAL_CODE.timerInLockedMonth,
    });
    expect(await membersOf(organizationId)).toContain(leaver.userId);
    const [timer] = await rootDb
      .select({ stoppedAt: timeEntries.timerStoppedAt })
      .from(timeEntries)
      .where(eq(timeEntries.id, timerId));
    expect(timer?.stoppedAt).toBeNull();
  });

  test("an owner is refused when the other owner's departure commits first", async () => {
    const first = await signIn("owner");
    const second = await signIn("owner");
    const organizationId = await createOrganization(first);
    await join(second, { owner: first, organizationId, role: "owner" });
    const written = Promise.withResolvers<number>();
    const release = Promise.withResolvers<undefined>();
    const firstDeparture = rootDb.transaction(async (tx) => {
      const [backend] = await tx.execute<{ pid: number }>(
        sql`SELECT pg_backend_pid() AS pid`,
      );
      await tx
        .delete(member)
        .where(
          and(
            eq(member.organizationId, organizationId),
            eq(member.userId, first.userId),
          ),
        );
      written.resolve(backend?.pid ?? panic("No backend pid"));
      await release.promise;
    });
    let secondDeparture: Promise<Response> | undefined;
    const progress: { answered: boolean } = { answered: false };
    let blocked = false;
    try {
      const pid = await Promise.race([
        written.promise,
        firstDeparture.then(() => panic("The first departure never wrote")),
      ]);
      // The first departure is uncommitted, so this one still counts two owners.
      secondDeparture = leave(second, {
        shown: organizationId,
      }).finally(() => {
        progress.answered = true;
      });
      for (
        let read = 0;
        read < BLOCKED_DEPARTURE_READS && !blocked && !progress.answered;
        read += 1
      ) {
        await rootDb.execute(sql`SELECT pg_sleep(0.05)`);
        const [row] = await rootDb.execute<{ blocked: boolean }>(sql`
          SELECT EXISTS (
            SELECT 1 FROM pg_stat_activity
            WHERE ${pid} = ANY(pg_blocking_pids(pid))
          ) AS blocked
        `);
        blocked = row?.blocked === true;
      }
    } finally {
      release.resolve(undefined);
      await firstDeparture;
    }
    const response = await secondDeparture;
    expect(
      { blocked, status: response.status },
      await response.clone().text(),
    ).toEqual({ blocked: true, status: 400 });
    expect(await response.json()).toMatchObject({
      code: ORGANIZATION_LEAVE_REFUSAL_CODE.onlyOwner,
    });
    expect(await membersOf(organizationId)).toEqual([second.userId]);
  });

  test("two owners leaving at once leave one owner", async () => {
    const first = await signIn("owner");
    const second = await signIn("owner");
    const organizationId = await createOrganization(first);
    await join(second, { owner: first, organizationId, role: "owner" });
    const outcomes = await Promise.all(
      [first, second].map(async (browser) => ({
        browser,
        response: await leave(browser, {
          shown: organizationId,
        }),
      })),
    );
    const refused = outcomes.filter(({ response }) => response.status !== 200);
    expect(refused).toHaveLength(1);
    expect(await membersOf(organizationId)).toEqual(
      refused.map(({ browser }) => browser.userId),
    );
    for (const { response } of refused) {
      v.assert(simultaneousRefusal, await response.json());
    }
  });

  test("the last person assigned to a restricted matter must hand it over", async () => {
    const owner = await signIn("owner");
    const leaver = await signIn("leaver");
    const organizationId = await createOrganization(owner);
    await join(leaver, { owner, organizationId, role: "member" });
    const { workspaceId, taskId } = await seedMatterWithTask(leaver.userId, {
      organizationId,
      assigned: [leaver.userId],
      visibility: "assigned_only",
    });
    const refused = await leave(leaver, {
      shown: organizationId,
    });
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({
      code: MATTER_STEWARD_HANDOVER_REQUIRED_CODE,
    });
    expect(await membersOf(organizationId)).toContain(leaver.userId);
    expect(await assigneeCount(taskId)).toBe(1);

    await rootDb
      .insert(workspaceMembers)
      .values({ workspaceId, userId: owner.userId });
    expect((await leave(leaver, { shown: organizationId })).status).toBe(200);
    expect(await membersOf(organizationId)).toEqual([owner.userId]);
  });

  test("a page that shows another organization ends no membership", async () => {
    const owner = await signIn("owner");
    const leaver = await signIn("leaver");
    const shown = await createOrganization(owner);
    const active = await createOrganization(owner);
    await owner.setActiveOrganization(shown);
    await join(leaver, { owner, organizationId: shown, role: "member" });
    await owner.setActiveOrganization(active);
    await join(leaver, { owner, organizationId: active, role: "member" });
    const response = await leave(leaver, { shown });
    expect(response.status).toBe(412);
    expect(await response.json()).toMatchObject({
      code: PAGE_MEMBER_CHANGED_CODE,
    });
    // A page from before the header confirms the organization in the body.
    const former = await leave(leaver, {
      body: { expectedOrganizationId: shown },
    });
    expect(former.status).toBe(409);
    expect(await former.json()).toMatchObject({
      code: ORGANIZATION_LEAVE_REFUSAL_CODE.organizationChanged,
    });
    // Neither names the organization, or the body does not say which one.
    for (const body of [undefined, {}, { expectedOrganizationId: "" }]) {
      const unnamed = await leave(leaver, body === undefined ? {} : { body });
      expect(unnamed.status).toBe(422);
      expect(await unnamed.json()).toMatchObject({
        code: API_VALIDATION_ERROR_CODE,
      });
    }
    // A page names the organization by header and sends no body; an empty one
    // names nothing.
    const empty = await leave(leaver, { shown: active, body: {} });
    expect(empty.status).toBe(422);
    expect(await membersOf(shown)).toContain(leaver.userId);
    expect(await membersOf(active)).toContain(leaver.userId);

    expect((await leave(leaver, { shown: active })).status).toBe(200);
    expect(await membersOf(active)).not.toContain(leaver.userId);
    expect(await membersOf(shown)).toContain(leaver.userId);
  });
});
