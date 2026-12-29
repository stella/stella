import { panic } from "better-result";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { and, eq } from "drizzle-orm";

import { STELLA_API_VERSION_PREFIX } from "@stll/api-contract";
import { MATTER_VISIBILITY } from "@stll/api-contract/matter-visibility";
import {
  PAGE_ORGANIZATION_HEADER,
  PAGE_USER_HEADER,
} from "@stll/api-contract/page-member";
import type { PageMember } from "@stll/api-contract/page-member";
import {
  SESSION_REFUSED_FOR_PAGE,
  SESSION_REFUSED_FOR_PAGE_READ,
  SESSION_REFUSED_HEADER,
} from "@stll/api-contract/session-refusal";
import { rejectionOf } from "@stll/property-testing/rejection";

import { apiRoutes } from "@/api/api-routes";
import { member, session } from "@/api/db/auth-schema";
import { workspaceMembers, workspaces } from "@/api/db/schema";
import linkConflictCheckMatter from "@/api/handlers/conflict-checks/link";
import createDesktopTimeEntry from "@/api/handlers/desktop-time-entries/create";
import { createResponseSet } from "@/api/http/context";
import type { ResponseSet } from "@/api/http/context";
import type { RouteEntry } from "@/api/http/route";
import { status } from "@/api/http/status";
import { AUTH_REJECTION_BODY, getAuth } from "@/api/lib/auth";
import { PAGE_MEMBER_REJECTION_BODY } from "@/api/lib/auth/page-member";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { brandPersistedOrganizationId } from "@/api/lib/safe-id-boundaries";
import { mintAuthProviderIdValue } from "@/api/tests/helpers/auth-provider-id";
import { changedRows } from "@/api/tests/helpers/changed-rows";
import { signInHuman } from "@/api/tests/helpers/human-session";
import type { HumanBrowser } from "@/api/tests/helpers/human-session";
import {
  initAgentAuthTestDb,
  releaseAgentAuthTestDb,
} from "@/api/tests/helpers/mock-agent-auth-db";
import type { TestDatabase } from "@/api/tests/security/test-utils";

let db: TestDatabase;

// timeout: initialize the migrated PGlite database and Better Auth fixtures.
beforeAll(async () => {
  db = await initAgentAuthTestDb();
}, 120_000);
afterAll(releaseAgentAuthTestDb);

const createFirm = async () => {
  const owner = await signInHuman(
    `route-owner-${Bun.randomUUIDv7()}@stella.dev`,
  );
  const organization = await getAuth().api.createOrganization({
    headers: owner.headers(),
    body: { name: "Route access", slug: `route-access-${Bun.randomUUIDv7()}` },
  });
  await owner.setActiveOrganization(organization.id);
  return {
    owner,
    organizationId: brandPersistedOrganizationId(organization.id),
  };
};

const memberRoutes = apiRoutes.filter(
  ({ definition }) => definition.access === "member",
);
const matterRoutes = apiRoutes.filter(
  ({ definition }) => definition.access === "workspace",
);
const sessionRoutes = apiRoutes.filter(
  ({ definition }) => definition.access === "session",
);
/** Account routes that go by the open organization, as their config declares. */
const declaresOrganization = ({ definition: { config } }: RouteEntry) =>
  "sessionScope" in config;
const organizationSessionRoutes = sessionRoutes.filter(declaresOrganization);
const accountSessionRoutes = sessionRoutes.filter(
  (entry) => !declaresOrganization(entry),
);
const routeName = ({ method, path }: RouteEntry) => `${method} ${path}`;

test("matter paths use matter admission or a known operation-level check", () => {
  // Linking checks both resources in the same transaction. Desktop entries
  // authenticate a device grant and query the active matter on its connection.
  const exceptions = apiRoutes.filter(
    ({ path, definition }) =>
      path.split("/").includes(":workspaceId") &&
      definition.access !== "workspace",
  );
  expect(exceptions.map(routeName).toSorted()).toEqual([
    "PUT /v1/conflict-checks/:checkId/matter/:workspaceId",
    "PUT /v1/desktop/time-entries/:workspaceId",
  ]);
  expect(
    exceptions.some(({ definition }) => definition === linkConflictCheckMatter),
  ).toBe(true);
  expect(
    exceptions.some(({ definition }) => definition === createDesktopTimeEntry),
  ).toBe(true);
  expect(
    matterRoutes
      .filter(({ path }) => !path.split("/").includes(":workspaceId"))
      .map(routeName),
  ).toEqual([]);
});

type Caller = {
  cookie: string;
  workspaceId?: SafeId<"workspace">;
  /** The member the calling page shows; none for a caller that names none. */
  page?: PageMember;
  /** Takes the answer's headers. */
  set?: ResponseSet;
};

const pageHeaders = ({ userId, organizationId }: PageMember) => ({
  [PAGE_USER_HEADER]: userId,
  ...(organizationId === null
    ? {}
    : { [PAGE_ORGANIZATION_HEADER]: organizationId }),
});

// Both endpoint factories ask for the body after checking the caller and
// before validating input or performing a write. Stop at that boundary, even
// on GET. A validation error or a handler's own 404 cannot count as a denial.
const bodyBoundary = new TypeError("Reached route input");
const stopBeforeInput = async () => await Promise.reject(bodyBoundary);

const invoke = async (
  entry: RouteEntry,
  { cookie, workspaceId, page, set = createResponseSet() }: Caller,
  readBody: () => Promise<unknown> = stopBeforeInput,
) => {
  const path =
    workspaceId === undefined
      ? entry.path
      : entry.path.replace(":workspaceId", () => workspaceId);
  return await entry.definition.run({
    ctx: {
      request: new Request(new URL(path, "http://localhost").href, {
        method: entry.method,
        headers: { cookie, ...(page === undefined ? {} : pageHeaders(page)) },
      }),
      server: null,
      routeEntry: entry,
      route: entry.path,
      path,
      params: workspaceId === undefined ? {} : { workspaceId },
      query: {},
      set,
    },
    route: entry.path,
    readBody,
  });
};

const expectAdmission = async (
  entries: readonly RouteEntry[],
  caller: Caller,
) => {
  for (const entry of entries) {
    expect(await rejectionOf(invoke(entry, caller)), routeName(entry)).toBe(
      bodyBoundary,
    );
  }
};

const expectRefusal = async (
  entries: readonly RouteEntry[],
  caller: Caller,
  code: 401 | 404,
) => {
  for (const entry of entries) {
    expect(await invoke(entry, caller), routeName(entry)).toEqual(
      status(code, AUTH_REJECTION_BODY[code]),
    );
  }
};

// timeout: each registered route makes fresh session and membership queries for every phase.
test("mounted member and matter routes recheck the same signed session after each access change", async () => {
  expect(memberRoutes.length).toBeGreaterThan(0);
  expect(matterRoutes.length).toBeGreaterThan(50);
  const { owner, organizationId } = await createFirm();
  const other = await createFirm();
  const workspaceId = createSafeId<"workspace">();
  const name = "Assigned matter";
  // Keep a second owner assigned throughout. Restricted matters must have
  // an internal steward at commit, including when the caller leaves the firm.
  const steward = await signInHuman(
    `route-steward-${Bun.randomUUIDv7()}@stella.dev`,
  );
  await db.transaction(async (tx) => {
    await tx.insert(member).values({
      id: mintAuthProviderIdValue(),
      organizationId,
      userId: steward.userId,
      role: "owner",
      createdAt: new Date("2026-01-01T00:00:00.000Z"),
    });
    await tx.insert(workspaces).values({
      id: workspaceId,
      organizationId,
      name,
      reference: "AM-1",
      visibility: MATTER_VISIBILITY.assignedOnly,
      status: "active",
    });
    await tx
      .insert(workspaceMembers)
      .values({ workspaceId, userId: steward.userId });
  });
  const cookie = owner.cookieHeader();
  const caller = { cookie, workspaceId };
  const detail =
    matterRoutes.find(
      ({ method, path }) =>
        method === "GET" &&
        path === `${STELLA_API_VERSION_PREFIX}/workspaces/:workspaceId`,
    ) ?? panic("Missing matter detail route");
  const readMatter = async () =>
    await invoke(detail, caller, async () => await Promise.resolve(undefined));

  await expectAdmission(memberRoutes, { cookie });
  await expectRefusal(
    matterRoutes,
    { cookie: other.owner.cookieHeader(), workspaceId },
    404,
  );
  // Even an owner of this firm must be assigned.
  await expectRefusal(matterRoutes, caller, 404);
  await db
    .insert(workspaceMembers)
    .values({ workspaceId, userId: owner.userId });
  await expectAdmission(matterRoutes, caller);
  expect(await readMatter()).toMatchObject({ id: workspaceId, name });

  await db
    .delete(workspaceMembers)
    .where(
      and(
        eq(workspaceMembers.workspaceId, workspaceId),
        eq(workspaceMembers.userId, owner.userId),
      ),
    );
  await expectRefusal(matterRoutes, caller, 404);
  expect(await readMatter()).toEqual(status(404, AUTH_REJECTION_BODY[404]));

  // Restore matter access so a stale organization grant cannot hide behind
  // a missing assignment. Keep the original signed cookies throughout.
  await db
    .insert(workspaceMembers)
    .values({ workspaceId, userId: owner.userId });
  expect(await readMatter()).toMatchObject({ id: workspaceId, name });
  await db
    .delete(member)
    .where(
      and(
        eq(member.organizationId, organizationId),
        eq(member.userId, owner.userId),
      ),
    );
  await expectRefusal(memberRoutes, { cookie }, 401);
  await expectRefusal(matterRoutes, caller, 401);
}, 120_000);

// timeout: every registered route reads its session and member once per phase.
test("every mounted route refuses a page that shows another member than the session", async () => {
  expect(sessionRoutes.length).toBeGreaterThan(10);
  const { owner, organizationId: left } = await createFirm();
  const organization = await getAuth().api.createOrganization({
    headers: owner.headers(),
    body: { name: "Now open", slug: `now-open-${Bun.randomUUIDv7()}` },
  });
  const open = brandPersistedOrganizationId(organization.id);
  await owner.setActiveOrganization(open);
  const stranger = await createFirm();
  const workspaceId = createSafeId<"workspace">();
  await db.insert(workspaces).values({
    id: workspaceId,
    organizationId: open,
    name: "Matter",
    reference: "AM-1",
    visibility: MATTER_VISIBILITY.allMembers,
    status: "active",
  });
  const cookie = owner.cookieHeader();
  const { userId } = owner;
  const expectPageRefused = async (
    entries: readonly RouteEntry[],
    caller: Caller,
  ) => {
    for (const entry of entries) {
      const set = createResponseSet();
      expect(await invoke(entry, { ...caller, set }), routeName(entry)).toEqual(
        status(412, PAGE_MEMBER_REJECTION_BODY),
      );
      expect(set.headers[SESSION_REFUSED_HEADER], routeName(entry)).toBe(
        entry.definition.config.effect === "read"
          ? SESSION_REFUSED_FOR_PAGE_READ
          : SESSION_REFUSED_FOR_PAGE,
      );
    }
  };

  const leftPage = { userId, organizationId: left };
  expect(organizationSessionRoutes.map(routeName).toSorted()).toEqual([
    "GET /v1/auth/sso/organization-providers",
    "GET /v1/me/oauth-connections",
    "GET /v1/me/two-factor-requirement",
    "POST /v1/ai-config/validate-provider",
  ]);
  const { changes } = await changedRows(db, {
    act: async () => {
      await expectPageRefused([...organizationSessionRoutes, ...memberRoutes], {
        cookie,
        page: leftPage,
      });
      await expectPageRefused(matterRoutes, {
        cookie,
        workspaceId,
        page: leftPage,
      });
      const strangerPage = {
        userId: stranger.owner.userId,
        organizationId: open,
      };
      await expectPageRefused([...sessionRoutes, ...memberRoutes], {
        cookie,
        page: strangerPage,
      });
      await expectPageRefused(matterRoutes, {
        cookie,
        workspaceId,
        page: strangerPage,
      });
    },
  });
  expect(changes).toEqual({});

  // Any other account route acts on no organization, and a page outside any
  // names its user only.
  await expectAdmission(accountSessionRoutes, { cookie, page: leftPage });
  for (const page of [
    { userId, organizationId: open },
    { userId, organizationId: null },
  ]) {
    await expectAdmission([...organizationSessionRoutes, ...memberRoutes], {
      cookie,
      page,
    });
    await expectAdmission(matterRoutes, { cookie, workspaceId, page });
  }
}, 240_000);

type TwoDevices = { device: HumanBrowser; otherDevice: HumanBrowser };

const sessionEndings = {
  "signed out from another device": async ({ otherDevice }: TwoDevices) => {
    await getAuth().api.revokeOtherSessions({ headers: otherDevice.headers() });
  },
  "past its deadline": async ({ device }: TwoDevices) => {
    const current =
      (await getAuth().api.getSession({ headers: device.headers() })) ??
      panic("The device is signed in");
    await db
      .update(session)
      .set({ expiresAt: new Date(0) })
      .where(eq(session.id, current.session.id));
  },
} satisfies Record<string, (devices: TwoDevices) => Promise<void>>;

// timeout: every registered route reads its session and member once per phase.
test.each(Object.entries(sessionEndings))(
  "every mounted route reads the session it is called with: %s",
  async (_ending, end) => {
    expect(sessionRoutes.length).toBeGreaterThan(10);
    const { owner: device, organizationId } = await createFirm();
    const workspaceId = createSafeId<"workspace">();
    await db.insert(workspaces).values({
      id: workspaceId,
      organizationId,
      name: "Matter",
      reference: "AM-1",
      visibility: MATTER_VISIBILITY.allMembers,
      status: "active",
    });
    const otherDevice = await signInHuman(device.email);
    await otherDevice.setActiveOrganization(organizationId);
    const accountRoutes = [...sessionRoutes, ...memberRoutes];
    const admitted = async (cookie: string) => {
      await expectAdmission(accountRoutes, { cookie });
      await expectAdmission(matterRoutes, { cookie, workspaceId });
    };

    // The same signed cookies throughout, their session snapshot included.
    const cookie = device.cookieHeader();
    await admitted(cookie);
    await end({ device, otherDevice });

    const { changes } = await changedRows(db, {
      act: async () => {
        await expectRefusal(accountRoutes, { cookie }, 401);
        await expectRefusal(matterRoutes, { cookie, workspaceId }, 401);
      },
    });
    expect(changes).toEqual({});

    await admitted(otherDevice.cookieHeader());
  },
  240_000,
);
