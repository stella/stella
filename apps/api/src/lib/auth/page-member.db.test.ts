import { afterAll, expect, setDefaultTimeout, test } from "bun:test";
import { eq } from "drizzle-orm";

import {
  PAGE_MEMBER_CHANGED_CODE,
  PAGE_MOVE_ENDPOINTS,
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
import { getAuth } from "@/api/lib/auth";
import { getAuthEndpointUrl } from "@/api/lib/auth/auth-paths";
import { featureAccessGate } from "@/api/lib/auth/feature-access/route";
import { actsOnOrganization } from "@/api/lib/auth/sso-organization-guard";
import { defineEndpoint } from "@/api/lib/endpoints";
import { sendAuthRequest } from "@/api/tests/helpers/auth-request";
import { databaseContent } from "@/api/tests/helpers/database-content";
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
        "content-type": "application/json",
        origin: new URL(env.FRONTEND_URL).origin,
      },
      ...(method === "GET" ? {} : { body: JSON.stringify(body) }),
    }),
  );

/** How a person moves between organizations, whichever one the page shows. */
const CHOOSES_ORGANIZATION: ReadonlySet<string> = new Set([
  "/organization/accept-invitation",
  "/organization/check-slug",
  "/organization/get-invitation",
  "/organization/list",
  "/organization/list-user-invitations",
  "/organization/reject-invitation",
  "/organization/set-active",
]);

test("every endpoint a page moves by is served and compares no organization", () => {
  const served = new Set(servedAuthEndpoints().map(({ path }) => path));
  for (const path of PAGE_MOVE_ENDPOINTS) {
    expect(served.has(path), path).toBe(true);
    expect(actsOnOrganization(path), path).toBe(false);
  }
});

test("every auth endpoint on an organization refuses a page that shows another one", async () => {
  const { owner, left } = await createOwner();
  const { acting = [], choosing = [] } = Object.groupBy(
    servedAuthEndpoints().filter(({ path }) =>
      path.startsWith("/organization/"),
    ),
    ({ path }) => (CHOOSES_ORGANIZATION.has(path) ? "choosing" : "acting"),
  );
  expect(new Set(choosing.map(({ path }) => path))).toEqual(
    new Set(CHOOSES_ORGANIZATION),
  );
  expect(acting.length).toBeGreaterThan(5);
  const headers = {
    cookie: owner.cookieHeader(),
    [PAGE_USER_HEADER]: owner.userId,
    [PAGE_ORGANIZATION_HEADER]: left.id,
  };
  const before = await databaseContent(testDb);

  for (const endpoint of acting) {
    const response = await authRequest({ ...endpoint, headers });
    expect(response.status, endpoint.path).toBe(412);
    expect(response.headers.get(SESSION_REFUSED_HEADER), endpoint.path).toBe(
      SESSION_REFUSED_FOR_PAGE,
    );
    expect(await response.json(), endpoint.path).toMatchObject({
      code: PAGE_MEMBER_CHANGED_CODE,
    });
  }
  expect(await databaseContent(testDb)).toEqual(before);

  for (const endpoint of choosing) {
    const response = await authRequest({ ...endpoint, headers });
    expect(
      response.headers.get(SESSION_REFUSED_HEADER),
      endpoint.path,
    ).toBeNull();
  }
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
