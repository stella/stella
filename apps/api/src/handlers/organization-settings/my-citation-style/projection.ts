import type { citationStyleUserChoices } from "@/api/db/schema";

/** A member's own citation style, as their account archive holds it. */
export const toCitationStyleAccountExport = ({
  organizationId,
  style,
  updatedAt,
}: typeof citationStyleUserChoices.$inferSelect) => ({
  organizationId,
  style,
  updatedAt: updatedAt.toISOString(),
});
