import { publicSiteUrl } from "@stll/api-contract/public-site";

/** The one source of setup steps for connecting an assistant or agent: the
 *  copied agent instructions point here, and so do the manual guide links. */
export const GUIDE_URL = publicSiteUrl("connectAiAssistantDocs");

// The setup guide is in English in every locale.
export const GUIDE_HEADING = "Instructions for AI apps";

/** Heading anchors on the setup guide, the single source of the steps. */
export const GUIDE_ANCHOR = {
  agent: `#${GUIDE_HEADING.toLowerCase().replaceAll(" ", "-")}`,
  claude: "#connect-claude",
  generic: "#connect-your-assistant",
} as const;

export const guideInstructions = (mcpUrl: string) => ({
  guideHeading: GUIDE_HEADING,
  guideUrl: `${GUIDE_URL}${GUIDE_ANCHOR.agent}`,
  mcpUrl,
});
