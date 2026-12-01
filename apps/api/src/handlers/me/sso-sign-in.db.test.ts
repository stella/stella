import {
  afterAll,
  beforeAll,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { and, eq } from "drizzle-orm";

import { account } from "@/api/db/auth-schema";
import { meRoute } from "@/api/handlers/me/routes";
import { createHumanSession } from "@/api/tests/helpers/human-session";
import {
  initAgentAuthTestDb,
  releaseAgentAuthTestDb,
} from "@/api/tests/helpers/mock-agent-auth-db";
import { serveRoutesForTest } from "@/api/tests/helpers/serve-routes";
import {
  addMember,
  createIdentityProvider,
  registerProvider,
  setSsoRequirement,
  signedInBrowser,
  signInWithSso,
  unique,
  verifiedClaims,
} from "@/api/tests/helpers/sso-identity-provider";
import type { TestDatabase } from "@/api/tests/security/test-utils";

// timeout: real email-code and SSO sign-ins run against an in-process database.
setDefaultTimeout(120_000);

let db: TestDatabase;
beforeAll(async () => {
  db = await initAgentAuthTestDb();
});
afterAll(async () => await releaseAgentAuthTestDb());

describe("an account's SSO sign-in", () => {
  test("names each SSO identity's organization and the organizations that refuse other sign-ins", async () => {
    const orgName = `Firm ${unique()}`;
    const owner = await createHumanSession({
      email: `sso-sign-in-owner-${unique()}@stella.dev`,
      orgName,
      orgSlugPrefix: "sso-sign-in",
    });
    const domain = `sign-in-${unique()}.test`;
    const provider = await registerProvider(db, owner.organizationId, [domain]);
    const idp = await createIdentityProvider();
    const person = signedInBrowser(
      await signInWithSso(
        idp,
        provider.providerId,
        verifiedClaims(`person-${unique()}`, `person-${unique()}@${domain}`),
      ),
    );
    await addMember(db, owner.organizationId, person.userId);
    await using api = serveRoutesForTest(meRoute);
    const read = async (cookie: string) => {
      const response = await api.fetch(
        new Request("http://localhost/me/sso-sign-in", {
          headers: { cookie, origin: "http://localhost:3000" },
        }),
      );
      expect(response.status, await response.clone().text()).toBe(200);
      return await response.json();
    };

    const ssoAccount = await db
      .select({ id: account.id })
      .from(account)
      .where(
        and(
          eq(account.userId, person.userId),
          eq(account.providerId, provider.providerId),
        ),
      );
    expect(ssoAccount).toHaveLength(1);

    expect(await read(person.cookieHeader())).toEqual({
      identities: [
        {
          accountId: ssoAccount[0]?.id,
          providerId: provider.providerId,
          displayName: null,
          // The fixture's issuer is no provider stella ships a logo for.
          brand: null,
          organizationName: orgName,
        },
      ],
      requiredOrganizations: [],
    });

    // Once the organization requires SSO, the owner's email-code session
    // still reads its own sign-in, and learns which organization refuses it.
    await setSsoRequirement(db, owner.organizationId, "required");
    expect(await read(owner.cookieHeader)).toEqual({
      identities: [],
      requiredOrganizations: [{ id: owner.organizationId, name: orgName }],
    });
  });
});
