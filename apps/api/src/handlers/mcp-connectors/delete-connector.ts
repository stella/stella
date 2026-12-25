import { Result } from "better-result";
import * as v from "valibot";

import { mcpConnectorRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { removeMcpConnector } from "@/api/lib/mcp-upstream/connector-removal";

const routeParams = v.object({
  slug: v.pipe(v.string(), v.minLength(1), v.maxLength(80)),
});

const config = {
  effect: "write",
  contract: "patch",
  permissions: { organizationSettings: ["update"] },
  accountAccess: ACCOUNT_ACCESS.accountControl,
  realtime: mcpConnectorRealtimeUpdates,
  mcp: { type: "internal", reason: "mcp_transport" },
  params: routeParams,
  aggregateMutation: {
    type: "independent",
    reason:
      "Serialized inside removeMcpConnector via withAggregateTransaction and withAggregateLock on mcpConnector.",
  },
} satisfies HandlerConfig;

const deleteMcpConnector = createSafeRootHandler(
  config,
  async function* ({ params: { slug }, session, recordAuditEvent }) {
    const removed = yield* Result.await(
      Result.tryPromise({
        try: async () =>
          await removeMcpConnector({
            organizationId: session.activeOrganizationId,
            slug,
            recordAuditEvent,
          }),
        catch: (cause) =>
          new HandlerError({
            status: 500,
            message: "The MCP connector could not be removed",
            cause,
          }),
      }),
    );
    if (removed === null) {
      return Result.err(
        new HandlerError({
          status: 404,
          message: "Custom MCP connector not found",
        }),
      );
    }
    return Result.ok(removed);
  },
);

export default deleteMcpConnector;
