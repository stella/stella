import { afterAll, expect, setDefaultTimeout, test } from "bun:test";
import { eq } from "drizzle-orm";

import {
  PAGE_MEMBER_CHANGED_CODE,
  PAGE_ORGANIZATION_HEADER,
  PAGE_USER_HEADER,
} from "@stll/api-contract/page-member";
import {
  SESSION_REFUSED_FOR_PAGE,
  SESSION_REFUSED_FOR_PAGE_READ,
  SESSION_REFUSED_HEADER,
} from "@stll/api-contract/session-refusal";
import { createTestState } from "@stll/test-state";

import { invitation } from "@/api/db/auth-schema";
import { env } from "@/api/env";
import { routes } from "@/api/http/route";
import { createAuth, getAuth } from "@/api/lib/auth";
import { getAuthEndpointUrl } from "@/api/lib/auth/auth-paths";
import { featureAccessGate } from "@/api/lib/auth/feature-access/route";
import {
  AUTH_ENDPOINT_PAGE_COMPARISON,
  comparedForPage,
} from "@/api/lib/auth/page-comparison";
import { ORGANIZATION_ENDPOINT_SSO } from "@/api/lib/auth/sso-organization-guard";
import { defineEndpoint } from "@/api/lib/endpoints";
import { sendAuthRequest } from "@/api/tests/helpers/auth-request";
import { changedRows } from "@/api/tests/helpers/changed-rows";
import { signInHuman } from "@/api/tests/helpers/human-session";
import {
  initAgentAuthTestDb,
  releaseAgentAuthTestDb,
} from "@/api/tests/helpers/mock-agent-auth-db";
import { servedAuthEndpoints } from "@/api/tests/helpers/mounted-auth-endpoints";
import type { MountedAuthEndpoint } from "@/api/tests/helpers/mounted-auth-endpoints";
import { serveRoutesForTest } from "@/api/tests/helpers/serve-routes";
import {
  createOrganization,
  unique,
} from "@/api/tests/helpers/sso-identity-provider";
import type { TestDatabase } from "@/api/tests/security/test-utils";

// `route-access-lifecycle.db.test.ts` walks the product's own routes.

const testState = createTestState({ file: import.meta.path, config: env });
// timeout: each test signs in through the real auth stack.
setDefaultTimeout(120_000);

let testDb: TestDatabase;

testState.beforeAll(async () => {
  testState.setConfig("FEATURE_TIME_BILLING", true);
  testDb = await initAgentAuthTestDb();
});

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
  await gatedRoutes.stop();
  await releaseAgentAuthTestDb();
});

/** One owner of two organizations, with the second one open. */
const createOwner = async () => {
  const owner = await signInHuman(`page-member-${unique()}@stella.dev`);
  const left = await createOrganization(owner, "left");
  const open = await createOrganization(owner, "open");
  await owner.setActiveOrganization(open.id);
  return { owner, left, open };
};

type AuthRequestOptions = MountedAuthEndpoint & {
  headers: Record<string, string>;
  body?: object;
};

/** The endpoints that take a form instead of JSON. */
const TAKES_FORM: ReadonlySet<string> = new Set(["/oauth2/authorize"]);

const authRequest = async ({
  path,
  method,
  headers,
  body = {},
}: AuthRequestOptions) =>
  await sendAuthRequest(
    getAuth(),
    new Request(getAuthEndpointUrl(path.slice(1)), {
      method,
      headers: {
        ...headers,
        "content-type": TAKES_FORM.has(path)
          ? "application/x-www-form-urlencoded"
          : "application/json",
        origin: new URL(env.FRONTEND_URL).origin,
      },
      ...(method === "GET" ? {} : { body: JSON.stringify(body) }),
    }),
  );

/** What each served endpoint compares, whatever the deployment signs in by. */
const endpointsComparing = (compared: ReturnType<typeof comparedForPage>) =>
  servedAuthEndpoints()
    .filter(({ path }) => comparedForPage(path) === compared)
    .map(({ path, method }) => ({
      path: path.replaceAll(/:[a-z_]+/giu, "unknown"),
      method,
    }));

const expectPageRefused = async (request: AuthRequestOptions) => {
  const response = await authRequest(request);
  expect(response.status, request.path).toBe(412);
  expect(response.headers.get(SESSION_REFUSED_HEADER), request.path).toBe(
    SESSION_REFUSED_FOR_PAGE,
  );
  expect(await response.json(), request.path).toMatchObject({
    code: PAGE_MEMBER_CHANGED_CODE,
  });
};

test("every served auth endpoint has one class", () => {
  const classed = new Set<string>([
    ...Object.keys(AUTH_ENDPOINT_PAGE_COMPARISON),
    ...Object.entries(ORGANIZATION_ENDPOINT_SSO).flatMap(([path, acts]) =>
      acts === "recovery" ? [] : [path],
    ),
  ]);
  testState.setConfig("SELFHOST_LOCAL_PASSWORD_AUTH", true);
  const served = servedAuthEndpoints(createAuth());
  expect(served.length).toBeGreaterThan(70);
  expect(
    served.map(({ path }) => path).filter((path) => !classed.has(path)),
  ).toEqual([]);
});

test("every auth endpoint refuses a page that shows another member than it acts for", async () => {
  const { owner, left, open } = await createOwner();
  const cookie = owner.cookieHeader();
  const onAccount = endpointsComparing("account");
  const onMember = endpointsComparing("member");
  expect(onAccount.length).toBeGreaterThan(30);
  expect(onMember.map(({ path }) => path)).toContain("/oauth2/consent");
  expect(onMember.length).toBeGreaterThan(15);
  const { changes } = await changedRows(testDb, {
    act: async () => {
      for (const endpoint of [...onAccount, ...onMember]) {
        await expectPageRefused({
          ...endpoint,
          headers: {
            cookie,
            [PAGE_USER_HEADER]: "another-user",
            [PAGE_ORGANIZATION_HEADER]: open.id,
          },
        });
      }
      for (const endpoint of onMember) {
        await expectPageRefused({
          ...endpoint,
          headers: {
            cookie,
            [PAGE_USER_HEADER]: owner.userId,
            [PAGE_ORGANIZATION_HEADER]: left.id,
          },
        });
      }
    },
  });
  expect(changes).toEqual({});
});

test("a page that shows another member can still sign in and sign out", async () => {
  const { owner, left } = await createOwner();
  const open = endpointsComparing(null);
  expect(open.map(({ path }) => path)).toEqual(
    expect.arrayContaining(["/get-session", "/sign-in/email-otp", "/sign-out"]),
  );
  for (const endpoint of open) {
    const response = await authRequest({
      ...endpoint,
      headers: {
        cookie: owner.cookieHeader(),
        [PAGE_USER_HEADER]: "another-user",
        [PAGE_ORGANIZATION_HEADER]: left.id,
      },
    });
    expect(response.status, endpoint.path).not.toBe(412);
    expect(
      response.headers.get(SESSION_REFUSED_HEADER),
      endpoint.path,
    ).not.toBe(SESSION_REFUSED_FOR_PAGE);
  }
});

test("a page opens its organization again, but only for its own account", async () => {
  const { owner, left, open } = await createOwner();
  const reopen = {
    path: "/organization/set-active",
    method: "POST",
    body: { organizationId: left.id },
  } as const;
  const openIn = async () =>
    (
      await getAuth().api.getSession({
        headers: new Headers({ cookie: owner.cookieHeader() }),
        query: { disableCookieCache: true },
      })
    )?.session.activeOrganizationId;

  await expectPageRefused({
    ...reopen,
    headers: {
      cookie: owner.cookieHeader(),
      [PAGE_USER_HEADER]: "another-user",
      [PAGE_ORGANIZATION_HEADER]: left.id,
    },
  });
  expect(await openIn()).toBe(open.id);

  const response = await authRequest({
    ...reopen,
    headers: {
      cookie: owner.cookieHeader(),
      [PAGE_USER_HEADER]: owner.userId,
      [PAGE_ORGANIZATION_HEADER]: left.id,
    },
  });
  expect(response.status).toBe(200);
  expect(await openIn()).toBe(left.id);
});

test("an account endpoint runs whichever organization is open", async () => {
  const { owner, left } = await createOwner();
  const response = await authRequest({
    path: "/update-user",
    method: "POST",
    headers: {
      cookie: owner.cookieHeader(),
      [PAGE_USER_HEADER]: owner.userId,
      [PAGE_ORGANIZATION_HEADER]: left.id,
    },
    body: { name: "Renamed" },
  });
  expect(response.status).toBe(200);
});

test("consent goes by the organization stored now, not by the browser's snapshot", async () => {
  const { owner, left, open } = await createOwner();
  await owner.setActiveOrganization(left.id);
  const snapshot = owner.cookieHeader();
  await owner.setActiveOrganization(open.id);
  await expectPageRefused({
    path: "/oauth2/consent",
    method: "POST",
    headers: {
      cookie: snapshot,
      [PAGE_USER_HEADER]: owner.userId,
      [PAGE_ORGANIZATION_HEADER]: left.id,
    },
    body: { accept: true },
  });
});

test("an invitation is sent from the organization the page shows, or not at all", async () => {
  const { owner, left, open } = await createOwner();
  const invite = async (organizationId: string, email: string) =>
    await authRequest({
      path: "/organization/invite-member",
      method: "POST",
      headers: {
        cookie: owner.cookieHeader(),
        [PAGE_USER_HEADER]: owner.userId,
        [PAGE_ORGANIZATION_HEADER]: organizationId,
      },
      body: { email, role: "member" },
    });
  const invitedTo = async (email: string) =>
    await testDb
      .select({ organizationId: invitation.organizationId })
      .from(invitation)
      .where(eq(invitation.email, email));
  const email = `invited-${unique()}@stella.dev`;

  expect((await invite(left.id, email)).status).toBe(412);
  expect(await invitedTo(email)).toEqual([]);

  expect((await invite(open.id, email)).status).toBe(200);
  expect(await invitedTo(email)).toEqual([{ organizationId: open.id }]);
});

test("a gated route tells the page, not that it is absent", async () => {
  const { owner, left, open } = await createOwner();
  const answerFor = async (organizationId: string) => {
    const response = await gatedRoutes.fetch(
      new Request("http://localhost/gated", {
        headers: {
          cookie: owner.cookieHeader(),
          [PAGE_ORGANIZATION_HEADER]: organizationId,
        },
      }),
    );
    return {
      status: response.status,
      refused: response.headers.get(SESSION_REFUSED_HEADER),
    };
  };

  expect(await answerFor(left.id)).toEqual({
    status: 412,
    refused: SESSION_REFUSED_FOR_PAGE_READ,
  });
  expect((await answerFor(open.id)).status).not.toBe(412);
});
