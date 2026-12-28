/**
 * What an organization's stored AI settings answer: its providers and models,
 * never a key, and whether today's law suggestions are used up.
 */

import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";

import { resolveDefaultOverrideModels } from "@stll/ai-catalog/model-defaults-ledger";
import { ABSENT_AI_CONFIG_REVISION } from "@stll/api-contract/organization-ai-config";

import type { SafeDb } from "@/api/db/safe-db";
import { agentSkillLawCallDays, organizationSettings } from "@/api/db/schema";
import { createSafeDb } from "@/api/db/scoped";
import { aiConfigRevision } from "@/api/handlers/organization-settings/ai-config-revision";
import { MAX_LAW_SUGGESTION_CALLS_PER_DAY } from "@/api/lib/agent-skills/law-suggestions";
import type { OrgAIConfig } from "@/api/lib/ai-config";
import { encryptAIConfig } from "@/api/lib/ai-config-crypto";
import {
  createTestHandlerContext,
  NO_AUDIT,
  NO_DB,
} from "@/api/tests/helpers/handler-context";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import {
  createTestIds,
  setupRlsTestData,
} from "@/api/tests/security/rls-helpers";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import { getTestDb, releaseTestDb } from "@/api/tests/security/test-utils";
import type { TestDatabase } from "@/api/tests/security/test-utils";

import readAIConfig from "./read-ai-config";

const CONFIGURED = {
  providers: [
    { provider: "anthropic", apiKey: "fixture-provider-key", region: "global" },
    { provider: "google", apiKey: "fixture-second-secret", region: "global" },
  ],
  overrideModels: {
    fast: { provider: "anthropic", modelId: "claude-opus-5-5" },
  },
  decision: null,
} satisfies OrgAIConfig;

let database: TestDatabase;
let ids: TestIds;

// timeout: migrates and seeds the shared test database on a first run.
beforeAll(async () => {
  database = await getTestDb();
}, 120_000);

beforeEach(async () => {
  ids = createTestIds();
  await setupRlsTestData(database, ids);
});

afterAll(async () => {
  await releaseTestDb();
});

const store = async (
  changes: Partial<typeof organizationSettings.$inferInsert>,
) => {
  await database
    .update(organizationSettings)
    .set(changes)
    .where(eq(organizationSettings.organizationId, ids.orgA));
};

const storeConfig = async () => {
  const { ciphertext, iv } = await encryptAIConfig(ids.orgA, CONFIGURED);
  await store({ aiConfigEncrypted: ciphertext, aiConfigIv: iv });
  return iv;
};

const read = async () => {
  const answer: unknown = await readAIConfig.handler(
    createTestHandlerContext<Parameters<typeof readAIConfig.handler>[0]>({
      audit: NO_AUDIT,
      safeDb: asTestRaw<SafeDb>(
        createSafeDb(database, [], ids.orgA, ids.userAdmin),
      ),
      scopedDb: NO_DB,
      session: { activeOrganizationId: ids.orgA },
      user: { id: ids.userAdmin },
    }),
  );
  return answer;
};

test("an organization without its own providers reads the server's defaults", async () => {
  expect(await read()).toMatchObject({
    configured: false,
    revision: ABSENT_AI_CONFIG_REVISION,
    defaultModels: resolveDefaultOverrideModels([]),
    providerDefaultModels: [],
  });
});

test("stored providers are read with their own models beside the defaults, their keys cut to the last four characters", async () => {
  const iv = await storeConfig();
  const answer = await read();
  expect(answer).toMatchObject({
    configured: true,
    revision: aiConfigRevision(iv),
    providers: [
      { provider: "anthropic", apiKeyMasked: "****-key" },
      { provider: "google", apiKeyMasked: "****cret" },
    ],
    overrideModels: CONFIGURED.overrideModels,
    defaultModels: resolveDefaultOverrideModels(["anthropic", "google"]),
    providerDefaultModels: [
      {
        provider: "anthropic",
        defaultModels: resolveDefaultOverrideModels(["anthropic"]),
      },
      {
        provider: "google",
        defaultModels: resolveDefaultOverrideModels(["google"]),
      },
    ],
  });
  const text = JSON.stringify(answer);
  for (const { apiKey } of CONFIGURED.providers) {
    expect(text).not.toContain(apiKey);
  }
});

test.each([
  {
    state: "shown as used up until the stored day is over",
    enabled: true,
    // Never over, whenever the test runs. Which call uses a day up is in
    // `law-suggestions.postgres`.
    used: { day: "9999-12-31", startedCalls: MAX_LAW_SUGGESTION_CALLS_PER_DAY },
    usedUpToday: MAX_LAW_SUGGESTION_CALLS_PER_DAY,
  },
  {
    state: "open again after the day they were used up on",
    enabled: true,
    used: { day: "2020-01-01", startedCalls: MAX_LAW_SUGGESTION_CALLS_PER_DAY },
    usedUpToday: null,
  },
  {
    state: "never used up while they are turned off",
    enabled: false,
    used: { day: "9999-12-31", startedCalls: MAX_LAW_SUGGESTION_CALLS_PER_DAY },
    usedUpToday: null,
  },
])("law suggestions are $state", async ({ enabled, usedUpToday, used }) => {
  await storeConfig();
  await store({
    lawSuggestionsEnabledAt: enabled ? new Date("2026-01-01T00:00:00Z") : null,
  });
  // Another organization's used-up day never counts for this one.
  await database
    .update(organizationSettings)
    .set({ lawSuggestionsEnabledAt: new Date("2026-01-01T00:00:00Z") })
    .where(eq(organizationSettings.organizationId, ids.orgB));
  await database.insert(agentSkillLawCallDays).values([
    { ...used, organizationId: ids.orgA },
    {
      day: "9999-12-31",
      startedCalls: MAX_LAW_SUGGESTION_CALLS_PER_DAY,
      organizationId: ids.orgB,
    },
  ]);
  expect(await read()).toMatchObject({
    lawSuggestions: {
      enabled,
      available: true,
      writer: enabled ? "own_key" : null,
      usedUpToday,
    },
  });
});
