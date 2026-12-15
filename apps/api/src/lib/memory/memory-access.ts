import { eq, exists, sql } from "drizzle-orm";

import { CHAT_THREAD_CONTEXT_MODE } from "@stll/api-contract/chat-thread-shares";

import {
  chatThreads,
  chatThreadShares,
  organizationSettings,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { resolveFeatureAccess } from "@/api/lib/auth/feature-access/context";
import type { SafeId } from "@/api/lib/branded-types";
import { personalContextAllowed } from "@/api/lib/chat/thread-context-mode";
import { readMemoryInAnswers } from "@/api/lib/db/account-row";
import { isFeatureDeployed } from "@/api/lib/feature-access/deployment";
import {
  AI_MEMORY_FEATURE_ID,
  FEATURE_REGISTRY,
} from "@/api/lib/feature-access/registry";
import { brandPersistedUserId } from "@/api/lib/safe-id-boundaries";

type OrganizationMemoryExtractionConsentOptions = {
  tx: Pick<Transaction, "select">;
  organizationId: SafeId<"organization">;
};

export type OrganizationMemoryExtractionConsent =
  { enabled: true; enabledAt: Date } | { enabled: false; enabledAt: null };

export const resolveOrganizationMemoryExtractionConsent = async ({
  tx,
  organizationId,
}: OrganizationMemoryExtractionConsentOptions): Promise<OrganizationMemoryExtractionConsent> => {
  const settings = (
    await tx
      .select({
        enabled: organizationSettings.memoryExtractionEnabled,
        enabledAt: organizationSettings.memoryExtractionEnabledAt,
      })
      .from(organizationSettings)
      .where(eq(organizationSettings.organizationId, organizationId))
      .limit(1)
  ).at(0);

  if (settings?.enabled === true && settings.enabledAt !== null) {
    return { enabled: true, enabledAt: settings.enabledAt };
  }
  return { enabled: false, enabledAt: null };
};

type ThreadMemoryAccessOptions = {
  tx: Pick<Transaction, "select">;
  threadId: SafeId<"chatThread">;
  userId?: SafeId<"user">;
};

export type ThreadMemoryExtractionAccess =
  | { enabled: true; consentEnabledAt: Date }
  | { enabled: false; consentEnabledAt: null };

/**
 * Whether what is written into a thread now may become memory, plus the active
 * organization consent timestamp that messages must not predate: the feature is
 * deployed and enabled for the writer, the writer keeps "Use memory in answers"
 * on, the organization has opted into memory extraction, and the thread is
 * shared with no one (a shared thread's content is everyone's it is shared
 * with, never one person's memory). Every message insert and compaction
 * checkpoint asks here.
 */
export const resolveThreadMemoryExtractionAccess = async ({
  tx,
  threadId,
  userId,
}: ThreadMemoryAccessOptions): Promise<ThreadMemoryExtractionAccess> => {
  if (!isFeatureDeployed(FEATURE_REGISTRY, AI_MEMORY_FEATURE_ID)) {
    return { enabled: false, consentEnabledAt: null };
  }
  const thread = (
    await tx
      .select({
        organizationId: chatThreads.organizationId,
        userId: chatThreads.userId,
        // Any share at all, the caller's row security permitting: a
        // co-worker sees the share naming them, the owner and the root
        // connection every share.
        shared: sql<boolean>`${exists(
          tx
            .select({ one: sql`1` })
            .from(chatThreadShares)
            .where(eq(chatThreadShares.threadId, chatThreads.id)),
        )}`,
      })
      .from(chatThreads)
      .where(eq(chatThreads.id, threadId))
      .limit(1)
  ).at(0);
  if (!thread) {
    return { enabled: false, consentEnabledAt: null };
  }
  if (
    !personalContextAllowed(
      thread.shared
        ? CHAT_THREAD_CONTEXT_MODE.shared
        : CHAT_THREAD_CONTEXT_MODE.private,
      "memoryWrites",
    )
  ) {
    return { enabled: false, consentEnabledAt: null };
  }
  const writerId = userId ?? brandPersistedUserId(thread.userId);
  if (!(await readMemoryInAnswers(tx, writerId))) {
    return { enabled: false, consentEnabledAt: null };
  }
  const decision = await resolveFeatureAccess({
    tx,
    organizationId: thread.organizationId,
    userId: writerId,
    featureId: AI_MEMORY_FEATURE_ID,
  });
  if (decision.status !== "enabled") {
    return { enabled: false, consentEnabledAt: null };
  }
  const consent = await resolveOrganizationMemoryExtractionConsent({
    tx,
    organizationId: thread.organizationId,
  });
  if (!consent.enabled) {
    return { enabled: false, consentEnabledAt: null };
  }
  return { enabled: true, consentEnabledAt: consent.enabledAt };
};

export const isThreadMemoryEnabled = async (
  options: ThreadMemoryAccessOptions,
): Promise<boolean> =>
  (await resolveThreadMemoryExtractionAccess(options)).enabled;
