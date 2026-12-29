/**
 * Organization settings loaders read through the caller's handle. Under a
 * request scope (role `stella`), the `organization_settings` policy is what
 * keeps another organization's row out of reach, so each probe runs under the
 * membership-scoped factory request authentication builds, with the other
 * organization's settings row present.
 */

import { panic } from "better-result";
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { eq } from "drizzle-orm";

import { createTestState } from "@stll/test-state";

import { member, organization } from "@/api/db/auth-schema";
import type { ScopedDb } from "@/api/db/safe-db";
import {
  ORGANIZATION_ACCESS_STATE,
  organizationAccessStates,
  organizationSettings,
  organizationToolCredentials,
  usageEntitlements,
  usagePolicies,
  usageSeatAssignments,
} from "@/api/db/schema";
import { createMembershipScopedDb } from "@/api/db/scoped";
import { env } from "@/api/env";
import readAIAvailability from "@/api/handlers/organization-settings/ai-availability/get";
import type { OrgAIConfig } from "@/api/lib/ai-config";
import { encryptAIConfig } from "@/api/lib/ai-config-crypto";
import {
  createOrgAISettingsGetter,
  loadManagedAIResidency,
  loadOrgAIConfig,
  loadOrgAISettings,
  loadOrgSettingsForAuth,
} from "@/api/lib/ai-config-loader";
import { ORG_AI_CONFIG_STATUS } from "@/api/lib/ai-config-loader-core";
import {
  AI_CONFIG_UNREADABLE_ERROR_CODE,
  AI_MEMBER_ASSIGNMENT_REQUIRED_ERROR_CODE,
} from "@/api/lib/ai-config-response";
import { resolveFeatureAccessSnapshot } from "@/api/lib/auth/feature-access/context";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import type { ManagedAIResidency } from "@/api/lib/chat/ai-data-policy";
import {
  encryptContent,
  toolCredentialCipher,
} from "@/api/lib/content-encryption";
import { runWithMeasuredQueryCounter } from "@/api/lib/db-query-counter";
import { withAggregateTransaction } from "@/api/lib/db/aggregate-lock";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import {
  loadWebSearchKeys,
  loadWebSearchProvidersForOrg,
} from "@/api/lib/web-search/load-org-keys";
import { resolveWebSearchProvidersFromEnv } from "@/api/lib/web-search/select-provider";
import {
  mintAuthProviderId,
  mintAuthProviderIdValue,
} from "@/api/tests/helpers/auth-provider-id";
import {
  createTestHandlerContext,
  NO_AUDIT,
  NO_DB,
} from "@/api/tests/helpers/handler-context";
import { deleteOrganizationsForTest } from "@/api/tests/helpers/organization-deletion";
import {
  installRecordingAnalytics,
  installRecordingLogger,
} from "@/api/tests/helpers/recording-telemetry";
import type {
  RecordingAnalytics,
  RecordingLogger,
} from "@/api/tests/helpers/recording-telemetry";
import { driverScopedDb } from "@/api/tests/helpers/test-transaction";
import {
  createTestIds,
  setupRlsTestData,
} from "@/api/tests/security/rls-helpers";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import { getTestDb, releaseTestDb } from "@/api/tests/security/test-utils";
import type { TestDatabase } from "@/api/tests/security/test-utils";

// timeout: Boot the shared PGlite engine and complete schema before assertions.
setDefaultTimeout(120_000);

const testState = createTestState({ file: import.meta.path, config: env });

const configFor = (modelId: string): OrgAIConfig => ({
  providers: [{ provider: "google", apiKey: `${modelId}-key` }],
  overrideModels: {
    chat: { provider: "google", modelId },
    fast: { provider: "google", modelId },
    pdf: { provider: "google", modelId },
    reasoning: { provider: "google", modelId },
  },
  decision: null,
});

const configA = configFor("model-a");
const configB = configFor("model-b");

/**
 * Stored configs are normalized on read (model ids move to the current
 * catalog), so the per-organization provider key is what tells them apart.
 */
const providerKeys = (config: OrgAIConfig | null) =>
  config?.providers.map((provider) => provider.apiKey) ?? null;

let testDb: TestDatabase;
let ids: TestIds;
/** An organization whose stored AI config does not decrypt. */
const corruptOrgId = mintAuthProviderId<"organization">();
/** An organization with no settings row at all. */
const unsetOrgId = mintAuthProviderId<"organization">();
const seededOrgId = mintAuthProviderId<"organization">();
const unreadableMarker = "fake-provider-key-must-not-escape";
const unreadableFixtures = [
  {
    name: "ciphertext only",
    organizationId: mintAuthProviderId<"organization">(),
  },
  { name: "IV only", organizationId: mintAuthProviderId<"organization">() },
  {
    name: "invalid JSON",
    organizationId: mintAuthProviderId<"organization">(),
  },
  {
    name: "schema-invalid JSON",
    organizationId: mintAuthProviderId<"organization">(),
  },
] as const;

/** The request scope authentication builds for a member of `organizationId`. */
const requestScope = (
  organizationId: SafeId<"organization">,
  userId: SafeId<"user">,
): ScopedDb =>
  driverScopedDb(
    createMembershipScopedDb(testDb, {
      organizationId,
      serverValidatedWorkspaceIds: [],
      userId,
    }),
  );

const webDeployment = {
  featureEnabled: true,
  exaEnabled: true,
  searchProvider: "tavily",
  fetchProvider: "jina",
  platformSearchApiKey: undefined,
  platformFetchApiKey: undefined,
} as const;

const storeSettings = async ({
  config,
  fetchKey,
  organizationId,
  promptCachingEnabled,
  managedAIResidency,
  searchKey,
}: {
  config: OrgAIConfig;
  fetchKey: string;
  organizationId: SafeId<"organization">;
  promptCachingEnabled: boolean;
  managedAIResidency: ManagedAIResidency;
  searchKey: string;
}) => {
  const encryptedConfig = await encryptAIConfig(organizationId, config);
  const search = await encryptContent(organizationId, searchKey);
  const fetch = await encryptContent(organizationId, fetchKey);
  await testDb
    .update(organizationSettings)
    .set({
      aiConfigEncrypted: encryptedConfig.ciphertext,
      aiConfigIv: encryptedConfig.iv,
      promptCachingEnabled,
      managedAIResidency,
      lawSuggestionsEnabledAt: new Date("2026-01-01T00:00:00Z"),
      webSearchApiKeyEncrypted: search.ciphertext,
      webSearchApiKeyIv: search.iv,
      urlFetchApiKeyEncrypted: fetch.ciphertext,
      urlFetchApiKeyIv: fetch.iv,
    })
    .where(eq(organizationSettings.organizationId, organizationId));
};

testState.beforeAll(async () => {
  testDb = await getTestDb();
  ids = createTestIds();
  await setupRlsTestData(testDb, ids);

  await storeSettings({
    config: configA,
    fetchKey: "fetch-a",
    organizationId: ids.orgA,
    promptCachingEnabled: false,
    managedAIResidency: "us",
    searchKey: "search-a",
  });
  await storeSettings({
    config: configB,
    fetchKey: "fetch-b",
    organizationId: ids.orgB,
    promptCachingEnabled: true,
    managedAIResidency: "eu",
    searchKey: "search-b",
  });

  await testDb.insert(organization).values([
    {
      id: corruptOrgId,
      name: "Corrupt settings",
      slug: `corrupt-settings-${corruptOrgId}`,
      createdAt: new Date(),
    },
    {
      id: seededOrgId,
      name: "Seeded settings",
      slug: `seeded-settings-${seededOrgId}`,
      createdAt: new Date(),
    },
    {
      id: unsetOrgId,
      name: "No settings",
      slug: `no-settings-${unsetOrgId}`,
      createdAt: new Date(),
    },
    ...unreadableFixtures.map(({ name, organizationId }) => ({
      id: organizationId,
      name: `Unreadable settings: ${name}`,
      slug: `unreadable-settings-${organizationId}`,
      createdAt: new Date(),
    })),
  ]);
  // Each scope below belongs to a current organization member.
  await testDb.insert(member).values(
    [
      corruptOrgId,
      unsetOrgId,
      seededOrgId,
      ...unreadableFixtures.map(({ organizationId }) => organizationId),
    ].map((organizationId) => ({
      id: mintAuthProviderIdValue(),
      organizationId,
      userId: ids.userA1,
      role: organizationId === seededOrgId ? "owner" : "member",
      createdAt: new Date(),
    })),
  );
  await testDb.insert(organizationSettings).values({
    organizationId: seededOrgId,
    practiceJurisdictions: [{ countryCode: "CZ", isPrimary: true }],
  });
  await testDb.insert(organizationSettings).values({
    organizationId: corruptOrgId,
    aiConfigEncrypted: Buffer.from("{not an encrypted config"),
    aiConfigIv: Buffer.alloc(12, 7),
    promptCachingEnabled: false,
    managedAIResidency: "us",
  });
  const invalidJson = await encryptContent(
    unreadableFixtures[2].organizationId,
    `{"apiKey":"${unreadableMarker}"`,
  );
  const invalidSchema = await encryptContent(
    unreadableFixtures[3].organizationId,
    JSON.stringify({ providers: [{ apiKey: unreadableMarker }] }),
  );
  await testDb.insert(organizationSettings).values([
    {
      organizationId: unreadableFixtures[0].organizationId,
      aiConfigEncrypted: Buffer.from(unreadableMarker),
    },
    {
      organizationId: unreadableFixtures[1].organizationId,
      aiConfigIv: Buffer.from(unreadableMarker),
    },
    {
      organizationId: unreadableFixtures[2].organizationId,
      aiConfigEncrypted: invalidJson.ciphertext,
      aiConfigIv: invalidJson.iv,
    },
    {
      organizationId: unreadableFixtures[3].organizationId,
      aiConfigEncrypted: invalidSchema.ciphertext,
      aiConfigIv: invalidSchema.iv,
    },
  ]);
});

afterAll(async () => {
  await deleteOrganizationsForTest(testDb, [
    corruptOrgId,
    unsetOrgId,
    seededOrgId,
    ...unreadableFixtures.map(({ organizationId }) => organizationId),
  ]);
  await releaseTestDb();
});

describe("organization settings under the request scope", () => {
  test("the policy, not the loaders' WHERE, hides another organization's row", async () => {
    const rows = await requestScope(
      ids.orgA,
      ids.userA1,
    )(
      async (tx) =>
        await tx
          .select({ organizationId: organizationSettings.organizationId })
          .from(organizationSettings),
    );

    expect(rows).toEqual([{ organizationId: ids.orgA }]);
  });

  test("loadOrgAIConfig reads its own organization and not another's", async () => {
    const scope = requestScope(ids.orgA, ids.userA1);

    expect(
      providerKeys(
        (
          await scope(
            async (tx) =>
              await loadOrgAIConfig(tx, {
                organizationId: ids.orgA,
                userId: ids.userA1,
              }),
          )
        ).unwrap(),
      ),
    ).toEqual(["model-a-key"]);
    expect(
      await scope(
        async (tx) =>
          await loadOrgAIConfig(tx, {
            organizationId: ids.orgB,
            userId: ids.userA1,
          }),
      ),
    ).toMatchObject({
      status: "error",
      error: { code: AI_MEMBER_ASSIGNMENT_REQUIRED_ERROR_CODE },
    });
  });

  test("another organization's AI settings are refused", async () => {
    const scope = requestScope(ids.orgB, ids.userB1);

    const own = (
      await scope(
        async (tx) =>
          await loadOrgAISettings(tx, {
            organizationId: ids.orgB,
            userId: ids.userB1,
          }),
      )
    ).unwrap();
    expect(providerKeys(own.orgAIConfig)).toEqual(["model-b-key"]);
    expect(own.promptCachingEnabled).toBe(true);
    expect(own.managedAIResidency).toBe("eu");
    expect(
      await scope(
        async (tx) =>
          await loadOrgAISettings(tx, {
            organizationId: ids.orgA,
            userId: ids.userA1,
          }),
      ),
    ).toMatchObject({
      status: "error",
      error: { code: AI_MEMBER_ASSIGNMENT_REQUIRED_ERROR_CODE },
    });
  });

  test("reads the configured residency and defaults absent settings", async () => {
    const configured = await requestScope(
      ids.orgA,
      ids.userA1,
    )(async (tx) => await loadManagedAIResidency(tx, ids.orgA));
    const unset = await requestScope(
      unsetOrgId,
      ids.userA1,
    )(async (tx) => await loadManagedAIResidency(tx, unsetOrgId));
    expect(configured).toBe("us");
    expect(unset).toBe("eu");
  });

  test("loadOrgAISettings reads config and preferences together", async () => {
    const scope = requestScope(ids.orgA, ids.userA1);

    const own = (
      await scope(
        async (tx) =>
          await loadOrgAISettings(tx, {
            organizationId: ids.orgA,
            userId: ids.userA1,
          }),
      )
    ).unwrap();
    expect(providerKeys(own.orgAIConfig)).toEqual(["model-a-key"]);
    expect(own.promptCachingEnabled).toBe(false);
    expect(own.managedAIResidency).toBe("us");
    expect(
      await scope(
        async (tx) =>
          await loadOrgAISettings(tx, {
            organizationId: ids.orgB,
            userId: ids.userA1,
          }),
      ),
    ).toMatchObject({
      status: "error",
      error: { code: AI_MEMBER_ASSIGNMENT_REQUIRED_ERROR_CODE },
    });
  });

  test("loadOrgSettingsForAuth reads its own organization and not another's", async () => {
    const scope = requestScope(ids.orgA, ids.userA1);

    const own = await scope(
      async (tx) =>
        await loadOrgSettingsForAuth(tx, {
          organizationId: ids.orgA,
          userId: ids.userA1,
        }),
    );
    expect(providerKeys(own.orgAIConfig)).toEqual(["model-a-key"]);
    expect(own.orgAIConfigStatus).toBe(ORG_AI_CONFIG_STATUS.ok);
    expect(own.promptCachingEnabled).toBe(false);
    expect(own.managedAIResidency).toBe("us");
    expect(own.lawSuggestions).toBe("on");
    expect(
      await scope(
        async (tx) =>
          await loadOrgSettingsForAuth(tx, {
            organizationId: ids.orgB,
            userId: ids.userA1,
          }),
      ),
    ).toEqual({
      orgAIConfig: null,
      orgAIConfigStatus: ORG_AI_CONFIG_STATUS.memberAssignmentRequired,
      managedAIResidency: "eu",
      desktopAIActions: "preferred",
      lawSuggestions: "off",
      promptCachingEnabled: true,
    });
  });

  test("loadWebSearchKeys reads its own organization and not another's", async () => {
    const scope = requestScope(ids.orgA, ids.userA1);

    expect(
      await scope(
        async (tx) => await loadWebSearchKeys(tx, ids.orgA, webDeployment),
      ),
    ).toEqual({ searchApiKey: "search-a", fetchApiKey: "fetch-a" });
    expect(
      await scope(
        async (tx) => await loadWebSearchKeys(tx, ids.orgB, webDeployment),
      ),
    ).toEqual({ searchApiKey: null, fetchApiKey: null });
  });

  test("a firm can read with Exa while search keeps its own key and other firms stay separate", async () => {
    const scope = requestScope(ids.orgA, ids.userA1);
    const encrypted = await toolCredentialCipher(ids.orgA, "exa", "eu").encrypt(
      "fixture-exa",
    );
    await testDb.insert(organizationToolCredentials).values({
      organizationId: ids.orgA,
      supplier: "exa",
      region: "eu",
      ciphertext: encrypted.ciphertext,
      iv: encrypted.iv,
      updatedBy: ids.userA1,
    });
    try {
      await scope(async (tx) => {
        await tx
          .update(organizationSettings)
          .set({ readService: "exa" })
          .where(eq(organizationSettings.organizationId, ids.orgA));
        expect(await loadWebSearchKeys(tx, ids.orgA, webDeployment)).toEqual({
          choices: { readService: "exa", searchService: null },
          exa: { apiKey: "fixture-exa", region: "eu" },
          searchApiKey: "search-a",
          fetchApiKey: null,
        });
        expect(await loadWebSearchKeys(tx, ids.orgB, webDeployment)).toEqual({
          searchApiKey: null,
          fetchApiKey: null,
        });
      });
    } finally {
      await testDb
        .delete(organizationToolCredentials)
        .where(eq(organizationToolCredentials.organizationId, ids.orgA));
      await testDb
        .update(organizationSettings)
        .set({ readService: null })
        .where(eq(organizationSettings.organizationId, ids.orgA));
    }
  });

  test("organization search policy also applies to direct registry provider loads", async () => {
    const scope = requestScope(ids.orgA, ids.userA1);
    await scope(async (tx) => {
      const [previous] = await tx
        .select({ overrides: organizationSettings.nativeToolOverrides })
        .from(organizationSettings)
        .where(eq(organizationSettings.organizationId, ids.orgA));
      await tx
        .update(organizationSettings)
        .set({ nativeToolOverrides: { "web-search": false } })
        .where(eq(organizationSettings.organizationId, ids.orgA));
      expect(
        await loadWebSearchProvidersForOrg(tx, ids.orgA, webDeployment),
      ).toEqual({ webSearchProvider: null, urlFetcher: null });
      await tx
        .update(organizationSettings)
        .set({ nativeToolOverrides: previous?.overrides ?? {} })
        .where(eq(organizationSettings.organizationId, ids.orgA));
    });
  });

  test("loadWebSearchProvidersForOrg resolves from the keys its own scope reads", async () => {
    const scope = requestScope(ids.orgA, ids.userA1);
    const describeProviders = (
      providers: ReturnType<typeof resolveWebSearchProvidersFromEnv>,
    ) => ({
      urlFetcher: providers.urlFetcher !== null,
      webSearchProvider: providers.webSearchProvider !== null,
    });

    expect(
      describeProviders(
        await scope(
          async (tx) => await loadWebSearchProvidersForOrg(tx, ids.orgA),
        ),
      ),
    ).toEqual(
      describeProviders(
        resolveWebSearchProvidersFromEnv({
          searchApiKey: "search-a",
          fetchApiKey: "fetch-a",
        }),
      ),
    );
  });
});

test("only AI consumers pay for the settings and membership reads", async () => {
  testState.setConfig("FEATURE_ORG_ACCESS_STATE", false);
  const load = async () =>
    await loadOrgSettingsForAuth(testDb, {
      organizationId: seededOrgId,
      userId: ids.userA1,
    });
  const eager = await runWithMeasuredQueryCounter(async (counter) => {
    await load();
    return counter.count;
  });
  expect(eager).toBe(2);

  await runWithMeasuredQueryCounter(async (counter) => {
    const getOrgAISettings = createOrgAISettingsGetter(load);
    expect(counter.count).toBe(0);
    const [first, second] = await Promise.all([
      getOrgAISettings(),
      getOrgAISettings(),
    ]);
    expect(first.orgAIConfigStatus).toBe(ORG_AI_CONFIG_STATUS.ok);
    expect(second).toBe(first);
    expect(await getOrgAISettings()).toBe(first);
    expect(counter.count).toBe(eager);
  });
});

test("a jurisdiction-only settings row keeps the default chat provider available", async () => {
  testState.patchConfig({
    AI_PROVIDER: "openrouter",
    OPENROUTER_API_KEY: "test-instance-key",
    REQUIRE_PERSONAL_AI_KEY: false,
    FEATURE_ORG_ACCESS_STATE: false,
  });
  const settings = await loadOrgSettingsForAuth(testDb, {
    organizationId: seededOrgId,
    userId: ids.userA1,
  });
  expect(settings).toEqual({
    orgAIConfig: null,
    orgAIConfigStatus: ORG_AI_CONFIG_STATUS.ok,
    managedAIResidency: "eu",
    desktopAIActions: "preferred",
    lawSuggestions: "off",
    promptCachingEnabled: true,
  });
  if (settings.orgAIConfigStatus !== ORG_AI_CONFIG_STATUS.ok) {
    panic("Seeded settings must be readable");
  }
  // What the request has read answers for a member who has not turned agents on
  // their computer on: the handler has no database to ask.
  const availability = await readAIAvailability.handler(
    createTestHandlerContext<Parameters<typeof readAIAvailability.handler>[0]>({
      ...settings,
      featureAccessSnapshot: await resolveFeatureAccessSnapshot({
        tx: testDb,
        organizationId: seededOrgId,
        userId: ids.userA1,
      }),
      audit: NO_AUDIT,
      safeDb: NO_DB,
      scopedDb: NO_DB,
      memberRole: sessionMemberRole("owner"),
      session: { activeOrganizationId: seededOrgId },
      user: { id: ids.userA1, email: "seed@example.test" },
    }),
  );
  expect(availability).toMatchObject({
    available: true,
    instanceProvisioned: true,
    orgConfigured: false,
    unavailableReason: null,
    providerConfiguration: "allowed",
    computer: { status: "feature_off" },
  });
});

describe("absent and unreadable settings", () => {
  let analytics: RecordingAnalytics;
  let logs: RecordingLogger;

  beforeEach(() => {
    analytics = installRecordingAnalytics();
    logs = installRecordingLogger();
  });

  afterEach(() => {
    analytics.restore();
    logs.restore();
  });

  test("an organization with no settings row reads as defaults", async () => {
    const scope = requestScope(unsetOrgId, ids.userA1);

    expect(
      await scope(
        async (tx) =>
          await loadOrgSettingsForAuth(tx, {
            organizationId: unsetOrgId,
            userId: ids.userA1,
          }),
      ),
    ).toEqual({
      orgAIConfig: null,
      orgAIConfigStatus: ORG_AI_CONFIG_STATUS.ok,
      managedAIResidency: "eu",
      desktopAIActions: "preferred",
      lawSuggestions: "off",
      promptCachingEnabled: true,
    });
    expect(
      (
        await scope(
          async (tx) =>
            await loadOrgAISettings(tx, {
              organizationId: unsetOrgId,
              userId: ids.userA1,
            }),
        )
      ).unwrap(),
    ).toEqual({
      orgAIConfig: null,
      promptCachingEnabled: true,
      managedAIResidency: "eu",
    });
    expect(
      await scope(
        async (tx) => await loadWebSearchKeys(tx, unsetOrgId, webDeployment),
      ),
    ).toEqual({ searchApiKey: null, fetchApiKey: null });
  });

  test("the auth read keeps an unreadable provider unavailable", async () => {
    const scope = requestScope(corruptOrgId, ids.userA1);

    expect(
      await scope(
        async (tx) =>
          await loadOrgSettingsForAuth(tx, {
            organizationId: corruptOrgId,
            userId: ids.userA1,
          }),
      ),
    ).toEqual({
      orgAIConfig: null,
      orgAIConfigStatus: ORG_AI_CONFIG_STATUS.unreadable,
      managedAIResidency: null,
      desktopAIActions: null,
      lawSuggestions: null,
      promptCachingEnabled: null,
    });
  });

  test.each(
    Object.entries({ config: loadOrgAIConfig, settings: loadOrgAISettings }),
  )("%s reads refuse unreadable provider settings", async (_name, load) => {
    const scope = requestScope(corruptOrgId, ids.userA1);
    const outcome = await scope(
      async (tx) =>
        await load(tx, {
          organizationId: corruptOrgId,
          userId: ids.userA1,
        }),
    );
    expect(outcome).toMatchObject({
      status: "error",
      error: { status: 503, code: AI_CONFIG_UNREADABLE_ERROR_CODE },
    });
  });

  test.each(unreadableFixtures)(
    "$name remains content-free through every settings reader",
    async ({ organizationId }) => {
      const scope = requestScope(organizationId, ids.userA1);
      const reader = { organizationId, userId: ids.userA1 };
      const [config, settings, auth] = await scope(
        async (tx) =>
          await Promise.all([
            loadOrgAIConfig(tx, reader),
            loadOrgAISettings(tx, reader),
            loadOrgSettingsForAuth(tx, reader),
          ]),
      );

      for (const result of [config, settings]) {
        expect(result).toMatchObject({
          status: "error",
          error: { status: 503, code: AI_CONFIG_UNREADABLE_ERROR_CODE },
        });
      }
      expect(auth).toEqual({
        orgAIConfig: null,
        orgAIConfigStatus: ORG_AI_CONFIG_STATUS.unreadable,
        managedAIResidency: null,
        desktopAIActions: null,
        lawSuggestions: null,
        promptCachingEnabled: null,
      });
      expect(
        JSON.stringify({
          capturedErrors: analytics.exceptions(),
          logRecords: logs.records,
          responseBodies: [config, settings, auth],
        }),
      ).not.toContain(unreadableMarker);
    },
  );
});

test("auth settings reads leave the database reusable for later transactions", async () => {
  const organizationId = ids.orgA;
  const userId = ids.userA1;
  for (let iteration = 0; iteration < 2; iteration += 1) {
    const settings = await loadOrgSettingsForAuth(testDb, {
      organizationId,
      userId,
    });
    expect(settings.orgAIConfigStatus).toBe(ORG_AI_CONFIG_STATUS.ok);
    expect(providerKeys(settings.orgAIConfig)).toEqual(["model-a-key"]);
    const members = await withAggregateTransaction(
      testDb,
      async (tx) =>
        await tx
          .select({ userId: member.userId })
          .from(member)
          .where(eq(member.organizationId, organizationId)),
    );
    expect(members.map(({ userId: memberUserId }) => memberUserId)).toContain(
      userId,
    );
  }
});

test("strict configuration readers expose settings only for admitted actors", async () => {
  const previousState = (
    await testDb
      .select()
      .from(organizationAccessStates)
      .where(eq(organizationAccessStates.organizationId, ids.orgA))
  ).at(0);
  const policyId = createSafeId<"usagePolicy">();
  const entitlementId = createSafeId<"usageEntitlement">();
  const assignmentId = createSafeId<"usageSeatAssignment">();
  const now = Date.now();
  await testDb.insert(usagePolicies).values({
    id: policyId,
    policyKey: `evidence-${policyId}`,
    displayName: "Evidence fixture",
    monthlyUsageUnits: 0,
    maxMembers: 8,
  });
  await testDb.insert(usageEntitlements).values({
    id: entitlementId,
    organizationId: ids.orgA,
    usagePolicyId: policyId,
    status: "active",
    seats: 2,
    currentPeriodStart: new Date(now - 60_000),
    currentPeriodEnd: new Date(now + 60_000),
    source: "manual",
  });
  await testDb
    .insert(organizationAccessStates)
    .values({
      organizationId: ids.orgA,
      state: ORGANIZATION_ACCESS_STATE.evaluationPeriod,
      evaluationStartedAt: new Date(now - 60_000),
      evaluationEndsAt: new Date(now + 60_000),
    })
    .onConflictDoUpdate({
      target: organizationAccessStates.organizationId,
      set: {
        state: ORGANIZATION_ACCESS_STATE.evaluationPeriod,
        evaluationStartedAt: new Date(now - 60_000),
        evaluationEndsAt: new Date(now + 60_000),
      },
    });
  await testDb
    .insert(usageSeatAssignments)
    .values({ id: assignmentId, organizationId: ids.orgA, userId: ids.userA1 });
  testState.setConfig("FEATURE_ORG_ACCESS_STATE", true);
  try {
    for (const load of [loadOrgAIConfig, loadOrgAISettings]) {
      const allowed = await load(testDb, {
        organizationId: ids.orgA,
        userId: ids.userA1,
      });
      const denied = await load(testDb, {
        organizationId: ids.orgA,
        userId: ids.userA2,
      });
      const admittedReader = { organizationId: ids.orgA, userId: ids.userA1 };
      const admittedRead = load(testDb, admittedReader);
      admittedReader.userId = ids.userA2;
      expect((await admittedRead).status).toBe("ok");
      const refusedReader = { organizationId: ids.orgA, userId: ids.userA2 };
      const refusedRead = load(testDb, refusedReader);
      refusedReader.userId = ids.userA1;
      expect((await refusedRead).status).toBe("error");
      expect(allowed.status).toBe("ok");
      expect(denied.status).toBe("error");
      if (denied.status === "error") {
        expect(denied.error.status).toBe(403);
      }
    }
  } finally {
    await testDb
      .delete(usageSeatAssignments)
      .where(eq(usageSeatAssignments.id, assignmentId));
    await testDb
      .delete(usageEntitlements)
      .where(eq(usageEntitlements.id, entitlementId));
    await testDb.delete(usagePolicies).where(eq(usagePolicies.id, policyId));
    if (previousState) {
      await testDb
        .update(organizationAccessStates)
        .set(previousState)
        .where(eq(organizationAccessStates.organizationId, ids.orgA));
    } else {
      await testDb
        .delete(organizationAccessStates)
        .where(eq(organizationAccessStates.organizationId, ids.orgA));
    }
  }
});
