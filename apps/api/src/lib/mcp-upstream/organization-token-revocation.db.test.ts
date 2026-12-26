import { Result } from "better-result";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  mock,
  setDefaultTimeout,
  spyOn,
  test,
} from "bun:test";
import { eq } from "drizzle-orm";

import { organization } from "@/api/db/auth-schema";
import { rootDb } from "@/api/db/root";
import {
  legalHolds,
  mcpConnectors,
  mcpOAuthClients,
  mcpUserConnections,
  owedWork,
  usageEntitlements,
  usagePolicies,
  workspaces,
} from "@/api/db/schema";
import { getAuth } from "@/api/lib/auth";
import { createSafeId } from "@/api/lib/branded-types";
import {
  OWED_WORK_FIRST_TRY,
  oweWorkRows,
} from "@/api/lib/idempotency/owed-work";
import { revokeOrganizationTokens } from "@/api/lib/mcp-upstream/organization-token-revocation";
import * as revocation from "@/api/lib/mcp-upstream/revocation";
import { logger } from "@/api/lib/observability/logger";
import {
  brandPersistedOrganizationId,
  brandPersistedUserId,
} from "@/api/lib/safe-id-boundaries";
import { signInHuman } from "@/api/tests/helpers/human-session";
import {
  initAgentAuthTestDb,
  releaseAgentAuthTestDb,
} from "@/api/tests/helpers/mock-agent-auth-db";
import { tokenRevocationFixture } from "@/api/tests/helpers/token-revocation";

const AUTHORIZATION_SERVER = "https://auth.example.test";

// timeout: real email-code sign-ins and organization writes on PGlite.
setDefaultTimeout(120_000);

let asked: string[] = [];
let bothAsked = Promise.withResolvers<undefined>();

beforeAll(async () => {
  await initAgentAuthTestDb();
});

beforeEach(() => {
  asked = [];
  bothAsked = Promise.withResolvers<undefined>();
  spyOn(revocation, "revokeMcpConnectionTokens").mockImplementation(
    async ({ connection }) => {
      asked.push(connection.connectorId);
      if (asked.length === 2) {
        bothAsked.resolve(undefined);
      }
      return await Promise.resolve({
        type: "attempted",
        revoked: ["access_token"],
        failed: [],
      });
    },
  );
});

afterEach(() => {
  mock.restore();
});

afterAll(async () => {
  await releaseAgentAuthTestDb();
});

/** An organization with one live connection and one revocation still waiting. */
const connectedOrganization = async () => {
  const owner = await signInHuman(`owner-${Bun.randomUUIDv7()}@stella.dev`);
  const created = await getAuth().api.createOrganization({
    body: { name: "Connected", slug: `connected-${Bun.randomUUIDv7()}` },
    headers: owner.headers(),
  });
  await owner.setActiveOrganization(created.id);
  const organizationId = brandPersistedOrganizationId(created.id);
  const ownerId = brandPersistedUserId(owner.userId);
  const connectorId = createSafeId<"mcpConnector">();
  await rootDb.insert(mcpConnectors).values({
    id: connectorId,
    slug: `registry-${connectorId}`,
    organizationId,
    displayName: "Registry",
    description: "",
    url: "https://mcp.example.test",
    authType: "oauth2",
    oauthIssuer: AUTHORIZATION_SERVER,
  });
  await rootDb.insert(mcpOAuthClients).values({
    id: createSafeId<"mcpOAuthClient">(),
    organizationId,
    connectorId,
    authorizationServerUrl: AUTHORIZATION_SERVER,
    clientId: "client",
    registrationResponse: {},
  });
  await rootDb.insert(mcpUserConnections).values({
    id: createSafeId<"mcpUserConnection">(),
    organizationId,
    connectorId,
    userId: ownerId,
    status: "connected",
    accessTokenEncrypted: Buffer.from([1, 2]),
    accessTokenIv: Buffer.from([3]),
    authorizationServerUrl: AUTHORIZATION_SERVER,
  });
  const waiting = {
    userId: ownerId,
    connectionId: createSafeId<"mcpUserConnection">(),
    connectorId: createSafeId<"mcpConnector">(),
  };
  await rootDb.transaction(async (tx) => {
    await oweWorkRows(
      tx,
      [
        {
          kind: "mcp_token_revocation",
          sourceId: waiting.connectionId,
          organizationId,
          payload: tokenRevocationFixture(waiting),
        },
      ],
      OWED_WORK_FIRST_TRY.task,
    );
  });
  return {
    organizationId,
    ownerId,
    connectorIds: [connectorId, waiting.connectorId],
    remove: async () =>
      await getAuth().api.deleteOrganization({
        body: { organizationId },
        headers: owner.headers(),
        asResponse: true,
      }),
    stored: async () => {
      const organizations = await rootDb
        .select({ id: organization.id })
        .from(organization)
        .where(eq(organization.id, organizationId));
      const connections = await rootDb
        .select({ id: mcpUserConnections.id })
        .from(mcpUserConnections)
        .where(eq(mcpUserConnections.organizationId, organizationId));
      const waitingRows = await rootDb
        .select({ sourceId: owedWork.sourceId })
        .from(owedWork)
        .where(eq(owedWork.organizationId, organizationId));
      return {
        organizations: organizations.length,
        connections: connections.length,
        waiting: waitingRows.length,
      };
    },
  };
};

describe("the connections of a deleted organization", () => {
  test("are gone with it, and each provider is asked once", async () => {
    const connected = await connectedOrganization();

    const deletion = await connected.remove();

    expect(deletion.status).toBe(200);
    expect(await connected.stored()).toEqual({
      organizations: 0,
      connections: 0,
      waiting: 0,
    });
    await bothAsked.promise;
    expect(asked.toSorted()).toEqual(connected.connectorIds.toSorted());
  });

  test("stay when a renewing subscription refuses the deletion", async () => {
    const connected = await connectedOrganization();
    const usagePolicyId = createSafeId<"usagePolicy">();
    await rootDb.insert(usagePolicies).values({
      id: usagePolicyId,
      policyKey: `renewing_${Bun.randomUUIDv7()}`,
      displayName: "Renewing",
      monthlyUsageUnits: 0,
    });
    await rootDb.insert(usageEntitlements).values({
      id: createSafeId<"usageEntitlement">(),
      organizationId: connected.organizationId,
      usagePolicyId,
      status: "active",
      seats: 1,
      currentPeriodStart: new Date("2026-10-01T00:00:00.000Z"),
      currentPeriodEnd: new Date("2100-01-01T00:00:00.000Z"),
      cancelAtPeriodEnd: false,
      source: "hosted",
    });

    const deletion = await connected.remove();

    expect(deletion.status).toBe(409);
    expect(await connected.stored()).toEqual({
      organizations: 1,
      connections: 1,
      waiting: 1,
    });
    expect(asked).toEqual([]);
  });

  test("stay when a legal hold refuses the deletion", async () => {
    const connected = await connectedOrganization();
    const workspaceId = createSafeId<"workspace">();
    await rootDb.insert(workspaces).values({
      id: workspaceId,
      organizationId: connected.organizationId,
      name: "Held matter",
      reference: workspaceId,
      status: "active",
    });
    await rootDb.insert(legalHolds).values({
      id: createSafeId<"legalHold">(),
      organizationId: connected.organizationId,
      scopeType: "matter",
      workspaceId,
      placedBy: connected.ownerId,
      reason: "Preserve matter evidence",
    });

    const deletion = await connected.remove();

    expect(deletion.status).toBe(409);
    expect(await connected.stored()).toEqual({
      organizations: 1,
      connections: 1,
      waiting: 1,
    });
    expect(asked).toEqual([]);
  });
});

describe("the one attempt", () => {
  const revocations = (count: number) =>
    Array.from({ length: count }, () =>
      tokenRevocationFixture({
        userId: brandPersistedUserId("user_1"),
        connectionId: createSafeId<"mcpUserConnection">(),
        connectorId: createSafeId<"mcpConnector">(),
      }),
    );
  const organizationId = brandPersistedOrganizationId("org_1");

  test("starts nothing after its time, and logs only how many were left", async () => {
    const warn = spyOn(logger, "warn").mockImplementation(() => undefined);
    let started = 0;
    const time = new AbortController();

    await revokeOrganizationTokens({
      organizationId,
      revocations: revocations(30),
      revoke: async () => {
        started += 1;
        time.abort();
        return await Promise.resolve(Result.ok());
      },
      stopStarting: time.signal,
    });

    // Only those already under way when the time was up.
    expect(started).toBeLessThanOrEqual(10);
    expect(warn.mock.calls).toEqual([
      [
        "mcp.organization_revocation_incomplete",
        { notAsked: 30 - started, notRevoked: 0 },
      ],
    ]);
  });

  test("goes on past a provider that fails, and stops at its number", async () => {
    const warn = spyOn(logger, "warn").mockImplementation(() => undefined);
    let started = 0;

    await revokeOrganizationTokens({
      organizationId,
      revocations: revocations(203),
      revoke: async () => {
        started += 1;
        return started === 1
          ? await Promise.reject(new TypeError("unreachable"))
          : await Promise.resolve(Result.ok());
      },
      stopStarting: new AbortController().signal,
    });

    expect(started).toBe(200);
    expect(warn.mock.calls).toEqual([
      [
        "mcp.organization_revocation_incomplete",
        { notAsked: 3, notRevoked: 1 },
      ],
    ]);
  });
});
