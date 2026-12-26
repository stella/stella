import type { agentSkillLawMemberSettings } from "@/api/db/schema";

/** Whether their computer writes law suggestions, as a member's archive holds it. */
export const toLawSuggestionAnswerExport = ({
  answer,
  answeredAt,
  lastRunAt,
  organizationId,
  pausedUntil,
  updatedAt,
}: typeof agentSkillLawMemberSettings.$inferSelect) => ({
  answer,
  answeredAt: answeredAt.toISOString(),
  lastRunAt: lastRunAt?.toISOString() ?? null,
  organizationId,
  pausedUntil: pausedUntil?.toISOString() ?? null,
  updatedAt: updatedAt.toISOString(),
});
