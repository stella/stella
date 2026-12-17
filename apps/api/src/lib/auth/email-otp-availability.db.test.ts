import { afterAll, expect, test } from "bun:test";
import { eq } from "drizzle-orm";

import { AUTH_EMAIL_CODE_LENGTH } from "@stll/auth-model";
import { createTestState } from "@stll/test-state";

import { user, verification } from "@/api/db/auth-schema";
import { env } from "@/api/env";
import {
  createAuth,
  getNewAccountEmailOtpAction,
  NEW_ACCOUNT_OTP_RATE_LIMIT_MODE,
} from "@/api/lib/auth";
import { getAuthEndpointUrl } from "@/api/lib/auth/auth-paths";
import { hashStoredCode } from "@/api/lib/auth/email-otp-storage";
import { readDevOtp } from "@/api/lib/dev-otp-store";
import { normalizeEmail } from "@/api/lib/email/normalized-email";
import { isSelfhostFirstUserRequired } from "@/api/lib/selfhost-auth";
import { mintAuthProviderId } from "@/api/tests/helpers/auth-provider-id";
import { sendAuthRequest } from "@/api/tests/helpers/auth-request";
import {
  initAgentAuthTestDb,
  releaseAgentAuthTestDb,
} from "@/api/tests/helpers/mock-agent-auth-db";

const testState = createTestState({ file: import.meta.path, config: env });

afterAll(releaseAgentAuthTestDb);

test("sign-in delivery uses the saved language from the account row", async () => {
  const db = await initAgentAuthTestDb();
  const id = mintAuthProviderId<"user">();
  const email = normalizeEmail(`${id}@sign-in.test`);
  await db
    .insert(user)
    .values({ id, name: "Sofia Ricci", email, locale: "it" });

  const action = await getNewAccountEmailOtpAction(
    {
      body: { email, type: "sign-in" },
      path: "/email-otp/send-verification-otp",
      request: new Request(
        getAuthEndpointUrl("email-otp/send-verification-otp"),
        {
          headers: { "Accept-Language": "en-US" },
        },
      ),
    },
    { rateLimitMode: NEW_ACCOUNT_OTP_RATE_LIMIT_MODE.bypassed },
  );
  expect(action).toEqual({
    type: "continue",
    audience: "any_address",
    lang: "it",
  });
});

test("email OTP remains a sign-in method after bootstrap without any linked account", async () => {
  const db = await initAgentAuthTestDb();
  const id = mintAuthProviderId<"user">();
  const email = `${id}@sign-in.test`.toLowerCase();
  await db.insert(user).values({ id, name: "Jana Nováková", email });

  for (const localPassword of [false, true]) {
    for (const bootstrapToken of [undefined, "bootstrap-test-token"]) {
      testState.setConfig("SELFHOST_LOCAL_PASSWORD_AUTH", localPassword);
      testState.setConfig("SELFHOST_BOOTSTRAP_TOKEN", bootstrapToken);
      expect(await isSelfhostFirstUserRequired()).toBe(false);
      const auth = createAuth();
      const send = await sendAuthRequest(
        auth,
        new Request(getAuthEndpointUrl("email-otp/send-verification-otp"), {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ email, type: "sign-in" }),
        }),
      );
      expect(send.status).toBe(200);
      const otp = readDevOtp(email);
      if (otp === null) {
        throw new Error("The sign-in code must be delivered");
      }
      expect(otp).toMatch(new RegExp(`^\\d{${AUTH_EMAIL_CODE_LENGTH}}$`, "u"));
      const rows = await db
        .select({ value: verification.value })
        .from(verification)
        .where(eq(verification.identifier, `sign-in-otp-${email}`));
      expect(rows).toEqual([{ value: `${hashStoredCode(otp)}:0` }]);
      expect(rows.at(0)?.value).not.toContain(otp);
      const signIn = await sendAuthRequest(
        auth,
        new Request(getAuthEndpointUrl("sign-in/email-otp"), {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ email, otp }),
        }),
      );
      expect(signIn.status).toBe(200);
      expect(await signIn.json()).toMatchObject({
        token: expect.any(String),
        user: { id, email },
      });
    }
  }
});
