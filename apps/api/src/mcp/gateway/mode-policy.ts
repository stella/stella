import type { McpMode } from "@/api/mcp/constants";
import type { McpRequestContext } from "@/api/mcp/context";

/** The one surface an agent run reaches stella on (`LOCAL_RUN_MCP_MODE`). */
export const AGENT_RUN_SURFACE = "default" satisfies McpMode;
export type AgentRunSurface = typeof AGENT_RUN_SURFACE;

export const SKILL_TOOL_SCOPE = "stella:skills";
export const EXTERNAL_MCP_SCOPE = "stella:external_mcps";

/**
 * External connector tools (and, for any other credential, skill tools)
 * require the advanced surface.
 */
export const modeAllowsGatewayTools = (mode: McpMode): boolean =>
  mode === "advanced";

/** The credential facts that decide which tools a session is served. */
export type McpToolSession = Pick<McpRequestContext, "sessionCredentialType">;

/**
 * An agent run (a coding agent on the member's computer or in the agent
 * sandbox) presents a short-lived, user-attributed token minted by stella
 * itself (`mcp/agent-run-token.ts`).
 */
export const isAgentRunSession = ({
  sessionCredentialType,
}: McpToolSession): boolean => sessionCredentialType === "agent_run";

/** Where one session reaches stella: the audience and its credential. */
export type McpToolAudience = { mode: McpMode; session: McpToolSession };

type McpToolServing = {
  /** Whether the audience's own projection lists the tool. */
  listed: boolean;
  /** The surface that also serves it to an agent run. */
  agentRunSurface: AgentRunSurface | undefined;
};

/**
 * Whether a tool is served to this credential on this surface: the surface
 * lists it for everyone, or the tool declares that surface for agent runs and
 * the credential is one. Listing, calls, scope hints and feature checks all
 * resolve a tool through here (static tools by way of
 * `getServedMcpToolDefinition`). It grants no scope: the credential still
 * needs the tool's own.
 */
export const isToolServed = (
  { listed, agentRunSurface }: McpToolServing,
  { mode, session }: McpToolAudience,
): boolean =>
  listed || (agentRunSurface === mode && isAgentRunSession(session));

/**
 * Skill tools are served on the advanced surface, and on the default surface
 * to an agent run: the run reaches stella on the default surface (so it gets
 * none of the capability executors only the advanced surface lists), and its
 * skills are what lets it follow the member's methods as a cloud chat does.
 * External connector tools stay advanced-only.
 */
export const modeAllowsSkillTools = (
  mode: McpMode,
  session: McpToolSession,
): boolean =>
  isToolServed(
    {
      listed: modeAllowsGatewayTools(mode),
      agentRunSurface: AGENT_RUN_SURFACE,
    },
    { mode, session },
  );

/**
 * An agent run gets the skills shipped with stella as tools too, since its
 * harness finds a skill by its tool's description. Other clients read them as
 * resources, as before.
 */
export const servesBuiltInSkillTools = (session: McpToolSession): boolean =>
  isAgentRunSession(session);
