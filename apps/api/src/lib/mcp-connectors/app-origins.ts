import { getAppBaseUrl } from "@/api/lib/mcp-connectors/app-urls";

/** The origins this deployment's own pages are served from. */
export const getAppOrigins = (): ReadonlySet<string> =>
  new Set([new URL(getAppBaseUrl()).origin]);
