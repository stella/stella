import { betterAuth, type Verification } from "better-auth";
import { memoryAdapter } from "better-auth/adapters/memory";
import { emailOTP, twoFactor } from "better-auth/plugins";
import { panic, Result } from "better-result";
import { describe, expect, test } from "bun:test";

import { AUTH_EMAIL_CODE_LENGTH } from "@stll/auth-model";
import { createTestClock } from "@stll/test-kit";

import { withStellaTwoFactorSignInGate } from "@/api/lib/auth";
import {
  EMAIL_OTP_ALLOWED_ATTEMPTS,
  requireEmailOtpResetConfirmation,
} from "@/api/lib/auth/email-otp-reset-confirmation";
import {
  EMAIL_OTP_STORAGE,
  hashStoredCode,
} from "@/api/lib/auth/email-otp-storage";
import { resolveEmailAndPasswordOptions } from "@/api/lib/auth/password-sign-in-options";
import { withoutTrustedDeviceBypass } from "@/api/lib/auth/two-factor-trusted-device";
import {
  createOtpAccountBudget,
  createOtpAccountLimitPlugin,
  createOtpSendLimitPlugin,
  createVerificationFailureAlarm,
  OTP_ACCOUNT_BUDGET,
  OTP_ACCOUNT_DAILY_BUDGET,
  OTP_SEND_TARGET_BUDGETS,
  OTP_VERIFICATION_FAILURE_ALARM_EVENT,
} from "@/api/lib/rate-limit/otp-account-budget";
import { sendAuthRequest } from "@/api/tests/helpers/auth-request";
import { installRecordingLogger } from "@/api/tests/helpers/recording-telemetry";

const BASE_URL = "http://localhost:3001";
const PASSWORD = "fixture-password-long-enough";
const [HOURLY_SEND_BUDGET, DAILY_SEND_BUDGET] = OTP_SEND_TARGET_BUDGETS;

/** Fixed windows per counter, with a clock the test moves. */
const createCounter = () => {
  let now = createTestClock().now();
  const counters = new Map<string, { count: number; expiresAt: number }>();
  const counterKey = (key: string) =>
    key.split("\u001f").at(0) ?? panic("Counter keys carry a counter name");
  return {
    advance: (milliseconds: number) => {
      now += milliseconds;
    },
    context: {
      complete: async () => undefined,
      increment: async (key: string, duration?: number) => {
        const window = duration ?? panic("Every budget names its window");
        const name = counterKey(key);
        const previous = counters.get(name);
        const current =
          previous && previous.expiresAt > now
            ? previous
            : { count: 0, expiresAt: now + window };
        current.count += 1;
        counters.set(name, current);
        return {
          count: current.count,
          nextReset: new Date(current.expiresAt),
          start: current.expiresAt - window,
        };
      },
      decrement: async (key: string) => {
        const current = counters.get(counterKey(key));
        if (current) {
          current.count -= 1;
        }
      },
    },
  };
};

const unusedCounter = {
  increment: async () => panic("Limits are off in this fixture"),
  decrement: async () => panic("Limits are off in this fixture"),
  complete: async () => panic("Limits are off in this fixture"),
};

type FixtureOptions = {
  limits?: ReturnType<typeof createCounter>["context"];
  localPassword?: boolean;
};

/** Better Auth configured the way stella configures its code sign-in. */
const createFixture = ({ limits, localPassword = false }: FixtureOptions) => {
  const delivered: { email: string; otp: string; type: string }[] = [];
  const auth = betterAuth({
    baseURL: BASE_URL,
    secret: "test-secret-that-is-long-enough-for-better-auth",
    database: memoryAdapter({
      user: [],
      session: [],
      account: [],
      verification: [],
      twoFactor: [],
    }),
    emailAndPassword: resolveEmailAndPasswordOptions({
      localPasswordEnabled: localPassword,
      reviewAccountConfigured: false,
    }),
    plugins: [
      createOtpAccountLimitPlugin({
        enabled: limits !== undefined,
        context: limits ?? unusedCounter,
        demoAccountEmail: undefined,
        preflight: requireEmailOtpResetConfirmation,
      }),
      createOtpSendLimitPlugin({
        enabled: limits !== undefined,
        context: limits ?? unusedCounter,
      }),
      emailOTP({
        otpLength: AUTH_EMAIL_CODE_LENGTH,
        allowedAttempts: EMAIL_OTP_ALLOWED_ATTEMPTS,
        storeOTP: EMAIL_OTP_STORAGE,
        sendVerificationOTP: async (message) => {
          delivered.push(message);
        },
      }),
      withStellaTwoFactorSignInGate(
        withoutTrustedDeviceBypass(
          twoFactor({
            allowPasswordless: true,
            skipVerificationOnEnable: true,
            trustDeviceMaxAge: 0,
          }),
        ),
      ),
    ],
  });
  const post = async (
    path: string,
    body: Record<string, unknown>,
    cookie?: string,
  ) =>
    await sendAuthRequest(
      auth,
      new Request(`${BASE_URL}/api/auth${path}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: BASE_URL,
          ...(cookie ? { cookie } : {}),
        },
        body: JSON.stringify(body),
      }),
    );
  const lastCode = (email: string) =>
    delivered.findLast((message) => message.email === email)?.otp ??
    panic("A code was delivered to this address");
  const readCodeRows = async (identifier: string) =>
    await (
      await auth.$context
    ).adapter.findMany<Verification>({
      model: "verification",
      where: [{ field: "identifier", value: identifier }],
    });
  return { auth, post, delivered, lastCode, readCodeRows };
};

/** The cookie header a browser would send back after this response. */
const cookiesFrom = (response: Response) =>
  response.headers
    .getSetCookie()
    .map((cookie) => cookie.split(";").at(0) ?? "")
    .filter((cookie) => !cookie.endsWith("="))
    .join("; ");

const createVerifiedUser = async (
  fixture: ReturnType<typeof createFixture>,
  email: string,
) => {
  const context = await fixture.auth.$context;
  return await context.internalAdapter.createUser(
    { email, name: "Account", emailVerified: true },
    { method: "email-otp" },
  );
};

describe("emailed codes", () => {
  test("are eight digits, stored only as a hash, and still sign the account in", async () => {
    const fixture = createFixture({});
    const email = "account@example.test";
    await createVerifiedUser(fixture, email);
    expect(
      (
        await fixture.post("/email-otp/send-verification-otp", {
          email,
          type: "sign-in",
        })
      ).status,
    ).toBe(200);
    const otp = fixture.lastCode(email);
    expect(otp).toMatch(new RegExp(`^\\d{${AUTH_EMAIL_CODE_LENGTH}}$`, "u"));
    const rows = await fixture.readCodeRows(`sign-in-otp-${email}`);
    expect(rows.map(({ value }) => value)).toEqual([
      `${hashStoredCode(otp)}:0`,
    ]);
    expect(rows.at(0)?.value).not.toContain(otp);
    const signIn = await fixture.post("/sign-in/email-otp", { email, otp });
    expect(signIn.status).toBe(200);
    expect(await signIn.json()).toMatchObject({ token: expect.any(String) });
  });

  test("an address receives a bounded number of codes per hour and per day", async () => {
    const counter = createCounter();
    const fixture = createFixture({ limits: counter.context });
    const send = async (email: string) =>
      await fixture.post("/email-otp/send-verification-otp", {
        email,
        type: "sign-in",
      });
    // Unregistered and registered addresses get the same answers.
    for (const email of ["account@example.test", "nobody@example.test"]) {
      if (email === "account@example.test") {
        await createVerifiedUser(fixture, email);
      }
      for (let sent = 0; sent < HOURLY_SEND_BUDGET.max; sent += 1) {
        expect((await send(email)).status).toBe(200);
      }
      const codes = await fixture.readCodeRows(`sign-in-otp-${email}`);
      const refused = await send(email.toUpperCase());
      expect(refused.status).toBe(429);
      expect(await refused.json()).toMatchObject({
        code: "email_code_send_limited",
      });
      // A refused request issues no code and leaves the current ones alone.
      expect(await fixture.readCodeRows(`sign-in-otp-${email}`)).toEqual(codes);
    }
    const email = "account@example.test";
    expect(fixture.delivered.filter((m) => m.email === email)).toHaveLength(
      HOURLY_SEND_BUDGET.max,
    );
    expect((await send("other@example.test")).status).toBe(200);

    let sent = HOURLY_SEND_BUDGET.max;
    while (sent < DAILY_SEND_BUDGET.max) {
      counter.advance(HOURLY_SEND_BUDGET.durationMs);
      for (let hour = 0; hour < HOURLY_SEND_BUDGET.max; hour += 1) {
        expect((await send(email)).status).toBe(200);
        sent += 1;
      }
    }
    counter.advance(HOURLY_SEND_BUDGET.durationMs);
    expect((await send(email)).status).toBe(429);
    counter.advance(DAILY_SEND_BUDGET.durationMs);
    expect((await send(email)).status).toBe(200);
  });

  test("an account's failed verifications are capped per day across windows", async () => {
    const counter = createCounter();
    const budget = createOtpAccountBudget(counter.context, undefined);
    let failures = 0;
    while (failures < OTP_ACCOUNT_DAILY_BUDGET.max) {
      for (
        let attempt = 0;
        attempt < OTP_ACCOUNT_BUDGET.max &&
        failures < OTP_ACCOUNT_DAILY_BUDGET.max;
        attempt += 1
      ) {
        const reservation = await budget.reserve("account@example.test");
        await budget.complete(reservation.unwrap(), false);
        failures += 1;
      }
      counter.advance(OTP_ACCOUNT_BUDGET.durationMs);
    }
    const logger = installRecordingLogger();
    try {
      const refused = await budget.reserve("account@example.test");
      expect(Result.isError(refused)).toBe(true);
      if (Result.isError(refused)) {
        expect(refused.error.statusCode).toBe(429);
      }
      // The daily window is the one that refuses.
      expect(logger.records.at(-1)?.attributes).toMatchObject({
        "budget.windowMs": OTP_ACCOUNT_DAILY_BUDGET.durationMs,
      });
    } finally {
      logger.restore();
    }
    expect(Result.isOk(await budget.reserve("other@example.test"))).toBeTrue();
    counter.advance(OTP_ACCOUNT_DAILY_BUDGET.durationMs);
    expect(
      Result.isOk(await budget.reserve("account@example.test")),
    ).toBeTrue();
  });

  test.each([
    { limits: false, reset: false },
    { limits: false, reset: true },
    { limits: true, reset: false },
  ])(
    "fifty simultaneous wrong codes use at most the allowed attempts (%j)",
    async ({ limits, reset }) => {
      const counter = createCounter();
      const fixture = createFixture(limits ? { limits: counter.context } : {});
      const email = "account@example.test";
      const context = await fixture.auth.$context;
      const user = await context.internalAdapter.createUser(
        { email, name: "Account", emailVerified: !reset },
        { method: "email-otp" },
      );
      if (reset) {
        // Signing in would reset this account's other sign-in methods.
        await context.internalAdapter.createAccount({
          userId: user.id,
          providerId: "microsoft",
          accountId: "account-microsoft",
        });
      }
      await fixture.post("/email-otp/send-verification-otp", {
        email,
        type: "sign-in",
      });
      const otp = fixture.lastCode(email);
      const wrong = otp === "00000000" ? "11111111" : "00000000";
      const responses = await Promise.all(
        Array.from(
          { length: 50 },
          async () =>
            await fixture.post("/sign-in/email-otp", { email, otp: wrong }),
        ),
      );
      const statuses = responses.map((response) => response.status);
      expect(statuses.filter((status) => status < 400)).toEqual([]);
      expect(statuses).not.toContain(409);
      if (limits) {
        expect(
          statuses.filter((status) => status !== 429).length,
        ).toBeLessThanOrEqual(OTP_ACCOUNT_BUDGET.max);
      }
      if (limits) {
        return;
      }
      // A guess that lost the race was not checked; every checked guess is
      // one attempt, and the code ends once the attempts are used.
      const rows = await fixture.readCodeRows(`sign-in-otp-${email}`);
      expect(rows.length).toBeLessThanOrEqual(1);
      const [row] = rows;
      // An exhausted code is removed rather than kept.
      const attempts =
        row === undefined
          ? EMAIL_OTP_ALLOWED_ATTEMPTS
          : Number(row.value.split(":").at(-1));
      expect(attempts).toBeLessThanOrEqual(EMAIL_OTP_ALLOWED_ATTEMPTS);
      for (let used = attempts; used < EMAIL_OTP_ALLOWED_ATTEMPTS; used += 1) {
        expect(
          (await fixture.post("/sign-in/email-otp", { email, otp: wrong }))
            .status,
        ).toBe(400);
      }
      const late = await fixture.post("/sign-in/email-otp", {
        email,
        otp,
        confirmReset: true,
      });
      expect([400, 403]).toContain(late.status);
      expect(await late.json()).toMatchObject({
        code: expect.stringMatching(/^(?:TOO_MANY_ATTEMPTS|INVALID_OTP)$/u),
      });
    },
  );

  test("failed verifications across accounts raise one alarm per window", async () => {
    const counter = createCounter();
    const logger = installRecordingLogger();
    const alarm = createVerificationFailureAlarm(counter.context, {
      max: 3,
      durationMs: 60_000,
    });
    try {
      for (let failure = 0; failure < 10; failure += 1) {
        await alarm.record();
      }
      counter.advance(60_000);
      for (let failure = 0; failure < 4; failure += 1) {
        await alarm.record();
      }
      expect(
        logger.records.filter(
          (record) => record.message === OTP_VERIFICATION_FAILURE_ALARM_EVENT,
        ),
      ).toEqual([
        {
          severityText: "ERROR",
          message: OTP_VERIFICATION_FAILURE_ALARM_EVENT,
          attributes: { "alarm.threshold": 3, "alarm.windowMs": 60_000 },
        },
        {
          severityText: "ERROR",
          message: OTP_VERIFICATION_FAILURE_ALARM_EVENT,
          attributes: { "alarm.threshold": 3, "alarm.windowMs": 60_000 },
        },
      ]);
    } finally {
      logger.restore();
    }
  });
});

describe("self-hosted password sign-in", () => {
  const signUp = async (fixture: ReturnType<typeof createFixture>) => {
    const response = await fixture.post("/sign-up/email", {
      email: "account@example.test",
      password: PASSWORD,
      name: "Account",
    });
    expect(response.status).toBe(200);
    return cookiesFrom(response);
  };

  const enrolSecondFactor = async (
    fixture: ReturnType<typeof createFixture>,
  ) => {
    const cookie = await signUp(fixture);
    const enabled = await fixture.post(
      "/two-factor/enable",
      { password: PASSWORD },
      cookie,
    );
    expect(enabled.status).toBe(200);
  };

  const startChallenge = async (fixture: ReturnType<typeof createFixture>) => {
    const response = await fixture.post("/sign-in/email", {
      email: "account@example.test",
      password: PASSWORD,
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ twoFactorRedirect: true });
    return cookiesFrom(response);
  };

  test("an account without a second factor signs in with its password", async () => {
    const fixture = createFixture({ localPassword: true });
    await signUp(fixture);
    const response = await fixture.post("/sign-in/email", {
      email: "account@example.test",
      password: PASSWORD,
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ token: expect.any(String) });
  });

  test("an enrolled second factor is still asked for, and no session is issued before it", async () => {
    const fixture = createFixture({ localPassword: true });
    await enrolSecondFactor(fixture);
    const cookie = await startChallenge(fixture);
    expect(cookie).toContain("two_factor");
    const session = await fixture.auth.api.getSession({
      headers: new Headers({ cookie }),
    });
    expect(session).toBeNull();
  });

  test("a password reset signs out every session", async () => {
    const fixture = createFixture({ localPassword: true });
    const cookie = await signUp(fixture);
    const before = await fixture.auth.api.getSession({
      headers: new Headers({ cookie }),
    });
    expect(before).not.toBeNull();
    const email = "account@example.test";
    expect(
      (await fixture.post("/email-otp/request-password-reset", { email }))
        .status,
    ).toBe(200);
    const reset = await fixture.post("/email-otp/reset-password", {
      email,
      otp: fixture.lastCode(email),
      password: `${PASSWORD}-next`,
    });
    expect(reset.status).toBe(200);
    const context = await fixture.auth.$context;
    expect(
      await context.internalAdapter.findSession(
        before?.session.token ?? panic("A session exists before the reset"),
      ),
    ).toBeNull();
  });

  test.each([
    { path: "/two-factor/verify-totp", code: "000000" },
    { path: "/two-factor/verify-backup-code", code: "wrong-backup-code" },
  ])(
    "second-factor failures count against the account ($path)",
    async ({ path, code }) => {
      const counter = createCounter();
      const fixture = createFixture({
        limits: counter.context,
        localPassword: true,
      });
      await enrolSecondFactor(fixture);
      let failures = 0;
      while (failures < OTP_ACCOUNT_BUDGET.max) {
        const cookie = await startChallenge(fixture);
        // Better Auth ends a challenge after five wrong answers.
        for (
          let attempt = 0;
          attempt < 5 && failures < OTP_ACCOUNT_BUDGET.max;
          attempt += 1
        ) {
          const response = await fixture.post(path, { code }, cookie);
          expect(response.status).toBeGreaterThanOrEqual(400);
          expect(response.status).not.toBe(429);
          failures += 1;
        }
      }
      const cookie = await startChallenge(fixture);
      const refused = await fixture.post(path, { code }, cookie);
      expect(refused.status).toBe(429);
      expect(await refused.json()).toMatchObject({
        code: "account_sign_in_limited",
      });
      // The account's email codes share the same budget.
      const email = "account@example.test";
      await fixture.post("/email-otp/send-verification-otp", {
        email,
        type: "sign-in",
      });
      expect(
        (
          await fixture.post("/sign-in/email-otp", {
            email,
            otp: fixture.lastCode(email),
          })
        ).status,
      ).toBe(429);
      expect(
        (await fixture.post(path, { code }, await startChallenge(fixture)))
          .status,
      ).toBe(429);
    },
  );
});
