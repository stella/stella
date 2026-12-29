import type { McpMode } from "@/api/mcp/constants";
import { templateSkillReader } from "@/api/mcp/gateway/skill-prompts";
import { authorizedMcpContextForTest } from "@/api/mcp/write-tool-authority";

const contextForMode = (mode: McpMode) =>
  authorizedMcpContextForTest(templateSkillReader, mode);
const defaultSurface = contextForMode("default");
export { contextForMode, defaultSurface as authorizedMcpContextForTest };
