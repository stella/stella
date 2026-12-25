import { panic, Result } from "better-result";
import { expect, spyOn, test } from "bun:test";

import type { Transaction } from "@/api/db/root";
import type { SafeDb } from "@/api/db/safe-db";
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
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { transactionDouble } from "@/api/tests/helpers/test-transaction";

import readAIConfig from "./read-ai-config";
import updateAIConfig from "./update-ai-config";

type SaveContext = Parameters<typeof updateAIConfig.handler>[0];
type ReadContext = Parameters<typeof readAIConfig.handler>[0];

const organizationId = toSafeId<"organization">("org_test");
const model = {
  id: "local-chat",
  toolCalling: "supported",
  replyStart: "answer",
  contextWindowTokens: 32_768,
} as const;
const idOf = (provider: string) => `stored-id-${provider}`;
const keyOf = (provider: string) => ({
  apiKey: `key-of-${provider}`,
  apiKeyId: idOf(provider),
});

const stored = {
  providers: [
    ...(["google", "openrouter", "openai", "bedrock", "mistral"] as const).map(
      (provider) => ({
        provider,
        ...keyOf(provider),
        region: "global" as const,
      }),
    ),
    { provider: "anthropic", ...keyOf("anthropic"), region: "global" },
    {
      provider: "azure_foundry",
      ...keyOf("azure_foundry"),
      baseURL: "https://example.openai.azure.com/openai",
      deployments: [{ name: "chat-prod", family: "openai" }],
    },
    {
      provider: "openai_compatible",
      ...keyOf("openai_compatible"),
      baseURL: "https://models.example.com/v1",
      models: [model],
    },
  ],
  overrideModels: null,
  decision: {
    provider: "openai",
    ...keyOf("decision"),
    region: "eu",
    modelId: "gpt-6-luna",
  },
} satisfies OrgAIConfig;

const createDb = async () => {
  const { ciphertext, iv } = await encryptAIConfig(organizationId, stored);
  const row = { aiConfigEncrypted: ciphertext, aiConfigIv: iv };
  let written: typeof row | undefined;
  let operations = 0;
  const tx = transactionDouble({
    insert: () => ({
      values: (value: typeof row) => ({
        onConflictDoUpdate: () => {
          written = value;
        },
      }),
    }),
  });
  const safeDb = asTestRaw<SafeDb>(
    async (operation: (tx: Transaction) => Promise<unknown>) => {
      operations += 1;
      return operations === 1 ? Result.ok(row) : Result.ok(await operation(tx));
    },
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
    providers: stored.providers.map(({ provider }) => ({ provider })),
  });
  expect(saved).toEqual(stored);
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
  expect(answer).toMatchObject({ configured: true });
  expect(JSON.stringify(answer)).not.toMatch(/stored-id-|apiKeyId/u);
});
