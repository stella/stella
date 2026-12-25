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

/** The credentials the DELETE statement returned for the removed row. */
const deletedRow = {
  userConnectionId: connectionId,
  connectorId,
  responseDisposition: "normal",
  accessTokenEncrypted: Buffer.from("deleted-access"),
  accessTokenIv: Buffer.from("iv"),
  refreshTokenEncrypted: null,
  refreshTokenIv: null,
  staticTokenEncrypted: Buffer.from("static"),
  staticTokenIv: Buffer.from("iv"),
  expiresAt: null,
  oauthResourceUrl: null,
  oauthAuthorizationServerUrl: null,
};

const disconnect = async (deletedRows: unknown[]) => {
  const events: string[] = [];
  const recorded: unknown[] = [];
  const chain: Record<string, unknown> = {};
  chain["delete"] = () => chain;
  chain["where"] = () => chain;
  chain["returning"] = async () => {
    events.push("delete");
    return await Promise.resolve(deletedRows);
  };
  chain["insert"] = () => chain;
  chain["values"] = async (row: unknown) => {
    events.push("owe");
    recorded.push(row);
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
    const { answer, events, recorded } = await disconnect([deletedRow]);

    expect(answer).toEqual({ id: connectionId });
    expect(events).toEqual(["delete", "audit", "owe"]);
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
            deletedRow.accessTokenEncrypted.toString("base64"),
          accessTokenIv: deletedRow.accessTokenIv.toString("base64"),
          refreshTokenEncrypted: null,
          refreshTokenIv: null,
          resourceUrl: null,
          authorizationServerUrl: null,
        },
      }),
    ]);
  });

  test("a connection without an access token owes no revocation", async () => {
    const { answer, events } = await disconnect([
      { ...deletedRow, accessTokenEncrypted: null, accessTokenIv: null },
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
