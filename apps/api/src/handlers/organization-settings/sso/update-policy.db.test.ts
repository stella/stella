import {
  afterAll,
  beforeAll,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { eq } from "drizzle-orm";

import {
  PROFESSIONAL_USE_STATEMENT_VERSION,
  PROFESSIONAL_USE_TERMS_VERSION,
} from "@stll/api-contract/professional-use";

import { member, organizationSsoPolicy } from "@/api/db/auth-schema";
import {
  PROFESSIONAL_USE_ACCEPTANCE_SOURCE,
  userProfessionalUseAcceptances,
} from "@/api/db/schema";
import { organizationSettingsRoute } from "@/api/handlers/organization-settings/routes";
import { createHumanSession } from "@/api/tests/helpers/human-session";
import {
  initAgentAuthTestDb,
  releaseAgentAuthTestDb,
} from "@/api/tests/helpers/mock-agent-auth-db";
import { serveRoutesForTest } from "@/api/tests/helpers/serve-routes";
import {
  createIdentityProvider,
  registerProvider,
  setSsoRequirement,
  signedInBrowser,
  signInWithSso,
  unique,
  verifiedClaims,
} from "@/api/tests/helpers/sso-identity-provider";
import type { TestDatabase } from "@/api/tests/security/test-utils";

// timeout: a real email-code sign-in and the settings routes run against an
// in-process database.
setDefaultTimeout(120_000);

let db: TestDatabase;
beforeAll(async () => {
  db = await initAgentAuthTestDb();
});
afterAll(async () => await releaseAgentAuthTestDb());

const headers = (cookie: string) =>
  new Headers({
    cookie,
    "content-type": "application/json",
    origin: "http://localhost:3000",
  });

const savedPolicy = async (organizationId: string) =>
  await db
    .select({
      requirement: organizationSsoPolicy.requirement,
      provisioningMode: organizationSsoPolicy.provisioningMode,
      seatLimit: organizationSsoPolicy.seatLimit,
    })
    .from(organizationSsoPolicy)
    .where(eq(organizationSsoPolicy.organizationId, organizationId));

describe("saving the organization's SSO policy", () => {
  test("the mode the settings page sends is stored and read back", async () => {
    const owner = await createHumanSession({
      email: `sso-policy-${unique()}@stella.dev`,
      orgName: "Policy",
      orgSlugPrefix: "sso-policy",
    });
    await registerProvider(db, owner.organizationId, [
      `policy-${unique()}.test`,
    ]);
    await using api = serveRoutesForTest(organizationSettingsRoute);
    const put = async (body: unknown) =>
      await api.fetch(
        new Request("http://localhost/organization-settings/sso/policy", {
          method: "PUT",
          headers: headers(owner.cookieHeader),
          body: JSON.stringify(body),
        }),
      );
    const read = async () => {
      const response = await api.fetch(
        new Request("http://localhost/organization-settings/sso", {
          headers: headers(owner.cookieHeader),
        }),
      );
      expect(response.status, await response.clone().text()).toBe(200);
      return await response.json();
    };

    expect(await savedPolicy(owner.organizationId)).toEqual([]);

    const first = await put({
      requirement: "optional",
      provisioningMode: "jit_active",
    });
    expect(first.status, await first.clone().text()).toBe(200);
    expect(await savedPolicy(owner.organizationId)).toEqual([
      {
        requirement: "optional",
        provisioningMode: "jit_active",
        seatLimit: null,
      },
    ]);
    expect(await read()).toMatchObject({ provisioningMode: "jit_active" });

    // A seat limit saved alone keeps the mode chosen before it.
    const seats = await put({ requirement: "optional", seatLimit: 25 });
    expect(seats.status, await seats.clone().text()).toBe(200);
    const second = await put({
      requirement: "optional",
      provisioningMode: "admin_approval",
    });
    expect(second.status, await second.clone().text()).toBe(200);
    expect(await savedPolicy(owner.organizationId)).toEqual([
      {
        requirement: "optional",
        provisioningMode: "admin_approval",
        seatLimit: 25,
      },
    ]);
    expect(await read()).toMatchObject({
      provisioningMode: "admin_approval",
      seatLimit: 25,
    });
  });

  test("an organization that already requires SSO can still change how new people join", async () => {
    const owner = await createHumanSession({
      email: `sso-policy-required-${unique()}@stella.dev`,
      orgName: "Required",
      orgSlugPrefix: "sso-policy-required",
    });
    const domain = `required-${unique()}.test`;
    const provider = await registerProvider(db, owner.organizationId, [domain]);
    const idp = await createIdentityProvider();
    const admin = signedInBrowser(
      await signInWithSso(
        idp,
        provider.providerId,
        verifiedClaims(`admin-${unique()}`, `admin-${unique()}@${domain}`),
      ),
    );
    await db.insert(member).values({
      id: Bun.randomUUIDv7(),
      organizationId: owner.organizationId,
      userId: admin.userId,
      role: "admin",
      createdAt: new Date(0),
    });
    await db.insert(userProfessionalUseAcceptances).values({
      userId: admin.userId,
      statementVersion: PROFESSIONAL_USE_STATEMENT_VERSION,
      termsVersion: PROFESSIONAL_USE_TERMS_VERSION,
      source: PROFESSIONAL_USE_ACCEPTANCE_SOURCE.interactive,
    });
    await admin.setActiveOrganization(owner.organizationId);
    await using api = serveRoutesForTest(organizationSettingsRoute);
    const put = async (
      browser: { cookieHeader: () => string },
      body: unknown,
    ) =>
      await api.fetch(
        new Request("http://localhost/organization-settings/sso/policy", {
          method: "PUT",
          headers: headers(browser.cookieHeader()),
          body: JSON.stringify(body),
        }),
      );

    // The owner has no SSO account, so switching to required is refused.
    const refused = await put(admin, { requirement: "required" });
    expect(refused.status).toBe(400);
    expect(await refused.json()).toMatchObject({
      code: "provider_required_to_enforce",
    });
    expect(await savedPolicy(owner.organizationId)).toEqual([]);

    // Once required (the owner joined before it), the SSO administrator can
    // still change the new-member mode: the switch's preconditions guard the
    // switch, not every later save of the policy.
    await setSsoRequirement(db, owner.organizationId, "required");
    const changed = await put(admin, {
      requirement: "required",
      provisioningMode: "jit_active",
    });
    expect(changed.status, await changed.clone().text()).toBe(200);
    expect(await savedPolicy(owner.organizationId)).toEqual([
      {
        requirement: "required",
        provisioningMode: "jit_active",
        seatLimit: null,
      },
    ]);
  });
});
