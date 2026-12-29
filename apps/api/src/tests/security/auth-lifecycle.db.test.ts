import { symmetricEncrypt } from "better-auth/crypto";
import { panic } from "better-result";
import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { and, eq, gt, like, sql } from "drizzle-orm";

import { createTestState } from "@stll/test-state";

import {
  account,
  member,
  organization,
  twoFactor,
  user,
  verification,
} from "@/api/db/auth-schema";
import { usageEntitlements, usagePolicies } from "@/api/db/schema";
import { env } from "@/api/env";
import { meRoute } from "@/api/handlers/me/routes";
import { getAuth } from "@/api/lib/auth";
import { getAuthEndpointUrl } from "@/api/lib/auth/auth-paths";
import { createSafeId } from "@/api/lib/branded-types";
import { createConfirmationOtp } from "@/api/lib/confirmation-otp";
import type { TwoFactorManageOtpPurpose } from "@/api/lib/confirmation-otp";
import { readDevOtp } from "@/api/lib/dev-otp-store";
import { LIMITS } from "@/api/lib/limits";
import { brandPersistedOrganizationId } from "@/api/lib/safe-id-boundaries";
import { sendAuthRequest } from "@/api/tests/helpers/auth-request";
import { signInHuman } from "@/api/tests/helpers/human-session";
import type { HumanBrowser } from "@/api/tests/helpers/human-session";
import {
  initAgentAuthTestDb,
  releaseAgentAuthTestDb,
} from "@/api/tests/helpers/mock-agent-auth-db";
import { serveRoutesForTest } from "@/api/tests/helpers/serve-routes";
import {
  browserJar,
  createOrganization,
  unique,
} from "@/api/tests/helpers/sso-identity-provider";
import type { TestDatabase } from "@/api/tests/security/test-utils";

const testState = createTestState({ file: import.meta.path, config: env });
// timeout: each test drives sign-ins through the real auth server on an
// in-process database.
setDefaultTimeout(120_000);

let testDb: TestDatabase;

testState.beforeAll(async () => {
  testDb = await initAgentAuthTestDb();
});

const accountRoutes = serveRoutesForTest(meRoute);

afterAll(async () => {
  await accountRoutes.stop();
  await releaseAgentAuthTestDb();
});

const post = async (path: string, cookie: string, body: object) =>
  await sendAuthRequest(
    getAuth(),
    new Request(getAuthEndpointUrl(path), {
      method: "POST",
      headers: {
        cookie,
        "content-type": "application/json",
        origin: new URL(env.FRONTEND_URL).origin,
      },
      body: JSON.stringify(body),
    }),
  );

test("an organization whose subscription renews is not deleted until its owner cancels", async () => {
  const owner = await signInHuman(`owner-${unique()}@stella.dev`);
  const { id } = await createOrganization(owner, "renewing");
  await owner.setActiveOrganization(id);
  const organizationId = brandPersistedOrganizationId(id);
  const usagePolicyId = createSafeId<"usagePolicy">();
  await testDb.insert(usagePolicies).values({
    id: usagePolicyId,
    policyKey: `test_${unique()}`,
    displayName: "Test policy",
    monthlyUsageUnits: 0,
  });
  await testDb
    .insert(usageEntitlements)
    .values({
      id: createSafeId<"usageEntitlement">(),
      organizationId,
      usagePolicyId,
      status: "active",
      seats: 1,
      currentPeriodStart: new Date("2026-10-01T00:00:00.000Z"),
      currentPeriodEnd: new Date("2026-11-01T00:00:00.000Z"),
      cancelAtPeriodEnd: false,
      source: "hosted",
    })
    .onConflictDoUpdate({
      target: usageEntitlements.organizationId,
      set: { status: "active", source: "hosted", cancelAtPeriodEnd: false },
    });
  const deleteOrganization = async () =>
    await post("organization/delete", owner.cookieHeader(), {
      organizationId,
    });
  const stored = async () =>
    await testDb.$count(organization, eq(organization.id, organizationId));

  const refused = await deleteOrganization();
  expect(refused.status).toBe(409);
  expect(await refused.json()).toMatchObject({
    error: "organization_subscription_renews",
  });
  expect(await stored()).toBe(1);

  await testDb
    .update(usageEntitlements)
    .set({ cancelAtPeriodEnd: true })
    .where(eq(usageEntitlements.organizationId, organizationId));
  expect((await deleteOrganization()).status).toBe(200);
  expect(await stored()).toBe(0);
});

test("an organization takes members up to its limit and no further", async () => {
  const owner = await signInHuman(`owner-${unique()}@stella.dev`);
  const { id: organizationId } = await createOrganization(owner, "full");
  const invited = await signInHuman(`invited-${unique()}@stella.dev`);
  const invitation = await getAuth().api.createInvitation({
    body: { email: invited.email, role: "member", organizationId },
    headers: owner.headers(),
  });
  const colleagues = Array.from(
    { length: LIMITS.organizationMembersCount - 1 },
    (_, index) => ({
      id: Bun.randomUUIDv7(),
      name: `Colleague ${index}`,
      email: `colleague-${index}-${unique()}@stella.dev`,
      createdAt: new Date(0),
      updatedAt: new Date(0),
    }),
  );
  await testDb.insert(user).values(colleagues);
  await testDb.insert(member).values(
    colleagues.map(({ id }) => ({
      id: Bun.randomUUIDv7(),
      organizationId,
      userId: id,
      role: "member",
      createdAt: new Date(0),
    })),
  );
  const accept = async () =>
    await post("organization/accept-invitation", invited.cookieHeader(), {
      invitationId: invitation.id,
    });
  const members = async () =>
    await testDb.$count(member, eq(member.organizationId, organizationId));

  const refused = await accept();
  expect(refused.status).toBe(403);
  expect(await refused.json()).toMatchObject({
    code: "ORGANIZATION_MEMBERSHIP_LIMIT_REACHED",
  });
  expect(await members()).toBe(LIMITS.organizationMembersCount);

  await testDb
    .delete(member)
    .where(eq(member.userId, colleagues.at(0)?.id ?? panic("No colleague")));
  expect((await accept()).status).toBe(200);
  expect(await members()).toBe(LIMITS.organizationMembersCount);
});

const givePassword = async (userId: HumanBrowser["userId"]) => {
  // The schema holds one password account at a time.
  await testDb.delete(account).where(eq(account.providerId, "credential"));
  const { password } = await getAuth().$context;
  await testDb.insert(account).values({
    id: Bun.randomUUIDv7(),
    accountId: userId,
    providerId: "credential",
    userId,
    password: await password.hash("a long enough password"),
    createdAt: new Date(0),
    updatedAt: new Date(0),
  });
};

const CODE_REQUIRED =
  "Verification code required to change two-factor authentication settings";
const NO_INDEPENDENT_CHECK =
  "Two-factor enrollment requires transactional email or a password account";

describe("changing two-factor settings", () => {
  test.each([
    { email: true, password: false, enrolled: false, refusal: CODE_REQUIRED },
    { email: true, password: true, enrolled: false, refusal: CODE_REQUIRED },
    { email: true, password: true, enrolled: true, refusal: CODE_REQUIRED },
    // No code can be delivered: the account password is the only other check.
    {
      email: false,
      password: false,
      enrolled: false,
      refusal: NO_INDEPENDENT_CHECK,
    },
    { email: false, password: true, enrolled: false, refusal: null },
    // An enrolled account keeps needing the code everywhere.
    { email: false, password: true, enrolled: true, refusal: CODE_REQUIRED },
  ])(
    "without a code, email delivery $email, password $password, enrolled $enrolled",
    async ({ email, password, enrolled, refusal }) => {
      const device = await signInHuman(`gate-${unique()}@stella.dev`);
      if (password) {
        await givePassword(device.userId);
      }
      if (enrolled) {
        await testDb
          .update(user)
          .set({ twoFactorEnabled: true })
          .where(eq(user.id, device.userId));
      }
      if (!email) {
        testState.setConfig("EMAIL_PROVIDER", undefined);
      }

      const answer = await post("two-factor/enable", device.cookieHeader(), {
        password: "a long enough password",
      });
      const body: unknown = await answer.json();
      if (refusal === null) {
        expect(answer.status).toBe(200);
      } else {
        expect(body).toMatchObject({ message: refusal });
      }
      expect(
        await testDb.$count(twoFactor, eq(twoFactor.userId, device.userId)),
      ).toBe(refusal === null ? 1 : 0);
    },
  );

  test("a code confirms only the change it was sent for", async () => {
    const device = await signInHuman(`gate-${unique()}@stella.dev`);
    const enableWith = async (purpose: TwoFactorManageOtpPurpose) => {
      const otp = await createConfirmationOtp({
        purpose,
        email: device.email,
      });
      return (
        await post("two-factor/enable", device.cookieHeader(), {
          otp: otp.unwrap("The code must be created"),
        })
      ).status;
    };
    expect(await enableWith("two-factor-disable")).toBe(400);
    expect(await enableWith("two-factor-enable")).toBe(200);
  });

  test("an account without a second factor is sent the code that enrolment asks for", async () => {
    const device = await signInHuman(`gate-${unique()}@stella.dev`);
    const sent = await accountRoutes.fetch(
      new Request("http://localhost/me/two-factor/send-otp", {
        method: "POST",
        headers: {
          cookie: device.cookieHeader(),
          "content-type": "application/json",
          origin: new URL(env.FRONTEND_URL).origin,
        },
        body: JSON.stringify({ action: "enable" }),
      }),
    );
    expect(sent.status).toBe(200);
    const enabled = await post("two-factor/enable", device.cookieHeader(), {
      otp: readDevOtp(device.email),
    });
    expect(enabled.status).toBe(200);
  });
});

// A grant is bound to the account and a date, not to the enrolled factor, so
// one that lived on would skip a replaced factor.
test("asking to trust the browser stores no grant that outlives the sign-in", async () => {
  const device = await signInHuman(`trust-${unique()}@stella.dev`);
  const secret = `trust-${unique()}`;
  const key = (await getAuth().$context).secretConfig;
  await testDb.insert(twoFactor).values({
    id: Bun.randomUUIDv7(),
    userId: device.userId,
    secret: await symmetricEncrypt({ key, data: secret }),
    backupCodes: await symmetricEncrypt({ key, data: "[]" }),
    verified: true,
  });
  await testDb
    .update(user)
    .set({ twoFactorEnabled: true })
    .where(eq(user.id, device.userId));
  await getAuth().api.sendVerificationOTP({
    body: { email: device.email, type: "sign-in" },
  });
  const challenged = await post("sign-in/email-otp", "", {
    email: device.email,
    otp: readDevOtp(device.email),
  });
  expect(await challenged.clone().json()).toMatchObject({
    twoFactorRedirect: true,
  });
  const { code } = await getAuth().api.generateTOTP({ body: { secret } });
  const completed = await post(
    "two-factor/verify-totp",
    browserJar(challenged).cookieHeader(),
    { code, trustDevice: true },
  );
  expect(completed.status).toBe(200);
  expect(
    await testDb.$count(
      verification,
      and(
        eq(verification.value, device.userId),
        like(verification.identifier, "trust-device-%"),
        gt(verification.expiresAt, sql`now()`),
      ),
    ),
  ).toBe(0);
});
