import type { chatRunOnUserChoices } from "@/api/db/schema";

/** Where a member last chose to run their chats, as their archive holds it. */
export const toChatRunOnAccountExport = ({
  lastRunOn,
  organizationId,
  updatedAt,
}: typeof chatRunOnUserChoices.$inferSelect) => ({
  lastRunOn,
  organizationId,
  updatedAt: updatedAt.toISOString(),
});
