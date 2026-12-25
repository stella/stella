import { panic, Result } from "better-result";
import { expect, mock, spyOn, test } from "bun:test";

import { ORGANIZATION_AI_PROVIDERS } from "@stll/ai-catalog";

import type { Transaction } from "@/api/db/root";
import type { SafeDb } from "@/api/db/safe-db";
import { agentSkillLawCallDays, organizationSettings } from "@/api/db/schema";
import { MAX_LAW_SUGGESTION_CALLS_PER_DAY } from "@/api/lib/agent-skills/law-suggestions";
import type { OrgAIConfig } from "@/api/lib/ai-config";
import { decryptAIConfig, encryptAIConfig } from "@/api/lib/ai-config-crypto";
import type { AuditEvent } from "@/api/lib/audit-log";
import * as outbound from "@/api/lib/auth/authorized-outbound-fetch";
import { toSafeId } from "@/api/lib/branded-types";
import { auditRecorderDouble } from "@/api/tests/helpers/audit-recorder-double";
import {
  createTestHandlerContext,
  NO_AUDIT,
  NO_DB,
} from "@/api/tests/helpers/handler-context";
import { storedProviders } from "@/api/tests/helpers/stored-ai-config";
import { createTestFetch } from "@/api/tests/helpers/test-fetch";
import { asFetchMock, asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { transactionDouble } from "@/api/tests/helpers/test-transaction";

import readAIConfig from "./read-ai-config";
import updateAIConfig from "./update-ai-config";

type SaveContext = Parameters<typeof updateAIConfig.handler>[0];
type ReadContext = Parameters<typeof readAIConfig.handler>[0];

const organizationId = toSafeId<"organization">("org_test");
const idOf = (provider: string) => `stored-id-${provider}`;
const testFetchState = createTestFetch();
const keyOf = (provider: string) => ({
  apiKey: `key-of-${provider}`,
  apiKeyId: idOf(provider),
});

const stored = {
  providers: storedProviders(keyOf),
  overrideModels: null,
  decision: {
    provider: "openai",
    ...keyOf("decision"),
    region: "eu",
    modelId: "gpt-6-luna",
  },
} satisfies OrgAIConfig;

/** Answers each read by the table it asks, however many reads there are. */
const createDb = async () => {
  const { ciphertext, iv } = await encryptAIConfig(organizationId, stored);
  const row = { aiConfigEncrypted: ciphertext, aiConfigIv: iv };
  let written: typeof row | undefined;
  const usedUpDays = [{ day: "2026-01-01" }];
  const tx = transactionDouble({
    query: {
      organizationSettings: {
        findFirst: async () => ({
          ...row,
          verificationDecisionModelEnabled: false,
          lawSuggestionsEnabledAt: new Date(0),
        }),
      },
    },
    select: () => ({
      from: (table: unknown) =>
        table === agentSkillLawCallDays
          ? {
              innerJoin: () => ({
                where: () => ({ limit: async () => usedUpDays }),
              }),
            }
          : panic("Another table was read"),
    }),
    insert: (table: unknown) => ({
      values: (value: typeof row) => ({
        onConflictDoUpdate: () => {
          if (table !== organizationSettings) {
            panic("Another table was written");
          }
          written = value;
        },
      }),
    }),
  });
  const safeDb = asTestRaw<SafeDb>(
    async (operation: (tx: Transaction) => Promise<unknown>) =>
      Result.ok(await operation(tx)),
  );
  const saved = async () => {
    const { aiConfigEncrypted, aiConfigIv } =
      written ?? panic("Nothing was saved");
    return (
      await decryptAIConfig(organizationId, aiConfigEncrypted, aiConfigIv)
    ).unwrap();
  };
  return { safeDb, saved };
};

const save = async (body: SaveContext["body"]) => {
  const { safeDb, saved } = await createDb();
  const events: AuditEvent[] = [];
  const answer = await updateAIConfig.handler(
    createTestHandlerContext<SaveContext>({
      audit: auditRecorderDouble((recorded) => {
        events.push(...recorded);
      }),
      body,
      safeDb,
      scopedDb: NO_DB,
    }),
  );
  expect(events).toHaveLength(1);
  expect(JSON.stringify([answer, events])).not.toContain("stored-id-");
  return await saved();
};

test("a save that keeps every key keeps their ids", async () => {
  const saved = await save({
    providers: ORGANIZATION_AI_PROVIDERS.map((provider) => ({ provider })),
  });
  expect(saved).toEqual(stored);
});

test("a decision key entered anew is stored without an id", async () => {
  testFetchState.set(
    Object.assign(
      mock(
        asFetchMock(async () =>
          Response.json({
            model: "gpt-6-luna",
            answers: [{ type: "predicate", name: "probe", probability: 0.99 }],
            usage: { input_tokens: 10, output_tokens: 0 },
          }),
        ),
      ),
      { preconnect: globalThis.fetch.preconnect },
    ),
  );
  try {
    const { decision, providers } = await save({
      providers: [{ provider: "openai" }],
      decision: {
        provider: "openai",
        apiKey: "entered-key",
        region: "eu",
        modelId: "gpt-6-luna",
      },
    });
    expect(decision).toEqual({
      provider: "openai",
      apiKey: "entered-key",
      region: "eu",
      modelId: "gpt-6-luna",
    });
    expect(providers).toEqual([
      { provider: "openai", ...keyOf("openai"), region: "global" },
    ]);
  } finally {
    testFetchState.restore();
  }
});

test("a server whose key is removed keeps no id", async () => {
  const probe = spyOn(
    outbound,
    "safeOutboundFetchStreamWithHeadersTimeout",
  ).mockImplementation(async () =>
    Result.ok({
      body: new Blob([
        JSON.stringify({ data: [{ id: "local-chat" }] }),
      ]).stream(),
      headers: new Headers({ "content-type": "application/json" }),
      ok: true,
      status: 200,
    }),
  );
  try {
    const { providers } = await save({
      providers: [
        { provider: "openai_compatible", apiKey: null },
        { provider: "openai" },
      ],
    });
    const server = providers.find(
      ({ provider }) => provider === "openai_compatible",
    );
    expect(server).toBeDefined();
    expect(server?.apiKey).toBeUndefined();
    expect(server?.apiKeyId).toBeUndefined();
  } finally {
    probe.mockRestore();
  }
});

test("a key entered anew is stored without an id, a kept one beside it with its own", async () => {
  const probe = spyOn(outbound, "safeOutboundFetchBytes").mockImplementation(
    async () =>
      Result.ok({
        body: new TextEncoder().encode("{}").buffer,
        headers: new Headers(),
        ok: true,
        status: 200,
      }),
  );
  try {
    const { providers } = await save({
      providers: [
        { provider: "google", apiKey: "entered-key" },
        { provider: "mistral" },
      ],
    });
    expect(providers).toEqual([
      { provider: "google", apiKey: "entered-key", region: "global" },
      { provider: "mistral", ...keyOf("mistral"), region: "global" },
    ]);
  } finally {
    probe.mockRestore();
  }
});

test("reading the configuration shows no id", async () => {
  const { safeDb } = await createDb();
  const answer = await readAIConfig.handler(
    createTestHandlerContext<ReadContext>({
      audit: NO_AUDIT,
      safeDb,
      scopedDb: NO_DB,
    }),
  );
  expect(answer).toMatchObject({
    configured: true,
    lawSuggestions: {
      enabled: true,
      available: true,
      usedUpToday: MAX_LAW_SUGGESTION_CALLS_PER_DAY,
    },
  });
  expect(JSON.stringify(answer)).not.toMatch(/stored-id-|apiKeyId/u);
});
