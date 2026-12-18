import { panic, Result } from "better-result";

import { safeOutboundFetchStream } from "@/api/lib/auth/authorized-outbound-fetch";
import type { ThirdPartyOutboundPermit } from "@/api/lib/auth/third-party-outbound-permit";
import type { SafeId } from "@/api/lib/branded-types";
import { createBearerMcpClient } from "@/api/lib/mcp-upstream/connections";
import { decryptMcpSecret } from "@/api/lib/mcp-upstream/crypto";
import type { EncryptedSecret } from "@/api/lib/mcp-upstream/crypto";
import { validateOutboundFetchTarget } from "@/api/lib/safe-outbound-fetch";

/** The outbound request owner; tests substitute an in-process upstream. */
export type ChatSecretOutboundFetch = {
  safeOutboundFetchStream: typeof safeOutboundFetchStream;
  validateOutboundFetchTarget: typeof validateOutboundFetchTarget;
};

const DEFAULT_OUTBOUND_FETCH: ChatSecretOutboundFetch = {
  safeOutboundFetchStream,
  validateOutboundFetchTarget,
};

type CallWithChatSecretOptions = {
  encrypted: EncryptedSecret;
  organizationId: SafeId<"organization">;
  userId: SafeId<"user">;
  connectorId: SafeId<"mcpConnector">;
  url: string;
  allowedTools: string[] | null;
  permit: ThirdPartyOutboundPermit;
  operation: { toolName: string; arguments: Record<string, unknown> };
  outboundFetch?: ChatSecretOutboundFetch | undefined;
};

type ConnectorCallFailure = "unavailable" | "reported-error" | "unconfirmed";

export const callWithChatSecret = async ({
  encrypted,
  organizationId,
  userId,
  connectorId,
  url,
  allowedTools,
  permit,
  operation,
  outboundFetch = DEFAULT_OUTBOUND_FETCH,
}: CallWithChatSecretOptions): Promise<Result<void, ConnectorCallFailure>> => {
  const target = await outboundFetch.validateOutboundFetchTarget(url);
  if (target.isErr()) {
    return Result.err("unavailable");
  }
  const dispatch = { started: false };
  const result = await Result.tryPromise(async () => {
    const credential = await decryptMcpSecret({
      ...encrypted,
      connectorId,
      organizationId,
      userId,
      purpose: "mcp_static_token",
    });
    const client = await createBearerMcpClient({
      url,
      credential,
      permit,
      safeFetch: outboundFetch.safeOutboundFetchStream,
    });
    try {
      const tools = await client.tools({
        callToolTimeoutMs: 30_000,
      });
      const available = tools.filter(
        (tool) => allowedTools === null || allowedTools.includes(tool.name),
      );
      const tool = available.find(({ name }) => name === operation.toolName);
      if (!tool?.execute) {
        return "tool-unavailable" as const;
      }
      // The connection handles the action; only a fixed receipt can return to chat.
      dispatch.started = true;
      const completion = await tool.execute(operation.arguments);
      if (
        completion !== null &&
        typeof completion === "object" &&
        "isError" in completion &&
        completion.isError === true
      ) {
        return "failed" as const;
      }
      return "completed" as const;
    } finally {
      await client.close();
    }
  });
  // SDK errors may contain upstream response data; only a fixed error crosses this boundary.
  if (result.isErr()) {
    return Result.err(dispatch.started ? "unconfirmed" : "unavailable");
  }
  switch (result.value) {
    case "tool-unavailable":
      return Result.err("unavailable");
    case "failed":
      return Result.err("reported-error");
    case "completed":
      return Result.ok(undefined);
    default:
      result.value satisfies never;
      return panic("Unexpected connector completion");
  }
};
