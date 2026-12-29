import { authorizedMcpContextForTest as contextForMode } from "@/api/mcp/write-tool-authority";

const defaultSurface = contextForMode("default");
export { contextForMode, defaultSurface as authorizedMcpContextForTest };
