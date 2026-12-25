/**
 * Removing a connector takes the connector's row and then everything that goes
 * with it. A member who is connecting writes some of those rows and needs the
 * connector for a foreign key. The two sessions meet here: a third one holds
 * the removal inside its transaction until the member waits for it, and both
 * must then finish without Postgres cancelling either.
 */

import { panic, Result } from "better-result";
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { eq, sql } from "drizzle-orm";

import { dbClock } from "@stll/test-kit/db";

import { member, organization, user } from "@/api/db/auth-schema";
import type { SafeDb } from "@/api/db/safe-db";
import {
  mcpConnectors,
  mcpOAuthClients,
  mcpOAuthState,
  mcpUserConnections,
  ORGANIZATION_ACCESS_STATE,
  organizationAccessStates,
} from "@/api/db/schema";
import { createSafeDb, markRlsDatabase } from "@/api/db/scoped";
import { createConnectMcpConnectorHandler } from "@/api/handlers/mcp-connectors/connect";
import { saveOAuthConnection } from "@/api/handlers/mcp-connectors/oauth-callback";
import type { ApiRoutePath } from "@/api/http/api-route-types";
import { createSafeId } from "@/api/lib/branded-types";
import { withAggregateTransaction } from "@/api/lib/db/aggregate-lock";
import { recordMcpAuthorizationReview } from "@/api/lib/mcp-upstream/authorization-review";
import { removeMcpConnector } from "@/api/lib/mcp-upstream/connector-removal";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { getPgErrorCode, PG_ERROR } from "@/api/lib/pg-error";
import { withGatedTestClients } from "@/api/tests/gated-test-database";
import type { GatedTestClientScope } from "@/api/tests/gated-test-database";
import { auditRecorderDouble } from "@/api/tests/helpers/audit-recorder-double";
import { mintAuthProviderId } from "@/api/tests/helpers/auth-provider-id";
import { deleteOrganizationsForTest } from "@/api/tests/helpers/organization-deletion";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { waitForBlockedPid } from "@/api/tests/helpers/wait-for-blocked-pid";

// timeout: three PostgreSQL sessions meet at a lock barrier.
setDefaultTimeout(60_000);

const databaseUrl = process.env["DATABASE_URL"];
const runPostgresTests =
  process.env["STELLA_RUN_POSTGRES_TESTS"] === "true" &&
  databaseUrl !== undefined;

const CONNECTOR_URL = "https://mcp.example.test";
const ISSUER = "https://auth.example.test";

type Client = ReturnType<GatedTestClientScope["openClient"]>;

type SeedOptions = {
  client: Client;
  /** Who has a connection, in the order the removal meets them. */
  connected: readonly ("colleague" | "connecting")[];
};

const seed = async ({ client: { db }, connected }: SeedOptions) => {
  const scene = {
    connectorId: createSafeId<"mcpConnector">(),
    connectingId: mintAuthProviderId<"user">(),
    colleagueId: mintAuthProviderId<"user">(),
    organizationId: mintAuthProviderId<"organization">(),
    slug: `registry-${Bun.randomUUIDv7()}`,
    state: `state-${Bun.randomUUIDv7()}`,
  };
  const { connectorId, connectingId, colleagueId, organizationId } = scene;
  await db.insert(organization).values({
    id: organizationId,
    name: "Connector removal",
    slug: organizationId,
    createdAt: dbClock.now(),
  });
  // An organization has its access state before its first member.
  await db.insert(organizationAccessStates).values({
    organizationId,
    state: ORGANIZATION_ACCESS_STATE.selfManagedKeys,
  });
  for (const id of [connectingId, colleagueId]) {
    // db-await-in-loop: two members of one fixture
    await db
      .insert(user)
      .values({ id, name: "Member", email: `${id}@example.test` });
    // db-await-in-loop: two members of one fixture
    await db.insert(member).values({
      id: Bun.randomUUIDv7(),
      organizationId,
      userId: id,
      role: "member",
      createdAt: dbClock.now(),
    });
  }
  await db.insert(mcpConnectors).values({
    id: connectorId,
    slug: scene.slug,
    organizationId,
    displayName: "Registry",
    description: "",
    url: CONNECTOR_URL,
    authType: "oauth2",
    oauthIssuer: ISSUER,
    oauthConfirmedEndpointOrigins: [ISSUER],
  });
  await db.insert(mcpOAuthClients).values({
    id: createSafeId<"mcpOAuthClient">(),
    organizationId,
    connectorId,
    authorizationServerUrl: ISSUER,
    clientId: "client",
    registrationResponse: {},
  });
  await db.insert(mcpUserConnections).values(
    connected.map((person) => ({
      organizationId,
      connectorId,
      userId: person === "colleague" ? colleagueId : connectingId,
      status: "connected" as const,
    })),
  );
  await db.insert(mcpOAuthState).values({
    state: scene.state,
    connectorId,
    organizationId,
    userId: connectingId,
    codeVerifier: "verifier",
    redirectUri: "https://api.example.test/callback",
    resourceUrl: CONNECTOR_URL,
    authorizationServerUrl: ISSUER,
  });
  return scene;
};

type Scene = Awaited<ReturnType<typeof seed>>;

const pidOf = async ({ db }: Client) => {
  const rows = await db
    .select({ pid: sql<number>`pg_backend_pid()` })
    .from(sql`(SELECT 1) AS backend_identity`);
  return rows.at(0)?.pid ?? panic("Backend identity missing");
};

const MEMBER_WRITES = [
  {
    name: "starts to connect again",
    answer: "refused",
    connected: ["colleague", "connecting"],
    write: async (scene: Scene, safeDb: SafeDb) => {
      const connect = createConnectMcpConnectorHandler({
        discoverMetadata: async () =>
          await Promise.resolve(
            Result.ok({
              protectedResource: {
                resource: CONNECTOR_URL,
                authorization_servers: [ISSUER],
              },
              authorizationServer: {
                issuer: ISSUER,
                authorization_endpoint: `${ISSUER}/authorize`,
                token_endpoint: `${ISSUER}/token`,
                client_id_metadata_document_supported: true,
              },
            }),
          ),
        curatedOAuthApproval: () => null,
      });
      const answer = await connect.handler(
        asTestRaw<Parameters<typeof connect.handler>[0]>({
          params: { slug: scene.slug },
          safeDb,
          session: { activeOrganizationId: scene.organizationId },
          user: { id: scene.connectingId },
          memberRole: sessionMemberRole("member"),
          recordAuditEvent: auditRecorderDouble(),
          request: new Request(
            `https://api.example.test/v1/mcp/connectors/${scene.slug}/connect`,
          ),
          route: "/v1/mcp/connectors/:slug/connect" satisfies ApiRoutePath,
        }),
      );
      return "type" in answer ? answer.type : "refused";
    },
  },
  {
    name: "comes back from the provider",
    // The state went with the connector.
    answer: "superseded",
    // The first connection is a new row, which needs the connector.
    connected: ["colleague"],
    write: async (scene: Scene, safeDb: SafeDb) => {
      const saved = await saveOAuthConnection({
        safeDb,
        recordAuditEvent: auditRecorderDouble(),
        pending: {
          authorizationServerUrl: ISSUER,
          connectorId: scene.connectorId,
          organizationId: scene.organizationId,
          resourceUrl: CONNECTOR_URL,
        },
        state: scene.state,
        connectorSlug: scene.slug,
        userId: scene.connectingId,
        token: { access_token: "access" },
      });
      return saved.unwrap().type;
    },
  },
  {
    name: "meets an authorization that needs approval",
    answer: "refused",
    // The removal waits at the colleague before it reaches this connection.
    connected: ["colleague", "connecting"],
    write: async (scene: Scene, safeDb: SafeDb) => {
      const recorded = await recordMcpAuthorizationReview({
        safeDb,
        organizationId: scene.organizationId,
        connectorId: scene.connectorId,
        userId: scene.connectingId,
        observedIssuer: "https://other.example.test",
        connection: { type: "mark" },
        recordAuditEvent: auditRecorderDouble(),
      });
      return recorded.isErr() ? "refused" : "recorded";
    },
  },
] satisfies {
  name: string;
  connected: SeedOptions["connected"];
  answer: string;
  write: (scene: Scene, safeDb: SafeDb) => Promise<string>;
}[];

describe.skipIf(!runPostgresTests)("removing a connector", () => {
  test.each(MEMBER_WRITES)(
    "finishes beside a member who $name",
    async ({ answer, connected, write }) => {
      await withGatedTestClients(
        databaseUrl ?? panic("DATABASE_URL required"),
        async ({ openClient }) => {
          const setup = openClient();
          const [observer, gate, admin, worker] = [
            openClient(),
            openClient(),
            openClient(),
            openClient(),
          ];
          const [gatePid, adminPid, workerPid] = [
            await pidOf(gate),
            await pidOf(admin),
            await pidOf(worker),
          ];
          const scene = await seed({ client: setup, connected });
          const cancelled: (string | undefined)[] = [];
          const memberDb = createSafeDb(
            markRlsDatabase(worker.db),
            [],
            scene.organizationId,
            scene.connectingId,
          );
          // Every attempt is seen, also one that is repeated after it failed.
          const safeDb: SafeDb = async (run, retry) =>
            await memberDb(async (tx) => {
              try {
                return await run(tx);
              } catch (error) {
                cancelled.push(getPgErrorCode(error));
                throw error;
              }
            }, retry);
          try {
            const gateHeld = Promise.withResolvers<undefined>();
            const release = Promise.withResolvers<undefined>();
            const held = gate.db.transaction(async (tx) => {
              await tx
                .update(mcpUserConnections)
                .set({ enabled: false })
                .where(eq(mcpUserConnections.userId, scene.colleagueId));
              gateHeld.resolve(undefined);
              await release.promise;
            });
            await Promise.race([gateHeld.promise, held]);
            const removal = Result.tryPromise(
              async () =>
                await withAggregateTransaction(
                  admin.db,
                  async (tx) =>
                    await removeMcpConnector(tx, {
                      organizationId: scene.organizationId,
                      slug: scene.slug,
                      recordAuditEvent: auditRecorderDouble(),
                    }),
                ),
            );
            let written: Promise<string> | undefined;
            try {
              await waitForBlockedPid(observer.sql, {
                waitingPid: adminPid,
                holdingPid: gatePid,
              });
              written = write(scene, safeDb);
              await waitForBlockedPid(observer.sql, {
                waitingPid: workerPid,
                holdingPid: adminPid,
              });
            } finally {
              release.resolve(undefined);
              await held;
            }

            expect((await removal).unwrap()).toEqual({ slug: scene.slug });
            expect(await written).toBe(answer);
            expect(cancelled).not.toContain(PG_ERROR.DEADLOCK_DETECTED);
            expect(
              await setup.db.$count(
                mcpConnectors,
                eq(mcpConnectors.id, scene.connectorId),
              ),
            ).toBe(0);
          } finally {
            await deleteOrganizationsForTest(setup.db, [scene.organizationId]);
            for (const id of [scene.connectingId, scene.colleagueId]) {
              // db-await-in-loop: two members of one fixture
              await setup.db.delete(user).where(eq(user.id, id));
            }
          }
        },
      );
    },
  );
});
