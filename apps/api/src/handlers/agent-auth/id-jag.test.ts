import { panic, Result } from "better-result";
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import { and, count, eq, sql } from "drizzle-orm";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import type { CryptoKey, JWK } from "jose";
import * as v from "valibot";

import {
  AI_CLIENT_ACCESS_NOT_ALLOWED_CODE,
  AI_CLIENT_ACCESS_NOT_ALLOWED_MESSAGE,
} from "@stll/api-contract/ai-client-access";
import { OPAQUE_ORGANIZATION_SLUG_PATTERN } from "@stll/auth-model";
import { createTestState } from "@stll/test-state";
import { DAY_IN_MS } from "@stll/time";

import {
  AGENT_AUTH_CLAIM_PATH,
  AGENT_AUTH_CONFIRM_PATH,
  AGENT_AUTH_ID_JAG_ASSERTION_TYPE,
  AGENT_AUTH_ID_JAG_JWT_TYP,
  AGENT_AUTH_IDENTITY_PATH,
  AGENT_AUTH_TOKEN_PATH,
  JWT_BEARER_GRANT_TYPE,
} from "@/api/agent-auth/constants";
import { spendIdJagJti } from "@/api/agent-auth/id-jag";
import {
  agentDelegation,
  agentRegistration,
  agentTrustedIssuer,
} from "@/api/db/agent-auth-schema";
import {
  member,
  oauthClient,
  organization,
  organizationAiClientPolicy,
  user,
} from "@/api/db/auth-schema";
import { registrationDailyBudget } from "@/api/db/registration-budget-schema";
import { rootDb } from "@/api/db/root";
import { env } from "@/api/env";
import { withoutContentEncryptionKeyForTesting } from "@/api/env-content-encryption";
import {
  agentAuthConfirmRoute,
  agentAuthRoute,
} from "@/api/handlers/agent-auth/routes";
import { createHttpApp } from "@/api/http/app";
import { getAuthIssuerUrl } from "@/api/lib/auth/auth-paths";
import {
  type LogRecord,
  resetLogSinkForTesting,
  setLogSinkForTesting,
} from "@/api/lib/observability/logger";
import { errorBoundary } from "@/api/lib/observability/request-lifecycle";
import { getMcpResourceUrl } from "@/api/mcp/constants";
import { createHumanSession as createHumanSessionWithJar } from "@/api/tests/helpers/human-session";
import {
  initAgentAuthTestDb,
  releaseAgentAuthTestDb,
} from "@/api/tests/helpers/mock-agent-auth-db";
import { createTestFetch } from "@/api/tests/helpers/test-fetch";
import { serveForTest } from "@/api/tests/helpers/test-server";
import { asFetchMock } from "@/api/tests/helpers/test-tool-set";

const testState = createTestState({ file: import.meta.path, config: env });

const testFetchState = createTestFetch();

// These tests drive the ID-JAG path end to end against the same
// better-auth instance + database the API uses at runtime. The external
// issuer is local: a jose-minted ES256 keypair whose JWKS is served by a
// stubbed `globalThis.fetch` for the issuer's well-known URL. A
// trusted-issuer row is inserted so the (empty-by-default) allow-list
// accepts it; every other issuer stays rejected.

type Json = Record<string, unknown>;

const jsonObjectSchema = v.record(v.string(), v.unknown());
/** Read a JSON response body as an object without an unsafe `any` assertion. */
const readJson = async (res: Response): Promise<Json> =>
  v.parse(jsonObjectSchema, await res.json());
/** Narrow an already-parsed JSON value to an object. */
const asJson = (value: unknown): Json => v.parse(jsonObjectSchema, value);

const BASE = "http://localhost";
const ISSUER = "https://idp.test.stella.dev";
const JWKS_URL = `${ISSUER}/.well-known/jwks.json`;
const CLIENT_ID = "test-agent-client";

// Both agent-auth tables over a real socket, as the API serves them.
const server = serveForTest(
  createHttpApp({
    routes: [...agentAuthRoute, ...agentAuthConfirmRoute],
    middleware: [errorBoundary],
  }),
);

let issuerKid: string;
let issuerPrivateKey: CryptoKey;
let issuerPublicJwk: JWK;
const realFetch = globalThis.fetch;

const enableFeature = () => {
  testState.setConfig("FEATURE_AGENT_ID_JAG", true);
};
const disableFeature = () => {
  testState.setConfig("FEATURE_AGENT_ID_JAG", false);
};

testState.beforeAll(async () => {
  await initAgentAuthTestDb();
  const { privateKey, publicKey } = await generateKeyPair("ES256", {
    extractable: true,
  });
  issuerPrivateKey = privateKey;
  issuerKid = "test-issuer-key";
  issuerPublicJwk = { ...(await exportJWK(publicKey)), kid: issuerKid };
});

beforeEach(() => {
  testState.setConfig("AGENT_CLIENT_STORAGE_V1_ENABLED", true);
  // Stub only the issuer JWKS URL; everything else hits the real fetch.
  const resolveUrl = (input: Parameters<typeof fetch>[0]): string => {
    if (typeof input === "string") {
      return input;
    }
    return input instanceof URL ? input.href : input.url;
  };
  const fetchStub = async (
    input: Parameters<typeof fetch>[0],
    init?: Parameters<typeof fetch>[1],
  ): Promise<Response> => {
    const url = resolveUrl(input);
    if (url === JWKS_URL) {
      return new Response(JSON.stringify({ keys: [issuerPublicJwk] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    return await realFetch(input, init);
  };
  testFetchState.set(asFetchMock(fetchStub));
});

afterAll(async () => {
  await server.stop();
  await releaseAgentAuthTestDb();
});

afterEach(async () => {
  testFetchState.restore();
  await rootDb
    .delete(agentTrustedIssuer)
    .where(eq(agentTrustedIssuer.issuer, ISSUER));
});

const trustIssuer = async (attestationPolicy?: unknown) => {
  await rootDb
    .insert(agentTrustedIssuer)
    .values({
      issuer: ISSUER,
      displayName: "Test IdP",
      enabled: true,
      ...(attestationPolicy === undefined ? {} : { attestationPolicy }),
    })
    .onConflictDoNothing();
};

type IdJagOverrides = {
  email?: string;
  sub?: string;
  jti?: string;
  authTime?: number;
  emailVerified?: boolean;
  phoneVerified?: boolean;
  iss?: string;
  aud?: string;
  amr?: string[];
};

const mintIdJag = async (overrides: IdJagOverrides = {}): Promise<string> => {
  const now = Math.floor(Date.now() / 1000);
  const builder = new SignJWT({
    client_id: CLIENT_ID,
    email: overrides.email ?? `idjag-${Bun.randomUUIDv7()}@external.test`,
    email_verified: overrides.emailVerified ?? true,
    ...(overrides.phoneVerified === undefined
      ? {}
      : { phone_number_verified: overrides.phoneVerified }),
    auth_time: overrides.authTime ?? now - 30,
    ...(overrides.amr ? { amr: overrides.amr } : {}),
  })
    .setProtectedHeader({
      alg: "ES256",
      typ: AGENT_AUTH_ID_JAG_JWT_TYP,
      kid: issuerKid,
    })
    .setIssuer(overrides.iss ?? ISSUER)
    .setAudience(overrides.aud ?? getAuthIssuerUrl())
    .setSubject(overrides.sub ?? `sub-${Bun.randomUUIDv7()}`)
    .setJti(overrides.jti ?? Bun.randomUUIDv7())
    .setIssuedAt(now)
    .setExpirationTime(now + 300);
  return await builder.sign(issuerPrivateKey);
};

const postIdentity = async (body: Json) =>
  await server.fetch(
    new Request(`${BASE}${AGENT_AUTH_IDENTITY_PATH}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  );

const postToken = async (body: Json) =>
  await server.fetch(
    new Request(`${BASE}${AGENT_AUTH_TOKEN_PATH}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  );

const postConfirm = async (body: Json, cookieHeader: string) =>
  await server.fetch(
    new Request(`${BASE}${AGENT_AUTH_CONFIRM_PATH}`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie: cookieHeader },
      body: JSON.stringify(body),
    }),
  );

const identityAssertionBody = (assertion: string): Json => ({
  type: "identity_assertion",
  assertion_type: AGENT_AUTH_ID_JAG_ASSERTION_TYPE,
  assertion,
});

const decodeJwt = (jwt: string): Json => {
  const segment = jwt.split(".").at(1);
  if (!segment) {
    throw new Error("malformed jwt");
  }
  const payload: Json = JSON.parse(
    Buffer.from(segment, "base64url").toString(),
  );
  return payload;
};

/** Create a verified user with a password-less email, plus an org. */
const createHumanSession = async (email: string) =>
  await createHumanSessionWithJar({
    email,
    orgName: "Existing Org",
    orgSlugPrefix: "existing",
  });

describe("agent-auth registration admission", () => {
  test("applies daily admission to every identity registration path", async () => {
    enableFeature();
    await trustIssuer();
    const existing = {
      email: `idjag-admission-${Bun.randomUUIDv7()}@external.test`,
      sub: `sub-admission-${Bun.randomUUIDv7()}`,
    };
    expect(
      (await postIdentity(identityAssertionBody(await mintIdJag(existing))))
        .status,
    ).toBe(200);
    const stepUp = {
      email: `idjag-admission-${Bun.randomUUIDv7()}@stella.dev`,
      sub: `sub-admission-${Bun.randomUUIDv7()}`,
    };
    await createHumanSession(stepUp.email);
    const day = new Date(Math.floor(Date.now() / DAY_IN_MS) * DAY_IN_MS);
    const condition = and(
      eq(registrationDailyBudget.day, day),
      eq(registrationDailyBudget.kind, "agent"),
    );
    const previous = (
      await rootDb
        .select()
        .from(registrationDailyBudget)
        .where(condition)
        .limit(1)
    ).at(0);
    await rootDb
      .insert(registrationDailyBudget)
      .values({ day, kind: "agent", count: env.AGENT_REGISTRATION_DAILY_LIMIT })
      .onConflictDoUpdate({
        target: [registrationDailyBudget.day, registrationDailyBudget.kind],
        set: { count: env.AGENT_REGISTRATION_DAILY_LIMIT },
      });
    const registrationsBefore = await rootDb
      .select({ count: count() })
      .from(agentRegistration);
    const clientsBefore = await rootDb
      .select({ count: count() })
      .from(oauthClient);
    try {
      for (const identity of [existing, {}, stepUp]) {
        const response = await postIdentity(
          identityAssertionBody(await mintIdJag(identity)),
        );
        expect(response.status).toBe(503);
        const body = await readJson(response);
        expect(body["message"]).toBe(
          "Registration is temporarily unavailable.",
        );
        expect(body["registration_id"]).toBeUndefined();
        expect(body["identity_assertion"]).toBeUndefined();
        expect(body["claim_token"]).toBeUndefined();
      }
      expect(
        await rootDb.select({ count: count() }).from(agentRegistration),
      ).toEqual(registrationsBefore);
      expect(await rootDb.select({ count: count() }).from(oauthClient)).toEqual(
        clientsBefore,
      );
      expect(
        (
          await rootDb
            .select()
            .from(registrationDailyBudget)
            .where(condition)
            .limit(1)
        ).at(0)?.count,
      ).toBe(env.AGENT_REGISTRATION_DAILY_LIMIT);
    } finally {
      if (previous) {
        await rootDb
          .update(registrationDailyBudget)
          .set({ count: previous.count })
          .where(condition);
      } else {
        await rootDb.delete(registrationDailyBudget).where(condition);
      }
    }
  });
});

describe("agent-auth ID-JAG storage configuration", () => {
  test("retains the service error for ready and step-up registrations", async () => {
    enableFeature();
    await trustIssuer();
    const readyIdentity = {
      email: `idjag-ready-${Bun.randomUUIDv7()}@external.test`,
      sub: `sub-ready-${Bun.randomUUIDv7()}`,
    };
    const ready = await postIdentity(
      identityAssertionBody(await mintIdJag(readyIdentity)),
    );
    expect(ready.status).toBe(200);
    const stepUpIdentity = {
      email: `idjag-stepup-${Bun.randomUUIDv7()}@stella.dev`,
      sub: `sub-stepup-${Bun.randomUUIDv7()}`,
    };
    await createHumanSession(stepUpIdentity.email);
    const restoreKey = withoutContentEncryptionKeyForTesting();
    try {
      for (const identity of [readyIdentity, stepUpIdentity]) {
        const response = await postIdentity(
          identityAssertionBody(await mintIdJag(identity)),
        );
        expect(response.status).toBe(503);
        const body = await readJson(response);
        expect(body["message"]).toBe("Could not secure agent credentials");
        expect(body["identity_assertion"]).toBeUndefined();
        expect(body["claim_token"]).toBeUndefined();
      }
    } finally {
      restoreKey();
    }
  });
});

describe("agent-auth ID-JAG dark-launch gate", () => {
  test("identity_assertion is rejected when the feature flag is off", async () => {
    disableFeature();
    await trustIssuer();
    const assertion = await mintIdJag();
    const res = await postIdentity(identityAssertionBody(assertion));
    expect(res.status).toBe(403);
    expect((await readJson(res))["error"]).toBe("issuer_not_enabled");
  });
});

describe("agent-auth ID-JAG trusted-issuer allow-list", () => {
  test("an untrusted issuer is rejected even with the feature on", async () => {
    enableFeature();
    // No trustIssuer() call: the allow-list is empty for this issuer.
    const assertion = await mintIdJag();
    const res = await postIdentity(identityAssertionBody(assertion));
    expect(res.status).toBe(403);
    expect((await readJson(res))["error"]).toBe("issuer_not_enabled");
  });

  test("a disabled trusted-issuer row is rejected", async () => {
    enableFeature();
    await rootDb.insert(agentTrustedIssuer).values({
      issuer: ISSUER,
      displayName: "Test IdP (disabled)",
      enabled: false,
    });
    const assertion = await mintIdJag();
    const res = await postIdentity(identityAssertionBody(assertion));
    expect(res.status).toBe(403);
    expect((await readJson(res))["error"]).toBe("issuer_not_enabled");
  });
});

describe("agent-auth ID-JAG new identity (auto-provision)", () => {
  test("a trusted new identity provisions a user + org and writes a delegation", async () => {
    enableFeature();
    await trustIssuer();
    const email = `idjag-new-${Bun.randomUUIDv7()}@external.test`;
    const sub = `sub-new-${Bun.randomUUIDv7()}`;
    const assertion = await mintIdJag({ email, sub });

    const issuedAfter = Date.now();
    const res = await postIdentity(identityAssertionBody(assertion));
    expect(res.status).toBe(200);
    const body = await readJson(res);
    expect(body["registration_type"]).toBe("identity_assertion");
    expect(typeof body["identity_assertion"]).toBe("string");
    // Absolute expiry timestamp (spec shape), not a relative TTL.
    expect(
      new Date(String(body["assertion_expires"])).getTime(),
    ).toBeGreaterThan(issuedAfter);
    expect(v.parse(v.array(v.string()), body["scopes"]).toSorted()).toEqual([
      "stella:read",
      "stella:search",
    ]);

    // The user now exists and a (iss, sub) delegation was written.
    const users = await rootDb
      .select({ id: user.id })
      .from(user)
      .where(eq(user.email, email))
      .limit(1);
    expect(users.length).toBe(1);

    const delegations = await rootDb
      .select({
        userId: agentDelegation.userId,
        organizationId: agentDelegation.organizationId,
      })
      .from(agentDelegation)
      .where(eq(agentDelegation.sub, sub))
      .limit(1);
    expect(delegations.length).toBe(1);
    expect(delegations.at(0)?.userId).toBe(String(users.at(0)?.id));
    const delegation = delegations.at(0);
    if (!delegation) {
      panic("Expected the created delegation");
    }
    const createdOrganization = (
      await rootDb
        .select({ slug: organization.slug })
        .from(organization)
        .where(eq(organization.id, delegation.organizationId))
        .limit(1)
    ).at(0);
    expect(createdOrganization?.slug).toMatch(OPAQUE_ORGANIZATION_SLUG_PATTERN);
  });
});

describe("agent-auth ID-JAG replay + freshness", () => {
  test.each([
    ["an object without requiredAmr", {}],
    ["an empty requiredAmr list", { requiredAmr: [] }],
    ["a non-array requiredAmr", { requiredAmr: "mfa" }],
    ["a requiredAmr list with a non-string value", { requiredAmr: [1] }],
    ["an unknown policy key", { requiredAmr: ["mfa"], mode: "any" }],
  ])("rejects malformed issuer attestation policy: %s", async (_, policy) => {
    enableFeature();
    await trustIssuer(policy);
    const assertion = await mintIdJag({ amr: ["mfa"] });

    const response = await postIdentity(identityAssertionBody(assertion));

    expect(response.status).toBe(401);
    expect((await readJson(response))["error"]).toBe("invalid_assertion");
  });

  test("requires every configured issuer AMR value", async () => {
    enableFeature();
    await trustIssuer({ requiredAmr: ["pwd", "mfa"] });

    const missing = await postIdentity(
      identityAssertionBody(await mintIdJag({ amr: ["pwd"] })),
    );
    const satisfied = await postIdentity(
      identityAssertionBody(await mintIdJag({ amr: ["pwd", "mfa"] })),
    );

    expect(missing.status).toBe(401);
    expect((await readJson(missing))["error"]).toBe("invalid_assertion");
    expect(satisfied.status).toBe(200);
  });

  test("a replayed jti is rejected", async () => {
    enableFeature();
    await trustIssuer();
    const jti = `jti-replay-${Bun.randomUUIDv7()}`;
    const first = await mintIdJag({ jti });
    const second = await mintIdJag({ jti });

    const firstRes = await postIdentity(identityAssertionBody(first));
    expect(firstRes.status).toBe(200);

    const secondRes = await postIdentity(identityAssertionBody(second));
    expect(secondRes.status).toBe(401);
    expect((await readJson(secondRes))["error"]).toBe("invalid_assertion");
  });

  test("a jti the replay store cannot record is refused, and not as a replay", async () => {
    const spend = async (expiresAt: Date) =>
      await spendIdJagJti({
        issuer: "https://identity.harbrook.example",
        jti: `jti-store-${Bun.randomUUIDv7()}`,
        expiresAt,
      });

    // An expiry the store cannot write stands in for a failed write.
    const unwritable = await spend(new Date(Number.NaN));
    const recorded = await spend(new Date("2100-01-01T00:00:00.000Z"));

    expect(Result.isError(unwritable) ? unwritable.error.reason : "spent").toBe(
      "replay_store_unavailable",
    );
    expect(Result.isOk(recorded)).toBe(true);
  });

  test("a stale auth_time returns 401 login_required", async () => {
    enableFeature();
    await trustIssuer();
    const staleAuthTime = Math.floor(Date.now() / 1000) - 7200;
    const assertion = await mintIdJag({ authTime: staleAuthTime });
    const res = await postIdentity(identityAssertionBody(assertion));
    expect(res.status).toBe(401);
    expect((await readJson(res))["error"]).toBe("login_required");
  });

  test("an unverified email is rejected", async () => {
    enableFeature();
    await trustIssuer();
    const assertion = await mintIdJag({ emailVerified: false });
    const res = await postIdentity(identityAssertionBody(assertion));
    expect(res.status).toBe(401);
    expect((await readJson(res))["error"]).toBe("invalid_assertion");
  });

  test("a verified phone does not vouch for an unverified email", async () => {
    enableFeature();
    await trustIssuer();
    // We resolve/provision by the email claim, so a verified phone alongside
    // an unverified email must NOT pass — otherwise an issuer could bind an
    // email it never verified.
    const assertion = await mintIdJag({
      emailVerified: false,
      phoneVerified: true,
    });
    const res = await postIdentity(identityAssertionBody(assertion));
    expect(res.status).toBe(401);
    expect((await readJson(res))["error"]).toBe("invalid_assertion");
  });

  test("a malformed email claim is rejected before account resolution", async () => {
    enableFeature();
    await trustIssuer();
    // `email_verified: true` does not prove the value is a valid address; a
    // malformed claim must not reach user lookup / auto-provisioning.
    const assertion = await mintIdJag({ email: "not-an-email" });
    const res = await postIdentity(identityAssertionBody(assertion));
    expect(res.status).toBe(401);
    expect((await readJson(res))["error"]).toBe("invalid_assertion");
  });
});

describe("agent-auth ID-JAG existing email (step-up, no silent bind)", () => {
  test("an existing-email identity with no delegation forces interaction_required", async () => {
    enableFeature();
    await trustIssuer();
    const email = `idjag-existing-${Bun.randomUUIDv7()}@stella.dev`;
    const sub = `sub-existing-${Bun.randomUUIDv7()}`;
    const human = await createHumanSession(email);

    const assertion = await mintIdJag({ email, sub });
    const issuedAfter = Date.now();
    const res = await postIdentity(identityAssertionBody(assertion));
    expect(res.status).toBe(401);
    const body = await readJson(res);
    expect(body["error"]).toBe("interaction_required");

    // Ceremony fields nest under `claim`; the registration handles ride at
    // the top level, mirroring the service_auth registration envelope so an
    // agent parses the step-up with one shape.
    const claim = asJson(body["claim"]);
    expect(typeof claim["user_code"]).toBe("string");
    expect(String(claim["verification_uri"])).toContain("/agent-claim");

    expect(body["registration_type"]).toBe("identity_assertion");
    expect(String(body["claim_url"])).toContain(AGENT_AUTH_CLAIM_PATH);
    expect(typeof body["claim_token"]).toBe("string");
    expect(
      new Date(String(body["claim_token_expires"])).getTime(),
    ).toBeGreaterThan(issuedAfter);
    expect(Array.isArray(body["post_claim_scopes"])).toBe(true);

    // No silent bind: no delegation exists yet for this exact identity.
    const before = await rootDb
      .select({ userId: agentDelegation.userId })
      .from(agentDelegation)
      .where(eq(agentDelegation.sub, sub));
    expect(before.length).toBe(0);

    // The human completes the step-up ceremony; only then is the
    // (iss, sub) delegation written, bound to the confirming user + org.
    const confirmRes = await postConfirm(
      { user_code: String(claim["user_code"]) },
      human.cookieHeader,
    );
    expect(confirmRes.status).toBe(200);

    const after = await rootDb
      .select({
        userId: agentDelegation.userId,
        organizationId: agentDelegation.organizationId,
      })
      .from(agentDelegation)
      .where(eq(agentDelegation.sub, sub))
      .limit(1);
    expect(after.length).toBe(1);
    expect(after.at(0)?.userId).toBe(human.userId);
    expect(after.at(0)?.organizationId).toBe(human.organizationId);
  });

  test("an existing user is matched despite email casing", async () => {
    enableFeature();
    await trustIssuer();
    const email = `idjag-case-${Bun.randomUUIDv7()}@stella.dev`;
    const sub = `sub-case-${Bun.randomUUIDv7()}`;
    await createHumanSession(email);

    // The issuer sends the same mailbox in a different case; canonicalisation
    // must still resolve the existing account (step-up), not auto-provision a
    // duplicate — a mismatch here would return `ready`, not the 401 step-up.
    const assertion = await mintIdJag({ email: email.toUpperCase(), sub });
    const res = await postIdentity(identityAssertionBody(assertion));
    expect(res.status).toBe(401);
    expect((await readJson(res))["error"]).toBe("interaction_required");
  });
});

describe("agent-auth ID-JAG full exchange", () => {
  test("an organization's refusal names itself and the next step, not a mint failure", async () => {
    enableFeature();
    await trustIssuer();
    const sub = `sub-refused-${Bun.randomUUIDv7()}`;
    const idRes = await postIdentity(
      identityAssertionBody(
        await mintIdJag({
          email: `idjag-refused-${Bun.randomUUIDv7()}@harbrook.example`,
          sub,
        }),
      ),
    );
    expect(idRes.status).toBe(200);
    const serviceAssertion = String(
      (await readJson(idRes))["identity_assertion"],
    );
    const delegation =
      (
        await rootDb
          .select({
            userId: agentDelegation.userId,
            organizationId: agentDelegation.organizationId,
          })
          .from(agentDelegation)
          .where(eq(agentDelegation.sub, sub))
          .limit(1)
      ).at(0) ?? panic("Expected the created delegation");
    // The organization allows only selected members, and the agent's member
    // is neither an owner or admin nor allowed; another person owns it.
    const ownerId = Bun.randomUUIDv7();
    await rootDb.insert(user).values({
      id: ownerId,
      name: "Harbrook owner",
      email: `idjag-owner-${Bun.randomUUIDv7()}@harbrook.example`,
    });
    await rootDb.insert(member).values({
      id: Bun.randomUUIDv7(),
      organizationId: delegation.organizationId,
      userId: ownerId,
      role: "owner",
      createdAt: new Date("2026-01-01T00:00:00Z"),
    });
    await rootDb
      .update(member)
      .set({ role: "member" })
      .where(
        and(
          eq(member.organizationId, delegation.organizationId),
          eq(member.userId, delegation.userId),
        ),
      );
    await rootDb.insert(organizationAiClientPolicy).values({
      organizationId: delegation.organizationId,
      mode: "allowed_members",
    });

    const tokenRes = await postToken({
      grant_type: AGENT_AUTH_JWT_BEARER_GRANT_TYPE,
      assertion: serviceAssertion,
    });
    expect(tokenRes.status).toBe(403);
    expect(await readJson(tokenRes)).toMatchObject({
      error: AI_CLIENT_ACCESS_NOT_ALLOWED_CODE,
      message: AI_CLIENT_ACCESS_NOT_ALLOWED_MESSAGE,
    });
  });

  test("completes an exchange when a stored-value update is deferred", async () => {
    enableFeature();
    await trustIssuer();
    for (const mode of ["error", "no_change"] as const) {
      testState.setConfig("AGENT_CLIENT_STORAGE_V1_ENABLED", false);
      const assertion = await mintIdJag({
        email: `idjag-deferred-${Bun.randomUUIDv7()}@external.test`,
        sub: `sub-deferred-${Bun.randomUUIDv7()}`,
      });
      const identity = await postIdentity(identityAssertionBody(assertion));
      expect(identity.status).toBe(200);
      const identityBody = await readJson(identity);
      const registrationId = String(identityBody["registration_id"]);
      const beforeRows = await rootDb
        .select({
          credential: agentRegistration.clientSecretSink,
          code: agentRegistration.authorizationCode,
        })
        .from(agentRegistration)
        .where(eq(agentRegistration.id, registrationId));
      const before =
        beforeRows.at(0) ?? panic("Registration fixture was not found");
      expect(before.credential).toMatch(/^[a-f0-9]{64}$/u);
      expect(before.code).toBeString();
      const identifier = sql.identifier(
        `agent_value_${Bun.randomUUIDv7().replaceAll("-", "")}`,
      );
      const body =
        mode === "error"
          ? sql`RAISE EXCEPTION 'Agent value update unavailable';`
          : sql`RETURN NULL;`;
      await rootDb.execute(
        sql`CREATE FUNCTION ${identifier}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN ${body} END $$`,
      );
      await rootDb.execute(
        sql`CREATE TRIGGER ${identifier} BEFORE UPDATE OF client_secret_sink ON agent_registration FOR EACH ROW EXECUTE FUNCTION ${identifier}()`,
      );
      const records: LogRecord[] = [];
      setLogSinkForTesting((record) => {
        records.push(record);
      });
      try {
        testState.setConfig("AGENT_CLIENT_STORAGE_V1_ENABLED", true);
        const token = await postToken({
          grant_type: JWT_BEARER_GRANT_TYPE,
          assertion: String(identityBody["identity_assertion"]),
        });
        expect(token.status).toBe(200);
        const tokenBody = await readJson(token);
        expect(tokenBody["access_token"]).toBeString();
        expect(JSON.stringify(tokenBody)).not.toContain(before.credential);
        const afterRows = await rootDb
          .select({
            credential: agentRegistration.clientSecretSink,
            code: agentRegistration.authorizationCode,
          })
          .from(agentRegistration)
          .where(eq(agentRegistration.id, registrationId));
        const after =
          afterRows.at(0) ?? panic("Registration fixture was not found");
        expect(after.credential).toBe(before.credential);
        expect(after.code).toBeNull();
        expect(
          records.filter(
            ({ message }) => message === "agent.credentials.upgrade_deferred",
          ),
        ).toHaveLength(1);
        expect(JSON.stringify(records)).not.toContain(before.credential);
      } finally {
        resetLogSinkForTesting();
        await rootDb.execute(
          sql`DROP TRIGGER ${identifier} ON agent_registration`,
        );
        await rootDb.execute(sql`DROP FUNCTION ${identifier}()`);
      }
    }
  });

  test("a clean match exchanges the service assertion for a bound JWT", async () => {
    enableFeature();
    await trustIssuer();
    const email = `idjag-exchange-${Bun.randomUUIDv7()}@external.test`;
    const sub = `sub-exchange-${Bun.randomUUIDv7()}`;
    const assertion = await mintIdJag({ email, sub });

    const idRes = await postIdentity(identityAssertionBody(assertion));
    expect(idRes.status).toBe(200);
    const idBody = await readJson(idRes);
    const serviceAssertion = String(idBody["identity_assertion"]);
    expect(Object.keys(idBody).toSorted()).toEqual([
      "assertion_expires",
      "identity_assertion",
      "registration_id",
      "registration_type",
      "scopes",
    ]);
    const registrationId = String(decodeJwt(serviceAssertion)["sub"]);
    expect(registrationId).toBe(String(idBody["registration_id"]));
    const storedRows = await rootDb
      .select({ credential: agentRegistration.clientSecretSink })
      .from(agentRegistration)
      .where(eq(agentRegistration.id, registrationId));
    expect(storedRows.at(0)?.credential).toStartWith("stella-agent:v1:");

    const tokenRes = await postToken({
      grant_type: JWT_BEARER_GRANT_TYPE,
      assertion: serviceAssertion,
    });
    expect(tokenRes.status).toBe(200);
    const tokenBody = await readJson(tokenRes);
    expect(Object.keys(tokenBody).toSorted()).toEqual([
      "access_token",
      "expires_in",
      "scope",
      "token_type",
    ]);
    expect(tokenBody["token_type"]).toBe("Bearer");
    expect(String(tokenBody["scope"]).split(" ").toSorted()).toEqual([
      "stella:read",
      "stella:search",
    ]);

    const accessToken = String(tokenBody["access_token"]);
    expect(accessToken.split(".")).toHaveLength(3);
    const payload = decodeJwt(accessToken);
    expect(payload["aud"]).toBe(getMcpResourceUrl("default"));
    expect(typeof payload["sub"]).toBe("string");
    expect(typeof payload["org_id"]).toBe("string");

    // The (iss, sub) delegation binds the token's principal.
    const delegations = await rootDb
      .select({
        userId: agentDelegation.userId,
        organizationId: agentDelegation.organizationId,
      })
      .from(agentDelegation)
      .where(eq(agentDelegation.sub, sub))
      .limit(1);
    expect(delegations.at(0)?.userId).toBe(String(payload["sub"]));
    expect(delegations.at(0)?.organizationId).toBe(String(payload["org_id"]));

    // The intermediate assertion is one-shot: a second exchange fails.
    const replayRes = await postToken({
      grant_type: JWT_BEARER_GRANT_TYPE,
      assertion: serviceAssertion,
    });
    expect(replayRes.status).toBe(400);
  });

  test("the service assertion key comes from the configured auth secret", async () => {
    enableFeature();
    await trustIssuer();
    const idRes = await postIdentity(
      identityAssertionBody(
        await mintIdJag({
          email: `idjag-secret-${Bun.randomUUIDv7()}@external.test`,
          sub: `sub-secret-${Bun.randomUUIDv7()}`,
        }),
      ),
    );
    expect(idRes.status).toBe(200);
    const serviceAssertion = String(
      (await readJson(idRes))["identity_assertion"],
    );

    // A task configured with another secret refuses it; one with the same
    // secret accepts it, whichever process signed it.
    testState.setConfig("BETTER_AUTH_SECRET", "y".repeat(32));
    const refused = await postToken({
      grant_type: JWT_BEARER_GRANT_TYPE,
      assertion: serviceAssertion,
    });
    expect(refused.status).toBe(400);
    expect((await readJson(refused))["error"]).toBe("invalid_grant");
  });

  test("a returning delegation routes straight through without a step-up", async () => {
    enableFeature();
    await trustIssuer();
    const email = `idjag-return-${Bun.randomUUIDv7()}@external.test`;
    const sub = `sub-return-${Bun.randomUUIDv7()}`;

    const first = await postIdentity(
      identityAssertionBody(await mintIdJag({ email, sub })),
    );
    expect(first.status).toBe(200);

    // A second assertion for the same (iss, sub) is a delegation hit:
    // still 200 (ready), never a step-up.
    const second = await postIdentity(
      identityAssertionBody(await mintIdJag({ email, sub })),
    );
    expect(second.status).toBe(200);
    expect((await readJson(second))["registration_type"]).toBe(
      "identity_assertion",
    );
  });
});
