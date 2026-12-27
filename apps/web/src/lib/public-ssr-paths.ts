import { createPathMatcher } from "@stll/ssr-kit";

import { isPublicKnowledgeEnabled } from "@/lib/knowledge/public-knowledge-launch";

// Knowledge readable without an account renders on the server: a page whose
// route declares `APP_FRAME_SCOPE.published` in full, every other page as the
// loading view it shows until the visitor is known.
export const isPublicSsrPath = createPathMatcher([
  { type: "subtree", path: "/law" },
  ...(isPublicKnowledgeEnabled()
    ? [{ type: "subtree", path: "/knowledge" } as const]
    : []),
]);
