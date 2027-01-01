import { panic } from "better-result";
import { and, eq, or } from "drizzle-orm";

import {
  type ChatToolGrantScope,
  type ConnectorGrantCoverage,
  isGrantableChatTool,
} from "@stll/api-contract/chat-tool-grants";

import type { Transaction } from "@/api/db/root";
import type { SafeDb } from "@/api/db/safe-db-types";
import {
  chatToolGrants,
  MCP_CONNECTION_WRITE_POLICY,
  type McpConnectionWritePolicy,
  mcpConnectorAuthorizationReviews,
  mcpConnectors,
  mcpUserConnections,
} from "@/api/db/schema";
import { markChatToolExecutionGranted } from "@/api/handlers/chat/tools/chat-tool-execution-audit";
import type { LoadedExternalMcpConnector } from "@/api/handlers/chat/tools/external-mcp-tools";
import {
  copyChatToolPolicy,
  getChatToolPolicy,
} from "@/api/handlers/chat/tools/tool-policy";
import type { SafeId } from "@/api/lib/branded-types";
import type { ChatTool, ChatToolMap } from "@/api/lib/chat/chat-tool-types";
import { readBounded } from "@/api/lib/db/read-bounded";
import { LIMITS } from "@/api/lib/limits";
import { readCachedMcpTools } from "@/api/lib/mcp-upstream/cached-tools";
import { connectionSuppliesTools } from "@/api/lib/mcp-upstream/connections";
import {
  dynamicToolNamespacePrefix,
  isExternalMcpToolName,
  namespaceMcpToolName,
  sanitizeToolNamePart,
} from "@/api/lib/mcp-upstream/namespace";

/**
 * Bound on the grants that apply in one conversation. Grants exist only for
 * approval-gated built-in tools and installed connectors, once per scope, so
 * the `always` grants plus one conversation's grants stay far below it.
 */
const CHAT_TOOL_GRANTS_MAX = 500;

type StoredGrantScope = {
  id: SafeId<"chatToolGrant">;
  scope: ChatToolGrantScope;
  chatThreadId: SafeId<"chatThread"> | null;
};

/** A grant on one of stella's own steps, by its name. */
type StoredStepGrant = StoredGrantScope & {
  toolName: string;
  mcpConnectorId: null;
  mcpConnectorToolNamespace: null;
  mcpConnectorName: null;
  mcpConnectorCovers: null;
};

/** A grant on the tools of one connected service. */
type StoredConnectorGrant = StoredGrantScope & {
  toolName: null;
  mcpConnectorId: SafeId<"mcpConnector">;
  /** Sanitized connector slug its tool names carry. */
  mcpConnectorToolNamespace: string;
  /** The connector's name as people read it. */
  mcpConnectorName: string;
  /** What the grant covers of the connector while the user's connection keeps
   *  its present setting; null without a connection. */
  mcpConnectorCovers: Exclude<ConnectorGrantCoverage, "nothing"> | null;
};

export type StoredChatToolGrant = StoredStepGrant | StoredConnectorGrant;

type StoredGrantRow = StoredGrantScope & {
  toolName: string | null;
  mcpConnectorId: SafeId<"mcpConnector"> | null;
  mcpConnectorSlug: string | null;
  mcpConnectorName: string | null;
  writePolicy: McpConnectionWritePolicy | null;
};

/** The row's one subject: the table's check allows a step or a connector,
 *  never both, and a connector takes its grants along when it is deleted. */
const storedGrantOf = ({
  id,
  scope,
  chatThreadId,
  toolName,
  mcpConnectorId,
  mcpConnectorSlug,
  mcpConnectorName,
  writePolicy,
}: StoredGrantRow): StoredChatToolGrant => {
  if (toolName !== null) {
    return {
      id,
      scope,
      chatThreadId,
      toolName,
      mcpConnectorId: null,
      mcpConnectorToolNamespace: null,
      mcpConnectorName: null,
      mcpConnectorCovers: null,
    };
  }
  if (
    mcpConnectorId === null ||
    mcpConnectorSlug === null ||
    mcpConnectorName === null
  ) {
    return panic("A stored chat tool grant names neither a step nor a service");
  }
  return {
    id,
    scope,
    chatThreadId,
    toolName: null,
    mcpConnectorId,
    mcpConnectorToolNamespace: sanitizeToolNamePart(mcpConnectorSlug),
    mcpConnectorName,
    mcpConnectorCovers:
      writePolicy === null ? null : storedConnectorCoverage(writePolicy),
  };
};

/** What a stored grant covers of a service, by the connection's setting. */
const storedConnectorCoverage = (writePolicy: McpConnectionWritePolicy) =>
  writePolicy === MCP_CONNECTION_WRITE_POLICY.allowWrites
    ? "everything"
    : "reading";

type StoredGrantsOf = {
  chatThreadId: SafeId<"chatThread"> | null;
  organizationId: SafeId<"organization">;
  userId: SafeId<"user">;
};

/**
 * The user's `always` grants, plus the grants given in one conversation when
 * the caller names it.
 */
export const readChatToolGrants = async (
  tx: Transaction,
  { chatThreadId, organizationId, userId }: StoredGrantsOf,
): Promise<StoredChatToolGrant[]> => {
  const read = await readBounded(
    tx
      .select({
        id: chatToolGrants.id,
        scope: chatToolGrants.scope,
        chatThreadId: chatToolGrants.chatThreadId,
        toolName: chatToolGrants.toolName,
        mcpConnectorId: chatToolGrants.mcpConnectorId,
        mcpConnectorSlug: mcpConnectors.slug,
        mcpConnectorName: mcpConnectors.displayName,
        writePolicy: mcpUserConnections.writePolicy,
      })
      .from(chatToolGrants)
      .leftJoin(
        mcpConnectors,
        eq(mcpConnectors.id, chatToolGrants.mcpConnectorId),
      )
      .leftJoin(
        mcpUserConnections,
        and(
          eq(mcpUserConnections.connectorId, chatToolGrants.mcpConnectorId),
          eq(mcpUserConnections.organizationId, organizationId),
          eq(mcpUserConnections.userId, userId),
        ),
      )
      .where(
        and(
          eq(chatToolGrants.organizationId, organizationId),
          eq(chatToolGrants.userId, userId),
          or(
            eq(chatToolGrants.scope, "always"),
            chatThreadId === null
              ? undefined
              : eq(chatToolGrants.chatThreadId, chatThreadId),
          ),
        ),
      ),
    CHAT_TOOL_GRANTS_MAX,
  );
  if (read.type === "overflow") {
    return panic("Stored chat tool grants exceed their per-conversation bound");
  }
  return read.rows.map(storedGrantOf);
};

export const loadChatToolGrants = async ({
  safeDb,
  ...of
}: StoredGrantsOf & { safeDb: SafeDb }) =>
  await safeDb(async (tx) => await readChatToolGrants(tx, of));

export type ChatToolGrantSubjectResolution =
  | { type: "tool"; toolName: string }
  | { type: "mcp-connector"; connectorId: SafeId<"mcpConnector"> }
  | { type: "not-grantable" };

/**
 * The connector each exposed external tool name belongs to. A name two
 * connectors expose maps to null: it belongs to neither for a grant.
 */
const exposedToolConnectors = (
  externalConnectors: readonly LoadedExternalMcpConnector[],
): Map<string, LoadedExternalMcpConnector | null> => {
  const owners = new Map<string, LoadedExternalMcpConnector | null>();
  for (const connector of externalConnectors) {
    for (const exposedToolName of connector.exposedToolNames) {
      const owner = owners.get(exposedToolName);
      owners.set(
        exposedToolName,
        owner === undefined || owner?.connectorId === connector.connectorId
          ? connector
          : null,
      );
    }
  }
  return owners;
};

/**
 * What a grant given on one of a connection's tools covers of the service:
 * everything where the connection allows writes, else the tools the service
 * declares read-only, so nothing where this tool is not one of them.
 */
const connectorGrantCoverage = ({
  toolIsReadOnly,
  writePolicy,
}: {
  toolIsReadOnly: boolean;
  writePolicy: McpConnectionWritePolicy;
}): ConnectorGrantCoverage => {
  const covers = storedConnectorCoverage(writePolicy);
  return covers === "reading" && !toolIsReadOnly ? "nothing" : covers;
};

/**
 * What a grant for `toolName` covers. Only a name in the external connector
 * namespace that exactly one loaded connector exposes is covered through that
 * connector; such a name is never covered by name. Any other tool is covered
 * by its name, and what a connector advertises upstream never matters. Tools
 * whose grant policy is not grantable — including non-read-only external tools
 * when the connection's write policy is `ask_before_writing` or `read_only` —
 * resolve to `not-grantable`.
 */
export const resolveChatToolGrantSubject = ({
  externalConnectors,
  toolName,
}: {
  externalConnectors: readonly LoadedExternalMcpConnector[];
  toolName: string;
}): ChatToolGrantSubjectResolution => {
  if (!isGrantableChatTool(toolName)) {
    return { type: "not-grantable" };
  }
  if (!isExternalMcpToolName(toolName)) {
    return { type: "tool", toolName };
  }
  const owner = exposedToolConnectors(externalConnectors).get(toolName);
  if (owner === undefined || owner === null) {
    return { type: "not-grantable" };
  }
  const covers = connectorGrantCoverage({
    toolIsReadOnly: owner.readOnlyExposedToolNames?.includes(toolName) === true,
    writePolicy:
      owner.writePolicy ?? MCP_CONNECTION_WRITE_POLICY.askBeforeWriting,
  });
  return covers === "nothing"
    ? { type: "not-grantable" }
    : { type: "mcp-connector", connectorId: owner.connectorId };
};

/**
 * The installed connector an external tool name belongs to, for storing a
 * grant outside a turn (where no connector tools are loaded). Names carry the
 * sanitized connector slug as their second segment; a name that matches no
 * connector, or more than one, resolves to null and stays per-call.
 */
export const resolveExternalMcpGrantConnectorId = ({
  connectors,
  toolName,
}: {
  connectors: readonly { id: SafeId<"mcpConnector">; slug: string }[];
  toolName: string;
}): SafeId<"mcpConnector"> | null => {
  const matches = connectors.filter((connector) =>
    toolName.startsWith(
      `${dynamicToolNamespacePrefix("external_mcp")}${sanitizeToolNamePart(connector.slug)}__`,
    ),
  );
  return matches.length === 1 ? (matches[0]?.id ?? null) : null;
};

/** The stored grant that covers `subject`, if any. */
const coveringGrant = ({
  grants,
  subject,
}: {
  grants: readonly StoredChatToolGrant[];
  subject: ChatToolGrantSubjectResolution;
}): StoredChatToolGrant | undefined => {
  switch (subject.type) {
    case "not-grantable":
      return undefined;
    case "tool":
      return grants.find((grant) => grant.toolName === subject.toolName);
    case "mcp-connector":
      return grants.find(
        (grant) => grant.mcpConnectorId === subject.connectorId,
      );
    default:
      subject satisfies never;
      return panic("Unhandled chat tool grant subject");
  }
};

const withoutApprovalGate = (toolDefinition: ChatTool): ChatTool => {
  const { needsApproval: _needsApproval, ...clone } = toolDefinition;
  // The clone keeps the registered policy, so anonymization and subagent
  // projection still treat it as the approval-gated kind it is.
  copyChatToolPolicy(toolDefinition, clone);
  return clone;
};

const clearApprovalGate = (toolDefinition: {
  needsApproval?: boolean | undefined;
}): void => {
  toolDefinition.needsApproval = undefined;
};

/**
 * The approval decision for this request: an approval-gated tool runs without
 * a prompt only when a stored grant covers it and its grant policy allows a
 * grant. Everything else keeps the gate it was registered with, and so does a
 * tool named in `answeredApprovalToolNames`: the engine resumes an answered
 * approval only for a tool that still asks, so a grant stored while its card
 * waited covers that tool's calls from the next request on.
 *
 * Built-in tools are replaced by ungated clones so a shared definition is
 * never changed. External connector tools are created for this request and
 * are the same objects the connector source executes, so their gate is
 * removed in place; a clone would leave the executing object gated.
 */
export const applyChatToolGrants = ({
  answeredApprovalToolNames,
  externalConnectors,
  grants,
  tools,
}: {
  /** Tools whose awaited approvals this request answers. */
  answeredApprovalToolNames: ReadonlySet<string>;
  externalConnectors: readonly LoadedExternalMcpConnector[];
  grants: readonly StoredChatToolGrant[];
  tools: ChatToolMap;
}): ChatToolMap => {
  if (grants.length === 0) {
    return tools;
  }
  return Object.fromEntries(
    Object.entries(tools).map(([name, toolDefinition]) => [
      name,
      toolDefinition === undefined || answeredApprovalToolNames.has(name)
        ? toolDefinition
        : withGrantDecision({
            externalConnectors,
            grants,
            name,
            toolDefinition,
          }),
    ]),
  );
};

const withGrantDecision = ({
  externalConnectors,
  grants,
  name,
  toolDefinition,
}: {
  externalConnectors: readonly LoadedExternalMcpConnector[];
  grants: readonly StoredChatToolGrant[];
  name: string;
  toolDefinition: ChatTool;
}): ChatTool => {
  const subject = resolveChatToolGrantSubject({
    externalConnectors,
    toolName: name,
  });
  const grant = getChatToolPolicy(toolDefinition).needsApproval
    ? coveringGrant({ grants, subject })
    : undefined;
  if (grant === undefined) {
    return toolDefinition;
  }
  // The execution audit reads this to record the call as granted.
  markChatToolExecutionGranted(toolDefinition, grant.id);
  if (subject.type === "mcp-connector") {
    clearApprovalGate(toolDefinition);
    return toolDefinition;
  }
  return withoutApprovalGate(toolDefinition);
};

/**
 * What a grant for `toolName` covers outside a turn, where no connector tools
 * are loaded: the tool itself, or the connector whose namespace the name
 * carries, where this user's connection to it supplies tools. Null when the
 * name cannot hold a grant.
 */
export const resolveStoredGrantSubject = async ({
  organizationId,
  toolName,
  tx,
  userId,
}: {
  organizationId: SafeId<"organization">;
  toolName: string;
  tx: Transaction;
  userId: SafeId<"user">;
}): Promise<
  | { type: "tool"; toolName: string }
  | {
      type: "mcp-connector";
      connectorId: SafeId<"mcpConnector">;
      covers: Exclude<ConnectorGrantCoverage, "nothing">;
    }
  | null
> => {
  if (!isGrantableChatTool(toolName)) {
    return null;
  }
  if (!isExternalMcpToolName(toolName)) {
    return { type: "tool", toolName };
  }
  const connectors = await readBounded(
    tx
      .select({
        id: mcpConnectors.id,
        slug: mcpConnectors.slug,
        writePolicy: mcpUserConnections.writePolicy,
        cachedTools: mcpUserConnections.cachedTools,
      })
      .from(mcpUserConnections)
      .innerJoin(
        mcpConnectors,
        eq(mcpConnectors.id, mcpUserConnections.connectorId),
      )
      .leftJoin(
        mcpConnectorAuthorizationReviews,
        and(
          eq(mcpConnectorAuthorizationReviews.connectorId, mcpConnectors.id),
          eq(mcpConnectorAuthorizationReviews.organizationId, organizationId),
        ),
      )
      .where(
        and(
          eq(mcpUserConnections.organizationId, organizationId),
          eq(mcpUserConnections.userId, userId),
          connectionSuppliesTools,
        ),
      ),
    LIMITS.mcpGatewayConnectorsMax,
  );
  // A truncated list could name the wrong owner, so no grant is resolved.
  if (connectors.type === "overflow") {
    return null;
  }
  const connectorId = resolveExternalMcpGrantConnectorId({
    connectors: connectors.rows,
    toolName,
  });
  if (connectorId === null) {
    return null;
  }
  const matched = connectors.rows.find((row) => row.id === connectorId);
  if (!matched) {
    return null;
  }
  const cachedMatches = readCachedMcpTools(matched.cachedTools).filter(
    (cached) =>
      cached.exposedName === toolName ||
      namespaceMcpToolName({
        connectorSlug: matched.slug,
        toolName: cached.rawName,
      }) === toolName,
  );
  const covers = connectorGrantCoverage({
    // Fail closed if no cached entry matches or if any colliding entry is not
    // explicitly marked readOnlyHint: true.
    toolIsReadOnly:
      cachedMatches.length > 0 &&
      cachedMatches.every((cached) => cached.readOnlyHint === true),
    writePolicy: matched.writePolicy,
  });
  return covers === "nothing"
    ? null
    : { type: "mcp-connector", connectorId, covers };
};

/**
 * What a grant given now on `toolName` would cover of the service it belongs
 * to, by the rule that stores the grant; nothing for any other tool.
 */
export const readConnectorGrantCoverage = async (
  options: Parameters<typeof resolveStoredGrantSubject>[0],
): Promise<ConnectorGrantCoverage> => {
  const subject = isExternalMcpToolName(options.toolName)
    ? await resolveStoredGrantSubject(options)
    : null;
  return subject?.type === "mcp-connector" ? subject.covers : "nothing";
};
