import { toolDefinition } from "@tanstack/ai";
import { panic } from "better-result";
import { and, eq, isNull, or } from "drizzle-orm";
import * as v from "valibot";

import {
  chatSecretTargetSchema,
  REQUEST_SECRET_TOOL_NAME,
  requestSecretInputSchema,
  requestSecretOutputSchema,
  USE_CONNECTOR_SECRET_TOOL_NAME,
} from "@stll/api-contract/chat-secret";

import type { SafeDb } from "@/api/db/safe-db-types";
import {
  mcpConnectorAuthorizationReviews,
  mcpConnectors,
  mcpUserConnections,
} from "@/api/db/schema";
import { consumeChatSecret } from "@/api/handlers/chat/chat-secrets";
import { toTanStackToolSchema } from "@/api/handlers/chat/tools/tanstack-tool-schema";
import type { AuditRecorder } from "@/api/lib/audit-log";
import {
  AUDIT_ACTION,
  AUDIT_RESOURCE_TYPE,
} from "@/api/lib/audit-log.constants";
import { grantThirdPartyOutboundPermit } from "@/api/lib/auth/third-party-outbound-permit";
import type { SafeId } from "@/api/lib/branded-types";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { approvedMcpAuthorizationReview } from "@/api/lib/mcp-upstream/authorization-review";
import { callWithChatSecret } from "@/api/lib/mcp-upstream/chat-secret";
import type { ChatSecretOutboundFetch } from "@/api/lib/mcp-upstream/chat-secret";

const useSecretInputSchema = v.strictObject({
  secretRef: v.pipe(v.string(), v.uuid()),
  target: chatSecretTargetSchema,
  toolName: v.pipe(v.string(), v.minLength(1), v.maxLength(200)),
  arguments: v.record(v.string(), v.unknown()),
});
const useSecretOutputSchema = v.variant("status", [
  v.strictObject({ status: v.literal("completed") }),
  v.strictObject({
    status: v.literal("unavailable"),
    code: v.picklist([
      "reference-unavailable",
      "connector-unavailable",
      "request-failed",
    ]),
    message: v.string(),
    hint: v.string(),
  }),
]);

const preparationFailed = {
  status: "unavailable",
  code: "request-failed",
  message: "Could not prepare the connector request.",
  hint: "No request was sent. Try again later with the same private reference.",
} as const satisfies v.InferOutput<typeof useSecretOutputSchema>;

type SecretToolsScope = {
  safeDb: SafeDb;
  organizationId: SafeId<"organization">;
  userId: SafeId<"user">;
  threadId: SafeId<"chatThread">;
  outboundFetch?: ChatSecretOutboundFetch | undefined;
};

type SecretToolsContext = SecretToolsScope &
  (
    | { purpose: "validation" }
    | { purpose: "run"; recordAuditEvent: AuditRecorder }
  );

export const createSecretTools = (context: SecretToolsContext) => {
  const { safeDb, organizationId, userId, threadId, outboundFetch } = context;
  return {
    [REQUEST_SECRET_TOOL_NAME]: toolDefinition({
      name: REQUEST_SECRET_TOOL_NAME,
      description:
        "Request a credential in a private input card. Use only for a connector the user has enabled that accepts a bearer credential. Name its exact connector slug and explain the purpose. Never request credentials through ask-user or ordinary chat. The result contains an opaque reference, never the value. If declined, continue without it. References last 24 hours and permit eight connector operations; use use_connector_secret to call a tool already known from the connector catalog. Browser login remains manual and the code runner cannot resolve references.",
      inputSchema: toTanStackToolSchema(requestSecretInputSchema),
      outputSchema: toTanStackToolSchema(requestSecretOutputSchema),
    }),
    [USE_CONNECTOR_SECRET_TOOL_NAME]: toolDefinition({
      name: USE_CONNECTOR_SECRET_TOOL_NAME,
      description:
        "Use a provided private reference for its exact MCP connector. Call an allowed tool whose name and arguments are known from the connector catalog. Only completion status is returned; response content remains private. Each operation consumes one use, including failed requests. Only request another credential for reference-unavailable. Follow the returned hint for other failures and never ask the user to paste one into chat. Calls require approval.",
      inputSchema: toTanStackToolSchema(useSecretInputSchema),
      outputSchema: toTanStackToolSchema(useSecretOutputSchema),
    }).server(async ({ secretRef, target, toolName, arguments: args }) => {
      if (context.purpose === "validation") {
        return panic("Validation-only secret tool executed");
      }
      const { recordAuditEvent } = context;
      const rows = await safeDb(async (tx) => {
        const candidates = await tx
          .select({
            id: mcpConnectors.id,
            connectionId: mcpUserConnections.id,
            url: mcpConnectors.url,
            allowedTools: mcpConnectors.allowedTools,
            authType: mcpConnectors.authType,
          })
          .from(mcpConnectors)
          .innerJoin(
            mcpUserConnections,
            and(
              eq(mcpUserConnections.connectorId, mcpConnectors.id),
              eq(mcpUserConnections.organizationId, organizationId),
              eq(mcpUserConnections.userId, userId),
              eq(mcpUserConnections.enabled, true),
            ),
          )
          .leftJoin(
            mcpConnectorAuthorizationReviews,
            and(
              eq(
                mcpConnectorAuthorizationReviews.connectorId,
                mcpConnectors.id,
              ),
              eq(
                mcpConnectorAuthorizationReviews.organizationId,
                organizationId,
              ),
            ),
          )
          .where(
            and(
              eq(mcpConnectors.slug, target.connectorSlug),
              or(
                isNull(mcpConnectors.organizationId),
                eq(mcpConnectors.organizationId, organizationId),
              ),
              approvedMcpAuthorizationReview,
            ),
          )
          .limit(2);
        // An ambiguous slug resolves to no connector.
        if (candidates.length > 1) {
          return [];
        }
        return candidates;
      });
      if (rows.isErr()) {
        return preparationFailed;
      }
      const connector = rows.value.at(0);
      if (!connector || connector.authType !== "bearer") {
        return {
          status: "unavailable" as const,
          code: "connector-unavailable" as const,
          message: "Connector is unavailable",
          hint: "Choose an available bearer connector before calling request_secret.",
        };
      }
      const operationId = Bun.randomUUIDv7();
      const encrypted = await consumeChatSecret({
        safeDb,
        organizationId,
        userId,
        threadId,
        connectorId: connector.id,
        targetConnectionId: connector.connectionId,
        targetUrl: connector.url,
        secretRef,
        recordAuditEvent,
        operation: {
          connectorSlug: target.connectorSlug,
          id: operationId,
          toolName,
        },
      });
      if (encrypted.isErr()) {
        if (
          !HandlerError.is(encrypted.error) ||
          (encrypted.error.code !== "CHAT_SECRET_UNKNOWN" &&
            encrypted.error.code !== "CHAT_SECRET_UNAVAILABLE")
        ) {
          return preparationFailed;
        }
        return {
          status: "unavailable" as const,
          code: "reference-unavailable" as const,
          message: "Private reference is unavailable",
          hint: "Call request_secret for this connector again.",
        };
      }
      const called = await callWithChatSecret({
        encrypted: encrypted.value,
        organizationId,
        userId,
        connectorId: connector.id,
        url: connector.url,
        allowedTools: connector.allowedTools,
        permit: grantThirdPartyOutboundPermit(),
        operation: { toolName, arguments: args },
        outboundFetch,
      });
      const recorded = await safeDb(
        async (tx) =>
          await recordAuditEvent(tx, {
            action: AUDIT_ACTION.EXECUTE,
            resourceType: AUDIT_RESOURCE_TYPE.MCP_GATEWAY_TOOL,
            resourceId: connector.connectionId,
            workspaceId: null,
            metadata: {
              connectorSlug: target.connectorSlug,
              operationId,
              outcome: called.match({
                ok: () => "success",
                err: (reason) =>
                  reason === "unconfirmed" ? "unconfirmed" : "error",
              }),
              phase: "outcome",
              toolKind: "chat_secret",
              toolName,
            },
          }),
      );
      if (called.isErr() && called.error === "unavailable") {
        return {
          status: "unavailable" as const,
          code: "connector-unavailable" as const,
          message: "Connector operation is unavailable.",
          hint: "Check the connector and tool selection before trying again.",
        };
      }
      if (called.isErr() && called.error === "reported-error") {
        return {
          status: "unavailable" as const,
          code: "request-failed" as const,
          message: "The connector reported an error.",
          hint: "Check the connector for the result before trying again. Do not retry automatically.",
        };
      }
      if (recorded.isErr() || called.isErr()) {
        return {
          status: "unavailable" as const,
          code: "request-failed" as const,
          message: "Could not confirm the connector request outcome.",
          hint: "Check the connector for the result before trying again. Do not retry automatically.",
        };
      }
      return { status: "completed" as const };
    }),
  };
};
