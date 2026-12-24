import { symmetricEncrypt } from "better-auth/crypto";
import { panic } from "better-result";
import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { eq, sql } from "drizzle-orm";

import { MATTER_VISIBILITY } from "@stll/api-contract/matter-visibility";
import { createTestState } from "@stll/test-state";

import { invitation, session, twoFactor } from "@/api/db/auth-schema";
import {
  PROFESSIONAL_USE_ACCEPTANCE_SOURCE,
  workspaces,
} from "@/api/db/schema";
import { env } from "@/api/env";
import { authCapabilitiesRoute } from "@/api/handlers/auth/routes";
import { routes } from "@/api/http/route";
import { getAuth, resolveMemberAuthorization } from "@/api/lib/auth";
import { getAuthEndpointUrl } from "@/api/lib/auth/auth-paths";
import type {
  MemberAuthentication,
  MemberAuthorizationLookup,
} from "@/api/lib/auth/member-authorization";
import { recordAccountProfessionalUse } from "@/api/lib/auth/professional-use";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { defineEndpoint } from "@/api/lib/endpoints";
import { brandPersistedOrganizationId } from "@/api/lib/safe-id-boundaries";
import { sendAuthRequest } from "@/api/tests/helpers/auth-request";
import { databaseContent } from "@/api/tests/helpers/database-content";
import {
  signInHuman,
  signInHumanWithSecondFactor,
} from "@/api/tests/helpers/human-session";
import type { HumanBrowser } from "@/api/tests/helpers/human-session";
import {
  initAgentAuthTestDb,
  releaseAgentAuthTestDb,
} from "@/api/tests/helpers/mock-agent-auth-db";
import { mountedAuthEndpoints } from "@/api/tests/helpers/mounted-auth-endpoints";
import type { MountedAuthEndpoint } from "@/api/tests/helpers/mounted-auth-endpoints";
import { serveRoutesForTest } from "@/api/tests/helpers/serve-routes";
import {
  addMember,
  browserJar,
  createIdentityProvider,
  createOrganization,
  registerProvider,
  sessionOf,
  setSsoRequirement,
  signedInBrowser,
  signInWithSso,
  unique,
  verifiedClaims,
} from "@/api/tests/helpers/sso-identity-provider";
import type { TestDatabase } from "@/api/tests/security/test-utils";

// A browser presents a signed snapshot of its session. What answers a request
// is the stored session behind it: every organization endpoint of the auth
// server reads that row, and so do the member lookup and every route that
// reads no member. `route-access-lifecycle.db.test.ts` walks the routes.

const testState = createTestState({ file: import.meta.path, config: env });
// timeout: each test drives sign-ins and session changes through the real auth
// stack on an in-process database.
setDefaultTimeout(120_000);

let testDb: TestDatabase;

testState.beforeAll(async () => {
  testDb = await initAgentAuthTestDb();
});

const authRoutes = serveRoutesForTest(authCapabilitiesRoute);
const memberRoutes = serveRoutesForTest(
  routes({
    "/member": {
      GET: defineEndpoint.member({ effect: "read" }, () => ({ served: true })),
    },
    "/matters/:workspaceId": {
      GET: defineEndpoint.workspace({ effect: "read" }, () => ({
        served: true,
      })),
    },
  }),
);

afterAll(async () => {
  await authRoutes.stop();
  await memberRoutes.stop();
  await releaseAgentAuthTestDb();
});

const sessionIdOf = async (browser: Pick<HumanBrowser, "cookieHeader">) =>
  (await sessionOf(browser.cookieHeader()))?.session.id ??
  panic("The browser is not signed in");

/**
 * One owner on two devices, both in an organization with a colleague and an
 * open invitation, and a second organization of the same owner.
 */
const createTeam = async () => {
  const email = `stored-session-${unique()}@stella.dev`;
  const device = await signInHuman(email);
  const organization = await createOrganization(device, "first");
  const second = await createOrganization(device, "second");
  const colleague = await signInHuman(`colleague-${unique()}@stella.dev`);
  await addMember(testDb, organization.id, colleague.userId);
  const [invited] = await testDb
    .insert(invitation)
    .values({
      id: Bun.randomUUIDv7(),
      organizationId: organization.id,
      email: `invited-${unique()}@stella.dev`,
      role: "member",
      status: "pending",
      expiresAt: sql`now() + interval '1 day'`,
      inviterId: device.userId,
    })
    .returning({ id: invitation.id });
  await device.setActiveOrganization(organization.id);
  const otherDevice = await signInHuman(email);
  await otherDevice.setActiveOrganization(organization.id);
  return {
    colleague,
    device,
    invitationId: invited?.id ?? panic("The invitation is not stored"),
    organization,
    otherDevice,
    second,
  };
};

type Team = Awaited<ReturnType<typeof createTeam>>;

const authRequest = async (
  { path, method }: MountedAuthEndpoint,
  cookie: string,
  {
    body = {},
    query = {},
  }: { body?: object; query?: Record<string, string> } = {},
) => {
  const url = new URL(getAuthEndpointUrl(path.slice(1)));
  url.search = new URLSearchParams(query).toString();
  return await sendAuthRequest(
    getAuth(),
    new Request(url.href, {
      method,
      headers: {
        cookie,
        "content-type": "application/json",
        origin: new URL(env.FRONTEND_URL).origin,
      },
      ...(method === "GET" ? {} : { body: JSON.stringify(body) }),
    }),
  );
};

/** One input that carries what each organization endpoint reads. */
const organizationInput = ({
  colleague,
  invitationId,
  organization,
}: Team) => ({
  query: { organizationId: organization.id, id: invitationId },
  body: {
    organizationId: organization.id,
    data: { name: "Renamed" },
    email: `new-${unique()}@stella.dev`,
    role: "member",
    invitationId,
    memberIdOrEmail: colleague.email,
    memberId: colleague.userId,
    slug: `stored-session-${unique()}`,
    name: "Another organization",
    permissions: { organization: ["update"] },
  },
});

/** The organization endpoints the auth server serves, from its own list. */
const organizationEndpoints = () => {
  const disabled = new Set<string>(getAuth().options.disabledPaths);
  return mountedAuthEndpoints().filter(
    ({ path }) => path.startsWith("/organization/") && !disabled.has(path),
  );
};

const SESSION_REFUSAL = {
  status: 401,
  body: { code: "UNAUTHORIZED", message: "Unauthorized" },
};

const REVOKE_SESSION = { path: "/revoke-session-by-id", method: "POST" };

const signOutFromOtherDevice = async ({ device, otherDevice }: Team) => {
  const answer = await authRequest(REVOKE_SESSION, otherDevice.cookieHeader(), {
    body: { sessionId: await sessionIdOf(device) },
  });
  expect(answer.status).toBe(200);
};

const expire = async ({ device }: Pick<Team, "device">) => {
  await testDb
    .update(session)
    .set({ expiresAt: new Date(0) })
    .where(eq(session.id, await sessionIdOf(device)));
};

/** Each organization endpoint's answer to the first device's cookies. */
const answersAfter = async (team: Team, end: (team: Team) => Promise<void>) => {
  const cookie = team.device.cookieHeader();
  await end(team);
  const before = await databaseContent(testDb);
  const answers: Record<string, unknown> = {};
  for (const endpoint of organizationEndpoints()) {
    const response = await authRequest(
      endpoint,
      cookie,
      organizationInput(team),
    );
    answers[`${endpoint.method} ${endpoint.path}`] = {
      status: response.status,
      body: await response.json(),
    };
  }
  return { answers, before, after: await databaseContent(testDb) };
};

const everyEndpointAnswers = (answer: object) =>
  Object.fromEntries(
    organizationEndpoints().map(({ method, path }) => [
      `${method} ${path}`,
      answer,
    ]),
  );

describe("organization endpoints read the stored session", () => {
  test("every endpoint refuses a session signed out elsewhere, and nothing is written", async () => {
    expect(organizationEndpoints().length).toBeGreaterThan(15);
    const { answers, before, after } = await answersAfter(
      await createTeam(),
      signOutFromOtherDevice,
    );
    expect(answers).toEqual(everyEndpointAnswers(SESSION_REFUSAL));
    expect(Object.keys(before).length).toBeGreaterThan(100);
    expect(after).toEqual(before);
  });

  test("every endpoint refuses an expired session", async () => {
    const { answers } = await answersAfter(await createTeam(), expire);
    expect(answers).toEqual(everyEndpointAnswers(SESSION_REFUSAL));
  });

  test("no endpoint refuses the session of the device that stays", async () => {
    const refused: string[] = [];
    for (const endpoint of organizationEndpoints()) {
      // A team each: some of these requests remove what the next one reads.
      const team = await createTeam();
      const { status } = await authRequest(
        endpoint,
        team.otherDevice.cookieHeader(),
        organizationInput(team),
      );
      if (status === 401 || status >= 500) {
        refused.push(`${endpoint.method} ${endpoint.path} ${String(status)}`);
      }
    }
    expect(refused).toEqual([]);
  });
});

const listOrganizationProviders = async (cookie: string) =>
  await authRoutes.fetch(
    new Request("http://localhost/auth/sso/organization-providers", {
      headers: { cookie },
    }),
  );

test("the organization's sign-in providers are listed for a stored session only", async () => {
  const team = await createTeam();
  const cookie = team.device.cookieHeader();
  expect((await listOrganizationProviders(cookie)).status).toBe(200);
  await signOutFromOtherDevice(team);
  expect((await listOrganizationProviders(cookie)).status).toBe(401);
  expect(
    (await listOrganizationProviders(team.otherDevice.cookieHeader())).status,
  ).toBe(200);
});

const createMatter = async (organizationId: string) => {
  const workspaceId = createSafeId<"workspace">();
  await testDb.insert(workspaces).values({
    id: workspaceId,
    organizationId: brandPersistedOrganizationId(organizationId),
    name: "Matter",
    reference: workspaceId,
    visibility: MATTER_VISIBILITY.allMembers,
    status: "active",
  });
  return workspaceId;
};

describe("a member lookup reads the session it belongs to", () => {
  const memberFor = async (
    authentication: MemberAuthentication,
    lookup: Pick<MemberAuthorizationLookup, "organizationId" | "userId"> & {
      workspaceId?: SafeId<"workspace">;
    },
  ) => {
    const found = await resolveMemberAuthorization(
      { ...lookup, authentication },
      testDb,
    );
    return found === null
      ? null
      : { role: found.role, matter: found.workspace?.id };
  };

  test.each(["the organization", "one matter"])(
    "a member of %s",
    async (scope) => {
      const { colleague, device, organization, otherDevice, second } =
        await createTeam();
      const matterIn = async (organizationId: string) =>
        scope === "one matter"
          ? { workspaceId: await createMatter(organizationId) }
          : {};
      const lookup = {
        organizationId: brandPersistedOrganizationId(organization.id),
        userId: device.userId,
        ...(await matterIn(organization.id)),
      };
      const secondLookup = {
        organizationId: brandPersistedOrganizationId(second.id),
        userId: device.userId,
        ...(await matterIn(second.id)),
      };
      const owner = { role: "owner", matter: lookup.workspaceId };
      const browser = (sessionId: string) =>
        ({
          kind: "browser_session",
          sessionId,
        }) as const satisfies MemberAuthentication;
      const deviceSession = browser(await sessionIdOf(device));
      const otherSession = browser(await sessionIdOf(otherDevice));

      expect(await memberFor(deviceSession, lookup)).toEqual(owner);
      // The session serves each of its account's organizations.
      expect(await memberFor(deviceSession, secondLookup)).toEqual({
        role: "owner",
        matter: secondLookup.workspaceId,
      });
      expect(
        await memberFor(browser(await sessionIdOf(colleague)), lookup),
      ).toBeNull();
      expect(await memberFor(browser(Bun.randomUUIDv7()), lookup)).toBeNull();

      const appGrant: MemberAuthentication = {
        kind: "app_grant",
        sessionId: deviceSession.sessionId,
        grantId: null,
        autoConnectIssuerId: null,
      };
      await expire({ device });
      expect(await memberFor(deviceSession, lookup)).toBeNull();
      expect(await memberFor(otherSession, lookup)).toEqual(owner);
      // A credential with checks of its own names no browser session.
      expect(await memberFor(appGrant, lookup)).toEqual(owner);
      expect(await memberFor({ kind: "credential" }, lookup)).toEqual(owner);
      await getAuth().api.revokeOtherSessions({
        headers: otherDevice.headers(),
      });
      expect(await memberFor(deviceSession, lookup)).toBeNull();
      expect(await memberFor(appGrant, lookup)).toEqual(owner);
    },
  );
});

const LIST_MEMBERS = { path: "/organization/list-members", method: "GET" };

type SignedInRequest = { cookie: string; organizationId: string };

const enrolInTwoFactor = async ({ device, organization }: Team) => {
  const secret = `stored-session-${unique()}`;
  const key = (await getAuth().$context).secretConfig;
  await testDb.insert(twoFactor).values({
    id: Bun.randomUUIDv7(),
    userId: device.userId,
    secret: await symmetricEncrypt({ key, data: secret }),
    backupCodes: await symmetricEncrypt({ key, data: "[]" }),
    verified: false,
  });
  const code = async () =>
    (await getAuth().api.generateTOTP({ body: { secret } })).code;
  const enrolled = await authRequest(
    { path: "/two-factor/verify-totp", method: "POST" },
    device.cookieHeader(),
    { body: { code: await code() } },
  );
  expect(enrolled.status).toBe(200);
  const browser = browserJar(enrolled);
  await browser.setActiveOrganization(organization.id);
  return { browser, code };
};

/** Every way in, and every change after which the browser stays signed in. */
const SIGNED_IN: Record<string, () => Promise<SignedInRequest[]>> = {
  "a session renewed under a new token": async () => {
    const { device, organization } = await createTeam();
    const earlier = device.cookieHeader();
    await testDb
      .update(session)
      .set({
        updatedAt: sql`now() - interval '2 days'`,
        expiresAt: sql`now() + interval '1 day'`,
      })
      .where(eq(session.id, await sessionIdOf(device)));
    const renewed = await sendAuthRequest(
      getAuth(),
      new Request(getAuthEndpointUrl("get-session?disableCookieCache=true"), {
        headers: { cookie: earlier },
      }),
    );
    const current = browserJar(renewed).cookieHeader();
    expect(current).toContain("session_token=");
    // A request sent before the renewal answered still holds the old token.
    return [earlier, current].map((cookie) => ({
      cookie,
      organizationId: organization.id,
    }));
  },
  "a member who changed the active organization": async () => {
    const { device, organization, second } = await createTeam();
    const earlier = device.cookieHeader();
    await device.setActiveOrganization(second.id);
    return [
      { cookie: earlier, organizationId: organization.id },
      { cookie: device.cookieHeader(), organizationId: second.id },
    ];
  },
  "a sign-in right after an organization change": async () => {
    const { device, second } = await createTeam();
    await device.setActiveOrganization(second.id);
    const next = await signInHuman(device.email);
    await next.setActiveOrganization(second.id);
    return [device, next].map((browser) => ({
      cookie: browser.cookieHeader(),
      organizationId: second.id,
    }));
  },
  "a single sign-on session the organization requires": async () => {
    const { organization } = await createTeam();
    const domain = `stored-session-${unique()}.test`;
    const provider = await registerProvider(testDb, organization.id, [domain]);
    const browser = signedInBrowser(
      await signInWithSso(
        await createIdentityProvider(),
        provider.providerId,
        verifiedClaims(unique(), `person-${unique()}@${domain}`),
      ),
    );
    await addMember(testDb, organization.id, browser.userId);
    const accepted = await recordAccountProfessionalUse({
      userId: browser.userId,
      source: PROFESSIONAL_USE_ACCEPTANCE_SOURCE.interactive,
    });
    expect(accepted.isOk()).toBe(true);
    await setSsoRequirement(testDb, organization.id, "required");
    await browser.setActiveOrganization(organization.id);
    return [
      { cookie: browser.cookieHeader(), organizationId: organization.id },
    ];
  },
  "a session that replaced itself when two-factor was turned on": async () => {
    const team = await createTeam();
    const { browser } = await enrolInTwoFactor(team);
    return [
      { cookie: browser.cookieHeader(), organizationId: team.organization.id },
    ];
  },
  "a sign-in completed with a second factor": async () => {
    const team = await createTeam();
    const { code } = await enrolInTwoFactor(team);
    const next = await signInHumanWithSecondFactor(team.device.email, {
      kind: "totp",
      code,
    });
    await next.setActiveOrganization(team.organization.id);
    return [
      { cookie: next.cookieHeader(), organizationId: team.organization.id },
    ];
  },
};

const memberRouteStatus = async (path: string, cookie: string) =>
  (
    await memberRoutes.fetch(
      new Request(`http://localhost${path}`, { headers: { cookie } }),
    )
  ).status;

describe("a stored session is admitted", () => {
  test.each(Object.entries(SIGNED_IN))("%s", async (_name, signIn) => {
    for (const { cookie, organizationId } of await signIn()) {
      const workspaceId = await createMatter(organizationId);
      expect({
        endpoint: (await authRequest(LIST_MEMBERS, cookie)).status,
        member: await memberRouteStatus("/member", cookie),
        matter: await memberRouteStatus(`/matters/${workspaceId}`, cookie),
      }).toEqual({ endpoint: 200, member: 200, matter: 200 });
    }
  });
});
