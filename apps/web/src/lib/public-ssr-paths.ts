import { createPathMatcher } from "@stll/ssr-kit";

import { isPublicKnowledgeEnabled } from "@/lib/knowledge/public-knowledge-launch";

// Knowledge readable without an account renders on the server: a published
// entry in full, every other page as the skeleton it shows until the visitor
// is known.
export const isPublicSsrPath = createPathMatcher([
  { type: "subtree", path: "/law" },
  ...(isPublicKnowledgeEnabled()
    ? [{ type: "subtree", path: "/knowledge" } as const]
    : []),
]);
