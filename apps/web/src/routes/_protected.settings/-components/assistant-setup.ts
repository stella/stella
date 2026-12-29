import { publicSiteUrl } from "@stll/api-contract/public-site";

/** The one source of setup steps for connecting an assistant or agent: the
 *  copied agent instructions point here, and so do the manual guide links. */
export const GUIDE_URL = publicSiteUrl("connectAiAssistantDocs");

/** Heading anchors on the setup guide, the single source of the steps. */
export const GUIDE_ANCHOR = {
  agent: "#instructions-for-ai-agents",
  claude: "#connect-claude",
  generic: "#connect-your-assistant",
} as const;
