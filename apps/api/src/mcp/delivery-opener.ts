import type { DeliveryOpener } from "@/api/lib/file-delivery/reader-rights";
import type { McpRequestContext } from "@/api/mcp/context";
import { mcpMemberAuthority } from "@/api/mcp/effective-authority";

/** A tool call opens a delivery with its credential's own authority. */
export const mcpDeliveryOpener = (
  context: Pick<
    McpRequestContext,
    | "billingAccess"
    | "chatTurn"
    | "credentialPermissions"
    | "grantedScopes"
    | "memberRole"
  >,
) =>
  ({
    type: "request",
    authority: mcpMemberAuthority(context),
    // The chat projection always sets `chatTurn`; the transport never does.
    scopes: context.chatTurn === undefined ? context.grantedScopes : null,
  }) as const satisfies DeliveryOpener;
