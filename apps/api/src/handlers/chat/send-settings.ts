import { eq } from "drizzle-orm";

import {
  ANSWER_LANGUAGE_OF_QUESTION,
  isChatAnswerLanguage,
} from "@stll/locales";
import type { ChatAnswerLanguage } from "@stll/locales";

import { organization } from "@/api/db/auth-schema";
import { organizationSettings } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import type { SafeId } from "@/api/lib/branded-types";
import {
  chatAnswerLanguageSql,
  memoryInAnswersSql,
} from "@/api/lib/db/account-row";

type OrganizationSettingsRow = typeof organizationSettings.$inferSelect;

/** What one send reads about the organization and the sender, live. */
export type ChatSendSettings = {
  aiInstructions: string;
  practiceJurisdictions:
    OrganizationSettingsRow["practiceJurisdictions"] | undefined;
  /** The sender's "Use memory in answers"; off for an account not visible. */
  memoryInAnswers: boolean;
  /** Only a listed value: anything else is the language of the question. */
  chatAnswerLanguage: ChatAnswerLanguage;
};

/**
 * The organization's chat settings and the sender's own, in one statement:
 * the organization row always exists, so the sender's settings come back
 * even before the organization has saved any settings of its own. Read live,
 * not from the cached session, so a change holds from the next message on
 * every device.
 */
export const readChatSendSettings = async (
  tx: Pick<Transaction, "select">,
  {
    organizationId,
    userId,
  }: { organizationId: SafeId<"organization">; userId: SafeId<"user"> },
): Promise<ChatSendSettings> => {
  const rows = await tx
    .select({
      aiInstructions: organizationSettings.aiInstructions,
      practiceJurisdictions: organizationSettings.practiceJurisdictions,
      memoryInAnswers: memoryInAnswersSql(userId),
      chatAnswerLanguage: chatAnswerLanguageSql(userId),
    })
    .from(organization)
    .leftJoin(
      organizationSettings,
      eq(organizationSettings.organizationId, organization.id),
    )
    .where(eq(organization.id, organizationId))
    .limit(1);
  const row = rows.at(0);
  const chatAnswerLanguage: unknown = row?.chatAnswerLanguage;
  return {
    aiInstructions: row?.aiInstructions ?? "",
    practiceJurisdictions: row?.practiceJurisdictions ?? undefined,
    memoryInAnswers: row?.memoryInAnswers === true,
    chatAnswerLanguage: isChatAnswerLanguage(chatAnswerLanguage)
      ? chatAnswerLanguage
      : ANSWER_LANGUAGE_OF_QUESTION,
  };
};
