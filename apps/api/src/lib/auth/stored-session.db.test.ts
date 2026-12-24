import { symmetricEncrypt } from "better-auth/crypto";
import { panic } from "better-result";
import {
  afterAll,
  describe,
  expect,
  setDefaultTimeout,
  spyOn,
  test,
} from "bun:test";
import { eq, sql } from "drizzle-orm";
import * as v from "valibot";

import { MATTER_VISIBILITY } from "@stll/api-contract/matter-visibility";
import { SESSION_REFUSED_HEADER } from "@stll/api-contract/session-refusal";
import { createTestState } from "@stll/test-state";

import {
  account,
  invitation,
  oauthClient,
  session,
  twoFactor,
} from "@/api/db/auth-schema";
import {
  featureEnrolments,
  PROFESSIONAL_USE_ACCEPTANCE_SOURCE,
  workspaces,
} from "@/api/db/schema";
import { env } from "@/api/env";
import { authCapabilitiesRoute } from "@/api/handlers/auth/routes";
import { routes } from "@/api/http/route";
import {
  createAuth,
  getAuth,
  resolveMemberAuthorization,
} from "@/api/lib/auth";
import { getAuthEndpointUrl } from "@/api/lib/auth/auth-paths";
import { featureAccessGate } from "@/api/lib/auth/feature-access/route";
import type {
  MemberAuthentication,
  MemberAuthorizationLookup,
} from "@/api/lib/auth/member-authorization";
import { recordAccountProfessionalUse } from "@/api/lib/auth/professional-use";
import { SESSION_FREE_AUTH_ENDPOINTS } from "@/api/lib/auth/stored-session-guard";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import {
  createConfirmationOtp,
  TWO_FACTOR_MANAGE_PATH_OTP_PURPOSE,
} from "@/api/lib/confirmation-otp";
import { readDevOtp } from "@/api/lib/dev-otp-store";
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
import {
  authPathsWithoutSessionStep,
  servedAuthEndpoints,
} from "@/api/tests/helpers/mounted-auth-endpoints";
import type { MountedAuthEndpoint } from "@/api/tests/helpers/mounted-auth-endpoints";
import {
  authorizeOAuthClient,
  registerOAuthClient,
} from "@/api/tests/helpers/oauth-grant";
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
// is the stored session behind it: every endpoint of the auth server that needs
// a session reads that row, and so do the member lookup and every route that
// reads no member. `route-access-lifecycle.db.test.ts` walks the routes.

const testState = createTestState({ file: import.meta.path, config: env });
// timeout: each test drives sign-ins and session changes through the real auth
// stack on an in-process database.
setDefaultTimeout(120_000);

let testDb: TestDatabase;

testState.beforeAll(async () => {
  testState.setConfig("FEATURE_TIME_BILLING", true);
  testDb = await initAgentAuthTestDb();
});

const authRoutes = serveRoutesForTest(authCapabilitiesRoute);
const memberRoutes = serveRoutesForTest(
  routes({
    "/member": {
      GET: defineEndpoint.member({ effect: "read" }, () => ({ served: true })),
    },
    "/account": {
      GET: defineEndpoint.session({ effect: "read" }, () => ({ served: true })),
    },
    "/matters/:workspaceId": {
      GET: defineEndpoint.workspace({ effect: "read" }, () => ({
        served: true,
      })),
    },
  }),
);
const gatedRoutes = serveRoutesForTest(
  routes(
    {
      "/gated": {
        GET: defineEndpoint.member({ effect: "read" }, () => ({
          served: true,
        })),
      },
    },
    { middleware: [featureAccessGate("time-billing")] },
  ),
);

afterAll(async () => {
  await authRoutes.stop();
  await memberRoutes.stop();
  await gatedRoutes.stop();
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
    auth = getAuth(),
    body = {},
    query = {},
  }: {
    auth?: Pick<ReturnType<typeof createAuth>, "handler">;
    body?: object;
    query?: Record<string, string>;
  } = {},
) => {
  const url = new URL(getAuthEndpointUrl(path.slice(1)));
  url.search = new URLSearchParams(query).toString();
  return await sendAuthRequest(
    auth,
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

/** One input that carries what the organization endpoints read. */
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

const SESSION_FREE_PATHS: ReadonlySet<string> = new Set(
  SESSION_FREE_AUTH_ENDPOINTS,
);

/** The endpoints that need a session: every served one not listed as free. */
const sessionEndpoints = () =>
  servedAuthEndpoints().filter(({ path }) => !SESSION_FREE_PATHS.has(path));

/** The endpoints that read the session in their own handler. */
const READS_SESSION_IN_HANDLER = [
  "/account-info",
  "/delete-user/callback",
  "/get-access-token",
  "/organization/delete",
  "/organization/get-invitation",
  "/organization/list-user-invitations",
  "/organization/update",
  "/refresh-token",
  "/sign-in-methods/send-otp",
];

/** The session-free endpoints the server's own routes call, not HTTP. */
const SERVED_BY_ROUTES: (typeof SESSION_FREE_AUTH_ENDPOINTS)[number][] = [
  "/.well-known/oauth-authorization-server",
  "/.well-known/openid-configuration",
];

/** The auth server of a deployment that signs in by password as well. */
const passwordAuth = () => {
  testState.setConfig("SELFHOST_LOCAL_PASSWORD_AUTH", true);
  return createAuth();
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

/** A signed-in browser, with an organization where the endpoint acts on one. */
const signedInFor = async ({ path }: MountedAuthEndpoint) => {
  if (!path.startsWith("/organization/")) {
    const browser = await signInHuman(`stored-session-${unique()}@stella.dev`);
    return { browser, input: {} };
  }
  const team = await createTeam();
  return { browser: team.otherDevice, input: organizationInput(team) };
};

/** Each endpoint's answer to one browser's cookies. */
const answersOf = async (
  endpoints: MountedAuthEndpoint[],
  cookie: string,
  input: Parameters<typeof authRequest>[2],
) => {
  const answers: Record<string, unknown> = {};
  for (const { path, method } of endpoints) {
    const response = await authRequest(
      { path: path.replaceAll(/:[a-z_]+/giu, "unknown"), method },
      cookie,
      input,
    );
    const text = await response.text();
    const body: unknown = text.startsWith("{") ? JSON.parse(text) : text;
    answers[`${method} ${path}`] = {
      status: response.status,
      location: response.headers.get("location"),
      body,
    };
  }
  return answers;
};

/** Session-free endpoints whose answer depends on the browser's snapshot. */
const READS_SNAPSHOT: ReadonlySet<string> = new Set([
  // Says who is signed in, from the snapshot while that is fresh.
  "GET /get-session",
  // Without a provider's answer it only picks the page to open: the app, which
  // reads the session itself, or the error page.
  "GET /sso/saml2/sp/acs/:providerId",
]);

const everySessionEndpointRefuses = () =>
  Object.fromEntries(
    sessionEndpoints().map(({ method, path }) => [
      `${method} ${path}`,
      {
        status: 401,
        location: null,
        body: { code: "UNAUTHORIZED", message: "Unauthorized" },
      },
    ]),
  );

type AskWith = (cookie: string) => Promise<unknown>;

const registrationSchema = v.object({ client_id: v.string() });

const enterCode =
  (path: string) => async (): Promise<AskWith> => async (cookie) =>
    await answersOf([{ path, method: "POST" }], cookie, {
      body: { code: "000000" },
    });

/**
 * The session-free endpoints that read the session where there is one, each
 * asked with an input that gets that far.
 */
const READS_SESSION_IF_ANY: Record<
  string,
  (device: HumanBrowser) => Promise<AskWith>
> = {
  "/two-factor/verify-backup-code": enterCode("/two-factor/verify-backup-code"),
  "/two-factor/verify-otp": enterCode("/two-factor/verify-otp"),
  "/two-factor/verify-totp": enterCode("/two-factor/verify-totp"),
  "/oauth2/authorize": async () => {
    const client = await registerOAuthClient();
    return async (cookie) =>
      (await authorizeOAuthClient({ cookieHeader: () => cookie }, client))
        .redirect.pathname;
  },
  "/oauth2/register": async () => async (cookie) => {
    const response = await authRequest(
      { path: "/oauth2/register", method: "POST" },
      cookie,
      {
        body: {
          client_name: "Example app",
          redirect_uris: ["https://app.example.test/callback"],
          token_endpoint_auth_method: "none",
        },
      },
    );
    const { client_id: clientId } = v.parse(
      registrationSchema,
      await response.json(),
    );
    const [registered] = await testDb
      .select({
        userId: oauthClient.userId,
        referenceId: oauthClient.referenceId,
      })
      .from(oauthClient)
      .where(eq(oauthClient.clientId, clientId));
    return { status: response.status, registered };
  },
  "/email-otp/verify-email": async ({ email }) => {
    const auth = passwordAuth();
    return async (cookie) => {
      await auth.api.sendVerificationOTP({
        body: { email, type: "email-verification" },
      });
      const response = await authRequest(
        { path: "/email-otp/verify-email", method: "POST" },
        cookie,
        { auth, body: { email, otp: readDevOtp(email) } },
      );
      return {
        status: response.status,
        renewed: response.headers
          .getSetCookie()
          .filter((setCookie) => !/;\s*max-age=0\b/iu.test(setCookie))
          .map((setCookie) => setCookie.split("=").at(0)),
      };
    };
  },
};

describe("auth endpoints read the stored session", () => {
  test("an endpoint answers without a session exactly when it needs none", () => {
    const withoutStep = authPathsWithoutSessionStep(passwordAuth());
    expect(
      withoutStep.filter((path) => !SESSION_FREE_PATHS.has(path)).toSorted(),
    ).toEqual(READS_SESSION_IN_HANDLER);
    expect(
      SESSION_FREE_AUTH_ENDPOINTS.filter((path) => !withoutStep.includes(path)),
    ).toEqual(SERVED_BY_ROUTES);
  });

  test("every endpoint that needs one refuses a session signed out elsewhere, and nothing is written", async () => {
    expect(sessionEndpoints().length).toBeGreaterThan(50);
    const team = await createTeam();
    const cookie = team.device.cookieHeader();
    await signOutFromOtherDevice(team);
    const before = await databaseContent(testDb);

    expect(
      await answersOf(sessionEndpoints(), cookie, organizationInput(team)),
    ).toEqual(everySessionEndpointRefuses());

    expect(Object.keys(before).length).toBeGreaterThan(100);
    expect(await databaseContent(testDb)).toEqual(before);
  });

  test("every one of them refuses an expired session, and a browser without one", async () => {
    const team = await createTeam();
    const cookie = team.device.cookieHeader();
    await expire(team);
    for (const sent of [cookie, ""]) {
      expect(await answersOf(sessionEndpoints(), sent, {})).toEqual(
        everySessionEndpointRefuses(),
      );
    }
  });

  test("none of them refuses the session of the device that stays", async () => {
    const refused: string[] = [];
    for (const endpoint of sessionEndpoints()) {
      // Their own browser each: some of these requests end the session or
      // remove what the next one reads.
      const { browser, input } = await signedInFor(endpoint);
      const { status } = await authRequest(
        endpoint,
        browser.cookieHeader(),
        input,
      );
      if (status === 401 || status >= 500) {
        refused.push(`${endpoint.method} ${endpoint.path} ${String(status)}`);
      }
    }
    expect(refused).toEqual([]);
  });

  test("the others answer an ended session as they answer no session", async () => {
    const team = await createTeam();
    const cookie = team.device.cookieHeader();
    await signOutFromOtherDevice(team);
    const auth = passwordAuth();
    const endpoints = servedAuthEndpoints(auth).filter(
      ({ method, path }) =>
        SESSION_FREE_PATHS.has(path) &&
        !READS_SNAPSHOT.has(`${method} ${path}`),
    );
    expect(endpoints.length).toBeGreaterThan(20);
    expect(await answersOf(endpoints, cookie, { auth })).toEqual(
      await answersOf(endpoints, "", { auth }),
    );
  });

  test.each(Object.entries(READS_SESSION_IF_ANY))(
    "%s takes an ended session for none, and a stored one for what it is",
    async (_path, prepare) => {
      const team = await createTeam();
      const ended = team.device.cookieHeader();
      const ask = await prepare(team.device);
      await signOutFromOtherDevice(team);
      const signedOut = await ask("");
      expect(await ask(ended)).toEqual(signedOut);
      expect(await ask(team.otherDevice.cookieHeader())).not.toEqual(signedOut);
    },
  );

  test("a browser whose session ended signs out and in again", async () => {
    const team = await createTeam();
    const cookie = team.device.cookieHeader();
    await signOutFromOtherDevice(team);

    const signedOut = await authRequest(
      { path: "/sign-out", method: "POST" },
      cookie,
    );
    expect(signedOut.status).toBe(200);
    expect(await sessionOf(browserJar(signedOut).cookieHeader())).toBeNull();

    const again = await signInHuman(team.device.email);
    expect((await sessionOf(again.cookieHeader()))?.user.id).toBe(
      team.device.userId,
    );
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

const turnOnTwoFactor = async ({ device }: Team) => {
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
  const answer = await authRequest(
    { path: "/two-factor/verify-totp", method: "POST" },
    device.cookieHeader(),
    { body: { code: await code() } },
  );
  expect(answer.status).toBe(200);
  return { answer, code };
};

const enrolInTwoFactor = async (team: Team) => {
  const { answer, code } = await turnOnTwoFactor(team);
  const browser = browserJar(answer);
  await browser.setActiveOrganization(team.organization.id);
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
  "a session renewed by the endpoint it calls": async () => {
    const { device, organization } = await createTeam();
    await testDb
      .update(session)
      .set({
        updatedAt: sql`now() - interval '2 days'`,
        expiresAt: sql`now() + interval '1 day'`,
      })
      .where(eq(session.id, await sessionIdOf(device)));
    // Without the snapshot, the stored session is read, and read again by the
    // endpoint.
    const sent = device
      .cookieHeader()
      .split("; ")
      .filter((cookie) => !cookie.includes("session_data"))
      .join("; ");
    const answer = await authRequest(
      { path: "/revoke-other-sessions", method: "POST" },
      sent,
    );
    expect(answer.status).toBe(200);
    const current = browserJar(answer).cookieHeader();
    expect(current).toContain("session_token=");
    return [{ cookie: current, organizationId: organization.id }];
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

const PASSWORD = "a long enough password";

const setPassword = async (userId: HumanBrowser["userId"]) => {
  const { password } = await getAuth().$context;
  // The schema holds one password account at a time.
  await testDb.delete(account).where(eq(account.providerId, "credential"));
  await testDb.insert(account).values({
    id: Bun.randomUUIDv7(),
    accountId: userId,
    providerId: "credential",
    userId,
    password: await password.hash(PASSWORD),
    createdAt: new Date(0),
    updatedAt: new Date(0),
  });
};

type Replacement = { earlier: string; replaced: Response };

/** What a member turns on or off in Settings, under a new session each time. */
const REPLACES_SESSION: Record<string, (team: Team) => Promise<Replacement>> = {
  "two-factor turned on": async (team) => {
    const earlier = team.device.cookieHeader();
    const { answer } = await turnOnTwoFactor(team);
    return { earlier, replaced: answer };
  },
  "two-factor turned off": async (team) => {
    const { browser } = await enrolInTwoFactor(team);
    const earlier = browser.cookieHeader();
    const otp = await createConfirmationOtp({
      purpose: TWO_FACTOR_MANAGE_PATH_OTP_PURPOSE["/two-factor/disable"],
      email: team.device.email,
    });
    return {
      earlier,
      replaced: await authRequest(
        { path: "/two-factor/disable", method: "POST" },
        earlier,
        { body: { otp: otp.unwrap("The code must be created") } },
      ),
    };
  },
};

const changePassword = async ({ device }: Team): Promise<Replacement> => {
  await setPassword(device.userId);
  const earlier = device.cookieHeader();
  return {
    earlier,
    replaced: await authRequest(
      { path: "/change-password", method: "POST" },
      earlier,
      {
        body: {
          currentPassword: PASSWORD,
          newPassword: `${PASSWORD} again`,
          revokeOtherSessions: true,
        },
      },
    ),
  };
};

const withoutSnapshot = (cookieHeader: string) =>
  cookieHeader
    .split("; ")
    .filter((cookie) => !cookie.includes("session_data"))
    .join("; ");

/** What every kind of route that reads the session tells one browser. */
const everyRouteFor = async (cookie: string, workspaceId: string) => {
  const get = async (server: typeof memberRoutes, path: string) =>
    await server.fetch(
      new Request(`http://localhost${path}`, { headers: { cookie } }),
    );
  const answers = {
    endpoint: await authRequest(LIST_MEMBERS, cookie),
    organizationProviders: await listOrganizationProviders(cookie),
    account: await get(memberRoutes, "/account"),
    member: await get(memberRoutes, "/member"),
    matter: await get(memberRoutes, `/matters/${workspaceId}`),
    gated: await get(gatedRoutes, "/gated"),
  };
  return Object.fromEntries(
    Object.entries(answers).map(([route, { status, headers }]) => [
      route,
      { status, refused: headers.has(SESSION_REFUSED_HEADER) },
    ]),
  );
};

const ROUTES = [
  "endpoint",
  "organizationProviders",
  "account",
  "member",
  "matter",
  "gated",
] as const;

const everyRoute = (answer: { status: number; refused: boolean }) =>
  Object.fromEntries(ROUTES.map((route) => [route, answer]));

describe("a request that names a replaced session", () => {
  test.each(Object.entries(REPLACES_SESSION))(
    "is told so, and is served in the same organization under the new one: %s",
    async (_name, replace) => {
      const team = await createTeam();
      const organizationId = brandPersistedOrganizationId(team.organization.id);
      await testDb.insert(featureEnrolments).values({
        userId: team.device.userId,
        organizationId,
        featureId: "time-billing",
      });
      const workspaceId = await createMatter(team.organization.id);

      const { earlier, replaced } = await replace(team);
      expect(replaced.status).toBe(200);
      const current = browserJar(replaced).cookieHeader();

      expect(await everyRouteFor(earlier, workspaceId)).toEqual(
        everyRoute({ status: 401, refused: true }),
      );
      expect(await everyRouteFor(current, workspaceId)).toEqual(
        everyRoute({ status: 200, refused: false }),
      );

      const readSession = async (cookie: string) =>
        await authRequest({ path: "/get-session", method: "GET" }, cookie);
      const read = await readSession(withoutSnapshot(earlier));
      expect(await read.json()).toBeNull();
      expect(read.headers.has(SESSION_REFUSED_HEADER)).toBe(true);
      expect(
        (await readSession(current)).headers.has(SESSION_REFUSED_HEADER),
      ).toBe(false);
      expect((await sessionOf(current))?.session.activeOrganizationId).toBe(
        organizationId,
      );
    },
  );

  test("is told so after a changed password, whose new session names no organization yet", async () => {
    const team = await createTeam();
    const workspaceId = await createMatter(team.organization.id);
    const { earlier, replaced } = await changePassword(team);
    expect(replaced.status).toBe(200);
    const current = browserJar(replaced).cookieHeader();

    expect(await everyRouteFor(earlier, workspaceId)).toEqual(
      everyRoute({ status: 401, refused: true }),
    );
    const read = await sessionOf(current);
    expect(read?.user.id).toBe(team.device.userId);
    expect(read?.session.activeOrganizationId ?? null).toBeNull();
  });

  test("a browser that never signed in learns nothing about a gated route", async () => {
    const forged = "stella.session_token=unknown.signature";
    for (const cookie of ["", forged]) {
      const answers = await everyRouteFor(cookie, createSafeId<"workspace">());
      expect(answers["gated"]).toEqual({ status: 404, refused: false });
      expect(
        (
          await authRequest({ path: "/get-session", method: "GET" }, cookie)
        ).headers.has(SESSION_REFUSED_HEADER),
      ).toBe(false);
    }
  });
});

const failToRead = async (): Promise<never> =>
  await Promise.reject(new Error("The read failed"));

/** The two rows the auth library reads a session from. */
test.each(["findSession", "findUserById"] as const)(
  "a session whose first read failed is read again and judged: %s",
  async (read) => {
    const team = await createTeam();
    const cookie = withoutSnapshot(team.device.cookieHeader());
    const { internalAdapter } = await getAuth().$context;
    const reads = spyOn(internalAdapter, read);
    try {
      reads.mockImplementationOnce(failToRead);
      expect((await authRequest(LIST_MEMBERS, cookie)).status).toBe(200);
      expect(reads.mock.calls.length).toBeGreaterThan(1);

      await signOutFromOtherDevice(team);
      reads.mockImplementationOnce(failToRead);
      const refused = await authRequest(LIST_MEMBERS, cookie);
      expect(refused.status).toBe(401);
      expect(refused.headers.has(SESSION_REFUSED_HEADER)).toBe(true);
    } finally {
      reads.mockRestore();
    }
  },
);

test("an account that cannot be read is a failure, not a refusal", async () => {
  const team = await createTeam();
  const cookie = team.device.cookieHeader();
  await testDb.execute(sql`alter table "user" rename to "user_away"`);
  try {
    for (const sent of [cookie, withoutSnapshot(cookie)]) {
      const failed = await authRequest(LIST_MEMBERS, sent);
      expect(failed.status).toBe(500);
      expect(failed.headers.has(SESSION_REFUSED_HEADER)).toBe(false);
    }
  } finally {
    await testDb.execute(sql`alter table "user_away" rename to "user"`);
  }
});

/** The three places that read the stored session, by the routes behind each. */
const READERS_OF_THE_STORED_SESSION = {
  "an auth endpoint": ["endpoint"],
  "a route that reads no member": ["account", "organizationProviders"],
  "a member lookup": ["member", "matter", "gated"],
} as const satisfies Record<string, readonly (typeof ROUTES)[number][]>;

describe("a stored session that cannot be read", () => {
  test.each(Object.entries(READERS_OF_THE_STORED_SESSION))(
    "is a failure, not a refusal: %s",
    async (_reader, readers) => {
      const team = await createTeam();
      const cookie = team.device.cookieHeader();
      const workspaceId = await createMatter(team.organization.id);
      const answers: unknown[] = [];
      await testDb.execute(sql`alter table "session" rename to "session_away"`);
      try {
        for (const sent of [cookie, withoutSnapshot(cookie)]) {
          const answered = await everyRouteFor(sent, workspaceId);
          answers.push(readers.map((route) => [route, answered[route]]));
        }
      } finally {
        await testDb.execute(
          sql`alter table "session_away" rename to "session"`,
        );
      }
      const failed = readers.map((route) => [
        route,
        { status: 500, refused: false },
      ]);
      expect(answers).toEqual([failed, failed]);
    },
  );
});
