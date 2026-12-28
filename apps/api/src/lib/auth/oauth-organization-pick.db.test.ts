import { afterAll, beforeAll, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import * as v from "valibot";

import { ORGANIZATION_SIGN_IN_HEADER } from "@stll/api-contract/sso-entry";

import {
  account,
  session as sessions,
  ssoProvider,
} from "@/api/db/auth-schema";
import { rootDb } from "@/api/db/root";
import { getAuth } from "@/api/lib/auth";
import { getAuthEndpointUrl } from "@/api/lib/auth/auth-paths";
import { AUTH_CLIENT_ADDRESS_HEADER } from "@/api/lib/client-ip";
import {
  queryCountLogger,
  runWithQueryCounter,
} from "@/api/lib/db-query-counter";
import {
  sendAuthRequest,
  testClientAddress,
} from "@/api/tests/helpers/auth-request";
import { createHumanSession } from "@/api/tests/helpers/human-session";
import {
  initAgentAuthTestDb,
  releaseAgentAuthTestDb,
} from "@/api/tests/helpers/mock-agent-auth-db";
import {
  authorizeOAuthClient,
  OAUTH_CONSENT_PAGE_PATH,
  OAUTH_ORGANIZATION_PAGE_PATH,
  readSignedQuery,
  registerOAuthClient,
} from "@/api/tests/helpers/oauth-grant";
import {
  fixtureOidcConfig,
  IDP_ORIGIN,
  unique,
} from "@/api/tests/helpers/sso-identity-provider";

beforeAll(async () => {
  await initAgentAuthTestDb({ logger: queryCountLogger });
});

afterAll(async () => {
  await releaseAgentAuthTestDb();
});

const redirectSchema = v.looseObject({
  redirect: v.literal(true),
  url: v.string(),
});

/** What the organization page's `set-active` answers, as the browser reads it. */
const pickOrganization = async ({
  cookie,
  organizationId,
  oauthQuery,
}: {
  cookie: string;
  organizationId: string;
  oauthQuery: string;
}): Promise<{ status: number; next: URL }> => {
  const address = testClientAddress();
  const response = await sendAuthRequest(
    getAuth(),
    new Request(getAuthEndpointUrl("organization/set-active"), {
      method: "POST",
      headers: {
        accept: "application/json",
        "content-type": "application/json",
        cookie,
        "x-forwarded-for": address,
        [AUTH_CLIENT_ADDRESS_HEADER]: address,
      },
      body: JSON.stringify({ organizationId, oauth_query: oauthQuery }),
    }),
  );
  const answer = v.parse(redirectSchema, await response.json());
  return { status: response.status, next: new URL(answer.url) };
};

test("picking an organization during an authorization moves on to consent", async () => {
  const session = await createHumanSession({
    email: `org-pick-${Bun.randomUUIDv7()}@example.test`,
    orgName: "First",
    orgSlugPrefix: "org-pick-first",
  });
  // Two memberships: the provider always asks which one the client acts in.
  const second = await getAuth().api.createOrganization({
    body: { name: "Second", slug: `org-pick-second-${Bun.randomUUIDv7()}` },
    headers: session.browser.headers(),
  });
  const list = async () =>
    await runWithQueryCounter(async (counter) => {
      const response = await sendAuthRequest(
        getAuth(),
        new Request(getAuthEndpointUrl("organization/list"), {
          headers: session.browser.headers(),
        }),
      );
      expect(response.status).toBe(200);
      return {
        organizations: v
          .parse(v.array(v.object({ id: v.string() })), await response.json())
          .map(({ id }) => id),
        statements: counter.count,
        signIn: response.headers.get(ORGANIZATION_SIGN_IN_HEADER),
      };
    });
  const independent = await list();
  expect(independent.organizations).toHaveLength(2);
  expect(independent.statements).toBe(5);
  expect(independent.signIn).toBeNull();
  const client = await registerOAuthClient(undefined, "none");
  const { redirect } = await authorizeOAuthClient(session.browser, client);
  expect(redirect.pathname).toBe(OAUTH_ORGANIZATION_PAGE_PATH);

  const picked = await pickOrganization({
    cookie: session.browser.cookieHeader(),
    organizationId: second.id,
    oauthQuery: readSignedQuery(redirect),
  });
  expect(picked.status).toBe(200);
  // Not the organization page again: the browser would reload the picker it
  // just used and never reach the consent step.
  expect(picked.next.pathname).toBe(OAUTH_CONSENT_PAGE_PATH);
  const generation = Bun.randomUUIDv7();
  const providerId = `sso_${unique()}`;
  await rootDb.insert(ssoProvider).values({
    id: generation,
    providerId,
    organizationId: second.id,
    issuer: IDP_ORIGIN,
    oidcConfig: fixtureOidcConfig(),
    domain: "example.test",
  });
  await rootDb.insert(account).values({
    id: Bun.randomUUIDv7(),
    providerId,
    userId: session.browser.userId,
    accountId: unique(),
    ssoProviderId: generation,
    updatedAt: new Date(0),
  });
  await rootDb
    .update(sessions)
    .set({ ssoProviderId: generation })
    .where(eq(sessions.userId, session.browser.userId));
  expect(await list()).toEqual({
    organizations: [second.id],
    statements: 5,
    signIn: "company",
  });
  const company = await authorizeOAuthClient(session.browser, client);
  expect(company.redirect.pathname).toBe(OAUTH_CONSENT_PAGE_PATH);
});
