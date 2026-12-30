import {
  runWithEndpointContext,
  runWithRequestState,
} from "@better-auth/core/context";
import type { BetterAuthOptions } from "better-auth";
import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { and, eq } from "drizzle-orm";
import * as v from "valibot";

import { AUTH_EMAIL_CODE_LENGTH } from "@stll/auth-model";
import { rejectionOf } from "@stll/property-testing/rejection";
import { createTestClock } from "@stll/test-kit";
import { createTestState } from "@stll/test-state";

import { account, session, user } from "@/api/db/auth-schema";
import { env } from "@/api/env";
import { createAuth } from "@/api/lib/auth";
import { AUTH_DATABASE_ADAPTER_OPTIONS } from "@/api/lib/auth-adapter-options";
import {
  rememberProviderProof,
  withProvenAddress,
} from "@/api/lib/auth/address-proof";
import { getAuthEndpointUrl } from "@/api/lib/auth/auth-paths";
import { sessionScope } from "@/api/lib/auth/session-scope";
import { sessionScopeColumns } from "@/api/lib/db/sso-access";
import { readDevOtp } from "@/api/lib/dev-otp-store";
import { normalizeEmail } from "@/api/lib/email/normalized-email";
import { sendAuthRequest } from "@/api/tests/helpers/auth-request";
import {
  initAgentAuthTestDb,
  releaseAgentAuthTestDb,
} from "@/api/tests/helpers/mock-agent-auth-db";
import { createTestFetch } from "@/api/tests/helpers/test-fetch";

const testFetchState = createTestFetch();
const clock = createTestClock();
const testState = createTestState({ file: import.meta.path, config: env });
// timeout: the shared auth database is created once per file, which outlasts the default.
setDefaultTimeout(120_000);

testState.beforeAll(async () => {
  await initAgentAuthTestDb();
});

afterAll(async () => {
  await releaseAgentAuthTestDb();
});

const origin = "http://localhost:3001";
const MICROSOFT_CLIENT_ID = "address-proof-microsoft-client";
const GOOGLE_CLIENT_ID = "address-proof-google-client";
const TENANT = "00000000-0000-4000-8000-000000000001";
// 2100-01-01: far enough ahead that a token is never expired.
const NEVER_EXPIRES = 4_102_444_800;

type Provider = "microsoft" | "google";

const jwt = (claims: object) => {
  const part = (value: object) =>
    Buffer.from(JSON.stringify(value)).toString("base64url");
  return [part({ alg: "RS256", typ: "JWT" }), part(claims), "signature"].join(
    ".",
  );
};

const microsoftIdToken = (
  email: string,
  oid: string,
  claims: Record<string, unknown> = {},
) =>
  jwt({
    aud: MICROSOFT_CLIENT_ID,
    iss: `https://login.microsoftonline.com/${TENANT}/v2.0`,
    tid: TENANT,
    oid,
    sub: `subject-${oid}`,
    email,
    name: "Address Proof",
    exp: NEVER_EXPIRES,
    ...claims,
  });

const googleIdToken = (email: string) =>
  jwt({
    aud: GOOGLE_CLIENT_ID,
    iss: "https://accounts.google.com",
    sub: `google-${Bun.randomUUIDv7()}`,
    email,
    email_verified: true,
    name: "Address Proof",
    exp: NEVER_EXPIRES,
  });

const newEmail = () => `proof-${Bun.randomUUIDv7()}@example.test`;
const newOid = () => Bun.randomUUIDv7();

const configure = (localPassword = false) => {
  testState.patchConfig({
    MICROSOFT_AUTH_CLIENT_ID: MICROSOFT_CLIENT_ID,
    MICROSOFT_AUTH_CLIENT_SECRET: "address-proof-microsoft-secret",
    MICROSOFT_AUTH_TENANT_ID: "common",
    MICROSOFT_REQUIRE_VERIFIED_EMAIL_CLAIM: false,
    GOOGLE_AUTH_CLIENT_ID: GOOGLE_CLIENT_ID,
    GOOGLE_AUTH_CLIENT_SECRET: "address-proof-google-secret",
    SELFHOST_LOCAL_PASSWORD_AUTH: localPassword,
  });
  return createAuth();
};

type Auth = ReturnType<typeof createAuth>;

const cookiesOf = (response: Response) =>
  response.headers
    .getSetCookie()
    .map((value) => value.split(";").at(0) ?? "")
    .filter((pair) => !pair.endsWith("="))
    .join("; ");

type CallbackResult = {
  location: URL;
  cookie: string;
  sessionStarted: boolean;
};

/**
 * Starts a social sign-in (or, with a session cookie, a connect), then
 * answers its callback with the provider handing out `idToken`.
 */
const throughProvider = async (
  auth: Auth,
  provider: Provider,
  idToken: string,
  sessionCookie?: string,
): Promise<CallbackResult> => {
  const started = await sendAuthRequest(
    auth,
    new Request(
      `${origin}/api/auth/${sessionCookie ? "link-social" : "sign-in/social"}`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin,
          ...(sessionCookie ? { cookie: sessionCookie } : {}),
        },
        body: JSON.stringify({
          provider,
          callbackURL: "/matters",
          errorCallbackURL: "/auth/error",
        }),
      },
    ),
  );
  expect(started.status).toBe(200);
  const { url } = v.parse(v.object({ url: v.string() }), await started.json());
  const state = new URL(url).searchParams.get("state") ?? "";
  const cookie = [sessionCookie, cookiesOf(started)]
    .filter((part) => part !== undefined && part !== "")
    .join("; ");
  testFetchState.set(
    Object.assign(
      async (input: string | URL | Request) => {
        const requestUrl = input instanceof Request ? input.url : String(input);
        if (
          requestUrl.includes("login.microsoftonline.com") ||
          requestUrl.includes("oauth2.googleapis.com/token")
        ) {
          return Response.json({
            access_token: "address-proof-access",
            token_type: "Bearer",
            expires_in: 3600,
            id_token: idToken,
          });
        }
        return new Response("Not found", { status: 404 });
      },
      { preconnect: globalThis.fetch.preconnect },
    ),
  );
  try {
    const callback = await sendAuthRequest(
      auth,
      new Request(
        `${origin}/api/auth/callback/${provider}?code=fixture&state=${encodeURIComponent(state)}`,
        { headers: { cookie } },
      ),
    );
    expect(callback.status).toBe(302);
    const callbackCookie = cookiesOf(callback);
    return {
      location: new URL(callback.headers.get("location") ?? "", origin),
      cookie: callbackCookie,
      sessionStarted: callbackCookie.includes("session_token="),
    };
  } finally {
    testFetchState.restore();
  }
};

const sendCode = async (auth: Auth, email: string, type: string) => {
  const sent = await sendAuthRequest(
    auth,
    new Request(getAuthEndpointUrl("email-otp/send-verification-otp"), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email, type }),
    }),
  );
  expect(sent.status).toBe(200);
  const otp = readDevOtp(email);
  expect(otp).toMatch(new RegExp(`^\\d{${AUTH_EMAIL_CODE_LENGTH}}$`, "u"));
  return otp ?? "";
};

const signInWithCode = async (auth: Auth, email: string) => {
  const otp = await sendCode(auth, email, "sign-in");
  const signedIn = await sendAuthRequest(
    auth,
    new Request(getAuthEndpointUrl("sign-in/email-otp"), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email, otp, confirmReset: true }),
    }),
  );
  expect(signedIn.status).toBe(200);
  return cookiesOf(signedIn);
};

/** An account a Microsoft sign-in started without confirming its address. */
const seedUnconfirmedMicrosoftAccount = async (email: string, oid: string) => {
  const db = await initAgentAuthTestDb();
  const userId = Bun.randomUUIDv7();
  const now = new Date(clock.now());
  await db.insert(user).values({
    id: userId,
    name: "Address Proof",
    email,
    emailVerified: false,
  });
  await db.insert(account).values({
    id: Bun.randomUUIDv7(),
    userId,
    providerId: "microsoft",
    accountId: oid,
    updatedAt: now,
  });
  await db.insert(session).values({
    id: Bun.randomUUIDv7(),
    token: `earlier-${Bun.randomUUIDv7()}`,
    userId,
    expiresAt: new Date(now.getTime() + 24 * 60 * 60 * 1000),
    updatedAt: now,
  });
  return userId;
};

const readAccount = async (email: string) => {
  const db = await initAgentAuthTestDb();
  const found = await db.query.user.findFirst({ where: { email } });
  if (found === undefined) {
    return undefined;
  }
  const providers = await db
    .select({ providerId: account.providerId, accountId: account.accountId })
    .from(account)
    .where(eq(account.userId, found.id));
  const sessions = await db
    .select({ token: session.token, ...sessionScopeColumns })
    .from(session)
    .where(eq(session.userId, found.id));
  return {
    emailVerified: found.emailVerified,
    providers: providers.map(({ providerId }) => providerId).toSorted(),
    accountIds: providers.map(({ accountId }) => accountId),
    scopes: sessions.map(sessionScope),
    sessionTokens: sessions.map(({ token }) => token),
  };
};

describe("address confirmation by email code", () => {
  test.each(["sign-in", "verify-email", "reset-password"] as const)(
    "confirming through %s ends the unconfirmed Microsoft link and earlier sessions",
    async (path) => {
      const auth = configure(path === "reset-password");
      const email = newEmail();
      await seedUnconfirmedMicrosoftAccount(email, newOid());
      const before = await readAccount(email);
      expect(before?.providers).toEqual(["microsoft"]);
      expect(before?.sessionTokens).toHaveLength(1);

      switch (path) {
        case "sign-in":
          await signInWithCode(auth, email);
          break;
        case "verify-email": {
          const otp = await sendCode(auth, email, "email-verification");
          await auth.api.verifyEmailOTP({ body: { email, otp } });
          break;
        }
        case "reset-password": {
          const otp = await sendCode(auth, email, "forget-password");
          await auth.api.resetPasswordEmailOTP({
            body: { email, otp, password: "A long new password 123" },
          });
          break;
        }
        default:
          path satisfies never;
      }

      const after = await readAccount(email);
      expect(after?.emailVerified).toBe(true);
      expect(after?.providers).not.toContain("microsoft");
      expect(after?.sessionTokens).not.toContain(before?.sessionTokens.at(0));
    },
  );

  test("a code starts an account with a session, and a later code adds another", async () => {
    const auth = configure();
    const email = newEmail();
    await signInWithCode(auth, email);
    const first = await readAccount(email);
    expect(first?.emailVerified).toBe(true);
    expect(first?.sessionTokens).toHaveLength(1);

    await signInWithCode(auth, email);
    const second = await readAccount(email);
    expect(second?.sessionTokens).toHaveLength(2);
    expect(second?.sessionTokens).toEqual(
      expect.arrayContaining(first?.sessionTokens ?? []),
    );
  });

  test("outside self-hosted passwords, only the sign-in code confirms an address", async () => {
    const hosted = configure(false);
    const selfHosted = configure(true);
    for (const path of ["send-verification-email", "verify-email"]) {
      const request = () =>
        new Request(getAuthEndpointUrl(path), {
          method: path === "verify-email" ? "GET" : "POST",
          headers: { "content-type": "application/json" },
          ...(path === "verify-email"
            ? {}
            : { body: JSON.stringify({ email: newEmail() }) }),
        });
      expect((await hosted.handler(request())).status).toBe(404);
      expect((await selfHosted.handler(request())).status).toBe(404);
    }
    for (const path of [
      "email-otp/verify-email",
      "email-otp/request-password-reset",
      "forget-password/email-otp",
      "email-otp/reset-password",
    ]) {
      const request = () =>
        new Request(getAuthEndpointUrl(path), {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ email: newEmail() }),
        });
      expect((await hosted.handler(request())).status).toBe(404);
      expect((await selfHosted.handler(request())).status).not.toBe(404);
    }
  });
});

describe("Microsoft sign-in without a confirmed address", () => {
  test("an identity bound before keeps signing in", async () => {
    const auth = configure();
    const email = newEmail();
    const oid = newOid();
    await seedUnconfirmedMicrosoftAccount(email, oid);

    const result = await throughProvider(
      auth,
      "microsoft",
      microsoftIdToken(email, oid),
    );

    expect(result.location.searchParams.get("error")).toBeNull();
    expect(result.location.pathname).toBe("/matters");
    expect(result.sessionStarted).toBe(true);
    const after = await readAccount(email);
    expect(after?.emailVerified).toBe(false);
    expect(after?.providers).toEqual(["microsoft"]);
    expect(after?.sessionTokens).toHaveLength(2);
  });

  test("a new identity starts no account until the address is confirmed by code, then connects", async () => {
    const auth = configure();
    const email = newEmail();
    const oid = newOid();

    const refused = await throughProvider(
      auth,
      "microsoft",
      microsoftIdToken(email, oid),
    );
    expect(refused.location.pathname).toBe("/auth/error");
    expect(refused.location.searchParams.get("error")).toBe(
      "email_confirmation_required",
    );
    expect(refused.sessionStarted).toBe(false);
    expect(await readAccount(email)).toBeUndefined();

    const sessionCookie = await signInWithCode(auth, email);
    expect((await readAccount(email))?.emailVerified).toBe(true);

    const connected = await throughProvider(
      auth,
      "microsoft",
      microsoftIdToken(email, oid),
      sessionCookie,
    );
    expect(connected.location.searchParams.get("error")).toBeNull();
    expect((await readAccount(email))?.accountIds).toContain(oid);

    const signedIn = await throughProvider(
      auth,
      "microsoft",
      microsoftIdToken(email, oid),
    );
    expect(signedIn.location.searchParams.get("error")).toBeNull();
    expect(signedIn.sessionStarted).toBe(true);
  });

  test("an account whose address is unconfirmed cannot connect another such identity", async () => {
    const auth = configure();
    const email = newEmail();
    const oid = newOid();
    await seedUnconfirmedMicrosoftAccount(email, oid);
    const signedIn = await throughProvider(
      auth,
      "microsoft",
      microsoftIdToken(email, oid),
    );
    expect(signedIn.sessionStarted).toBe(true);

    const other = newOid();
    const refused = await throughProvider(
      auth,
      "microsoft",
      microsoftIdToken(email, other),
      signedIn.cookie,
    );
    expect(refused.location.searchParams.get("error")).toBe(
      "identity_not_allowed",
    );
    expect((await readAccount(email))?.accountIds).not.toContain(other);
  });

  test("a provider that now confirms the address keeps its own link and ends the rest", async () => {
    const auth = configure();
    const email = newEmail();
    const oid = newOid();
    const userId = await seedUnconfirmedMicrosoftAccount(email, oid);
    const db = await initAgentAuthTestDb();
    await db.insert(account).values({
      id: Bun.randomUUIDv7(),
      userId,
      providerId: "google",
      accountId: `google-${Bun.randomUUIDv7()}`,
      updatedAt: new Date(clock.now()),
    });
    const before = await readAccount(email);

    const result = await throughProvider(
      auth,
      "microsoft",
      microsoftIdToken(email, oid, { xms_edov: true }),
    );

    expect(result.location.searchParams.get("error")).toBeNull();
    expect(result.sessionStarted).toBe(true);
    const after = await readAccount(email);
    expect(after?.emailVerified).toBe(true);
    expect(after?.providers).toEqual(["microsoft"]);
    expect(after?.sessionTokens).toHaveLength(1);
    expect(after?.sessionTokens).not.toContain(before?.sessionTokens.at(0));
    const kept = await db
      .select({ id: account.id })
      .from(account)
      .where(and(eq(account.userId, userId), eq(account.accountId, oid)));
    expect(kept).toHaveLength(1);
  });
});

describe("a proof and the address the account has when it is written", () => {
  const PROOFS = ["email", "provider"] as const;
  const WRITES = ["on its own", "in a transaction"] as const;

  const confirm = async ({
    proof,
    proven,
    userId,
    write,
  }: {
    proof: (typeof PROOFS)[number];
    proven: string;
    userId: string;
    write: (typeof WRITES)[number];
  }) => {
    const adapter = drizzleAdapter(
      await initAgentAuthTestDb(),
      AUTH_DATABASE_ADAPTER_OPTIONS,
    );
    const options: BetterAuthOptions = {
      baseURL: origin,
      secret: "address-proof-test-secret-of-32-characters",
      database: (settings) => withProvenAddress(adapter(settings)),
    };
    const context = await betterAuth(options).$context;
    const confirmation = {
      model: "user",
      where: [{ field: "id", value: userId }],
      update: { emailVerified: true },
    };
    return await runWithRequestState(new WeakMap(), async () => {
      if (proof === "provider") {
        await rememberProviderProof({
          email: normalizeEmail(proven),
          providerId: "google",
        });
      }
      return await runWithEndpointContext(
        { context, body: proof === "email" ? { email: proven } : {} },
        async () =>
          write === "on its own"
            ? await context.adapter.update(confirmation)
            : await context.adapter.transaction(
                async (joined) => await joined.update(confirmation),
              ),
      );
    });
  };

  test.each(
    PROOFS.flatMap((proof) => WRITES.map((write) => ({ proof, write }))),
  )(
    "a proof by $proof, written $write, confirms only its own address",
    async ({ proof, write }) => {
      const db = await initAgentAuthTestDb();
      const userId = Bun.randomUUIDv7();
      // Stored in capitals: an address matches however it is cased.
      const email = newEmail().toUpperCase();
      await db.insert(user).values({ id: userId, name: "Proof", email });
      const stored = async () =>
        await db
          .select({ email: user.email, emailVerified: user.emailVerified })
          .from(user)
          .where(eq(user.id, userId));

      expect(
        await rejectionOf(
          confirm({ proof, proven: newEmail(), userId, write }),
        ),
      ).toMatchObject({ body: { code: "INVALID_OTP" } });
      expect(await stored()).toEqual([{ email, emailVerified: false }]);

      await confirm({ proof, proven: email.toLowerCase(), userId, write });
      expect(await stored()).toEqual([{ email, emailVerified: true }]);
    },
  );
});

describe("sign-ins that confirm the address", () => {
  test("a verified Microsoft identity starts an account", async () => {
    const auth = configure();
    const email = newEmail();
    const result = await throughProvider(
      auth,
      "microsoft",
      microsoftIdToken(email, newOid(), { xms_edov: true }),
    );
    expect(result.location.searchParams.get("error")).toBeNull();
    expect(result.sessionStarted).toBe(true);
    expect(await readAccount(email)).toMatchObject({
      emailVerified: true,
      scopes: [{ kind: "independent" }],
      providers: ["microsoft"],
    });
  });

  test("Google starts an account as before", async () => {
    const auth = configure();
    const email = newEmail();
    const result = await throughProvider(auth, "google", googleIdToken(email));
    expect(result.location.searchParams.get("error")).toBeNull();
    expect(result.sessionStarted).toBe(true);
    expect(await readAccount(email)).toMatchObject({
      emailVerified: true,
      scopes: [{ kind: "independent" }],
      providers: ["google"],
    });
  });
});
