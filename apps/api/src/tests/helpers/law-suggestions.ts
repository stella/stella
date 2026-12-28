import { panic, Result } from "better-result";
import { desc, eq, sql } from "drizzle-orm";

import type { DesktopAIActionPolicy } from "@stll/api-contract/desktop-ai-actions";

import {
  agentSkills,
  legislationWorkChanges,
  organizationSettings,
  signals,
} from "@/api/db/schema";
import {
  prepareSkillCitations,
  rewriteSkillCitations,
} from "@/api/lib/agent-skills/citations";
import { encryptAIConfig } from "@/api/lib/ai-config-crypto";
import { createSafeId, type SafeId } from "@/api/lib/branded-types";
import type { AIExecutionRecord } from "@/api/lib/rate-limit/action-desktop-paths";
import { processSkillLawChange } from "@/api/lib/scheduler/tasks/skill-law-watch";
import type { GatedTestDb } from "@/api/tests/gated-test-database";
import {
  wireChatModel,
  wireOrgAIConfig,
} from "@/api/tests/helpers/provider-wire-contract";
import { seedSkillLawHistory } from "@/api/tests/helpers/skill-law-history";
import { transactionScopedDb } from "@/api/tests/helpers/test-transaction";
import { seedSkillMonitorScaling } from "@/api/tests/read-scaling/skill-monitor";

type LawSuggestionsState = {
  /** The organization's own AI key is stored. */
  key?: boolean;
  /** When the switch was turned on, on the database's clock. */
  since?: "yesterday" | "now" | null;
  /** Whether AI actions may run on members' computers. */
  computers?: DesktopAIActionPolicy;
};

const SINCE = {
  yesterday: sql`now() - interval '1 day'`,
  now: sql`now()`,
} as const;

/** Stores the switch and key of an organization's law suggestions; both on by default. */
export const takeLawSuggestions = async (
  db: GatedTestDb,
  organizationId: SafeId<"organization">,
  {
    key = true,
    since = "yesterday",
    computers = "preferred",
  }: LawSuggestionsState = {},
) => {
  const encrypted = key
    ? await encryptAIConfig(
        organizationId,
        wireOrgAIConfig({
          provider: "google",
          apiKey: "own-key",
          chatModel: wireChatModel("google"),
        }),
      )
    : null;
  const stored = {
    aiConfigEncrypted: encrypted?.ciphertext ?? null,
    aiConfigIv: encrypted?.iv ?? null,
    lawSuggestionsEnabledAt: since === null ? null : SINCE[since],
    desktopAIActions: computers,
  };
  await db
    .insert(organizationSettings)
    .values({
      id: createSafeId<"organizationSettings">(),
      organizationId,
      ...stored,
    })
    .onConflictDoUpdate({
      target: organizationSettings.organizationId,
      set: stored,
    });
};

/** The one line of the fixture skill that cites the law. */
export const CITED = "Odvolání do 15 dnů podle § 204/1 o. s. ř.";

/** What a model answers for the one line of the fixture skill that cites the law. */
export const LAW_REVISION = {
  replacements: ["Odvolání do 30 dnů podle § 204/1 o. s. ř."],
  summary: "Lhůta",
};

/** What a draft's model request comes to when the cloud answers it. */
export const answeredInCloud = (object: unknown) =>
  Result.ok({
    object,
    execution: {
      target: "cloud",
      actionKind: "skills.suggest-law-change",
      model: "test-model",
      fallbackReason: "no_acting_member",
    } as const satisfies AIExecutionRecord,
  });

/** An organization whose team skill cites a provision of an invented statute. */
export const seedCitingSkill = async (
  db: GatedTestDb,
  kind: "dated" | "undated" = "dated",
) => {
  const owner = await seedSkillMonitorScaling(db, 1);
  const history = await seedSkillLawHistory(db, kind);
  const { organizationId, skillId } = owner;
  const legislationDb = transactionScopedDb(db);
  const prepared = await prepareSkillCitations(CITED, legislationDb);
  await owner.scopedDb(async (tx) => {
    await tx
      .update(agentSkills)
      .set({ body: CITED, scope: "team", contentHash: "1".repeat(64) })
      .where(eq(agentSkills.id, skillId));
    await rewriteSkillCitations(tx, { organizationId, skillId, prepared });
  });
  return {
    ...owner,
    history,
    legislationDb,
    /** Watches the latest stored change of the statute. */
    watch: async () => {
      const [work] = await db
        .select()
        .from(legislationWorkChanges)
        .where(eq(legislationWorkChanges.eli, history.eli))
        .orderBy(desc(legislationWorkChanges.id))
        .limit(1);
      return await processSkillLawChange(
        db,
        work ?? panic("Missing work change"),
        legislationDb,
      );
    },
    signalIds: async () =>
      (
        await db
          .select({ id: signals.id })
          .from(signals)
          .where(eq(signals.organizationId, organizationId))
          .orderBy(signals.id)
      ).map(({ id }) => id),
    cleanup: async () => {
      await history.cleanup();
      await owner.cleanup();
    },
  };
};
