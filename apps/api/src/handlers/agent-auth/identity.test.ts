import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { and, count, eq } from "drizzle-orm";
import * as v from "valibot";

import { createTestState } from "@stll/test-state";
import { DAY_IN_MS } from "@stll/time";

import {
  AGENT_AUTH_CLAIM_GRANT_TYPE,
  AGENT_AUTH_CLAIM_PATH,
  AGENT_AUTH_CONFIRM_PATH,
  AGENT_AUTH_IDENTITY_PATH,
  AGENT_AUTH_TOKEN_PATH,
} from "@/api/agent-auth/constants";
import { agentRegistration } from "@/api/db/agent-auth-schema";
import { oauthClient } from "@/api/db/auth-schema";
import { registrationDailyBudget } from "@/api/db/registration-budget-schema";
import { rootDb } from "@/api/db/root";
import { env } from "@/api/env";
import { withoutContentEncryptionKeyForTesting } from "@/api/env-content-encryption";
import { isAgentAuthRateLimitedPath } from "@/api/handlers/agent-auth/rate-limit";
import {
  agentAuthConfirmRoute,
  agentAuthRoute,
} from "@/api/handlers/agent-auth/routes";
import {
  getMcpResourceUrl,
  MCP_ANONYMIZED_RESOURCE_SCOPES,
} from "@/api/mcp/constants";
import { createHumanSession as createHumanSessionWithJar } from "@/api/tests/helpers/human-session";
import {
  initAgentAuthTestDb,
  releaseAgentAuthTestDb,
} from "@/api/tests/helpers/mock-agent-auth-db";
import { serveRoutesForTest } from "@/api/tests/helpers/serve-routes";

const testState = createTestState({ file: import.meta.path, config: env });

// These tests drive the agent-auth slice end to end against the same
// better-auth instance and database the API uses at runtime, so the token
// mint exercises the real authorization-code + JWT path.

beforeEach(() => {
  testState.setConfig("AGENT_CLIENT_STORAGE_V1_ENABLED", true);
});

type Json = Record<string, unknown>;

const jsonObjectSchema = v.record(v.string(), v.unknown());
/** Read a JSON response body as an object without an unsafe `any` assertion. */
const readJson = async (res: Response): Promise<Json> =>
  v.parse(jsonObjectSchema, await res.json());

/** Narrow a nested JSON value (e.g. the service_auth `claim` block) to an object. */
const asJson = (value: unknown): Json => v.parse(jsonObjectSchema, value);

const BASE = "http://localhost";

// Both agent-auth tables over a real socket, behind the API's own pipeline.
const server = serveRoutesForTest([
  ...agentAuthRoute,
  ...agentAuthConfirmRoute,
]);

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

const postClaim = async (body: Json) =>
  await server.fetch(
    new Request(`${BASE}${AGENT_AUTH_CLAIM_PATH}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  );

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

testState.beforeAll(async () => {
  await initAgentAuthTestDb();
});

afterAll(async () => {
  await server.stop();
  await releaseAgentAuthTestDb();
});

const createHumanSession = async () =>
  await createHumanSessionWithJar({
    email: `agent-test-${Bun.randomUUIDv7()}@stella.dev`,
    orgName: "Agent Test Org",
    orgSlugPrefix: "agent-test",
  });

/** Hint for ceremonies whose confirm step no human in the test completes. */
const unclaimedHint = () => `nobody-${Bun.randomUUIDv7()}@stella.dev`;

describe("agent registration configuration", () => {
  test("daily registration admission returns a service response before creating rows", async () => {
    const anonymous = await readJson(await postIdentity({ type: "anonymous" }));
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
    const before = await rootDb
      .select({ count: count() })
      .from(agentRegistration);
    const clientsBefore = await rootDb
      .select({ count: count() })
      .from(oauthClient);
    try {
      for (const body of [
        { type: "anonymous" },
        { type: "service_auth", login_hint: "member@example.test" },
      ]) {
        expect((await postIdentity(body)).status).toBe(503);
      }
      const upgrade = await postClaim({
        claim_token: String(anonymous["claim_token"]),
        email: unclaimedHint(),
      });
      expect(upgrade.status).toBe(503);
      expect((await readJson(upgrade))["message"]).toBe(
        "Registration is temporarily unavailable.",
      );
      expect(
        await rootDb.select({ count: count() }).from(agentRegistration),
      ).toEqual(before);
      expect(await rootDb.select({ count: count() }).from(oauthClient)).toEqual(
        clientsBefore,
      );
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

  test("returns a service error when the selected storage format is unavailable", async () => {
    const anonymous = await readJson(await postIdentity({ type: "anonymous" }));
    const restoreKey = withoutContentEncryptionKeyForTesting();
    try {
      const responses = [
        await postIdentity({
          type: "service_auth",
          login_hint: unclaimedHint(),
        }),
        await postIdentity({ type: "anonymous" }),
        await postClaim({
          claim_token: String(anonymous["claim_token"]),
          email: unclaimedHint(),
        }),
      ];
      for (const response of responses) {
        expect(response.status).toBe(503);
        const body = await readJson(response);
        expect(body["message"]).toBe("Could not secure agent credentials");
        expect(body["access_token"]).toBeUndefined();
        expect(body["registration_id"]).toBeUndefined();
      }
    } finally {
      restoreKey();
    }
  });
});

describe("agent-auth service_auth flow", () => {
  test("registration retains the initial stored format before activation", async () => {
    testState.setConfig("AGENT_CLIENT_STORAGE_V1_ENABLED", false);
    const response = await postIdentity({
      type: "service_auth",
      login_hint: unclaimedHint(),
    });
    expect(response.status).toBe(200);
    const body = await readJson(response);
    const rows = await rootDb
      .select({ credential: agentRegistration.clientSecretSink })
      .from(agentRegistration)
      .where(eq(agentRegistration.id, String(body["registration_id"])));
    const stored = rows.at(0)?.credential;
    expect(stored).toMatch(/^[a-f0-9]{64}$/u);
    expect(JSON.stringify(body)).not.toContain(
      stored ?? "missing stored fixture",
    );
  });

  test("registration returns an RFC 8628 ceremony shape", async () => {
    const issuedAfter = Date.now();
    const response = await postIdentity({
      type: "service_auth",
      login_hint: unclaimedHint(),
    });
    expect(response.status).toBe(200);
    const body = await readJson(response);

    expect(body["registration_type"]).toBe("service_auth");
    expect(Object.keys(body).toSorted()).toEqual([
      "claim",
      "claim_token",
      "claim_token_expires",
      "claim_url",
      "post_claim_scopes",
      "registration_id",
      "registration_type",
    ]);
    const storedRows = await rootDb
      .select({ credential: agentRegistration.clientSecretSink })
      .from(agentRegistration)
      .where(eq(agentRegistration.id, String(body["registration_id"])));
    expect(storedRows.at(0)?.credential).toStartWith("stella-agent:v1:");
    expect(typeof body["registration_id"]).toBe("string");
    // Top-level handoff fields per the auth.md service guide. `claim_url` is
    // the claim ceremony endpoint, not the token grant the agent later polls.
    expect(typeof body["claim_token"]).toBe("string");
    expect(String(body["claim_url"])).toContain(AGENT_AUTH_CLAIM_PATH);
    expect(
      new Date(String(body["claim_token_expires"])).getTime(),
    ).toBeGreaterThan(issuedAfter);
    expect(
      v.parse(v.array(v.string()), body["post_claim_scopes"]).toSorted(),
    ).toEqual(["stella:read", "stella:search"]);
    // Ceremony fields nest under `claim`.
    const claim = asJson(body["claim"]);
    expect(typeof claim["user_code"]).toBe("string");
    expect(String(claim["verification_uri"])).toContain("/agent-claim");
    expect(String(claim["verification_uri_complete"])).toContain(
      encodeURIComponent(String(claim["user_code"])),
    );
    expect(claim["expires_in"]).toBeGreaterThan(0);
    expect(claim["interval"]).toBeGreaterThan(0);
    // The minted access token never appears on the service_auth ceremony.
    expect(body["access_token"]).toBeUndefined();
  });

  test("login_hint does not reveal whether the email maps to a user", async () => {
    const real = await createHumanSession();
    const realHintRes = await postIdentity({
      type: "service_auth",
      login_hint: real.email,
    });
    const unknownHintRes = await postIdentity({
      type: "service_auth",
      login_hint: `nobody-${Bun.randomUUIDv7()}@stella.dev`,
    });

    const realBody = await readJson(realHintRes);
    const unknownBody = await readJson(unknownHintRes);

    // Identical response shape (same keys) regardless of account existence.
    expect(Object.keys(realBody).toSorted()).toEqual(
      Object.keys(unknownBody).toSorted(),
    );
    expect(realBody["registration_type"]).toBe("service_auth");
    expect(unknownBody["registration_type"]).toBe("service_auth");
  });

  test("a non-email login_hint is rejected", async () => {
    // The hint gates confirmation against an account email; an arbitrary string
    // would make a permanently unclaimable ceremony, so it is rejected upfront.
    const res = await postIdentity({
      type: "service_auth",
      login_hint: "not-an-email",
    });
    expect(res.status).toBe(422);
  });

  test("a service_auth registration without login_hint is rejected", async () => {
    // The hint is the only thing that binds the ceremony to one account, so a
    // registration cannot start without it.
    const res = await postIdentity({ type: "service_auth" });
    expect(res.status).toBe(422);
  });

  test("poll is authorization_pending before confirm", async () => {
    const regRes = await postIdentity({
      type: "service_auth",
      login_hint: unclaimedHint(),
    });
    const reg = await readJson(regRes);

    const pendingRes = await postToken({
      grant_type: AGENT_AUTH_CLAIM_GRANT_TYPE,
      claim_token: String(reg["claim_token"]),
    });
    expect(pendingRes.status).toBe(400);
    // Agents branch on the machine-readable OAuth `error` code, not `message`.
    const pendingBody = await readJson(pendingRes);
    expect(pendingBody["error"]).toBe("authorization_pending");
    expect(pendingBody["message"]).toBe("authorization_pending");
  });

  test("second poll inside the interval is throttled with slow_down", async () => {
    const regRes = await postIdentity({
      type: "service_auth",
      login_hint: unclaimedHint(),
    });
    const claimToken = String((await readJson(regRes))["claim_token"]);

    await postToken({
      grant_type: AGENT_AUTH_CLAIM_GRANT_TYPE,
      claim_token: claimToken,
    });
    const throttledRes = await postToken({
      grant_type: AGENT_AUTH_CLAIM_GRANT_TYPE,
      claim_token: claimToken,
    });
    expect(throttledRes.status).toBe(400);
    expect((await readJson(throttledRes))["error"]).toBe("slow_down");
  });

  test("confirm binds the human + org and the poll mints a matching JWT", async () => {
    const human = await createHumanSession();

    const regRes = await postIdentity({
      type: "service_auth",
      login_hint: human.email,
    });
    const reg = await readJson(regRes);
    const claimToken = String(reg["claim_token"]);
    const userCode = String(asJson(reg["claim"])["user_code"]);

    const storedRows = await rootDb
      .select({ credential: agentRegistration.clientSecretSink })
      .from(agentRegistration)
      .where(eq(agentRegistration.id, String(reg["registration_id"])));
    expect(storedRows.at(0)?.credential).toStartWith("stella-agent:v1:");

    // Confirm before any poll, so the first post-confirm poll is not
    // throttled by the server-side interval guard.
    const confirmRes = await postConfirm(
      { user_code: userCode },
      human.cookieHeader,
    );
    expect(confirmRes.status).toBe(200);
    expect((await readJson(confirmRes))["status"]).toBe("claimed");

    // After confirm: poll mints a JWT bound to the human + org.
    const tokenRes = await postToken({
      grant_type: AGENT_AUTH_CLAIM_GRANT_TYPE,
      claim_token: claimToken,
    });
    expect(tokenRes.status).toBe(200);
    // OAuth §5.1: the bearer-token response must not be cached.
    expect(tokenRes.headers.get("cache-control")).toBe("private, no-store");
    const tokenBody = await readJson(tokenRes);
    expect(Object.keys(tokenBody).toSorted()).toEqual([
      "access_token",
      "expires_in",
      "scope",
      "token_type",
    ]);
    expect(tokenBody["token_type"]).toBe("Bearer");
    expect(tokenBody["expires_in"]).toBeGreaterThan(0);
    expect(String(tokenBody["scope"]).split(" ").toSorted()).toEqual([
      "stella:read",
      "stella:search",
    ]);

    const accessToken = String(tokenBody["access_token"]);
    expect(accessToken.split(".")).toHaveLength(3);
    const payload = decodeJwt(accessToken);
    expect(payload["sub"]).toBe(human.userId);
    expect(payload["org_id"]).toBe(human.organizationId);
    expect(payload["aud"]).toBe(getMcpResourceUrl("default"));
    expect(String(payload["scope"]).split(" ").toSorted()).toEqual([
      "stella:read",
      "stella:search",
    ]);

    // The code is one-shot: it is cleared from the registration the
    // moment it is exchanged, so a replay (after the poll interval) can
    // never mint a second token.
    const rows = await rootDb
      .select({ authorizationCode: agentRegistration.authorizationCode })
      .from(agentRegistration)
      .where(eq(agentRegistration.id, String(reg["registration_id"])))
      .limit(1);
    expect(rows.at(0)?.authorizationCode).toBeNull();
  });

  test("confirm without a session is rejected", async () => {
    const regRes = await postIdentity({
      type: "service_auth",
      login_hint: unclaimedHint(),
    });
    const reg = await readJson(regRes);
    const confirmRes = await postConfirm(
      { user_code: String(asJson(reg["claim"])["user_code"]) },
      "",
    );
    expect(confirmRes.status).toBe(401);
  });

  test("confirm with an unknown user_code is 404", async () => {
    const human = await createHumanSession();
    const confirmRes = await postConfirm(
      { user_code: "ZZZZ-9999" },
      human.cookieHeader,
    );
    expect(confirmRes.status).toBe(404);
  });

  test("confirm requires the hinted email to match the confirming human", async () => {
    const owner = await createHumanSession();
    const intruder = await createHumanSession();

    const regRes = await postIdentity({
      type: "service_auth",
      login_hint: owner.email,
    });
    const userCode = String(
      asJson((await readJson(regRes))["claim"])["user_code"],
    );

    // A different signed-in member who intercepted the code cannot bind the
    // agent hinted at the owner's email — same 404 a wrong code would return.
    const intruderRes = await postConfirm(
      { user_code: userCode },
      intruder.cookieHeader,
    );
    expect(intruderRes.status).toBe(404);

    // The hinted owner can.
    const ownerRes = await postConfirm(
      { user_code: userCode },
      owner.cookieHeader,
    );
    expect(ownerRes.status).toBe(200);
  });

  test("a claimed user_code cannot be rebound by a second confirmer", async () => {
    const first = await createHumanSession();
    const second = await createHumanSession();

    const reg = await readJson(
      await postIdentity({ type: "service_auth", login_hint: first.email }),
    );
    const userCode = String(asJson(reg["claim"])["user_code"]);
    const claimToken = String(reg["claim_token"]);

    expect(
      (await postConfirm({ user_code: userCode }, first.cookieHeader)).status,
    ).toBe(200);
    // The pending->claimed flip is conditional, so a racing/replayed confirm
    // from another member is rejected instead of overwriting the bound user.
    expect(
      (await postConfirm({ user_code: userCode }, second.cookieHeader)).status,
    ).toBe(404);

    // The minted token stays bound to the first confirmer.
    const tokenRes = await postToken({
      grant_type: AGENT_AUTH_CLAIM_GRANT_TYPE,
      claim_token: claimToken,
    });
    expect(tokenRes.status).toBe(200);
    const payload = decodeJwt(
      String((await readJson(tokenRes))["access_token"]),
    );
    expect(payload["sub"]).toBe(first.userId);
  });

  test("a repeated confirm answers the person who confirmed, and nobody else", async () => {
    const human = await createHumanSession();
    const colleague = await createHumanSession();
    const reg = await readJson(
      await postIdentity({ type: "service_auth", login_hint: human.email }),
    );
    const registrationId = String(reg["registration_id"]);
    const body = { user_code: String(asJson(reg["claim"])["user_code"]) };
    const stored = async () =>
      await rootDb
        .select()
        .from(agentRegistration)
        .where(eq(agentRegistration.id, registrationId));

    expect((await postConfirm(body, human.cookieHeader)).status).toBe(200);
    const confirmed = await stored();
    expect(confirmed.at(0)?.authorizationCode).toBeString();

    const repeated = await postConfirm(body, human.cookieHeader);
    expect(repeated.status).toBe(200);
    expect((await readJson(repeated))["status"]).toBe("claimed");
    // The first confirm's code stays: a repeat issues no second one.
    expect(await stored()).toEqual(confirmed);

    const unknown = await postConfirm(
      { user_code: "ZZZZ-9999" },
      colleague.cookieHeader,
    );
    const refused = await postConfirm(body, colleague.cookieHeader);
    expect(refused.status).toBe(404);
    expect((await readJson(refused))["message"]).toBe(
      (await readJson(unknown))["message"],
    );

    const token = {
      grant_type: AGENT_AUTH_CLAIM_GRANT_TYPE,
      claim_token: String(reg["claim_token"]),
    };
    expect((await postToken(token)).status).toBe(200);
    // Also once the agent has its access; the spent code does not come back.
    expect((await postConfirm(body, human.cookieHeader)).status).toBe(200);
    expect((await stored()).at(0)?.authorizationCode).toBeNull();

    await rootDb
      .update(agentRegistration)
      .set({ boundOrganizationId: colleague.organizationId })
      .where(eq(agentRegistration.id, registrationId));
    expect((await postConfirm(body, human.cookieHeader)).status).toBe(404);
    await rootDb
      .update(agentRegistration)
      .set({
        boundOrganizationId: human.organizationId,
        expiresAt: new Date(0),
      })
      .where(eq(agentRegistration.id, registrationId));
    expect((await postConfirm(body, human.cookieHeader)).status).toBe(404);
  });

  test("two confirms at once both answer the person", async () => {
    const human = await createHumanSession();
    const reg = await readJson(
      await postIdentity({ type: "service_auth", login_hint: human.email }),
    );
    const body = { user_code: String(asJson(reg["claim"])["user_code"]) };
    const answers = await Promise.all([
      postConfirm(body, human.cookieHeader),
      postConfirm(body, human.cookieHeader),
    ]);
    expect(answers.map(({ status }) => status)).toEqual([200, 200]);
  });
});

describe("agent-auth anonymous flow", () => {
  test("anonymous registration mints a reduced-scope token immediately", async () => {
    const response = await postIdentity({ type: "anonymous" });
    expect(response.status).toBe(200);
    const body = await readJson(response);

    expect(body["registration_type"]).toBe("anonymous");
    expect(Object.keys(body).toSorted()).toEqual([
      "access_token",
      "claim_token",
      "claim_uri",
      "expires_in",
      "registration_id",
      "registration_type",
      "scope",
      "token_type",
    ]);
    const storedRows = await rootDb
      .select({ credential: agentRegistration.clientSecretSink })
      .from(agentRegistration)
      .where(eq(agentRegistration.id, String(body["registration_id"])));
    expect(storedRows.at(0)?.credential).toStartWith("stella-agent:v1:");
    expect(typeof body["claim_token"]).toBe("string");
    expect(body["token_type"]).toBe("Bearer");
    // The upgrade endpoint the agent posts claim_token + email to — the public
    // claim route, not the session-authed confirm route.
    expect(String(body["claim_uri"])).toContain(AGENT_AUTH_CLAIM_PATH);

    // Anonymous agents receive exactly the canonical anonymized resource
    // scopes (AGENT_AUTH_ANONYMOUS_SCOPES aliases this set); assert against it
    // so a scope added to the set does not silently drift from this check.
    const scopes = String(body["scope"]).split(" ").toSorted();
    expect(scopes).toEqual([...MCP_ANONYMIZED_RESOURCE_SCOPES].toSorted());

    const accessToken = String(body["access_token"]);
    expect(accessToken.split(".")).toHaveLength(3);
    const payload = decodeJwt(accessToken);
    // The M2M subject is the OAuth client, never a Stella user or organization.
    expect(payload["sub"]).toBe(payload["client_id"]);
    expect(payload["sub"]).toBe(payload["azp"]);
    expect(payload["org_id"]).toBeUndefined();
    expect(payload["aud"]).toBe(getMcpResourceUrl("anonymized"));
    // It cannot carry default (member-scoped) scopes.
    expect(String(payload["scope"])).not.toContain("stella:read ");
    expect(String(payload["scope"])).not.toContain("stella:search ");
  });

  test("claim upgrade returns a verification URI and is single-use", async () => {
    const anon = await readJson(await postIdentity({ type: "anonymous" }));
    const claimToken = String(anon["claim_token"]);

    const first = await postClaim({
      claim_token: claimToken,
      email: "owner@stella.dev",
    });
    expect(first.status).toBe(200);
    const firstBody = await readJson(first);
    const storedRows = await rootDb
      .select({ credential: agentRegistration.clientSecretSink })
      .from(agentRegistration)
      .where(eq(agentRegistration.id, String(anon["registration_id"])));
    expect(storedRows.at(0)?.credential).toStartWith("stella-agent:v1:");
    // A client needs the user-facing URL to hand the human the returned code.
    expect(String(firstBody["verification_uri"])).toContain("/agent-claim");
    expect(String(firstBody["verification_uri_complete"])).toContain(
      encodeURIComponent(String(firstBody["user_code"])),
    );

    // The row is upgraded conditionally: a racing/retried claim on the same
    // (now consumed) anonymous token fails closed instead of clobbering the
    // first caller's user_code + credentials.
    const second = await postClaim({
      claim_token: claimToken,
      email: "someone-else@stella.dev",
    });
    expect(second.status).toBe(400);
  });
});

describe("agent-auth events receiver", () => {
  test("accepts a SET with 202 and does not act on it", async () => {
    const response = await server.fetch(
      new Request(`${BASE}/agent/event/notify`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify("eyJ.fake.set"),
      }),
    );
    expect(response.status).toBe(202);
    expect((await readJson(response))["accepted"]).toBe(true);
  });
});

describe("agent-auth rate-limit path matcher", () => {
  test("matches the unauthenticated endpoints, not confirm", () => {
    expect(isAgentAuthRateLimitedPath(AGENT_AUTH_IDENTITY_PATH)).toBe(true);
    expect(isAgentAuthRateLimitedPath("/agent/identity/claim")).toBe(true);
    expect(isAgentAuthRateLimitedPath(AGENT_AUTH_TOKEN_PATH)).toBe(true);
    expect(isAgentAuthRateLimitedPath("/agent/event/notify")).toBe(true);
    expect(isAgentAuthRateLimitedPath(AGENT_AUTH_CONFIRM_PATH)).toBe(false);
  });
});
