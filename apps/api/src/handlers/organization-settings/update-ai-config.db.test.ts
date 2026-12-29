import { panic, Result } from "better-result";
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  type Mock,
  mock,
  setSystemTime,
  spyOn,
  test,
} from "bun:test";
import { eq } from "drizzle-orm";
import * as v from "valibot";

import "@/api/tests/setup-env";

import { API_VERSION_CONFLICT_ERROR_CODE } from "@stll/api-contract";
import {
  ABSENT_AI_CONFIG_REVISION,
  UNREADABLE_AI_CONFIG_REVISION,
} from "@stll/api-contract/organization-ai-config";
import { createTestClock } from "@stll/test-kit";
import { createTestState } from "@stll/test-state";

import type { SafeDb } from "@/api/db/safe-db";
import { organizationSettings } from "@/api/db/schema";
import { createSafeDb } from "@/api/db/scoped";
import { env } from "@/api/env";
import deleteAIConfig from "@/api/handlers/organization-settings/delete-ai-config";
import readAIConfig from "@/api/handlers/organization-settings/read-ai-config";
import updateAIConfig, {
  updateAIConfigConfig,
} from "@/api/handlers/organization-settings/update-ai-config";
import { HttpStatusResponse } from "@/api/http/status";
import { decryptAIConfig } from "@/api/lib/ai-config-crypto";
import { createBackgroundAuditRecorder } from "@/api/lib/audit-log";
import * as outbound from "@/api/lib/auth/authorized-outbound-fetch";
import * as rateLimit from "@/api/lib/rate-limit/validate-provider-rate-limit";
import { SafeOutboundFetchError } from "@/api/lib/safe-outbound-fetch";
import {
  createTestHandlerContext,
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

type UpdateContext = Parameters<typeof updateAIConfig.handler>[0];
type SaveBody = UpdateContext["body"];

const clock = createTestClock();
let testDb: TestDatabase;
let ids: TestIds;
let probe: Mock<typeof outbound.safeOutboundFetchBytes>;
let budget: Mock<typeof rateLimit.consumeValidateProviderRateLimit>;
const testState = createTestState({ file: import.meta.path, config: env });

testState.beforeAll(async () => {
  testDb = await getTestDb();
  ids = createTestIds();
  await setupRlsTestData(testDb, ids);
});
beforeEach(async () => {
  await testDb
    .delete(organizationSettings)
    .where(eq(organizationSettings.organizationId, ids.orgA));
  budget = spyOn(
    rateLimit,
    "consumeValidateProviderRateLimit",
  ).mockResolvedValue(true);
  probe = spyOn(outbound, "safeOutboundFetchBytes").mockImplementation(
    async () =>
      await Promise.resolve(
        Result.ok({
          body: new TextEncoder().encode('{"data":[]}').buffer,
          headers: new Headers(),
          ok: true,
          status: 200,
        }),
      ),
  );
});
afterEach(() => {
  setSystemTime();
  mock.restore();
});
afterAll(releaseTestDb);

const context = () => ({
  audit: createBackgroundAuditRecorder({
    organizationId: ids.orgA,
    userId: ids.userA1,
    workspaceId: null,
    execution: {
      performer: { type: "user", id: ids.userA1 },
      trigger: { type: "system", source: "ai_config_revision_test" },
    },
  }),
  scopedDb: NO_DB,
  safeDb: asTestRaw<SafeDb>(createSafeDb(testDb, [], ids.orgA, ids.userA1)),
  session: { activeOrganizationId: ids.orgA },
  user: { id: ids.userA1 },
});

const read = async () => {
  const response = await readAIConfig.handler(
    createTestHandlerContext<Parameters<typeof readAIConfig.handler>[0]>(
      context(),
    ),
  );
  return response instanceof HttpStatusResponse
    ? panic("The AI configuration could not be read")
    : response;
};

const save = async (body: SaveBody) =>
  await updateAIConfig.handler(
    createTestHandlerContext<UpdateContext>({ ...context(), body }),
  );

const remove = async (revision: string) =>
  await deleteAIConfig.handler(
    createTestHandlerContext<Parameters<typeof deleteAIConfig.handler>[0]>({
      ...context(),
      body: { revision },
    }),
  );

const storedKeys = async () => {
  const [row] = await testDb
    .select({
      ciphertext: organizationSettings.aiConfigEncrypted,
      iv: organizationSettings.aiConfigIv,
    })
    .from(organizationSettings)
    .where(eq(organizationSettings.organizationId, ids.orgA));
  const stored = await decryptAIConfig(ids.orgA, row?.ciphertext, row?.iv);
  return stored
    .unwrap()
    .providers.map(({ provider, apiKey }) => ({ provider, apiKey }));
};

const GOOGLE = { provider: "google", apiKey: "google-key" } as const;
const ANTHROPIC = { provider: "anthropic", apiKey: "anthropic-key" } as const;
const OPENAI = { provider: "openai", apiKey: "openai-key" } as const;

const REFUSED = {
  code: 409,
  response: { code: API_VERSION_CONFLICT_ERROR_CODE },
};

describe("a save names the AI configuration it was made from", () => {
  test("two saves from the same configuration keep both keys", async () => {
    await save({ revision: ABSENT_AI_CONFIG_REVISION, providers: [GOOGLE] });
    const { revision } = await read();

    const first = await save({
      revision,
      providers: [{ provider: "google" }, OPENAI],
    });
    expect(first).toMatchObject({
      providers: [{ provider: "google" }, { provider: "openai" }],
    });
    const second = await save({
      revision,
      providers: [{ provider: "google" }, ANTHROPIC],
    });
    expect(second).toMatchObject(REFUSED);
    expect(await storedKeys()).toEqual([GOOGLE, OPENAI]);

    await save({
      revision: (await read()).revision,
      providers: [{ provider: "google" }, { provider: "openai" }, ANTHROPIC],
    });
    expect(await storedKeys()).toEqual([GOOGLE, OPENAI, ANTHROPIC]);
  });

  test("the second of two first saves is refused", async () => {
    const { revision } = await read();
    expect(revision).toBe(ABSENT_AI_CONFIG_REVISION);
    await save({ revision, providers: [OPENAI] });
    expect(await save({ revision, providers: [ANTHROPIC] })).toMatchObject(
      REFUSED,
    );
    expect(await storedKeys()).toEqual([OPENAI]);
  });

  test("a change stored while the keys are checked refuses the save", async () => {
    const { revision } = await read();
    const answer = probe.getMockImplementation() ?? panic("Missing probe");
    // The other save runs whole between this save's read and its write.
    probe.mockImplementationOnce(async (options) => {
      await save({ revision, providers: [OPENAI] });
      return await answer(options);
    });
    expect(await save({ revision, providers: [ANTHROPIC] })).toMatchObject(
      REFUSED,
    );
    expect(await storedKeys()).toEqual([OPENAI]);
  });

  test("a save answers with the revision the next one builds on, and a removal names no configuration", async () => {
    const first = await save({
      revision: ABSENT_AI_CONFIG_REVISION,
      providers: [GOOGLE],
    });
    if (!("revision" in first)) {
      return panic("The first save was refused");
    }
    expect(first.revision).toBe((await read()).revision);
    const second = await save({
      revision: first.revision,
      providers: [{ provider: "google" }],
    });
    // Saving the same settings again is a new state of its own.
    expect(second).not.toMatchObject({ revision: first.revision });
    expect(await remove((await read()).revision)).toEqual({
      deleted: true,
      revision: ABSENT_AI_CONFIG_REVISION,
    });
    expect((await read()).revision).toBe(ABSENT_AI_CONFIG_REVISION);
    return undefined;
  });

  test("a removal made from an older configuration is refused and keeps every key", async () => {
    await save({ revision: ABSENT_AI_CONFIG_REVISION, providers: [GOOGLE] });
    const { revision } = await read();
    await save({ revision, providers: [{ provider: "google" }, OPENAI] });
    expect(await remove(revision)).toMatchObject(REFUSED);
    expect(await storedKeys()).toEqual([GOOGLE, OPENAI]);

    await remove((await read()).revision);
    expect((await read()).revision).toBe(ABSENT_AI_CONFIG_REVISION);
  });

  test("only a configuration that cannot be read is removed as unreadable", async () => {
    await save({ revision: ABSENT_AI_CONFIG_REVISION, providers: [GOOGLE] });
    expect(await remove(UNREADABLE_AI_CONFIG_REVISION)).toMatchObject(REFUSED);
    expect(await storedKeys()).toEqual([GOOGLE]);

    await testDb
      .update(organizationSettings)
      .set({ aiConfigEncrypted: Buffer.from("{not an encrypted config") })
      .where(eq(organizationSettings.organizationId, ids.orgA));
    expect(await remove(UNREADABLE_AI_CONFIG_REVISION)).toMatchObject({
      deleted: true,
    });
    expect((await read()).revision).toBe(ABSENT_AI_CONFIG_REVISION);
  });

  test("another organization setting leaves the revision alone", async () => {
    await save({ revision: ABSENT_AI_CONFIG_REVISION, providers: [GOOGLE] });
    const { revision } = await read();
    await testDb
      .update(organizationSettings)
      .set({ promptCachingEnabled: true, updatedAt: new Date(clock.now()) })
      .where(eq(organizationSettings.organizationId, ids.orgA));
    expect(await save({ revision, providers: [GOOGLE, OPENAI] })).toMatchObject(
      { providers: [{ provider: "google" }, { provider: "openai" }] },
    );
  });

  test("a stored key keeps its id until a key is entered again", async () => {
    const keyIds = async () => {
      const config = await read();
      return config.configured
        ? config.providers.map(({ apiKeyId }) => apiKeyId)
        : panic("No AI configuration is stored");
    };
    await save({ revision: ABSENT_AI_CONFIG_REVISION, providers: [GOOGLE] });
    const [first] = await keyIds();
    expect(first).toEqual(expect.any(String));

    await save({
      revision: (await read()).revision,
      providers: [{ provider: "google" }, OPENAI],
    });
    const [kept, added] = await keyIds();
    expect(kept).toBe(first);
    expect(added).not.toBe(first);

    // The same secret entered again is a new entry, and its mask tells
    // nothing of that.
    const saved = await save({
      revision: (await read()).revision,
      providers: [GOOGLE, { provider: "openai" }],
    });
    const [replaced, untouched] = await keyIds();
    expect(replaced).not.toBe(first);
    expect(untouched).toBe(added);
    expect(saved).toMatchObject({
      providers: [
        { apiKeyId: replaced, apiKeyMasked: "****" },
        { apiKeyId: added, apiKeyMasked: "****" },
      ],
    });
    expect(JSON.stringify(await read())).not.toContain(GOOGLE.apiKey);
  });

  test("a change that names no revision is refused with the request to reload", async () => {
    await save({ revision: ABSENT_AI_CONFIG_REVISION, providers: [GOOGLE] });
    const refused = {
      ...REFUSED,
      response: {
        ...REFUSED.response,
        message:
          "AI configuration changed while it was being edited; reload and try again",
      },
    };
    expect(
      await save(v.parse(updateAIConfigConfig.body, { providers: [OPENAI] })),
    ).toMatchObject(refused);
    const { revision } = v.parse(deleteAIConfig.config.body, {});
    expect(await remove(revision)).toMatchObject(refused);
    expect(await storedKeys()).toEqual([GOOGLE]);
  });
});

describe("a save sends a message with each new OpenAI or OpenRouter key", () => {
  const OPENROUTER = {
    provider: "openrouter",
    apiKey: "openrouter-key",
  } as const;

  const reply = (status: number, body: unknown) =>
    Result.ok({
      body: new TextEncoder().encode(JSON.stringify(body)).buffer,
      headers: new Headers(),
      ok: status < 300,
      status,
    });

  /** The free checks pass; `message` answers the message. */
  const messagesAnswer = (
    message: () => Awaited<ReturnType<typeof outbound.safeOutboundFetchBytes>>,
  ) => {
    probe.mockImplementation(
      async ({ method }) =>
        await Promise.resolve(
          method === "POST" ? message() : reply(200, { data: [] }),
        ),
    );
  };
  const requests = () =>
    probe.mock.calls.map(
      ([{ method, url }]) => `${method ?? "GET"} ${new URL(url).host}`,
    );

  test("after its free check, and none for a kept key or another provider", async () => {
    messagesAnswer(() => reply(200, {}));
    await save({
      revision: ABSENT_AI_CONFIG_REVISION,
      providers: [OPENAI, OPENROUTER, GOOGLE],
    });
    expect(requests()).toEqual([
      "GET api.openai.com",
      "GET eu.openrouter.ai",
      "GET generativelanguage.googleapis.com",
      "POST api.openai.com",
      "POST openrouter.ai",
    ]);
    probe.mockClear();
    await save({
      revision: (await read()).revision,
      providers: [
        { provider: "openai" },
        { provider: "openrouter" },
        ANTHROPIC,
      ],
    });
    expect(requests()).toEqual(["GET api.anthropic.com"]);
  });

  test("none where any free check refuses", async () => {
    probe.mockImplementation(
      async ({ url }) =>
        await Promise.resolve(
          reply(new URL(url).host === "api.anthropic.com" ? 401 : 200, {}),
        ),
    );
    expect(
      await save({
        revision: ABSENT_AI_CONFIG_REVISION,
        providers: [OPENAI, ANTHROPIC],
      }),
    ).toMatchObject({ code: 400 });
    expect(requests()).toEqual(["GET api.openai.com", "GET api.anthropic.com"]);
  });

  test("a refused message keeps the stored key", async () => {
    messagesAnswer(() => reply(200, {}));
    await save({ revision: ABSENT_AI_CONFIG_REVISION, providers: [OPENAI] });
    const { revision } = await read();
    probe.mockClear();
    messagesAnswer(() => reply(429, { error: { code: "insufficient_quota" } }));

    expect(
      await save({
        revision,
        providers: [{ provider: "openai", apiKey: "replacement-key" }],
      }),
    ).toMatchObject({
      code: 400,
      response: { code: "ai_config_openai_insufficient_quota" },
    });
    expect(requests()).toEqual(["GET api.openai.com", "POST api.openai.com"]);
    expect(await storedKeys()).toEqual([OPENAI]);
    expect((await read()).revision).toBe(revision);
  });

  test("an unanswered message stores the key", async () => {
    messagesAnswer(() =>
      Result.err(new SafeOutboundFetchError({ message: "Request timed out" })),
    );
    await save({ revision: ABSENT_AI_CONFIG_REVISION, providers: [OPENAI] });
    expect(requests()).toEqual(["GET api.openai.com", "POST api.openai.com"]);
    expect(await storedKeys()).toEqual([OPENAI]);
  });

  test("none, and no check, for a key of only spaces, which keeps the stored one", async () => {
    messagesAnswer(() => reply(200, {}));
    const workspace = { ...ANTHROPIC, anthropicWorkspaceId: "wrkspc_fixture" };
    await save({
      revision: ABSENT_AI_CONFIG_REVISION,
      providers: [OPENAI, workspace],
    });
    const before = await read();
    probe.mockClear();

    const saved = await save({
      revision: before.revision,
      providers: [
        { provider: "openai", apiKey: "   " },
        { provider: "anthropic", apiKey: "   " },
      ],
    });
    expect(requests()).toEqual([]);
    expect(saved).toMatchObject({ revision: expect.any(String) });
    const { revision: _revision, ...kept } = before;
    expect(await read()).toMatchObject(kept);
    expect(await storedKeys()).toEqual([OPENAI, ANTHROPIC]);
  });

  test("none once the free checks used up the time, and the key is stored", async () => {
    const started = new Date("2026-01-01T00:00:00.000Z");
    setSystemTime(started);
    probe.mockImplementation(async () => {
      setSystemTime(new Date(started.getTime() + 20_000));
      return await Promise.resolve(reply(200, { data: [] }));
    });
    await save({ revision: ABSENT_AI_CONFIG_REVISION, providers: [OPENAI] });
    expect(requests()).toEqual(["GET api.openai.com"]);
    expect(await storedKeys()).toEqual([OPENAI]);
  });
});

describe("a save that asks a provider draws on the budget of provider checks", () => {
  test("past it nothing is asked or stored", async () => {
    budget.mockResolvedValue(false);
    expect(
      await save({ revision: ABSENT_AI_CONFIG_REVISION, providers: [OPENAI] }),
    ).toMatchObject({ code: 429, response: { code: "rate_limited" } });
    expect(budget.mock.calls).toEqual([[{ userId: ids.userA1 }]]);
    expect(probe).not.toHaveBeenCalled();
    expect((await read()).revision).toBe(ABSENT_AI_CONFIG_REVISION);
  });

  test("a save that keeps its keys does not count", async () => {
    await save({ revision: ABSENT_AI_CONFIG_REVISION, providers: [OPENAI] });
    budget.mockClear();
    budget.mockResolvedValue(false);
    expect(
      await save({
        revision: (await read()).revision,
        providers: [{ provider: "openai" }],
      }),
    ).toMatchObject({ providers: [{ provider: "openai" }] });
    expect(budget).not.toHaveBeenCalled();
  });
});
