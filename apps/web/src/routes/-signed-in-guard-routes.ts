import { isPublicKnowledgeEnabled } from "@/lib/knowledge/public-knowledge-launch";

/**
 * Knowledge keeps the signed-in routes' guard until it is readable without
 * an account.
 */
export const isKnowledgeSignedInOnly = () => !isPublicKnowledgeEnabled();

/** Whether the route runs the signed-in frame's guard (loadProtectedContext). */
export const runsSignedInGuard = (routeId: string) =>
  routeId === "/_protected" ||
  (routeId === "/knowledge" && isKnowledgeSignedInOnly());
