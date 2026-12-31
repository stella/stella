import { Result } from "better-result";
import { expect, test } from "bun:test";

import type { recordLegalResolveAudit } from "@/api/db/root";
import { authorizeLegalResolveRequest } from "@/api/handlers/legal-resolve/authorization";
import {
  createLegalResolveRateLimitOptions,
  createLegalResolveRoute,
} from "@/api/handlers/legal-resolve/routes";
import { createHttpApp } from "@/api/http/app";
import { errorBoundary } from "@/api/lib/observability/request-lifecycle";
import { InMemoryRateLimitContext } from "@/api/lib/rate-limit/rate-limit";
import { RedisRateLimitContext } from "@/api/lib/rate-limit/redis-context";
import {
  McpAuthenticationError,
  McpCredentialLimitedError,
} from "@/api/mcp/errors";
import { serveForTest } from "@/api/tests/helpers/test-server";

/** The legal resolve routes behind the error boundary, on a real server. */
const serveLegalResolve = (
  dependencies: Parameters<typeof createLegalResolveRoute>[0],
) =>
  serveForTest(
    createHttpApp({
      routes: createLegalResolveRoute(dependencies),
      middleware: [errorBoundary],
    }),
  );

const principal = {
  type: "service",
  clientId: "synthetic-client",
  organizationId: "synthetic-organization",
  scopes: ["stella:law_read"],
  requestsPerMinute: 1,
  dailyBudget: 2,
} as const;

const RESOLVE_PATHS = [
  "/case/CZ/decisions/resolve?identifier=synthetic-query",
  "/law/SK/citations/resolve?citation=synthetic-query",
];

test("service resolve calls authenticate once and audit outcomes without query text", async () => {
  const audits: Parameters<typeof recordLegalResolveAudit>[0][] = [];
  let authentications = 0;
  const context = new RedisRateLimitContext({
    createRedis: () => ({ send: async () => ["malformed"] }),
    failurePolicy: "fail_open_local",
    onRedisError: () => undefined,
  });
  await using app = serveLegalResolve({
    authenticate: async () => {
      authentications += 1;
      return Result.ok({ ...principal, scopes: [...principal.scopes] });
    },
    publicLawEnabled: () => true,
    recordAudit: async (input) => {
      audits.push(input);
    },
    rateLimitContext: context,
    resolveDecision: async () => ({ status: "country_unavailable" }),
    resolveLaw: async () => ({ status: "country_unavailable" }),
  });
  const call = async (path: string) =>
    await app.fetch(
      new Request(`http://localhost${path}`, {
        headers: { authorization: "Bearer synthetic" },
      }),
    );
  for (const path of RESOLVE_PATHS) {
    const response = await call(path);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: "country_unavailable" });
  }
  expect(
    (await call("/law/SK/citations/resolve?citation=synthetic-query")).status,
  ).toBe(429);
  expect(authentications).toBe(3);
  expect(
    audits.map(({ route, country, outcome }) => ({ route, country, outcome })),
  ).toEqual([
    { route: "case", country: "CZE", outcome: "country_unavailable" },
    { route: "law", country: "SVK", outcome: "country_unavailable" },
    { route: "law", country: "SVK", outcome: "rate_limited" },
  ]);
  expect(JSON.stringify(audits)).not.toContain("synthetic-query");
  expect(JSON.stringify(audits)).not.toContain("Bearer");
});

test("resolve routes reject fields outside the selected status", async () => {
  const answer = { status: "country_unavailable", candidates: [] } as const;
  await using app = serveLegalResolve({
    authenticate: async () =>
      Result.ok({ ...principal, scopes: [...principal.scopes] }),
    publicLawEnabled: () => true,
    recordAudit: async () => undefined,
    rateLimitContext: new InMemoryRateLimitContext(),
    resolveDecision: async () => answer,
    resolveLaw: async () => answer,
  });

  for (const path of RESOLVE_PATHS) {
    const response = await app.fetch(
      new Request(`http://localhost${path}`, {
        headers: { authorization: "Bearer synthetic" },
      }),
    );
    expect(response.status).toBe(500);
    expect(await response.text()).not.toContain("candidates");
  }
});

test("route budgets come from each authorized service client", async () => {
  const options = createLegalResolveRateLimitOptions(
    "law",
    async (request) =>
      await authorizeLegalResolveRequest(
        new Request(request, {
          headers: { authorization: "Bearer synthetic" },
        }),
        {
          authenticate: async () =>
            Result.ok({
              ...principal,
              scopes: [...principal.scopes],
              clientId: request.headers.get("x-client") ?? "synthetic-client",
              requestsPerMinute:
                request.headers.get("x-client") === "small" ? 2 : 10,
              dailyBudget: request.headers.get("x-client") === "small" ? 3 : 20,
            }),
          publicLawEnabled: () => true,
        },
      ),
  );
  const small = new Request("http://localhost", {
    headers: { "x-client": "small" },
  });
  const large = new Request("http://localhost", {
    headers: { "x-client": "large" },
  });
  try {
    expect(await options.max(small)).toBe(2);
    expect(await options.max(large)).toBe(10);
    expect((await options.additionalBudgets(small)).at(0)).toMatchObject({
      max: 3,
      duration: 86_400_000,
    });
    expect((await options.additionalBudgets(large)).at(0)).toMatchObject({
      max: 20,
    });
    expect(await options.generator(small, null)).toContain(
      `${principal.organizationId}:small:law`,
    );
    expect(await options.generator(large, null)).toContain(
      `${principal.organizationId}:large:law`,
    );
  } finally {
    await options.context.kill();
  }
});

test.each(["service", "user"] as const)(
  "verified %s scope refusals retain the audit principal",
  async (type) => {
    const audits: Parameters<typeof recordLegalResolveAudit>[0][] = [];
    let authentications = 0;
    let resolveCalls = 0;
    const limit = (key: string) => ({
      context: new InMemoryRateLimitContext(),
      duration: 60_000,
      generator: () => key,
      max: 10,
    });
    await using app = serveLegalResolve({
      authenticate: async () => {
        authentications += 1;
        return Result.ok(
          type === "service"
            ? { ...principal, scopes: [] }
            : {
                userId: "synthetic-user",
                organizationId: principal.organizationId,
                scopes: [],
              },
        );
      },
      publicLawEnabled: () => true,
      recordAudit: async (input) => {
        audits.push(input);
      },
      decisionRateLimit: limit("decision"),
      lawRateLimit: limit("law"),
      resolveDecision: async () => {
        resolveCalls += 1;
        return { status: "country_unavailable" };
      },
    });
    const response = await app.fetch(
      new Request(
        "http://localhost/case/CZ/decisions/resolve?identifier=synthetic",
        { headers: { authorization: "Bearer synthetic" } },
      ),
    );
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: "missing_scope" });
    expect(authentications).toBe(1);
    expect(resolveCalls).toBe(0);
    expect(audits).toHaveLength(1);
    expect(audits.at(0)).toMatchObject({
      outcome: "missing_scope",
      credentialKey: type === "service" ? principal.clientId : "synthetic-user",
    });
  },
);

test("post-auth validation failures retain the service audit principal", async () => {
  const audits: Parameters<typeof recordLegalResolveAudit>[0][] = [];
  let authentications = 0;
  let resolveCalls = 0;
  const limit = (key: string) => ({
    context: new InMemoryRateLimitContext(),
    duration: 60_000,
    generator: () => key,
    max: 10,
  });
  await using app = serveLegalResolve({
    authenticate: async () => {
      authentications += 1;
      return Result.ok({ ...principal, scopes: [...principal.scopes] });
    },
    publicLawEnabled: () => true,
    recordAudit: async (input) => {
      audits.push(input);
    },
    decisionRateLimit: limit("decision"),
    lawRateLimit: limit("law"),
    resolveDecision: async () => {
      resolveCalls += 1;
      return { status: "country_unavailable" };
    },
  });
  const identifier = "synthetic-query".repeat(40);
  const response = await app.fetch(
    new Request(
      `http://localhost/case/CZ/decisions/resolve?identifier=${identifier}`,
      { headers: { authorization: "Bearer synthetic" } },
    ),
  );
  expect(response.status).toBe(422);
  expect(authentications).toBe(1);
  expect(resolveCalls).toBe(0);
  expect(audits).toHaveLength(1);
  expect(audits.at(0)).toMatchObject({
    outcome: "invalid_request",
    credentialKey: principal.clientId,
  });
  expect(JSON.stringify(audits)).not.toContain(identifier);
});

test("token rejection carries no principal into response auditing", async () => {
  const audits: Parameters<typeof recordLegalResolveAudit>[0][] = [];
  let authentications = 0;
  const limit = (key: string) => ({
    context: new InMemoryRateLimitContext(),
    duration: 60_000,
    generator: () => key,
    max: 10,
  });
  await using app = serveLegalResolve({
    authenticate: async () => {
      authentications += 1;
      return Result.err(
        new McpAuthenticationError({ message: "Synthetic token rejection" }),
      );
    },
    publicLawEnabled: () => true,
    recordAudit: async (input) => {
      audits.push(input);
    },
    decisionRateLimit: limit("decision"),
    lawRateLimit: limit("law"),
  });
  const response = await app.fetch(
    new Request(
      "http://localhost/case/CZ/decisions/resolve?identifier=synthetic",
      { headers: { authorization: "Bearer synthetic" } },
    ),
  );
  expect(response.status).toBe(401);
  expect(authentications).toBe(1);
  expect(audits).toHaveLength(0);
});

test("a limited API key reads how long to wait", async () => {
  await using app = serveLegalResolve({
    authenticate: async () =>
      Result.err(
        new McpCredentialLimitedError({
          message: "Limited",
          retryAfterMs: 1200,
        }),
      ),
    publicLawEnabled: () => true,
    recordAudit: async () => undefined,
    rateLimitContext: new InMemoryRateLimitContext(),
  });
  const response = await app.fetch(
    new Request(
      "http://localhost/case/CZ/decisions/resolve?identifier=synthetic",
      { headers: { authorization: "Bearer synthetic" } },
    ),
  );
  expect({
    status: response.status,
    retryAfter: response.headers.get("Retry-After"),
    challenged: response.headers.has("WWW-Authenticate"),
    body: await response.json(),
  }).toEqual({
    status: 429,
    retryAfter: "2",
    challenged: false,
    body: { error: "rate_limited" },
  });
});

test("a resolved decision is read in the caller's own language first", async () => {
  const readingLanguages: (readonly string[])[] = [];
  await using app = serveLegalResolve({
    authenticate: async () =>
      Result.ok({ ...principal, scopes: [...principal.scopes] }),
    publicLawEnabled: () => true,
    recordAudit: async () => undefined,
    rateLimitContext: new InMemoryRateLimitContext(),
    resolveDecision: async (options) => {
      readingLanguages.push(options.readingLanguages);
      return { status: "country_unavailable" };
    },
  });
  const resolveIn = async (acceptLanguage?: string) =>
    await app.fetch(
      new Request(
        "http://localhost/case/CZ/decisions/resolve?identifier=synthetic",
        {
          headers: {
            authorization: "Bearer synthetic",
            ...(acceptLanguage === undefined
              ? {}
              : { "accept-language": acceptLanguage }),
          },
        },
      ),
    );
  // A language the UI is not translated into is still the caller's own.
  expect((await resolveIn("ga-IE,en;q=0.8")).status).toBe(200);
  expect((await resolveIn()).status).toBe(200);
  expect(readingLanguages).toEqual([["ga", "en"], ["en"]]);
});
