import { panic, Result } from "better-result";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  type Mock,
  mock,
  spyOn,
  test,
} from "bun:test";
import * as v from "valibot";

import {
  BYOK_DEFAULT_MODELS,
  MODEL_OVERRIDE_GROUP_TASK,
  MODEL_OVERRIDE_GROUPS,
  ORGANIZATION_AI_PROVIDERS,
  TANSTACK_AI_PROVIDERS,
} from "@stll/ai-catalog";
import type { ModelOverrideGroup } from "@stll/ai-catalog";
import { resolveDefaultOverrideModels } from "@stll/ai-catalog/model-defaults-ledger";

import type { Transaction } from "@/api/db/root";
import type { SafeDb } from "@/api/db/safe-db";
import { organizationSettings } from "@/api/db/schema";
import { aiConfigRevision } from "@/api/handlers/organization-settings/ai-config-revision";
import { resolveOrgAIModelForTask } from "@/api/lib/ai-config";
import type {
  DataRegion,
  OrgAIConfig,
  OrgAIModelSelection,
} from "@/api/lib/ai-config";
import { decryptAIConfig as decryptAIConfigResult } from "@/api/lib/ai-config-crypto";
import * as outbound from "@/api/lib/auth/authorized-outbound-fetch";
import { toSafeId } from "@/api/lib/branded-types";
import * as aggregateLock from "@/api/lib/db/aggregate-lock";
import { SafeOutboundFetchError } from "@/api/lib/safe-outbound-fetch";
import { auditRecorderDouble } from "@/api/tests/helpers/audit-recorder-double";
import {
  createTestHandlerContext,
  NO_DB,
} from "@/api/tests/helpers/handler-context";
import {
  storedDecisions,
  storedProviders,
} from "@/api/tests/helpers/stored-ai-config";
import { createTestFetch } from "@/api/tests/helpers/test-fetch";
import { asFetchMock, asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { transactionDouble } from "@/api/tests/helpers/test-transaction";

import updateAIConfig from "./update-ai-config";

const testFetchState = createTestFetch();

const decryptAIConfig = async (
  ...args: Parameters<typeof decryptAIConfigResult>
) => (await decryptAIConfigResult(...args)).unwrap();

type UpdateContext = Parameters<typeof updateAIConfig.handler>[0];

const models = BYOK_DEFAULT_MODELS.google;
// Every role's Google default, a role without defaults of its own included.
const googleDefaultModelId = (role: ModelOverrideGroup): string =>
  resolveDefaultOverrideModels(["google"])[role]?.modelId ??
  panic(`Google has no default for ${role}`);
const overrideModels = {
  fast: { provider: "google", modelId: models.fast.modelId },
  chat: { provider: "google", modelId: models.chat.modelId },
  reasoning: { provider: "google", modelId: models.reasoning.modelId },
  pdf: { provider: "google", modelId: models.pdf.modelId },
} as const;

const STORED_IV = Buffer.alloc(12);
const STORED_CIPHERTEXT = Buffer.from(
  JSON.stringify({
    providers: [{ provider: "google", apiKey: "test-key", region: "global" }],
    overrideModels: null,
    decision: null,
  }),
);
const STORED_REVISION = aiConfigRevision(STORED_IV);

// The database is a double here; `update-ai-config.db.test.ts` runs the lock
// and the comparison under it.
let lockedRow: Mock<typeof aggregateLock.withAggregateRowQuery>;
beforeEach(() => {
  lockedRow = spyOn(aggregateLock, "withAggregateRowQuery");
  lockedRow.mockImplementation(async () =>
    asTestRaw(
      await Promise.resolve({
        status: "locked",
        rows: [
          {
            organizationId: "org_test",
            aiConfigEncrypted: STORED_CIPHERTEXT,
            aiConfigIv: STORED_IV,
          },
        ],
      }),
    ),
  );
});
afterEach(() => {
  mock.restore();
});

const createSettingsDb = (
  region: DataRegion | undefined = "global",
  configured?: OrgAIConfig,
) => {
  const storedConfig: OrgAIConfig = configured ?? {
    providers: TANSTACK_AI_PROVIDERS.map((provider) => ({
      provider,
      apiKey: "test-key",
      region,
    })),
    overrideModels,
    decision: null,
  };
  const row = {
    aiConfigEncrypted: Buffer.from(JSON.stringify(storedConfig)),
    aiConfigIv: STORED_IV,
  };
  let written: { aiConfigEncrypted: Buffer; aiConfigIv: Buffer } | undefined;
  let operations = 0;
  // Each read is answered by the table it asks, whichever comes first.
  const tx = transactionDouble({
    query: { organizationSettings: { findFirst: async () => row } },
    update: (table: unknown) => ({
      set: (value: typeof written) => ({
        where: async () => {
          if (table !== organizationSettings) {
            panic("Another table was written");
          }
          written = value;
          await Promise.resolve();
        },
      }),
    }),
  });
  const safeDb = asTestRaw<SafeDb>(
    async (operation: (tx: Transaction) => Promise<unknown>) => {
      operations += 1;
      return Result.ok(await operation(tx));
    },
  );
  return { safeDb, written: () => written, operations: () => operations };
};

describe("organization AI settings validation", () => {
  for (const outcome of ["timeout", 503, 401] as const) {
    test(`provider validation ${outcome} leaves settings unchanged`, async () => {
      const apiKey = "replacement-key";
      const probe = spyOn(
        outbound,
        "safeOutboundFetchBytes",
      ).mockImplementation(async () =>
        outcome === "timeout"
          ? Result.err(
              new SafeOutboundFetchError({
                message: "Request timed out",
                cause: apiKey,
              }),
            )
          : Result.ok({
              body: new TextEncoder().encode(
                JSON.stringify({ error: { message: apiKey } }),
              ).buffer,
              headers: new Headers(),
              ok: false,
              status: outcome,
            }),
      );
      try {
        const db = createSettingsDb();
        const result = await updateAIConfig.handler(
          createTestHandlerContext<UpdateContext>({
            scopedDb: NO_DB,
            audit: auditRecorderDouble(),
            safeDb: db.safeDb,
            body: {
              revision: STORED_REVISION,
              providers: [{ provider: "google", apiKey }],
              overrideModels,
            },
          }),
        );
        expect(result).toMatchObject(
          outcome === 401
            ? {
                code: 400,
                response: { code: "ai_config_provider_validation_failed" },
              }
            : {
                code: 502,
                response: {
                  code: "ai_config_provider_unavailable",
                  retryable: true,
                },
              },
        );
        expect(JSON.stringify(result)).not.toContain(apiKey);
        expect(db.written()).toBeUndefined();
      } finally {
        probe.mockRestore();
      }
    });
  }

  for (const provider of TANSTACK_AI_PROVIDERS) {
    for (const region of ["eu", "ch"] as const) {
      test(`rejects unsupported settings for ${provider} (${region}) before writing`, async () => {
        const db = createSettingsDb();
        const result = await updateAIConfig.handler(
          createTestHandlerContext<UpdateContext>({
            scopedDb: NO_DB,
            audit: auditRecorderDouble(),
            safeDb: db.safeDb,
            body: {
              revision: STORED_REVISION,
              providers: [{ provider, region }],
              overrideModels,
            },
          }),
        );
        expect(result).toMatchObject({
          code: 400,
          response: {
            code: "ai_config_provider_invalid",
            message: `The selected endpoint setting is not supported by ${provider}. Use global.`,
          },
        });
        expect(db.written()).toBeUndefined();
        expect(db.operations()).toBe(1);
      });
    }
  }

  for (const region of ["global", undefined] as const) {
    test(`saves supported or absent settings (${String(region)})`, async () => {
      const db = createSettingsDb();
      const result = await updateAIConfig.handler(
        createTestHandlerContext<UpdateContext>({
          scopedDb: NO_DB,
          audit: auditRecorderDouble(),
          safeDb: db.safeDb,
          body: {
            revision: STORED_REVISION,
            providers: [{ provider: "google", region }],
            overrideModels,
          },
        }),
      );
      expect(result).toMatchObject({
        providers: [{ provider: "google", region: "global" }],
        defaultModels: resolveDefaultOverrideModels(["google"]),
        providerDefaultModels: [
          {
            provider: "google",
            defaultModels: resolveDefaultOverrideModels(["google"]),
          },
        ],
        overrideModels,
      });
      const written = db.written();
      expect(written).toBeDefined();
      if (!written) {
        throw new Error("Expected saved settings");
      }
      const saved = await decryptAIConfig(
        toSafeId<"organization">("org_test"),
        written.aiConfigEncrypted,
        written.aiConfigIv,
      );
      expect(saved.providers).toEqual([
        { provider: "google", apiKey: "test-key", region: "global" },
      ]);
    });
  }
});

test("a save that enters no key keeps the id of every provider's and the decision model's", async () => {
  const providers = storedProviders((provider) => ({
    apiKey: `key-of-${provider}`,
    apiKeyId: `id-of-${provider}`,
  }));
  for (const decision of storedDecisions({
    apiKey: "key-of-decision",
    apiKeyId: "id-of-decision",
  })) {
    const stored = { providers, overrideModels: null, decision };
    const db = createSettingsDb("global", stored);
    await updateAIConfig.handler(
      createTestHandlerContext<UpdateContext>({
        scopedDb: NO_DB,
        audit: auditRecorderDouble(),
        safeDb: db.safeDb,
        body: {
          revision: STORED_REVISION,
          providers: ORGANIZATION_AI_PROVIDERS.map((provider) => ({
            provider,
          })),
        },
      }),
    );
    const written = db.written() ?? panic("Expected saved settings");
    expect(
      await decryptAIConfig(
        toSafeId<"organization">("org_test"),
        written.aiConfigEncrypted,
        written.aiConfigIv,
      ),
    ).toEqual(stored);
  }
});

describe("Anthropic workspace settings", () => {
  const anthropicModels = BYOK_DEFAULT_MODELS.anthropic;
  const anthropicOverrides = {
    fast: { provider: "anthropic", modelId: anthropicModels.fast.modelId },
    chat: { provider: "anthropic", modelId: anthropicModels.chat.modelId },
    reasoning: {
      provider: "anthropic",
      modelId: anthropicModels.reasoning.modelId,
    },
    pdf: { provider: "anthropic", modelId: anthropicModels.pdf.modelId },
  } as const;

  test("verifies and stores a user key and workspace together", async () => {
    const requests: {
      url: string;
      headers: Headers;
      method: string | undefined;
    }[] = [];
    const probe = spyOn(outbound, "safeOutboundFetchBytes").mockImplementation(
      async (options) => {
        requests.push({
          url: String(options.url),
          headers: new Headers(options.headers),
          method: options.method,
        });
        return Result.ok({
          body: new TextEncoder().encode('{"data":[]}').buffer,
          headers: new Headers(),
          ok: true,
          status: 200,
        });
      },
    );
    try {
      const db = createSettingsDb();
      const result = await updateAIConfig.handler(
        createTestHandlerContext<UpdateContext>({
          scopedDb: NO_DB,
          audit: auditRecorderDouble(),
          safeDb: db.safeDb,
          body: {
            revision: STORED_REVISION,
            providers: [
              {
                provider: "anthropic",
                apiKey: "sk-ant-usr-fixture",
                anthropicWorkspaceId: "wrk_fixture",
              },
            ],
            overrideModels: anthropicOverrides,
          },
        }),
      );
      expect(result).toMatchObject({
        providers: [
          { provider: "anthropic", anthropicWorkspaceId: "wrk_fixture" },
        ],
        defaultModels: resolveDefaultOverrideModels(["anthropic"]),
        providerDefaultModels: [
          {
            provider: "anthropic",
            defaultModels: resolveDefaultOverrideModels(["anthropic"]),
          },
        ],
        overrideModels: anthropicOverrides,
      });
      expect(JSON.stringify(result)).not.toContain("sk-ant-usr-fixture");
      expect(requests).toHaveLength(1);
      expect(requests.at(0)?.url).toBe("https://api.anthropic.com/v1/models");
      expect(requests.at(0)?.method).toBe("GET");
      expect(requests.at(0)?.headers.get("anthropic-workspace-id")).toBe(
        "wrk_fixture",
      );
      const written = db.written();
      if (!written) {
        throw new Error("Expected saved settings");
      }
      const saved = await decryptAIConfig(
        toSafeId<"organization">("org_test"),
        written.aiConfigEncrypted,
        written.aiConfigIv,
      );
      expect(saved.providers).toEqual([
        {
          provider: "anthropic",
          apiKey: "sk-ant-usr-fixture",
          apiKeyId: expect.any(String),
          anthropicWorkspaceId: "wrk_fixture",
          region: "global",
        },
      ]);
    } finally {
      probe.mockRestore();
    }
  });

  test("missing workspace id returns actionable typed error and does not save", async () => {
    const message =
      "This API key is not scoped to a workspace, so this request must include the anthropic-workspace-id header with the ID of the workspace to use.";
    const probe = spyOn(outbound, "safeOutboundFetchBytes").mockImplementation(
      async () =>
        Result.ok({
          body: new TextEncoder().encode(
            JSON.stringify({
              type: "error",
              error: { type: "invalid_request_error", message },
            }),
          ).buffer,
          headers: new Headers(),
          ok: false,
          status: 400,
        }),
    );
    try {
      const db = createSettingsDb();
      const result = await updateAIConfig.handler(
        createTestHandlerContext<UpdateContext>({
          scopedDb: NO_DB,
          audit: auditRecorderDouble(),
          safeDb: db.safeDb,
          body: {
            revision: STORED_REVISION,
            providers: [
              { provider: "anthropic", apiKey: "sk-ant-usr-fixture" },
            ],
            overrideModels: anthropicOverrides,
          },
        }),
      );
      expect(result).toMatchObject({
        code: 400,
        response: {
          code: "ai_config_anthropic_workspace_required",
          message: `anthropic: Anthropic rejected the key (HTTP 400): ${message}`,
        },
      });
      expect(db.written()).toBeUndefined();
    } finally {
      probe.mockRestore();
    }
  });

  for (const change of ["replace-key", "clear-id", "same-id"] as const) {
    test(`stored workspace id transition: ${change}`, async () => {
      const probe = spyOn(
        outbound,
        "safeOutboundFetchBytes",
      ).mockImplementation(async () =>
        Result.ok({
          body: new TextEncoder().encode('{"data":[]}').buffer,
          headers: new Headers(),
          ok: true,
          status: 200,
        }),
      );
      try {
        const db = createSettingsDb("global", {
          providers: [
            {
              provider: "anthropic",
              apiKey: "sk-ant-usr-existing",
              region: "global",
              anthropicWorkspaceId: "wrk_existing",
            },
          ],
          overrideModels: anthropicOverrides,
          decision: null,
        });
        const input =
          change === "replace-key"
            ? ({
                provider: "anthropic",
                apiKey: "sk-ant-api03-replacement",
              } as const)
            : ({
                provider: "anthropic",
                anthropicWorkspaceId:
                  change === "clear-id" ? "" : "wrk_existing",
              } as const);
        await updateAIConfig.handler(
          createTestHandlerContext<UpdateContext>({
            scopedDb: NO_DB,
            audit: auditRecorderDouble(),
            safeDb: db.safeDb,
            body: {
              revision: STORED_REVISION,
              providers: [input],
              overrideModels: anthropicOverrides,
            },
          }),
        );
        const written = db.written();
        if (written === undefined) {
          throw new TypeError("Expected saved settings");
        }
        const saved = await decryptAIConfig(
          toSafeId<"organization">("org_test"),
          written.aiConfigEncrypted,
          written.aiConfigIv,
        );
        expect(saved.providers.at(0)).toMatchObject({
          apiKey:
            change === "replace-key"
              ? "sk-ant-api03-replacement"
              : "sk-ant-usr-existing",
        });
        const provider = saved.providers.at(0);
        if (provider?.provider !== "anthropic") {
          throw new TypeError("Expected Anthropic configuration");
        }
        expect(provider.anthropicWorkspaceId).toBe(
          change === "same-id" ? "wrk_existing" : undefined,
        );
        expect(probe).toHaveBeenCalledTimes(change === "same-id" ? 0 : 1);
      } finally {
        probe.mockRestore();
      }
    });
  }

  test("non-Anthropic workspace id is rejected before probing or writing", async () => {
    const db = createSettingsDb();
    const result = await updateAIConfig.handler(
      createTestHandlerContext<UpdateContext>({
        scopedDb: NO_DB,
        audit: auditRecorderDouble(),
        safeDb: db.safeDb,
        body: {
          revision: STORED_REVISION,
          providers: [
            { provider: "google", anthropicWorkspaceId: "wrk_fixture" },
          ],
          overrideModels,
        },
      }),
    );
    expect(result).toMatchObject({
      code: 400,
      response: {
        code: "ai_config_provider_invalid",
        message: "Workspace ID is supported only for Anthropic",
      },
    });
    expect(db.written()).toBeUndefined();
  });

  test("mixed provider failures retain all reasons with a generic code", async () => {
    const probe = spyOn(outbound, "safeOutboundFetchBytes").mockImplementation(
      async (options) => {
        const anthropic = String(options.url).includes("anthropic.com");
        const error = anthropic
          ? {
              code: "workspace_required",
              type: "invalid_request_error",
              message: "Workspace required",
            }
          : { code: 403, message: "Google access denied" };
        return Result.ok({
          body: new TextEncoder().encode(JSON.stringify({ error })).buffer,
          headers: new Headers(),
          ok: false,
          status: 400,
        });
      },
    );
    try {
      const db = createSettingsDb();
      const result = await updateAIConfig.handler(
        createTestHandlerContext<UpdateContext>({
          scopedDb: NO_DB,
          audit: auditRecorderDouble(),
          safeDb: db.safeDb,
          body: {
            revision: STORED_REVISION,
            providers: [
              { provider: "anthropic", apiKey: "sk-ant-usr-fixture" },
              { provider: "google", apiKey: "google-fixture" },
            ],
            overrideModels: anthropicOverrides,
          },
        }),
      );
      expect(JSON.stringify(result)).toContain("Google access denied");
      expect(result).toMatchObject({
        code: 400,
        response: {
          code: "ai_config_provider_validation_failed",
          message: expect.stringContaining("Workspace required"),
        },
      });
      expect(db.written()).toBeUndefined();
    } finally {
      probe.mockRestore();
    }
  });

  test("workspace update schema rejects unsafe header text and allows explicit clearing", () => {
    for (const anthropicWorkspaceId of ["wrk_safe-ID_01", ""]) {
      expect(
        v.is(updateAIConfig.config.body, {
          revision: STORED_REVISION,
          providers: [{ provider: "anthropic", anthropicWorkspaceId }],
          overrideModels: anthropicOverrides,
        }),
      ).toBe(true);
    }
    for (const anthropicWorkspaceId of [
      "wrk.fixture",
      "wrk_fixture\n",
      "wrk\tfixture",
      "wrk with space",
      "wrk/path",
    ]) {
      expect(
        v.is(updateAIConfig.config.body, {
          revision: STORED_REVISION,
          providers: [{ provider: "anthropic", anthropicWorkspaceId }],
          overrideModels: anthropicOverrides,
        }),
      ).toBe(false);
    }
  });
});

describe("sparse custom model settings", () => {
  const readSaved = async (db: ReturnType<typeof createSettingsDb>) => {
    const written = db.written();
    if (written === undefined) {
      throw new Error("Expected persisted configuration");
    }
    return await decryptAIConfig(
      toSafeId<"organization">("org_test"),
      written.aiConfigEncrypted,
      written.aiConfigIv,
    );
  };
  test("replacing the first provider key preserves provider order and every default role", async () => {
    const existing = {
      providers: [
        { provider: "google", apiKey: "fixture-google-existing" },
        { provider: "anthropic", apiKey: "fixture-anthropic-existing" },
      ],
      overrideModels: null,
      decision: null,
    } satisfies OrgAIConfig;
    const db = createSettingsDb("global", existing);
    const probe = spyOn(outbound, "safeOutboundFetchBytes").mockImplementation(
      async () =>
        Result.ok({
          body: new TextEncoder().encode('{"data":[]}').buffer,
          headers: new Headers(),
          ok: true,
          status: 200,
        }),
    );
    try {
      const result = await updateAIConfig.handler(
        createTestHandlerContext<UpdateContext>({
          scopedDb: NO_DB,
          audit: auditRecorderDouble(),
          safeDb: db.safeDb,
          body: {
            revision: STORED_REVISION,
            providers: [
              { provider: "google", apiKey: "fixture-google-replacement" },
              { provider: "anthropic" },
            ],
          },
        }),
      );
      expect(result).toMatchObject({
        providers: [{ provider: "google" }, { provider: "anthropic" }],
        overrideModels: null,
      });
      const saved = await readSaved(db);
      expect(saved.providers.map(({ provider }) => provider)).toEqual([
        "google",
        "anthropic",
      ]);
      expect(saved.providers.at(0)?.apiKey).toBe("fixture-google-replacement");
      expect(saved.providers.at(1)?.apiKey).toBe("fixture-anthropic-existing");
      expect(saved.overrideModels).toBeNull();
      for (const role of MODEL_OVERRIDE_GROUPS) {
        const selection = {
          provider: "google",
          modelId: googleDefaultModelId(role),
        } satisfies OrgAIModelSelection;
        expect(
          resolveOrgAIModelForTask(existing, MODEL_OVERRIDE_GROUP_TASK[role]),
        ).toEqual(selection);
        expect(
          resolveOrgAIModelForTask(saved, MODEL_OVERRIDE_GROUP_TASK[role]),
        ).toEqual(selection);
      }
      expect(probe).toHaveBeenCalledTimes(1);
    } finally {
      probe.mockRestore();
    }
  });
  test("key-only settings preserve defaults without creating overrides", async () => {
    const db = createSettingsDb("global", {
      providers: [{ provider: "google", apiKey: "test-key" }],
      overrideModels: null,
      decision: null,
    });
    await updateAIConfig.handler(
      createTestHandlerContext<UpdateContext>({
        scopedDb: NO_DB,
        audit: auditRecorderDouble(),
        safeDb: db.safeDb,
        body: {
          revision: STORED_REVISION,
          providers: [{ provider: "google" }],
        },
      }),
    );
    expect((await readSaved(db)).overrideModels).toBeNull();
  });
  test("saving one custom role stores only that role, and null resets all roles", async () => {
    const db = createSettingsDb();
    const custom = { chat: overrideModels.chat };
    await updateAIConfig.handler(
      createTestHandlerContext<UpdateContext>({
        scopedDb: NO_DB,
        audit: auditRecorderDouble(),
        safeDb: db.safeDb,
        body: {
          revision: STORED_REVISION,
          providers: [{ provider: "google" }],
          overrideModels: custom,
        },
      }),
    );
    const saved = await readSaved(db);
    expect(saved.overrideModels).toEqual(custom);
    const reset = createSettingsDb("global", saved);
    await updateAIConfig.handler(
      createTestHandlerContext<UpdateContext>({
        scopedDb: NO_DB,
        audit: auditRecorderDouble(),
        safeDb: reset.safeDb,
        body: {
          revision: STORED_REVISION,
          providers: [{ provider: "google" }],
          overrideModels: null,
        },
      }),
    );
    expect((await readSaved(reset)).overrideModels).toBeNull();
  });
  test("a save keeps a selection on every role the catalog defines", async () => {
    const everyRole = Object.fromEntries(
      MODEL_OVERRIDE_GROUPS.map((role) => [
        role,
        {
          provider: "google",
          modelId: googleDefaultModelId(role),
        },
      ]),
    );
    // The route parses the body first; a role its schema did not list was
    // dropped there before the handler ever saw it.
    const body = v.parse(updateAIConfig.config.body, {
      revision: STORED_REVISION,
      providers: [{ provider: "google" }],
      overrideModels: everyRole,
    });
    const db = createSettingsDb();
    await updateAIConfig.handler(
      createTestHandlerContext<UpdateContext>({
        scopedDb: NO_DB,
        audit: auditRecorderDouble(),
        safeDb: db.safeDb,
        body,
      }),
    );
    expect((await readSaved(db)).overrideModels).toEqual(everyRole);
  });
  test("credential-only saves retain custom roles and prune removed providers", async () => {
    const db = createSettingsDb("global", {
      providers: [
        { provider: "google", apiKey: "test-key" },
        { provider: "anthropic", apiKey: "test-key" },
      ],
      overrideModels: {
        chat: overrideModels.chat,
        fast: {
          provider: "anthropic",
          modelId: BYOK_DEFAULT_MODELS.anthropic.fast.modelId,
        },
      },
      decision: null,
    });
    await updateAIConfig.handler(
      createTestHandlerContext<UpdateContext>({
        scopedDb: NO_DB,
        audit: auditRecorderDouble(),
        safeDb: db.safeDb,
        body: {
          revision: STORED_REVISION,
          providers: [{ provider: "google" }],
        },
      }),
    );
    expect((await readSaved(db)).overrideModels).toEqual({
      chat: overrideModels.chat,
    });
  });
});

const openaiDecision = {
  provider: "openai",
  modelId: "gpt-6-luna",
  region: "eu",
} as const;

const createDecisionRequestSpy = () => {
  const fetchMock = Object.assign(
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
  );
  testFetchState.set(fetchMock);
  return fetchMock;
};

describe("decision credential dependencies on settings save", () => {
  test.each(["omitted", "reuse"] as const)(
    "rejects removing a reused provider with decision %s before probing or writing",
    async (decisionMode) => {
      const fetch = createDecisionRequestSpy();
      try {
        const db = createSettingsDb("global", {
          providers: TANSTACK_AI_PROVIDERS.map((provider) => ({
            provider,
            apiKey: "test-key",
            region: "global",
          })),
          overrideModels,
          decision: openaiDecision,
        });
        const result = await updateAIConfig.handler(
          createTestHandlerContext<UpdateContext>({
            scopedDb: NO_DB,
            audit: auditRecorderDouble(),
            safeDb: db.safeDb,
            body: {
              revision: STORED_REVISION,
              providers: [{ provider: "google" }],
              overrideModels,
              ...(decisionMode === "reuse"
                ? { decision: { ...openaiDecision, apiKey: null } }
                : {}),
            },
          }),
        );
        expect(result).toMatchObject({
          code: 400,
          response: {
            code: "ai_config_decision_invalid",
            message:
              "The decision model reuses your OpenAI API key. Keep that provider and key, add a separate decision API key, or switch the decision provider.",
          },
        });
        expect(db.written()).toBeUndefined();
        expect(db.operations()).toBe(1);
        expect(fetch).not.toHaveBeenCalled();
      } finally {
        testFetchState.restore();
      }
    },
  );

  test("a separate key stays with its region: another one is refused without its own key", async () => {
    const fetch = createDecisionRequestSpy();
    try {
      const saveIn = async (apiKey?: string) => {
        const db = createSettingsDb("global", {
          providers: [
            { provider: "openai", apiKey: "shared-key", region: "global" },
          ],
          overrideModels: null,
          decision: { ...openaiDecision, apiKey: "separate-key" },
        });
        const result = await updateAIConfig.handler(
          createTestHandlerContext<UpdateContext>({
            scopedDb: NO_DB,
            audit: auditRecorderDouble(),
            safeDb: db.safeDb,
            body: {
              revision: STORED_REVISION,
              providers: [{ provider: "openai" }],
              decision: { ...openaiDecision, region: "global", apiKey },
            },
          }),
        );
        return { db, result };
      };
      const refused = await saveIn();
      expect(refused.result).toMatchObject({
        code: 400,
        response: {
          code: "ai_config_decision_invalid",
          message: "API key is required for the decision model",
        },
      });
      expect(refused.db.written()).toBeUndefined();
      expect(fetch).not.toHaveBeenCalled();

      const saved = await saveIn("global-key");
      expect(saved.result).toMatchObject({ decision: { region: "global" } });
      expect(saved.db.written()).toBeDefined();
      expect(fetch).toHaveBeenCalledTimes(1);
    } finally {
      testFetchState.restore();
    }
  });

  test.each(["existing", "new"] as const)(
    "allows removing the provider using a separate decision key (%s)",
    async (keyMode) => {
      const fetch = createDecisionRequestSpy();
      try {
        const db = createSettingsDb("global", {
          providers: TANSTACK_AI_PROVIDERS.map((provider) => ({
            provider,
            apiKey: "test-key",
            region: "global",
          })),
          overrideModels,
          decision:
            keyMode === "existing"
              ? { ...openaiDecision, apiKey: "separate-key" }
              : openaiDecision,
        });
        const result = await updateAIConfig.handler(
          createTestHandlerContext<UpdateContext>({
            scopedDb: NO_DB,
            audit: auditRecorderDouble(),
            safeDb: db.safeDb,
            body: {
              revision: STORED_REVISION,
              providers: [{ provider: "google" }],
              overrideModels,
              ...(keyMode === "new"
                ? { decision: { ...openaiDecision, apiKey: "separate-key" } }
                : {}),
            },
          }),
        );
        expect(result).toMatchObject({
          providers: [{ provider: "google", region: "global" }],
          decision: { ...openaiDecision, apiKeyMasked: "****" },
        });
        const written = db.written();
        expect(written).toBeDefined();
        if (!written) {
          panic("Expected saved settings");
        }
        const saved = await decryptAIConfig(
          toSafeId<"organization">("org_test"),
          written.aiConfigEncrypted,
          written.aiConfigIv,
        );
        expect(saved.decision).toEqual({
          ...openaiDecision,
          apiKey: "separate-key",
          ...(keyMode === "new" ? { apiKeyId: expect.any(String) } : {}),
        });
        expect(fetch).toHaveBeenCalledTimes(keyMode === "new" ? 1 : 0);
        if (keyMode === "new") {
          expect(fetch.mock.calls.at(0)?.at(0)).toBe(
            "https://eu.api.openai.com/v1/decisions",
          );
        }
      } finally {
        testFetchState.restore();
      }
    },
  );
});

describe("Azure AI Foundry settings", () => {
  const azureOverrides = {
    fast: { provider: "azure_foundry", modelId: "fast-prod" },
    chat: { provider: "azure_foundry", modelId: "chat-prod" },
    reasoning: { provider: "azure_foundry", modelId: "chat-prod" },
  } as const;
  const CHAT = { name: "chat-prod", family: "openai" } as const;
  const FAST = { name: "fast-prod", family: "openai" } as const;
  const CLAUDE = { name: "claude-review", family: "anthropic" } as const;
  // What the probe double reports serving each family's deployments.
  const SERVED_OPENAI = "gpt-5.4-mini-2026-03-17";
  const SERVED_CLAUDE = "claude-opus-5-5";

  const recordProbes = () => {
    const requests: { url: string; apiKey: string | null; body: unknown }[] =
      [];
    const probe = spyOn(outbound, "safeOutboundFetchBytes").mockImplementation(
      async (options) => {
        const body: unknown =
          typeof options.body === "string"
            ? JSON.parse(options.body)
            : undefined;
        const url = String(options.url);
        const headers = new Headers(options.headers);
        requests.push({
          url,
          apiKey: headers.get("api-key") ?? headers.get("x-api-key"),
          body,
        });
        const messages = url.includes("/anthropic/");
        return Result.ok({
          body: new TextEncoder().encode(
            JSON.stringify(
              messages
                ? { type: "message", model: SERVED_CLAUDE }
                : { status: "completed", model: "deployment-name" },
            ),
          ).buffer,
          headers: new Headers(
            messages ? {} : { "x-ms-served-model": SERVED_OPENAI },
          ),
          ok: true,
          status: 200,
        });
      },
    );
    return { probe, requests };
  };

  const saveAzure = async (
    db: ReturnType<typeof createSettingsDb>,
    body: Omit<UpdateContext["body"], "revision">,
  ) =>
    await updateAIConfig.handler(
      createTestHandlerContext<UpdateContext>({
        scopedDb: NO_DB,
        audit: auditRecorderDouble(),
        safeDb: db.safeDb,
        body: { ...body, revision: STORED_REVISION },
      }),
    );

  test("validates every deployment on its family's API and stores the model it serves", async () => {
    const { probe, requests } = recordProbes();
    try {
      const db = createSettingsDb();
      const result = await saveAzure(db, {
        providers: [
          {
            provider: "azure_foundry",
            apiKey: "azure-fixture-key",
            endpoint: "https://example.openai.azure.com/openai/v1/",
            deployments: [CHAT, FAST, CLAUDE],
          },
        ],
        overrideModels: {
          ...azureOverrides,
          pdf: { provider: "azure_foundry", modelId: CLAUDE.name },
        },
      });
      expect(result).toMatchObject({
        providers: [
          {
            provider: "azure_foundry",
            endpoint: "https://example.openai.azure.com/openai",
            deployments: {
              status: "validated",
              deployments: [
                { ...CHAT, catalogModelId: "gpt-5.4-mini" },
                { ...FAST, catalogModelId: "gpt-5.4-mini" },
                { ...CLAUDE, catalogModelId: "claude-opus-5-5" },
              ],
            },
          },
        ],
        overrideModels: {
          ...azureOverrides,
          pdf: { provider: "azure_foundry", modelId: CLAUDE.name },
        },
      });
      expect(JSON.stringify(result)).not.toContain("azure-fixture-key");
      expect(requests.map(({ url, apiKey }) => ({ url, apiKey }))).toEqual([
        {
          url: "https://example.openai.azure.com/openai/v1/responses?api-version=v1",
          apiKey: "azure-fixture-key",
        },
        {
          url: "https://example.openai.azure.com/openai/v1/responses?api-version=v1",
          apiKey: "azure-fixture-key",
        },
        {
          url: "https://example.services.ai.azure.com/anthropic/v1/messages",
          apiKey: "azure-fixture-key",
        },
      ]);
      expect(requests.map(({ body }) => body)).toMatchObject([
        { model: "chat-prod" },
        { model: "fast-prod" },
        { model: "claude-review" },
      ]);
      const written = db.written();
      if (!written) {
        throw new Error("Expected saved settings");
      }
      const saved = await decryptAIConfig(
        toSafeId<"organization">("org_test"),
        written.aiConfigEncrypted,
        written.aiConfigIv,
      );
      expect(saved.providers).toEqual([
        {
          provider: "azure_foundry",
          apiKey: "azure-fixture-key",
          apiKeyId: expect.any(String),
          baseURL: "https://example.openai.azure.com/openai",
          deployments: [
            { ...CHAT, servedModel: SERVED_OPENAI },
            { ...FAST, servedModel: SERVED_OPENAI },
            { ...CLAUDE, servedModel: SERVED_CLAUDE },
          ],
        },
      ]);
    } finally {
      probe.mockRestore();
    }
  });

  test("a stored key is not tried at another resource", async () => {
    const { probe, requests } = recordProbes();
    try {
      const stored: OrgAIConfig = {
        providers: [
          {
            provider: "azure_foundry",
            apiKey: "azure-stored-key",
            baseURL: "https://example.openai.azure.com/openai",
            deployments: [CHAT, FAST],
          },
        ],
        overrideModels: azureOverrides,
        decision: null,
      };
      const saveAt = async (endpoint: string, apiKey?: string | null) => {
        const db = createSettingsDb("global", stored);
        const result = await saveAzure(db, {
          providers: [{ provider: "azure_foundry", endpoint, apiKey }],
          overrideModels: azureOverrides,
        });
        return { db, result };
      };
      for (const apiKey of [undefined, null]) {
        const { db, result } = await saveAt(
          "https://other.openai.azure.com",
          apiKey,
        );
        expect(db.written()).toBeUndefined();
        expect(result).toMatchObject({
          code: 400,
          response: {
            code: "ai_config_provider_invalid",
            message: "API key is required for azure_foundry",
          },
        });
      }
      expect(requests).toEqual([]);

      // Another spelling of the same resource is the same address.
      expect(
        (await saveAt("https://example.openai.azure.com/openai/v1/")).result,
      ).toMatchObject({ providers: [{ provider: "azure_foundry" }] });
      await saveAt("https://other.openai.azure.com", "azure-other-key");
      expect(requests).not.toHaveLength(0);
      for (const { url, apiKey } of requests) {
        expect({ host: new URL(url).host, apiKey }).toEqual({
          host: "other.openai.azure.com",
          apiKey: "azure-other-key",
        });
      }
    } finally {
      probe.mockRestore();
    }
  });

  test("a legacy config without deployments loads and is validated on its next save", async () => {
    const { probe, requests } = recordProbes();
    try {
      // The shape configs stored before this provider ran on the Responses
      // API: a project endpoint without `/v1` and a dated API version.
      const legacyProvider = {
        provider: "azure_foundry",
        apiKey: "azure-legacy-key",
        baseURL:
          "https://example.services.ai.azure.com/api/projects/contracts/openai",
        apiVersion: "2024-10-21",
      } as const;
      const legacy: OrgAIConfig = {
        providers: [legacyProvider],
        overrideModels: azureOverrides,
        decision: null,
      };
      const missing = await saveAzure(createSettingsDb("global", legacy), {
        providers: [{ provider: "azure_foundry" }],
      });
      expect(missing).toMatchObject({
        code: 400,
        response: {
          code: "ai_config_provider_invalid",
          message: "Add at least one deployment for azure_foundry",
        },
      });
      expect(requests).toHaveLength(0);

      const db = createSettingsDb("global", legacy);
      const result = await saveAzure(db, {
        providers: [
          {
            provider: "azure_foundry",
            deployments: [CHAT, FAST],
          },
        ],
      });
      expect(result).toMatchObject({
        providers: [
          {
            provider: "azure_foundry",
            endpoint: "https://example.services.ai.azure.com/openai",
            deployments: { status: "validated" },
          },
        ],
      });
      expect(JSON.stringify(result)).not.toContain("2024-10-21");
      // The stored key is reused; the project endpoint is called on its
      // resource with the only API version `/openai/v1` accepts.
      expect(requests).toHaveLength(2);
      expect(requests.at(0)?.apiKey).toBe("azure-legacy-key");
      expect(requests.at(0)?.url).toBe(
        "https://example.services.ai.azure.com/openai/v1/responses?api-version=v1",
      );
      const written = db.written();
      if (!written) {
        throw new Error("Expected saved settings");
      }
      const saved = await decryptAIConfig(
        toSafeId<"organization">("org_test"),
        written.aiConfigEncrypted,
        written.aiConfigIv,
      );
      expect(saved.providers).toEqual([
        {
          provider: "azure_foundry",
          apiKey: "azure-legacy-key",
          baseURL: "https://example.services.ai.azure.com/openai",
          deployments: [
            { ...CHAT, servedModel: SERVED_OPENAI },
            { ...FAST, servedModel: SERVED_OPENAI },
          ],
        },
      ]);
    } finally {
      probe.mockRestore();
    }
  });

  test("an unchanged validated config is not called again and keeps its recorded models", async () => {
    const { probe, requests } = recordProbes();
    try {
      const recorded = [
        { ...CHAT, servedModel: "gpt-5.4-2026-01-01" },
        { ...FAST, servedModel: "gpt-5.4-2026-01-01" },
      ];
      const stored: OrgAIConfig = {
        providers: [
          {
            provider: "azure_foundry",
            apiKey: "azure-fixture-key",
            baseURL: "https://example.openai.azure.com/openai",
            deployments: recorded,
          },
        ],
        overrideModels: azureOverrides,
        decision: null,
      };
      for (const providers of [
        [{ provider: "azure_foundry" as const }],
        // Listing the same deployments again is no change either.
        [{ provider: "azure_foundry" as const, deployments: [CHAT, FAST] }],
      ]) {
        const db = createSettingsDb("global", stored);
        const result = await saveAzure(db, {
          providers,
          overrideModels: azureOverrides,
        });
        expect(result).toMatchObject({ overrideModels: azureOverrides });
        const written = db.written();
        if (!written) {
          throw new Error("Expected saved settings");
        }
        const saved = await decryptAIConfig(
          toSafeId<"organization">("org_test"),
          written.aiConfigEncrypted,
          written.aiConfigIv,
        );
        expect(saved.providers.at(0)).toMatchObject({ deployments: recorded });
      }
      expect(requests).toHaveLength(0);
    } finally {
      probe.mockRestore();
    }
  });

  test("changing a deployment's family validates it again on the other API", async () => {
    const { probe, requests } = recordProbes();
    try {
      const stored: OrgAIConfig = {
        providers: [
          {
            provider: "azure_foundry",
            apiKey: "azure-fixture-key",
            baseURL: "https://example.openai.azure.com/openai",
            deployments: [
              CHAT,
              FAST,
              { name: "claude-review", family: "openai" },
            ],
          },
        ],
        overrideModels: azureOverrides,
        decision: null,
      };
      const result = await saveAzure(createSettingsDb("global", stored), {
        providers: [
          { provider: "azure_foundry", deployments: [CHAT, FAST, CLAUDE] },
        ],
        overrideModels: azureOverrides,
      });
      expect(result).toMatchObject({ overrideModels: azureOverrides });
      expect(requests.map(({ url }) => new URL(url).pathname)).toEqual([
        "/openai/v1/responses",
        "/openai/v1/responses",
        "/anthropic/v1/messages",
      ]);
    } finally {
      probe.mockRestore();
    }
  });

  test("picks are limited to the provider's deployments, and the PDF role to Claude ones", async () => {
    const { probe } = recordProbes();
    try {
      const provider: UpdateContext["body"]["providers"][number] = {
        provider: "azure_foundry",
        apiKey: "azure-fixture-key",
        endpoint: "https://example.openai.azure.com",
        deployments: [CHAT, FAST, CLAUDE],
      };
      const unlisted = await saveAzure(createSettingsDb(), {
        providers: [provider],
        overrideModels: {
          ...azureOverrides,
          chat: { provider: "azure_foundry", modelId: "gpt-6-sol" },
        },
      });
      expect(unlisted).toMatchObject({
        code: 400,
        response: { code: "ai_config_model_invalid" },
      });
      const pdf = await saveAzure(createSettingsDb(), {
        providers: [provider],
        overrideModels: {
          ...azureOverrides,
          pdf: { provider: "azure_foundry", modelId: "chat-prod" },
        },
      });
      expect(pdf).toMatchObject({
        code: 400,
        response: { code: "ai_config_model_invalid" },
      });
      const claudePdf = await saveAzure(createSettingsDb(), {
        providers: [provider],
        overrideModels: {
          ...azureOverrides,
          pdf: { provider: "azure_foundry", modelId: CLAUDE.name },
        },
      });
      expect(claudePdf).toMatchObject({
        overrideModels: {
          pdf: { provider: "azure_foundry", modelId: CLAUDE.name },
        },
      });
      const unassigned = await saveAzure(createSettingsDb(), {
        providers: [provider],
        overrideModels: { chat: azureOverrides.chat },
      });
      expect(unassigned).toMatchObject({
        code: 400,
        response: {
          code: "ai_config_model_invalid",
          message: "Choose a deployment for the fast role",
        },
      });
    } finally {
      probe.mockRestore();
    }
  });

  test("Azure fields are refused for other providers, and other hosts for Azure", async () => {
    const { probe, requests } = recordProbes();
    try {
      const foreign = await saveAzure(createSettingsDb(), {
        providers: [
          {
            provider: "openai",
            apiKey: "sk-proj-fixture",
            endpoint: "https://example.openai.azure.com",
          },
        ],
      });
      expect(foreign).toMatchObject({
        code: 400,
        response: { code: "ai_config_provider_invalid" },
      });
      const gateway = await saveAzure(createSettingsDb(), {
        providers: [
          {
            provider: "azure_foundry",
            apiKey: "azure-fixture-key",
            endpoint: "https://gateway.example.com/openai/v1",
            deployments: [CHAT],
          },
        ],
        overrideModels: {
          fast: azureOverrides.chat,
          chat: azureOverrides.chat,
          reasoning: azureOverrides.chat,
        },
      });
      expect(gateway).toMatchObject({
        code: 400,
        response: { code: "ai_config_provider_invalid" },
      });
      expect(requests).toHaveLength(0);
    } finally {
      probe.mockRestore();
    }
  });
});

describe("OpenAI-compatible server settings", () => {
  const ENDPOINT = "https://models.example.com/v1";
  const CHAT_MODEL = {
    id: "local-chat",
    toolCalling: "supported",
    replyStart: "answer",
    contextWindowTokens: 32_768,
  } as const;
  const FAST_MODEL = {
    id: "local-fast",
    toolCalling: "unsupported",
    replyStart: "reasoning",
    contextWindowTokens: 8192,
  } as const;
  const compatibleOverrides = {
    fast: { provider: "openai_compatible", modelId: FAST_MODEL.id },
    chat: { provider: "openai_compatible", modelId: CHAT_MODEL.id },
    reasoning: { provider: "openai_compatible", modelId: CHAT_MODEL.id },
  } as const;

  /**
   * The server streams a models list naming `served`, as the probe's
   * transport does; every probe request is recorded.
   */
  const recordProbes = (served: readonly string[]) => {
    const requests: { url: string; authorization: string | null }[] = [];
    const probe = spyOn(
      outbound,
      "safeOutboundFetchStreamWithHeadersTimeout",
    ).mockImplementation(async (options) => {
      requests.push({
        url: String(options.url),
        authorization: new Headers(options.headers).get("authorization"),
      });
      const list = new TextEncoder().encode(
        JSON.stringify({ data: served.map((id) => ({ id })) }),
      );
      return Result.ok({
        body: new ReadableStream<Uint8Array>({
          start: (controller) => {
            controller.enqueue(list);
            controller.close();
          },
        }),
        headers: new Headers({ "content-type": "application/json" }),
        ok: true,
        status: 200,
      });
    });
    return { probe, requests };
  };

  const save = async (
    db: ReturnType<typeof createSettingsDb>,
    body: Omit<UpdateContext["body"], "revision">,
  ) =>
    await updateAIConfig.handler(
      createTestHandlerContext<UpdateContext>({
        scopedDb: NO_DB,
        audit: auditRecorderDouble(),
        safeDb: db.safeDb,
        body: { ...body, revision: STORED_REVISION },
      }),
    );

  const savedProviders = async (db: ReturnType<typeof createSettingsDb>) => {
    const written = db.written() ?? panic("Expected saved settings");
    return (
      await decryptAIConfig(
        toSafeId<"organization">("org_test"),
        written.aiConfigEncrypted,
        written.aiConfigIv,
      )
    ).providers;
  };

  const storedKeyless: OrgAIConfig = {
    providers: [
      {
        provider: "openai_compatible",
        apiKey: "stored-server-key",
        apiKeyId: "stored-server-key-id",
        baseURL: ENDPOINT,
        models: [CHAT_MODEL, FAST_MODEL],
      },
    ],
    overrideModels: compatibleOverrides,
    decision: null,
  };

  test("a server without a key is validated with one GET of its models and stored with them", async () => {
    const { probe, requests } = recordProbes([CHAT_MODEL.id, FAST_MODEL.id]);
    try {
      const db = createSettingsDb();
      const result = await save(db, {
        providers: [
          {
            provider: "openai_compatible",
            endpoint: `${ENDPOINT}/`,
            models: [CHAT_MODEL, FAST_MODEL],
          },
        ],
        overrideModels: compatibleOverrides,
      });
      expect(result).toMatchObject({
        providers: [
          {
            provider: "openai_compatible",
            region: "global",
            endpoint: ENDPOINT,
            openAICompatibleModels: {
              status: "validated",
              models: [CHAT_MODEL, FAST_MODEL],
            },
          },
        ],
        overrideModels: compatibleOverrides,
      });
      expect(JSON.stringify(result)).not.toContain("apiKeyMasked");
      expect(requests).toEqual([
        { url: `${ENDPOINT}/models`, authorization: null },
      ]);
      expect(await savedProviders(db)).toEqual([
        {
          provider: "openai_compatible",
          baseURL: ENDPOINT,
          models: [CHAT_MODEL, FAST_MODEL],
        },
      ]);
    } finally {
      probe.mockRestore();
    }
  });

  test("a model the server does not serve is refused before writing", async () => {
    const { probe } = recordProbes([CHAT_MODEL.id]);
    try {
      const db = createSettingsDb();
      const result = await save(db, {
        providers: [
          {
            provider: "openai_compatible",
            apiKey: "server-key",
            endpoint: ENDPOINT,
            models: [CHAT_MODEL, FAST_MODEL],
          },
        ],
        overrideModels: compatibleOverrides,
      });
      expect(result).toMatchObject({ code: 400 });
      expect(JSON.stringify(result)).toContain(FAST_MODEL.id);
      expect(JSON.stringify(result)).not.toContain("server-key");
      expect(db.written()).toBeUndefined();
    } finally {
      probe.mockRestore();
    }
  });

  test("a stored key stays with its address: another one is refused without its own key", async () => {
    const elsewhere = "https://elsewhere.example.com/v1";
    const { probe, requests } = recordProbes([CHAT_MODEL.id, FAST_MODEL.id]);
    const saveAt = async (
      endpoint: string,
      key: { apiKey?: string | null } = {},
      stored = storedKeyless,
    ) => {
      const db = createSettingsDb("global", stored);
      const result = await save(db, {
        providers: [{ provider: "openai_compatible", endpoint, ...key }],
        overrideModels: compatibleOverrides,
      });
      return { db, result };
    };
    try {
      const refused = await saveAt(elsewhere);
      expect(refused.result).toMatchObject({
        code: 400,
        response: {
          code: "ai_config_provider_invalid",
          message: "API key is required for openai_compatible",
        },
      });
      expect(refused.db.written()).toBeUndefined();
      expect(requests).toEqual([]);

      const written = await saveAt(`${ENDPOINT}/`);
      expect(await savedProviders(written.db)).toMatchObject([
        { apiKey: "stored-server-key", baseURL: ENDPOINT },
      ]);
      expect(requests).toEqual([]);

      for (const [key, authorization] of [
        [{ apiKey: "elsewhere-key" }, "Bearer elsewhere-key"],
        [{ apiKey: null }, null],
      ] as const) {
        const saved = await saveAt(elsewhere, key);
        expect(await savedProviders(saved.db)).toMatchObject([
          { baseURL: elsewhere },
        ]);
        expect(requests.splice(0)).toEqual([
          { url: `${elsewhere}/models`, authorization },
        ]);
      }

      const server = {
        provider: "openai_compatible",
        baseURL: ENDPOINT,
        models: [CHAT_MODEL, FAST_MODEL],
      } satisfies OrgAIConfig["providers"][number];
      const keyless = await saveAt(
        elsewhere,
        {},
        {
          ...storedKeyless,
          providers: [server],
        },
      );
      expect(await savedProviders(keyless.db)).toEqual([
        { ...server, baseURL: elsewhere },
      ]);
    } finally {
      probe.mockRestore();
    }
  });

  test("an omitted key and models keep the stored ones; null removes the key", async () => {
    const { probe, requests } = recordProbes([CHAT_MODEL.id, FAST_MODEL.id]);
    try {
      const kept = createSettingsDb("global", storedKeyless);
      await save(kept, {
        providers: [{ provider: "openai_compatible" }],
        overrideModels: compatibleOverrides,
      });
      expect(await savedProviders(kept)).toEqual(storedKeyless.providers);
      // Nothing the check reads changed, so nothing was sent.
      expect(requests).toHaveLength(0);

      const removed = createSettingsDb("global", storedKeyless);
      await save(removed, {
        providers: [{ provider: "openai_compatible", apiKey: null }],
        overrideModels: compatibleOverrides,
      });
      expect(await savedProviders(removed)).toEqual([
        {
          provider: "openai_compatible",
          baseURL: ENDPOINT,
          models: [CHAT_MODEL, FAST_MODEL],
        },
      ]);
      expect(requests).toEqual([
        { url: `${ENDPOINT}/models`, authorization: null },
      ]);
    } finally {
      probe.mockRestore();
    }
  });

  test("refuses fields of other providers, a regional setting, a private endpoint and the PDF role", async () => {
    const { probe, requests } = recordProbes([CHAT_MODEL.id, FAST_MODEL.id]);
    try {
      for (const body of [
        {
          revision: STORED_REVISION,
          providers: [
            {
              provider: "openai_compatible",
              endpoint: ENDPOINT,
              models: [CHAT_MODEL],
              region: "eu",
            },
          ],
        },
        {
          revision: STORED_REVISION,
          providers: [
            {
              provider: "openai_compatible",
              endpoint: ENDPOINT,
              models: [CHAT_MODEL],
              deployments: [{ name: "chat-prod", family: "openai" }],
            },
          ],
        },
        {
          revision: STORED_REVISION,
          providers: [
            { provider: "google", apiKey: "google-key", models: [CHAT_MODEL] },
          ],
        },
        // Private and loopback servers need the operator's allowlist.
        {
          revision: STORED_REVISION,
          providers: [
            {
              provider: "openai_compatible",
              endpoint: "http://10.0.0.5:8000/v1",
              models: [CHAT_MODEL],
            },
          ],
        },
        {
          revision: STORED_REVISION,
          providers: [
            {
              provider: "openai_compatible",
              endpoint: "https://localhost:8443/v1",
              models: [CHAT_MODEL],
            },
          ],
        },
      ] satisfies UpdateContext["body"][]) {
        const db = createSettingsDb();
        expect(await save(db, body)).toMatchObject({ code: 400 });
        expect(db.written()).toBeUndefined();
      }
      expect(requests).toHaveLength(0);

      const pdf = createSettingsDb();
      expect(
        await save(pdf, {
          providers: [
            {
              provider: "openai_compatible",
              endpoint: ENDPOINT,
              models: [CHAT_MODEL, FAST_MODEL],
            },
          ],
          overrideModels: {
            ...compatibleOverrides,
            pdf: { provider: "openai_compatible", modelId: CHAT_MODEL.id },
          },
        }),
      ).toMatchObject({ code: 400 });
      expect(pdf.written()).toBeUndefined();
    } finally {
      probe.mockRestore();
    }
  });
});
