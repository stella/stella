import { Result } from "better-result";
import { describe, expect, test } from "bun:test";

import deleteMcpConnection from "@/api/handlers/mcp-connectors/delete-connection";
import type { ApiRoutePath } from "@/api/http/api-route-types";
import { toSafeId } from "@/api/lib/branded-types";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { withLostCommitEffects } from "@/api/tests/helpers/lost-commit-effects";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";

const organizationId = toSafeId<"organization">("org_1");
const userId = toSafeId<"user">("user_1");
const connectorId = toSafeId<"mcpConnector">("connector_1");
const connectionId = toSafeId<"mcpUserConnection">("connection_1");

/** What the deleting statement returned: the credentials and the connector. */
const removedRow = {
  id: connectionId,
  connectorId,
  organizationId,
  userId,
  responseDisposition: "normal",
  accessTokenEncrypted: Buffer.from("deleted-access"),
  accessTokenIv: Buffer.from("iv"),
  refreshTokenEncrypted: null,
  refreshTokenIv: null,
  authorizationServerUrl: "https://auth.example.test",
  connectorUrl: "https://mcp.example.test",
  connectorAuthType: "oauth2",
  connectorIssuer: "https://auth.example.test",
  connectorConfirmedEndpointOrigins: null,
  reviewApprovedIssuer: null,
  reviewApprovedEndpointOrigins: null,
};

const client = {
  connectorId,
  organizationId,
  authorizationServerUrl: removedRow.authorizationServerUrl,
  clientId: "client",
  clientSecretEncrypted: Buffer.from("client-secret"),
  clientSecretIv: Buffer.from("iv"),
};

const disconnect = async (removedRows: unknown[]) => {
  const events: string[] = [];
  const recorded: unknown[] = [];
  const chain: Record<string, unknown> = {};
  // The authorization clients are the one read beside the deletion.
  chain["select"] = () => ({
    from: () => ({ where: async () => await Promise.resolve([client]) }),
  });
  chain["$with"] = () => ({ as: (deletion: unknown) => deletion });
  chain["with"] = (deletion: unknown) => ({
    select: () => ({
      from: () => ({
        leftJoin: () => ({
          leftJoin: async () => {
            expect(deletion).toBe(chain);
            events.push("delete");
            return await Promise.resolve(removedRows);
          },
        }),
      }),
    }),
  });
  chain["delete"] = () => chain;
  chain["where"] = () => chain;
  chain["returning"] = () => chain;
  chain["insert"] = () => chain;
  chain["values"] = async (rows: unknown[]) => {
    events.push("owe");
    recorded.push(...rows);
    await Promise.resolve();
  };
  const context = asTestRaw<Parameters<typeof deleteMcpConnection.handler>[0]>({
    params: { connectionId },
    safeDb: async (operation: (tx: unknown) => Promise<unknown>) =>
      Result.ok(await operation(chain)),
    session: { activeOrganizationId: organizationId },
    user: { id: userId },
    memberRole: sessionMemberRole("member"),
    recordAuditEvent: async () => {
      events.push("audit");
      await Promise.resolve();
    },
    request: new Request(
      `https://api.example.test/v1/mcp/connections/${connectionId}`,
      { method: "DELETE" },
    ),
    route: "/v1/mcp/connections/:connectionId" satisfies ApiRoutePath,
  });
  // The provider is asked after the commit, which `owed-work.db.test.ts` runs.
  const answer = await withLostCommitEffects(
    async () => await deleteMcpConnection.handler(context),
  );
  return { answer, events, recorded };
};

describe("disconnect with upstream revocation", () => {
  test("records exactly the tokens the delete removed, still encrypted", async () => {
    const { answer, events, recorded } = await disconnect([removedRow]);

    expect(answer).toEqual({ id: connectionId });
    // One transaction holds all three, so their order says nothing.
    expect(events.toSorted()).toEqual(["audit", "delete", "owe"]);
    expect(recorded).toEqual([
      expect.objectContaining({
        kind: "mcp_token_revocation",
        sourceId: connectionId,
        organizationId,
        payload: {
          userId,
          connectionId,
          connectorId,
          accessTokenEncrypted:
            removedRow.accessTokenEncrypted.toString("base64"),
          accessTokenIv: removedRow.accessTokenIv.toString("base64"),
          refreshTokenEncrypted: null,
          refreshTokenIv: null,
          authorization: {
            connectorUrl: removedRow.connectorUrl,
            authorizationServerUrl: removedRow.authorizationServerUrl,
            connectorIssuer: removedRow.connectorIssuer,
            connectorConfirmedEndpointOrigins: null,
            reviewApprovedIssuer: null,
            reviewApprovedEndpointOrigins: null,
            clientId: client.clientId,
            clientSecretEncrypted:
              client.clientSecretEncrypted.toString("base64"),
            clientSecretIv: client.clientSecretIv.toString("base64"),
          },
        },
      }),
    ]);
  });

  test("a connection without an access token owes no revocation", async () => {
    const { answer, events } = await disconnect([
      { ...removedRow, accessTokenEncrypted: null, accessTokenIv: null },
    ]);

    expect(answer).toEqual({ id: connectionId });
    expect(events).toEqual(["delete", "audit"]);
  });

  test("nothing is recorded when no row was deleted", async () => {
    const { answer, events } = await disconnect([]);

    expect(answer).toMatchObject({ code: 404 });
    expect(events).toEqual(["delete"]);
  });
});
