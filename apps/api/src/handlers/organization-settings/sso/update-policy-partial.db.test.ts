import { panic } from "better-result";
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
import type { HumanBrowser } from "@/api/tests/helpers/human-session";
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

// timeout: real email-code and SSO sign-ins and the settings routes run
// against an in-process database.
setDefaultTimeout(120_000);

let db: TestDatabase;
beforeAll(async () => {
  db = await initAgentAuthTestDb();
});
afterAll(async () => await releaseAgentAuthTestDb());

const savedPolicy = async (organizationId: string) =>
  await db
    .select({
      requirement: organizationSsoPolicy.requirement,
      provisioningMode: organizationSsoPolicy.provisioningMode,
      seatLimit: organizationSsoPolicy.seatLimit,
    })
    .from(organizationSsoPolicy)
    .where(eq(organizationSsoPolicy.organizationId, organizationId));

/**
 * An organization that requires SSO and two administrators who signed in
 * through its provider, each in their own browser.
 */
const twoSsoAdmins = async () => {
  const owner = await createHumanSession({
    email: `sso-policy-owner-${unique()}@stella.dev`,
    orgName: "Policy",
    orgSlugPrefix: "sso-policy-partial",
  });
  const domain = `partial-${unique()}.test`;
  const provider = await registerProvider(db, owner.organizationId, [domain]);
  const idp = await createIdentityProvider();
  const admins: HumanBrowser[] = [];
  for (const name of ["first", "second"]) {
    const admin = signedInBrowser(
      await signInWithSso(
        idp,
        provider.providerId,
        verifiedClaims(`${name}-${unique()}`, `${name}-${unique()}@${domain}`),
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
    admins.push(admin);
  }
  await setSsoRequirement(db, owner.organizationId, "required");
  const [first, second] = admins;
  return {
    organizationId: owner.organizationId,
    owner,
    first: first ?? panic("first administrator missing"),
    second: second ?? panic("second administrator missing"),
  };
};

const putPolicy = async (
  api: ReturnType<typeof serveRoutesForTest>,
  cookie: string,
  body: unknown,
) =>
  await api.fetch(
    new Request("http://localhost/organization-settings/sso/policy", {
      method: "PUT",
      headers: new Headers({
        cookie,
        "content-type": "application/json",
        origin: "http://localhost:3000",
      }),
      body: JSON.stringify(body),
    }),
  );

describe("SSO policy updates change only the settings they carry", () => {
  test("administrators changing different settings at once all keep their change", async () => {
    const { organizationId, first, second } = await twoSsoAdmins();
    await using api = serveRoutesForTest(organizationSettingsRoute);

    // One administrator stops requiring SSO while the other edits how new
    // people join; neither save may restore what the other replaced.
    const responses = await Promise.all([
      putPolicy(api, first.cookieHeader(), { requirement: "optional" }),
      putPolicy(api, second.cookieHeader(), { seatLimit: 40 }),
      putPolicy(api, second.cookieHeader(), {
        provisioningMode: "admin_approval",
      }),
    ]);
    for (const response of responses) {
      expect(response.status, await response.clone().text()).toBe(200);
    }
    expect(await savedPolicy(organizationId)).toEqual([
      {
        requirement: "optional",
        provisioningMode: "admin_approval",
        seatLimit: 40,
      },
    ]);
  });

  test("a seat limit saved alone keeps the requirement and the mode", async () => {
    const { organizationId, first } = await twoSsoAdmins();
    await using api = serveRoutesForTest(organizationSettingsRoute);

    const mode = await putPolicy(api, first.cookieHeader(), {
      provisioningMode: "jit_active",
    });
    expect(mode.status, await mode.clone().text()).toBe(200);
    const seats = await putPolicy(api, first.cookieHeader(), {
      seatLimit: 12,
    });
    expect(seats.status, await seats.clone().text()).toBe(200);
    expect(await seats.json()).toMatchObject({
      requirement: "required",
      provisioningMode: "jit_active",
      seatLimit: 12,
    });
    expect(await savedPolicy(organizationId)).toEqual([
      {
        requirement: "required",
        provisioningMode: "jit_active",
        seatLimit: 12,
      },
    ]);
  });

  test("an update without any setting is refused and changes nothing", async () => {
    const { organizationId, first } = await twoSsoAdmins();
    await using api = serveRoutesForTest(organizationSettingsRoute);

    const response = await putPolicy(api, first.cookieHeader(), {});
    expect(response.status).toBe(422);
    expect(await savedPolicy(organizationId)).toEqual([
      {
        requirement: "required",
        provisioningMode: "invite_only",
        seatLimit: null,
      },
    ]);
  });
});
