import type { BetterAuthPlugin } from "better-auth";
import { betterAuth } from "better-auth";
import { memoryAdapter } from "better-auth/adapters/memory";
import { createAuthMiddleware } from "better-auth/api";
import { twoFactor } from "better-auth/plugins";
import { panic } from "better-result";
import { describe, expect, test } from "bun:test";

import { withoutTrustedDeviceBypass } from "@/api/lib/auth/two-factor-trusted-device";
import { sendAuthRequest } from "@/api/tests/helpers/auth-request";

const email = "account@example.test";
const password = "correct horse battery staple";
const secret = "test-secret-that-is-long-enough-for-better-auth";

const cookiesOf = (response: Response) =>
  response.headers
    .getSetCookie()
    .map((cookie) => cookie.split(";")[0])
    .join("; ");

/**
 * Two instances over one store, as during a rolling deployment: an older one
 * that still issues trusted-device grants and the current one.
 */
const createRollingDeployment = async () => {
  const database = memoryAdapter({
    user: [],
    session: [],
    account: [],
    verification: [],
    twoFactor: [],
  });
  const options = {
    baseURL: "http://localhost:3001",
    secret,
    database,
    emailAndPassword: { enabled: true },
  };
  const older = betterAuth({
    ...options,
    plugins: [
      twoFactor({ skipVerificationOnEnable: true, trustDeviceMaxAge: 3600 }),
    ],
  });
  const current = betterAuth({
    ...options,
    plugins: [
      withoutTrustedDeviceBypass(
        twoFactor({ skipVerificationOnEnable: true, trustDeviceMaxAge: 0 }),
      ),
    ],
  });
  await older.api.signUpEmail({ body: { email, password, name: "Account" } });
  const signedIn = await older.api.signInEmail({
    body: { email, password },
    asResponse: true,
  });
  const enabled = await older.api.enableTwoFactor({
    body: { password },
    headers: new Headers({ cookie: cookiesOf(signedIn) }),
  });
  if (enabled.method !== "totp") {
    panic("Two-factor enrolment did not return backup codes");
  }
  const { backupCodes } = enabled;
  const signIn = async (
    auth: typeof older | typeof current,
    cookie: string,
  ): Promise<Response> =>
    await sendAuthRequest(
      auth,
      new Request("http://localhost:3001/api/auth/sign-in/email", {
        method: "POST",
        headers: { "content-type": "application/json", cookie },
        body: JSON.stringify({ email, password }),
      }),
    );
  // The older instance completes a second factor and trusts the browser.
  const pending = await signIn(older, "");
  const trusted = await older.handler(
    new Request(
      "http://localhost:3001/api/auth/two-factor/verify-backup-code",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: cookiesOf(pending),
        },
        body: JSON.stringify({
          code: backupCodes.at(0) ?? panic("Backup code fixture missing"),
          trustDevice: true,
        }),
      },
    ),
  );
  const trustCookie =
    trusted.headers
      .getSetCookie()
      .map((cookie) => cookie.split(";")[0] ?? "")
      .find((cookie) => cookie.includes("trust_device")) ??
    panic("The older instance did not trust the device");
  return { older, current, signIn, trustCookie };
};

/** The cookies a plugin's after hook reads when a browser sends `cookie`. */
const cookiesTheHookReads = async (
  origin: string,
  cookie: string | undefined,
) => {
  const read: (string | null)[] = [];
  const observer = {
    id: "cookie-observer",
    hooks: {
      after: [
        {
          matcher: () => true,
          handler: createAuthMiddleware(async (ctx) => {
            read.push(ctx.headers?.get("cookie") ?? null);
            await Promise.resolve();
          }),
        },
      ],
    },
  } satisfies BetterAuthPlugin;
  const auth = betterAuth({
    baseURL: origin,
    secret,
    database: memoryAdapter({ user: [], session: [], account: [] }),
    plugins: [withoutTrustedDeviceBypass(observer)],
  });
  await sendAuthRequest(
    auth,
    new Request(`${origin}/api/auth/ok`, {
      headers: cookie === undefined ? {} : { cookie },
    }),
  );
  return read;
};

const TRUST_COOKIE = "better-auth.trust_device=granted";

test.each([
  { sent: `a=1; ${TRUST_COOKIE}; b=2`, read: "a=1; b=2" },
  { sent: `${TRUST_COOKIE};;a=1`, read: "a=1" },
  { sent: "a=better-auth.trust_device", read: "a=better-auth.trust_device" },
  { sent: TRUST_COOKIE, read: null },
  { sent: undefined, read: null },
])(
  "the after hooks read every cookie but the trusted-device one: $sent",
  async ({ sent, read }) => {
    expect(await cookiesTheHookReads("http://localhost:3001", sent)).toEqual([
      read,
    ]);
  },
);

test("an https deployment's trusted-device cookie is left out by its secure name", async () => {
  expect(
    await cookiesTheHookReads(
      "https://stella.example",
      `a=1; __Secure-${TRUST_COOKIE}`,
    ),
  ).toEqual(["a=1"]);
});

describe("trusted-device grants", () => {
  test("a grant an older instance issued still skips the factor there", async () => {
    const { older, signIn, trustCookie } = await createRollingDeployment();
    const response = await signIn(older, trustCookie);
    expect(await response.json()).not.toMatchObject({
      twoFactorRedirect: true,
    });
  });

  test("the current instance asks for the second factor despite an unexpired grant", async () => {
    const { current, signIn, trustCookie } = await createRollingDeployment();
    const response = await signIn(current, trustCookie);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ twoFactorRedirect: true });
    expect(
      response.headers
        .getSetCookie()
        .some(
          (cookie) =>
            cookie.includes("session_token=") && !cookie.includes("Max-Age=0"),
        ),
    ).toBe(false);
  });
});
