import { betterAuth, type Verification } from "better-auth";
import { memoryAdapter } from "better-auth/adapters/memory";
import { emailOTP } from "better-auth/plugins";
import { panic } from "better-result";
import { describe, expect, test } from "bun:test";

import { AUTH_EMAIL_CODE_LENGTH } from "@stll/auth-model";

import { addressProof } from "@/api/lib/auth/address-proof";
import {
  EMAIL_OTP_ALLOWED_ATTEMPTS,
  requireEmailOtpResetConfirmation,
} from "@/api/lib/auth/email-otp-reset-confirmation";
import {
  EMAIL_OTP_STORAGE,
  hashStoredCode,
} from "@/api/lib/auth/email-otp-storage";
import { createOtpAccountLimitPlugin } from "@/api/lib/rate-limit/otp-account-budget";
import { sendAuthRequest } from "@/api/tests/helpers/auth-request";

const email = "account@example.test";
const otp = "12345678";
const storedOtp = hashStoredCode(otp);
const identifier = `sign-in-otp-${email}`;

const unusedCounter = {
  increment: async () => panic("Limits are off in this fixture"),
  decrement: async () => panic("Limits are off in this fixture"),
  complete: async () => panic("Limits are off in this fixture"),
};

type FixtureOptions = {
  verified?: boolean;
  providers?: readonly string[];
  value?: string;
  expiresAt?: Date;
  olderValue?: string;
};

type SweepObservation = {
  email: string;
  accounts: number;
  sessions: number;
};

const createFixture = async ({
  verified = false,
  providers = ["microsoft"],
  value = `${storedOtp}:0`,
  expiresAt = new Date(Date.now() + 60_000),
  olderValue,
}: FixtureOptions = {}) => {
  const sweeps: SweepObservation[] = [];
  const auth = betterAuth({
    databaseHooks: {
      user: {
        update: {
          // Production sweeps durable credentials at this point; record what
          // the account still holds when it does.
          before: async (update, ctx) => {
            const proof = await addressProof(update, ctx);
            if (!ctx || proof === undefined) {
              return;
            }
            const promoted = proof.email;
            const found =
              await ctx.context.internalAdapter.findUserByEmail(promoted);
            if (!found) {
              return;
            }
            sweeps.push({
              email: promoted,
              accounts: (
                await ctx.context.internalAdapter.findAccounts(found.user.id)
              ).length,
              sessions: (
                await ctx.context.internalAdapter.listSessions(found.user.id)
              ).length,
            });
          },
        },
      },
    },
    baseURL: "http://localhost:3001",
    secret: "test-secret-that-is-long-enough-for-better-auth",
    database: memoryAdapter({
      user: [],
      session: [],
      account: [],
      verification: [],
    }),
    plugins: [
      createOtpAccountLimitPlugin({
        enabled: false,
        context: unusedCounter,
        demoAccountEmail: undefined,
        preflight: requireEmailOtpResetConfirmation,
      }),
      emailOTP({
        otpLength: AUTH_EMAIL_CODE_LENGTH,
        storeOTP: EMAIL_OTP_STORAGE,
        allowedAttempts: EMAIL_OTP_ALLOWED_ATTEMPTS,
        sendVerificationOTP: async () => {},
      }),
    ],
  });
  const context = await auth.$context;
  const user = await context.internalAdapter.createUser(
    { email, name: "Account", emailVerified: verified },
    { method: "email-otp" },
  );
  for (const providerId of providers) {
    await context.internalAdapter.createAccount({
      userId: user.id,
      providerId,
      accountId: `account-${providerId}`,
    });
  }
  const session = await context.internalAdapter.createSession(user.id);
  if (olderValue) {
    await context.internalAdapter.createVerificationValue({
      identifier,
      value: olderValue,
      expiresAt,
      createdAt: new Date(Date.now() - 60_000),
    });
  }
  await context.internalAdapter.createVerificationValue({
    identifier,
    value,
    expiresAt,
  });
  const signIn = async (body: {
    email: string;
    otp: string;
    confirmReset?: unknown;
  }) =>
    sendAuthRequest(
      auth,
      new Request("http://localhost:3001/api/auth/sign-in/email-otp", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
    );
  await context.internalAdapter.createVerificationValue({
    identifier: "sign-in-otp-other@example.test",
    value: `${hashStoredCode("23456789")}:0`,
    expiresAt: new Date(Date.now() - 60_000),
  });
  const readState = async () => {
    // Checking a code takes its row and puts the same code back; taking it
    // also clears superseded rows, so the state is the current code.
    const [current] = await context.adapter.findMany<Verification>({
      model: "verification",
      where: [{ field: "identifier", value: identifier }],
      sortBy: { field: "createdAt", direction: "desc" },
      limit: 1,
    });
    return {
      verification:
        current === undefined
          ? null
          : { value: current.value, expiresAt: current.expiresAt },
      account: await context.internalAdapter.findUserByEmail(email, {
        includeAccounts: true,
      }),
      session: await context.internalAdapter.findSession(session.token),
    };
  };
  return { signIn, readState, sweeps };
};

describe("email code access reset confirmation", () => {
  test("checks the newest proof when older values share the identifier", async () => {
    const fixture = await createFixture({
      olderValue: `${hashStoredCode("87654321")}:0`,
    });
    const before = await fixture.readState();
    expect((await fixture.signIn({ email, otp })).status).toBe(409);
    expect(await fixture.readState()).toEqual(before);
    expect(before.verification?.value).toBe(`${storedOtp}:0`);
  });
  test.each([undefined, false, "true"])(
    "valid proof asks for confirmation and preserves all state (%j)",
    async (confirmReset) => {
      const fixture = await createFixture({
        providers: ["microsoft", "google"],
      });
      const before = await fixture.readState();
      const response = await fixture.signIn({
        email: email.toUpperCase(),
        otp,
        confirmReset,
      });
      expect(response.status).toBe(409);
      expect(await response.json()).toEqual({
        code: "confirm_access_reset",
        message: "Confirm resetting account access to sign in with this code.",
        providers: ["microsoft", "google"],
      });
      expect(await fixture.readState()).toEqual(before);
    },
  );

  test("confirmation consumes proof, disconnects providers and signs out old sessions", async () => {
    const fixture = await createFixture();
    expect((await fixture.signIn({ email, otp })).status).toBe(409);
    const response = await fixture.signIn({ email, otp, confirmReset: true });
    expect(response.status).toBe(200);
    expect(response.headers.get("set-cookie")).toContain("session_token");
    const state = await fixture.readState();
    expect(state.verification).toBeNull();
    expect(state.account?.accounts).toEqual([]);
    expect(state.account?.user.emailVerified).toBe(true);
    expect(state.session).toBeNull();
    const replay = await fixture.signIn({ email, otp, confirmReset: true });
    expect(replay.status).toBe(400);
    expect(await replay.json()).toMatchObject({ code: "INVALID_OTP" });
  });

  test("credentials are swept once the old providers and sessions are gone and before the new session", async () => {
    const fixture = await createFixture({
      providers: ["microsoft", "google"],
    });
    expect((await fixture.signIn({ email, otp })).status).toBe(409);
    expect(fixture.sweeps).toEqual([]);
    const response = await fixture.signIn({
      email: email.toUpperCase(),
      otp,
      confirmReset: true,
    });
    expect(response.status).toBe(200);
    expect(fixture.sweeps).toEqual([{ email, accounts: 0, sessions: 0 }]);
  });

  test("an unverified account without linked providers is swept on its first proof", async () => {
    const fixture = await createFixture({ providers: [] });
    expect((await fixture.signIn({ email, otp })).status).toBe(200);
    expect(fixture.sweeps).toEqual([{ email, accounts: 0, sessions: 0 }]);
  });

  test("a verified account's sign-in sweeps nothing", async () => {
    const fixture = await createFixture({ verified: true });
    expect((await fixture.signIn({ email, otp })).status).toBe(200);
    expect(fixture.sweeps).toEqual([]);
  });

  test.each([undefined, false, true, "true"])(
    "invalid proof counts attempts without provider disclosure (%j)",
    async (confirmReset) => {
      const fixture = await createFixture();
      const before = await fixture.readState();
      const response = await fixture.signIn({
        email,
        otp: "87654321",
        confirmReset,
      });
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ code: "INVALID_OTP" });
      const after = await fixture.readState();
      expect(after.verification?.value).toBe(`${storedOtp}:1`);
      expect(after.account).toEqual(before.account);
      expect(after.session).toEqual(before.session);
    },
  );

  test.each([
    { verified: true, providers: ["microsoft"] },
    { verified: false, providers: [] },
  ])(
    "signs in without confirmation when no linked access needs resetting (%j)",
    async (options) => {
      const fixture = await createFixture(options);
      expect((await fixture.signIn({ email, otp })).status).toBe(200);
    },
  );

  test.each([
    {
      value: `${storedOtp}:${EMAIL_OTP_ALLOWED_ATTEMPTS}`,
      code: "TOO_MANY_ATTEMPTS",
      status: 403,
    },
    {
      expiresAt: new Date(Date.now() - 60_000),
      code: "OTP_EXPIRED",
      status: 400,
    },
  ])(
    "delegates unavailable proof to the OTP endpoint (%j)",
    async ({ code, status, ...options }) => {
      const fixture = await createFixture(options);
      const before = await fixture.readState();
      const response = await fixture.signIn({ email, otp });
      expect(response.status).toBe(status);
      expect(await response.json()).toMatchObject({ code });
      const after = await fixture.readState();
      expect(after.account).toEqual(before.account);
      expect(after.session).toEqual(before.session);
    },
  );
});
