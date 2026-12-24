import { apiKey, defaultKeyHasher } from "@better-auth/api-key";
import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { eq } from "drizzle-orm";

import { DESKTOP_RUNNER_DESKTOP_ID_HEADER } from "@stll/api-contract/desktop-runner";
import { errorOutputLogger } from "@stll/errors";

import { apikey } from "@/api/db/auth-schema";
import type { rlsDb, rootDb } from "@/api/db/root";
import { createDesktopRegistryRequestEndpoint } from "@/api/handlers/desktop-registry/request";
import { createHttpApp } from "@/api/http/app";
import type { HttpServer } from "@/api/http/context";
import { routes } from "@/api/http/route";
import { resetCaptureWindows } from "@/api/lib/analytics/capture";
import {
  resetAnalyticsForTesting,
  setAnalyticsForTesting,
} from "@/api/lib/analytics/client";
import { resolveMemberAuthorization } from "@/api/lib/auth";
import { AUTH_DATABASE_ADAPTER_OPTIONS } from "@/api/lib/auth-adapter-options";
import { createDesktopCredentialAuthorizers } from "@/api/lib/business-registries/desktop/auth";
import {
  DESKTOP_REGISTRY_KEY_CONFIG,
  DESKTOP_REGISTRY_KEY_PREFIX,
  desktopRegistryKeyConfig,
} from "@/api/lib/business-registries/desktop/config";
import {
  DESKTOP_REGISTRY_REQUEST_CONTENT_TYPE,
  DESKTOP_REGISTRY_REQUEST_ROUTE,
  DESKTOP_REGISTRY_REQUEST_USER_AGENT,
  DESKTOP_REGISTRY_ROUTE_PREFIX,
  DESKTOP_REGISTRY_UNKNOWN_TOKEN_RESPONSE,
} from "@/api/lib/business-registries/desktop/request-contract";
import {
  authorizeRunnerWith,
  createDesktopRunnerGateway,
  type DesktopRunnerGatewayOptions,
} from "@/api/lib/desktop-runner/gateway";
import {
  type LogRecord,
  resetLogSinkForTesting,
  setLogSinkForTesting,
} from "@/api/lib/observability/logger";
import { errorBoundary } from "@/api/lib/observability/request-lifecycle";
import { createDesktopDeviceSigner } from "@/api/tests/helpers/desktop-device-proof";
import { serveForTest } from "@/api/tests/helpers/test-server";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import {
  createTestIds,
  setupRlsTestData,
} from "@/api/tests/security/rls-helpers";
import { getTestDb, releaseTestDb } from "@/api/tests/security/test-utils";
import type { TestDatabase } from "@/api/tests/security/test-utils";

const REQUEST_LIMIT = 2;

let db: TestDatabase;
let failDatabaseMessage: string | null = null;
const ids = createTestIds();

const createGuardedDb = (baseDb: TestDatabase) =>
  new Proxy(baseDb, {
    get(target, property, receiver) {
      if (
        failDatabaseMessage !== null &&
        (property === "select" ||
          property === "query" ||
          property === "transaction")
      ) {
        const message = failDatabaseMessage;
        return () => {
          throw new Error(message);
        };
      }
      const value: unknown = Reflect.get(target, property, receiver);
      return value;
    },
  });

const createUpgradeGateway = (
  authorize: DesktopRunnerGatewayOptions["authorize"],
) =>
  createDesktopRunnerGateway({
    db: asTestRaw<DesktopRunnerGatewayOptions["db"]>({}),
    doorbell: {
      ring: () => undefined,
      listen: async () => async () => undefined,
    },
    instanceId: "desktop-auth-test",
    authorize,
    mintRunToken: async () => ({
      token: "unused",
      expiresAt: new Date("2099-01-01T00:00:00.000Z"),
    }),
    isKeyLive: async () => true,
    isRunnerEnabled: async () => true,
  });

const FAKE_SERVER = asTestRaw<HttpServer>({ upgrade: () => false });
const DESKTOP_ID = "00000000-0000-4000-8000-000000000042";

const createDesktopAuthHarness = () => {
  const guardedDb = createGuardedDb(db);
  const auth = betterAuth({
    baseURL: "http://localhost:3001",
    secret: "desktop-auth-outcome-secret-at-least-32-chars",
    logger: errorOutputLogger,
    database: drizzleAdapter(guardedDb, AUTH_DATABASE_ADAPTER_OPTIONS),
    plugins: [
      apiKey([
        {
          ...desktopRegistryKeyConfig,
          rateLimit: {
            enabled: true,
            maxRequests: REQUEST_LIMIT,
            timeWindow: 60_000,
          },
        },
      ]),
    ],
  });
  // SAFETY: PGlite and BunSQL expose the same Drizzle select and transaction APIs.
  const authorizers = createDesktopCredentialAuthorizers({
    ownerDb: asTestRaw<typeof rootDb>(guardedDb),
    membershipDb: asTestRaw<typeof rlsDb>(db),
    verifyApiKey: () => auth.api.verifyApiKey,
    resolveMember: async (lookup) =>
      await resolveMemberAuthorization(
        { ...lookup, authentication: { kind: "credential" } },
        db,
      ),
  });
  const endpoint = createDesktopRegistryRequestEndpoint({
    config: authorizers.authorizeDesktopAccount,
    revoke: authorizers.authorizeDesktopAccount,
    search: authorizers.authorizeDesktopRegistry,
    format: authorizers.authorizeDesktopRegistry,
    setDefaultFormat: authorizers.authorizeDesktopRegistry,
  });
  const app = createHttpApp({
    routes: routes(
      { [DESKTOP_REGISTRY_REQUEST_ROUTE]: { POST: endpoint } },
      { prefix: DESKTOP_REGISTRY_ROUTE_PREFIX },
    ),
    middleware: [errorBoundary],
  });
  const mintKey = async () => {
    const device = await createDesktopDeviceSigner();
    const created = await auth.api.createApiKey({
      body: {
        configId: DESKTOP_REGISTRY_KEY_CONFIG,
        name: "Prague workstation",
        userId: ids.userA1,
        expiresIn: null,
        metadata: {
          purpose: DESKTOP_REGISTRY_KEY_CONFIG,
          organizationId: ids.orgA,
          deviceJkt: device.deviceJkt,
          inactivityExpiresAt: "2099-01-01T00:00:00.000Z",
        },
      },
    });
    return {
      keyId: created.id,
      credential: created.key,
      buildRequest: async (url: string) => {
        const request = new Request(url, {
          method: "POST",
          headers: {
            authorization: `Bearer ${created.key}`,
            "content-type": DESKTOP_REGISTRY_REQUEST_CONTENT_TYPE,
            "user-agent": DESKTOP_REGISTRY_REQUEST_USER_AGENT,
          },
          body: JSON.stringify({ type: "config" }),
        });
        return await device.signRequest({ request, credential: created.key });
      },
    };
  };
  const gateway = createUpgradeGateway(
    authorizeRunnerWith(authorizers.authorizeDesktopAccount),
  );
  return { app, gateway, mintKey };
};

beforeAll(async () => {
  db = await getTestDb();
  await setupRlsTestData(db, ids);
});

afterEach(() => {
  failDatabaseMessage = null;
  resetLogSinkForTesting();
  resetAnalyticsForTesting();
  resetCaptureWindows();
});

afterAll(async () => await releaseTestDb());

test("a live desktop key succeeds with its linked account config", async () => {
  const { app, mintKey } = createDesktopAuthHarness();
  const key = await mintKey();
  await using server = serveForTest(app);
  const url = "http://localhost/desktop-registry/request";

  const response = await server.fetch(await key.buildRequest(url));
  expect(response.status).toBe(200);
  const body = await response.json();
  expect(body).toMatchObject({
    identity: {
      userId: ids.userA1,
      organizationId: ids.orgA,
    },
  });
});

test("an unknown desktop key answers 401 with the reconnect message", async () => {
  const { app } = createDesktopAuthHarness();
  await using server = serveForTest(app);
  const url = "http://localhost/desktop-registry/request";

  const response = await server.fetch(
    new Request(url, {
      method: "POST",
      headers: {
        authorization: `Bearer ${DESKTOP_REGISTRY_KEY_PREFIX}${"a".repeat(64)}`,
        "content-type": DESKTOP_REGISTRY_REQUEST_CONTENT_TYPE,
        "user-agent": DESKTOP_REGISTRY_REQUEST_USER_AGENT,
      },
      body: JSON.stringify({ type: "config" }),
    }),
  );

  expect(response.status).toBe(DESKTOP_REGISTRY_UNKNOWN_TOKEN_RESPONSE.status);
  expect(await response.json()).toEqual(
    DESKTOP_REGISTRY_UNKNOWN_TOKEN_RESPONSE.body,
  );
});

test("a live key belonging to another configId is confirmed as refused (401), not undecided", async () => {
  const { app } = createDesktopAuthHarness();
  const otherConfigCredential = `${DESKTOP_REGISTRY_KEY_PREFIX}${"c".repeat(64)}`;
  await db.insert(apikey).values({
    id: Bun.randomUUIDv7(),
    configId: "machine",
    name: "Machine key",
    key: await defaultKeyHasher(otherConfigCredential),
    referenceId: ids.userA1,
    enabled: true,
    expiresAt: null,
  });

  await using server = serveForTest(app);
  const response = await server.fetch(
    new Request("http://localhost/desktop-registry/request", {
      method: "POST",
      headers: {
        authorization: `Bearer ${otherConfigCredential}`,
        "content-type": DESKTOP_REGISTRY_REQUEST_CONTENT_TYPE,
        "user-agent": DESKTOP_REGISTRY_REQUEST_USER_AGENT,
      },
      body: JSON.stringify({ type: "config" }),
    }),
  );

  expect(response.status).toBe(DESKTOP_REGISTRY_UNKNOWN_TOKEN_RESPONSE.status);
  expect(await response.json()).toEqual(
    DESKTOP_REGISTRY_UNKNOWN_TOKEN_RESPONSE.body,
  );
});

test("a revoked desktop key answers 401 with the reconnect message", async () => {
  const { app, mintKey } = createDesktopAuthHarness();
  const key = await mintKey();
  await db
    .update(apikey)
    .set({ enabled: false })
    .where(eq(apikey.id, key.keyId));

  await using server = serveForTest(app);
  const url = "http://localhost/desktop-registry/request";

  const response = await server.fetch(await key.buildRequest(url));
  expect(response.status).toBe(DESKTOP_REGISTRY_UNKNOWN_TOKEN_RESPONSE.status);
  expect(await response.json()).toEqual(
    DESKTOP_REGISTRY_UNKNOWN_TOKEN_RESPONSE.body,
  );
});

test("a rate-limited desktop key answers 429 with Retry-After on HTTP and gateway and never the reconnect message", async () => {
  const { app, gateway, mintKey } = createDesktopAuthHarness();
  const key = await mintKey();
  await using server = serveForTest(app);
  const url = "http://localhost/desktop-registry/request";

  for (let attempt = 0; attempt < REQUEST_LIMIT; attempt += 1) {
    const allowed = await server.fetch(await key.buildRequest(url));
    expect(allowed.status).toBe(200);
  }

  const limited = await server.fetch(await key.buildRequest(url));
  expect(limited.status).toBe(429);
  const retryAfter = limited.headers.get("retry-after");
  expect(retryAfter).toMatch(/^\d+$/u);
  expect(Number(retryAfter)).toBeGreaterThanOrEqual(1);
  const body = await limited.json();
  expect(body).not.toEqual(DESKTOP_REGISTRY_UNKNOWN_TOKEN_RESPONSE.body);
  expect(body).toEqual({
    code: "rate_limited",
    message: "Too many desktop requests. Try again shortly.",
    retryable: true,
  });

  const upgradeRequest = new Request("http://localhost/desktop-runner/ws", {
    headers: {
      upgrade: "websocket",
      authorization: `Bearer ${key.credential}`,
      [DESKTOP_RUNNER_DESKTOP_ID_HEADER]: DESKTOP_ID,
    },
  });
  const gatewayLimited = await gateway.upgrade(upgradeRequest, FAKE_SERVER);
  expect(gatewayLimited).not.toBeNull();
  expect(gatewayLimited?.status).toBe(429);
  const gatewayRetryAfter = gatewayLimited?.headers.get("retry-after");
  expect(gatewayRetryAfter).toMatch(/^\d+$/u);
  expect(Number(gatewayRetryAfter)).toBeGreaterThanOrEqual(1);
});

test("a rate-limited desktop key without tryAgainIn details carries no Retry-After header", async () => {
  const authorizers = createDesktopCredentialAuthorizers({
    ownerDb: asTestRaw<typeof rootDb>(db),
    membershipDb: asTestRaw<typeof rlsDb>(db),
    verifyApiKey: () => async () => ({
      valid: false,
      key: null,
      error: { code: "RATE_LIMITED", message: "Rate limit exceeded." },
    }),
    resolveMember: async () => null,
  });
  const endpoint = createDesktopRegistryRequestEndpoint({
    config: authorizers.authorizeDesktopAccount,
    revoke: authorizers.authorizeDesktopAccount,
    search: authorizers.authorizeDesktopRegistry,
    format: authorizers.authorizeDesktopRegistry,
    setDefaultFormat: authorizers.authorizeDesktopRegistry,
  });
  const app = createHttpApp({
    routes: routes(
      { [DESKTOP_REGISTRY_REQUEST_ROUTE]: { POST: endpoint } },
      { prefix: DESKTOP_REGISTRY_ROUTE_PREFIX },
    ),
    middleware: [errorBoundary],
  });
  await using server = serveForTest(app);
  const credential = `${DESKTOP_REGISTRY_KEY_PREFIX}${"b".repeat(64)}`;

  const httpLimited = await server.fetch(
    new Request("http://localhost/desktop-registry/request", {
      method: "POST",
      headers: {
        authorization: `Bearer ${credential}`,
        "content-type": DESKTOP_REGISTRY_REQUEST_CONTENT_TYPE,
        "user-agent": DESKTOP_REGISTRY_REQUEST_USER_AGENT,
      },
      body: JSON.stringify({ type: "config" }),
    }),
  );
  expect(httpLimited.status).toBe(429);
  expect(httpLimited.headers.get("retry-after")).toBeNull();

  const gateway = createUpgradeGateway(
    authorizeRunnerWith(authorizers.authorizeDesktopAccount),
  );
  const gatewayLimited = await gateway.upgrade(
    new Request("http://localhost/desktop-runner/ws", {
      headers: {
        upgrade: "websocket",
        authorization: `Bearer ${credential}`,
        [DESKTOP_RUNNER_DESKTOP_ID_HEADER]: DESKTOP_ID,
      },
    }),
    FAKE_SERVER,
  );
  expect(gatewayLimited?.status).toBe(429);
  expect(gatewayLimited?.headers.get("retry-after")).toBeNull();
});

test("a database failure during key verification answers 503 with a scrubbed captured cause and never the reconnect message", async () => {
  const records: LogRecord[] = [];
  const captured: unknown[] = [];
  setLogSinkForTesting((record) => {
    records.push(record);
  });
  setAnalyticsForTesting({
    capture: (event) => {
      captured.push(event);
    },
    identifyOrganizationGroup: () => undefined,
    flush: async () => undefined,
  });

  const { app, mintKey } = createDesktopAuthHarness();
  const key = await mintKey();
  const keyHash = await defaultKeyHasher(key.credential);
  await using server = serveForTest(app);
  const url = "http://localhost/desktop-registry/request";

  failDatabaseMessage = `Simulated outage for ${key.credential} (${keyHash})`;
  const response = await server.fetch(await key.buildRequest(url));
  expect(response.status).toBe(503);
  const body = await response.json();
  expect(body).not.toEqual(DESKTOP_REGISTRY_UNKNOWN_TOKEN_RESPONSE.body);
  expect(body).toEqual({
    code: "internal_error",
    message: "Registry authorization is unavailable",
  });

  const failedLog = records.find(
    (record) => record.message === "request.failed",
  );
  expect(failedLog?.attributes?.["error.cause.type"]).toBeDefined();
  expect(captured.length).toBeGreaterThan(0);

  const serializedLogs = JSON.stringify(records);
  const serializedCaptured = JSON.stringify(captured);
  expect(serializedLogs).not.toContain(key.credential);
  expect(serializedLogs).not.toContain(keyHash);
  expect(serializedCaptured).not.toContain(key.credential);
  expect(serializedCaptured).not.toContain(keyHash);
});
