import { Result, UnhandledException } from "better-result";
import { describe, expect, mock, test } from "bun:test";

import { API_FILE_SECURITY_REJECTED_ERROR_CODE } from "@stll/api-contract";
import type { ApiFileSecurityIssue } from "@stll/api-contract";
import {
  ACTION_ADMISSION_CODES,
  ACTION_ADMISSION_REFUSALS,
} from "@stll/api-contract/action-admission";
import { AI_FAILURE_CODES } from "@stll/api-contract/ai-errors";
import { createTestState } from "@stll/test-state";

import { safeDbFromScoped } from "@/api/db/safe-db";
import type { SafeDb, SafeDbError } from "@/api/db/safe-db";
import { env } from "@/api/env";
import tableChart from "@/api/handlers/chat/table-chart";
import { createHttpApp } from "@/api/http/app";
import { routes } from "@/api/http/route";
import { HttpStatusResponse } from "@/api/http/status";
import type { OrgAIConfig } from "@/api/lib/ai-config";
import { createOrgAISettingsGetter } from "@/api/lib/ai-config-loader";
import { ORG_AI_CONFIG_STATUS } from "@/api/lib/ai-config-loader-core";
import type { OrgAIConfigStatus } from "@/api/lib/ai-config-loader-core";
import {
  AI_CONFIG_UNREADABLE_ERROR_CODE,
  AI_MEMBER_ASSIGNMENT_REQUIRED_ERROR_CODE,
} from "@/api/lib/ai-config-response";
import {
  captureError,
  detached,
  resetCaptureWindows,
} from "@/api/lib/analytics/capture";
import {
  ACCOUNT_ACCESS,
  authorizeHandlerRunSize,
  createSafeHandler,
  createSafePublicHandler,
  createSafeRootHandler,
  errorCauseChainAttributes,
  resolveMeteringContext,
} from "@/api/lib/api-handlers";
import type { SafeHandlerLogContext } from "@/api/lib/api-handlers";
import type { AuditRecorder } from "@/api/lib/audit-log";
import { toSafeId } from "@/api/lib/branded-types";
import { ActionAdmissionError } from "@/api/lib/errors/action-admission-error";
import { PROVIDER_CALL_ERROR_MESSAGE } from "@/api/lib/errors/provider-call-error";
import { createProviderCallError } from "@/api/lib/errors/provider-call-failure";
import {
  DatabaseError,
  DatabaseRlsError,
  HandlerError,
  UsageLimitExceededError,
} from "@/api/lib/errors/tagged-errors";
import { runWithContentDeliveryScope } from "@/api/lib/files/content-delivery";
import { createPublicSearchAnswers } from "@/api/lib/legal-search/public-search-answers";
import { WorkRefusal } from "@/api/lib/load/work-admission";
import { handlerErrorContext } from "@/api/lib/observability/exception-context";
import {
  enrichRequestContext,
  getRequestContext,
  openRequestContext,
  runWithRequestIdScope,
} from "@/api/lib/observability/request-context";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { NO_ORGANIZATION_MODEL_DISPATCH } from "@/api/lib/rate-limit/model-dispatch-admission";
import { generateTanStackTextForTask } from "@/api/lib/tanstack-ai-generate";
import { createTestOrgAISettingsGetter } from "@/api/tests/helpers/handler-context";
import {
  instanceWireErrorModel,
  providerCallErrorCassettes,
  providerCallErrorSentinel,
} from "@/api/tests/helpers/provider-call-error-wire";
import { installProviderWireReplay } from "@/api/tests/helpers/provider-wire-replay";
import {
  installRecordingAnalytics,
  installRecordingLogger,
} from "@/api/tests/helpers/recording-telemetry";
import { serveForTest } from "@/api/tests/helpers/test-server";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { transactionDouble } from "@/api/tests/helpers/test-transaction";

const testState = createTestState({ file: import.meta.path, config: env });

const noopAuditRecorder: AuditRecorder = async () => undefined;

test.each([
  [
    "work refusal",
    () => {
      const refusal = new WorkRefusal({
        message: "Work capacity is unavailable",
        reason: "busy",
        retryAfterMs: 2000,
      });
      return new HandlerError({
        status: 503,
        code: "internal_error",
        message: refusal.message,
        retryable: true,
        retryAfterMs: refusal.retryAfterMs,
      });
    },
  ],
  [
    "provider refusal",
    () =>
      createProviderCallError({
        model: { provider: "openai", keySource: "byok" },
        status: 503,
        evidence: { status: 503, headers: { "Retry-After": "2" } },
      }),
  ],
])("%s never shortens the advised retry wait", async (_name, createError) => {
  const endpoint = createSafeRootHandler(
    {
      effect: "read",
      contract: "patch",
      permissions: { workspace: ["read"] },
      accountAccess: ACCOUNT_ACCESS.sandbox,
      mcp: { type: "internal", reason: "health_infra" },
    },
    async function* () {
      return Result.err(createError());
    },
  );
  const safeDb: SafeDb = async <T>() =>
    Result.err<T, SafeDbError>(new DatabaseError({ message: "unused" }));
  const ctx = createContext(endpoint, safeDb);
  const response = await endpoint.handler(ctx);
  expect(Number(ctx.set.headers["Retry-After"])).toBeGreaterThanOrEqual(2);
  if (!(response instanceof HttpStatusResponse)) {
    throw new TypeError("Expected a status response");
  }
  expect(response.response.retryable).toBe(true);
  expect(response.response.retryAfterMs).toBeGreaterThanOrEqual(1000);
});

test("a thrown retryable handler error sets Retry-After", async () => {
  const endpoint = createSafeRootHandler(
    {
      effect: "read",
      contract: "patch",
      permissions: { workspace: ["read"] },
      accountAccess: ACCOUNT_ACCESS.sandbox,
      mcp: { type: "internal", reason: "health_infra" },
    },
    async function* () {
      throw new HandlerError({
        status: 503,
        code: "internal_error",
        message: "Work capacity is unavailable",
        retryable: true,
        retryAfterMs: 2000,
      });
    },
  );
  const safeDb: SafeDb = async <T>() =>
    Result.err<T, SafeDbError>(new DatabaseError({ message: "unused" }));
  const ctx = createContext(endpoint, safeDb);

  const response = await endpoint.handler(ctx);

  expect(Number(ctx.set.headers["Retry-After"])).toBeGreaterThanOrEqual(2);
  expect(response).toMatchObject({
    code: 503,
    response: { retryable: true, retryAfterMs: 2000 },
  });
});

test("a file choice reaches the response body as typed attachments", async () => {
  const attachments = [
    { attachmentId: "first-file", fileName: "rozvaha.pdf" },
    { attachmentId: "second-file", fileName: "vykaz.xhtml" },
  ];
  const endpoint = createSafeRootHandler(
    {
      effect: "read",
      contract: "patch",
      permissions: { workspace: ["read"] },
      accountAccess: ACCOUNT_ACCESS.sandbox,
      mcp: { type: "internal", reason: "health_infra" },
    },
    async function* () {
      return yield* Result.err(
        new HandlerError({
          status: 409,
          code: "attachment_required",
          message: "Choose an attachment.",
          attachments,
        }),
      );
    },
  );
  const safeDb: SafeDb = async <T>() =>
    Result.err<T, SafeDbError>(new DatabaseError({ message: "unused" }));

  expect(await endpoint.handler(createContext(endpoint, safeDb))).toMatchObject(
    {
      code: 409,
      response: { code: "attachment_required", attachments },
    },
  );
});

test("a retryable handler error sets a whole-second Retry-After", async () => {
  const endpoint = createSafeRootHandler(
    {
      effect: "read",
      contract: "patch",
      permissions: { workspace: ["read"] },
      accountAccess: ACCOUNT_ACCESS.sandbox,
      mcp: { type: "internal", reason: "health_infra" },
    },
    async function* () {
      return Result.err(
        new HandlerError({
          status: 503,
          code: "internal_error",
          message: "Work capacity is unavailable",
          retryable: true,
          retryAfterMs: 2000,
        }),
      );
    },
  );
  const safeDb: SafeDb = async <T>() =>
    Result.err<T, SafeDbError>(new DatabaseError({ message: "unused" }));
  const ctx = createContext(endpoint, safeDb);

  await endpoint.handler(ctx);

  const retryAfter = ctx.set.headers["Retry-After"];
  expect(retryAfter).toMatch(/^\d+$/u);
  expect(Number(retryAfter)).toBeGreaterThanOrEqual(2);
});

test.each([
  [
    "canonical",
    () => ({ "Content-Disposition": "attachment; filename=fixture.txt" }),
  ],
  [
    "lower-cased",
    () => ({ "content-disposition": "attachment; filename=fixture.txt" }),
  ],
] as const)(
  "reads a %s Content-Disposition header",
  async (_name, createHeaders) => {
    const endpoint = createSafePublicHandler(
      {
        effect: "read",
        contract: "patch",
        accountAccess: ACCOUNT_ACCESS.sandbox,
        cache: { kind: "none" },
        mcp: { type: "internal", reason: "health_infra" },
        contentDelivery: { type: "audited" },
      },
      async function* () {
        return Result.ok("fixture");
      },
    );

    const response = await runWithContentDeliveryScope(
      { type: "audited" },
      async () =>
        await endpoint.handler(
          asTestRaw({
            request: new Request("https://example.test/delivery"),
            route: "/delivery",
            set: { headers: createHeaders(), status: 200 },
          }),
        ),
    );

    expect(response).toMatchObject({ code: 500 });
  },
);

describe("createSafeHandler workspace audit binding", () => {
  // The caller binds the recorder to the matter it proved (REST in
  // `authorizeWorkspace`, MCP in `capabilityHandlerContext`); the handler
  // factory hands that recorder on and never builds or swaps its own.
  test("hands the handler the recorder its caller bound to the matter", async () => {
    const workspaceId = toSafeId<"workspace">(
      "019e7000-0000-7000-8000-000000000003",
    );
    const boundRecorder: AuditRecorder = async () => undefined;
    let recorderSeenByHandler: AuditRecorder | undefined;
    let recorderFactoryCalled = false;
    const endpoint = createSafeHandler(
      {
        effect: "read",
        contract: "patch",
        permissions: { workspace: ["read"] },
        accountAccess: ACCOUNT_ACCESS.sandbox,
        mcp: { type: "internal", reason: "health_infra" },
      },
      async function* ({ recordAuditEvent }) {
        recorderSeenByHandler = recordAuditEvent;
        return Result.ok({ ok: true });
      },
    );
    const safeDb: SafeDb = async <T>() =>
      Result.err<T, SafeDbError>(
        new DatabaseError({ message: "db should not be read" }),
      );
    const context = {
      request: new Request("https://example.test/workspace-audit"),
      route: "/workspace-audit",
      workspaceId,
      user: {
        id: toSafeId<"user">("019e7000-0000-7000-8000-000000000001"),
      },
      session: {
        activeOrganizationId: toSafeId<"organization">(
          "019e7000-0000-7000-8000-000000000002",
        ),
      },
      memberRole: sessionMemberRole("owner"),
      safeDb,
      scopedDb: async () => {
        throw new DatabaseError({ message: "scopedDb should not be called" });
      },
      getActiveWorkspaceIds: async () => [],
      getAccessibleWorkspaces: async () => [],
      getWorkspaceAccess: async () => null,
      pinServerValidatedWorkspaceId: () => false,
      getOrgAISettings: createTestOrgAISettingsGetter(),
      recordAuditEvent: boundRecorder,
      createAuditRecorder: () => {
        recorderFactoryCalled = true;
        return noopAuditRecorder;
      },
    };

    const result = await endpoint.handler(asTestRaw(context));

    expect(result).toEqual({ ok: true });
    expect(recorderSeenByHandler).toBe(boundRecorder);
    expect(recorderFactoryCalled).toBe(false);
  });
});

describe("createSafeRootHandler usage preflight", () => {
  test("loads settings only where usage is declared", async () => {
    const unusedSafeDb: SafeDb = async <T>() =>
      Result.err<T, SafeDbError>(
        new DatabaseError({ message: "usage ledger must not be read" }),
      );
    const unusedGetter = mock(createTestOrgAISettingsGetter());
    const unmetered = createSafeRootHandler(
      {
        effect: "read",
        contract: "patch",
        permissions: { workspace: ["read"] },
        accountAccess: ACCOUNT_ACCESS.sandbox,
        mcp: { type: "internal", reason: "health_infra" },
      },
      async function* () {
        return Result.ok({ ok: true });
      },
    );
    expect(
      await unmetered.handler(
        createContext(unmetered, unusedSafeDb, {
          getOrgAISettings: unusedGetter,
        }),
      ),
    ).toEqual({ ok: true });
    expect(unusedGetter).not.toHaveBeenCalled();
  });

  test("retains the complete static refusal response for exhausted managed usage", async () => {
    testState.setConfig("USAGE_ENFORCEMENT_ENABLED", true);
    testState.setConfig("FEATURE_CONFIGURED_ACCESS", false);
    testState.setConfig("AI_PROVIDER", "openrouter");
    testState.setConfig("OPENROUTER_API_KEY", "sk-test");

    let bodyRan = false;
    const endpoint = createSafeRootHandler(
      {
        effect: "read",
        contract: "patch",
        permissions: { workspace: ["read"] },
        accountAccess: ACCOUNT_ACCESS.sandbox,
        mcp: { type: "internal", reason: "health_infra" },
        requiresUsage: { actionType: "chat" },
      },
      async function* () {
        bodyRan = true;
        return Result.ok({ ok: true });
      },
    );
    const safeDb = safeDbFromScoped(
      async (run) =>
        await run(
          transactionDouble({
            select: (columns: object) => ({
              from: () =>
                "allocated" in columns
                  ? [{ allocated: 2, consumed: 2 }]
                  : {
                      where: () => ({
                        limit: async () => [
                          {
                            status: "active",
                            currentPeriodStart: new Date("2020-01-01"),
                            currentPeriodEnd: new Date("2099-01-01"),
                          },
                        ],
                      }),
                    },
            }),
          }),
        ),
    );
    const result = await endpoint.handler(createContext(endpoint, safeDb));
    expect(bodyRan).toBe(false);
    if (!("code" in result)) {
      throw new TypeError("Expected static admission refusal");
    }
    expect({ status: result.code, body: result.response }).toEqual({
      status: 402,
      body: {
        code: "usage_limit_exceeded",
        message: "Usage limit exceeded: need 2, have 0",
        reason: "usage_limit_exceeded",
        required: 2,
        available: 0,
      },
    });
  });

  test("uses effective provider tier for preflight cost", () => {
    testState.setConfig("AI_PROVIDER", "anthropic");
    testState.setConfig("ANTHROPIC_API_KEY", "sk-test");

    const context = resolveMeteringContext({
      metering: {
        actionType: "chat",
        modelTask: "short-text",
        serviceTier: "flex",
      },
      organizationId: toSafeId<"organization">(
        "019e7000-0000-7000-8000-000000000002",
      ),
      orgAIConfig: null,
      workspaceId: null,
      userId: toSafeId<"user">("019e7000-0000-7000-8000-000000000001"),
    });

    expect(context.serviceTier).toBe("standard");
    expect(context.cost).toBe(2);
  });

  test("fails closed when enforced usage preflight cannot read the ledger", async () => {
    testState.setConfig("USAGE_ENFORCEMENT_ENABLED", true);
    testState.setConfig("AI_PROVIDER", "openrouter");
    testState.setConfig("OPENROUTER_API_KEY", "sk-test");

    let meteredHandlerCalled = false;
    const endpoint = createSafeRootHandler(
      {
        effect: "read",
        contract: "patch",
        permissions: { workspace: ["read"] },
        accountAccess: ACCOUNT_ACCESS.sandbox,
        mcp: { type: "internal", reason: "health_infra" },
        requiresUsage: { actionType: "chat" },
      },
      async function* () {
        meteredHandlerCalled = true;
        return Result.ok({ ok: true });
      },
    );
    const dbError = new DatabaseError({
      message: "usage ledger unavailable",
    });
    const safeDb: SafeDb = async <T>() => Result.err<T, SafeDbError>(dbError);

    const result = await endpoint.handler(createContext(endpoint, safeDb));

    expect(meteredHandlerCalled).toBe(false);
    if (!("code" in result)) {
      throw new Error("Expected usage preflight to return a status response");
    }
    expect(result.code).toBe(500);
    expect(result.response).toEqual({
      code: "internal_server_error",
      message: "Internal server error",
    });
  });

  test("skips metering entirely when enforcement is disabled", async () => {
    testState.setConfig("USAGE_ENFORCEMENT_ENABLED", false);

    let meteredHandlerCalled = false;
    let safeDbCalled = false;
    const getOrgAISettings = mock(createTestOrgAISettingsGetter());
    const endpoint = createSafeRootHandler(
      {
        effect: "read",
        contract: "patch",
        permissions: { workspace: ["read"] },
        accountAccess: ACCOUNT_ACCESS.sandbox,
        mcp: { type: "internal", reason: "health_infra" },
        requiresUsage: { actionType: "chat" },
      },
      async function* () {
        meteredHandlerCalled = true;
        return Result.ok({ ok: true });
      },
    );
    const safeDb: SafeDb = async <T>() => {
      safeDbCalled = true;
      return Result.err<T, SafeDbError>(
        new DatabaseError({ message: "ledger should not be read" }),
      );
    };

    const result = await endpoint.handler(
      createContext(endpoint, safeDb, { getOrgAISettings }),
    );

    expect(safeDbCalled).toBe(false);
    expect(getOrgAISettings).toHaveBeenCalledTimes(1);
    expect(meteredHandlerCalled).toBe(true);
    expect(result).toEqual({ ok: true });
  });

  test("does not run usage preflight when the metered role uses BYOK", async () => {
    testState.setConfig("USAGE_ENFORCEMENT_ENABLED", true);

    const orgAIConfig = createOrgAIConfig();
    const load = mock(async () => ({
      orgAIConfig,
      orgAIConfigStatus: ORG_AI_CONFIG_STATUS.ok,
      managedAIResidency: "eu" as const,
      desktopAIActions: "preferred" as const,
      promptCachingEnabled: false,
    }));
    const getOrgAISettings = mock(createOrgAISettingsGetter(load));
    let safeDbCalled = false;
    const endpoint = createSafeRootHandler(
      {
        effect: "read",
        contract: "patch",
        permissions: { workspace: ["read"] },
        accountAccess: ACCOUNT_ACCESS.sandbox,
        mcp: { type: "internal", reason: "health_infra" },
        requiresUsage: { actionType: "chat", modelTask: "short-text" },
      },
      async function* (ctx) {
        expect((await ctx.getOrgAISettings()).orgAIConfig).toBe(orgAIConfig);
        return Result.ok({ ok: true });
      },
    );
    const dbError = new DatabaseError({
      message: "usage ledger should not be read",
    });
    const safeDb: SafeDb = async <T>() => {
      safeDbCalled = true;
      return Result.err<T, SafeDbError>(dbError);
    };

    const result = await endpoint.handler(
      createContext(endpoint, safeDb, { getOrgAISettings }),
    );

    expect(safeDbCalled).toBe(false);
    expect(getOrgAISettings).toHaveBeenCalledTimes(2);
    expect(load).toHaveBeenCalledTimes(1);
    expect(result).toEqual({ ok: true });
  });
});

const createContext = <TContext extends SafeHandlerLogContext>(
  _endpoint: { readonly handler: (ctx: TContext) => unknown },
  safeDb: SafeDb,
  {
    orgAIConfig = null,
    orgAIConfigStatus = ORG_AI_CONFIG_STATUS.ok,
    role = "owner",
    request = new Request("https://example.test/usage-preflight"),
    getOrgAISettings,
  }: {
    orgAIConfig?: OrgAIConfig | null;
    orgAIConfigStatus?: OrgAIConfigStatus;
    role?: "owner" | "admin" | "member" | "intern" | "external";
    request?: Request;
    getOrgAISettings?: ReturnType<typeof createTestOrgAISettingsGetter>;
  } = {},
): TContext =>
  asTestRaw<TContext>({
    request,
    route: "/usage-preflight",
    set: { headers: {} },
    user: {
      id: toSafeId<"user">("019e7000-0000-7000-8000-000000000001"),
    },
    session: {
      activeOrganizationId: toSafeId<"organization">(
        "019e7000-0000-7000-8000-000000000002",
      ),
    },
    memberRole: sessionMemberRole(role),
    safeDb,
    scopedDb: async () => {
      throw new DatabaseError({ message: "scopedDb should not be called" });
    },
    getActiveWorkspaceIds: async () => [],
    getAccessibleWorkspaces: async () => [],
    getWorkspaceAccess: async () => null,
    getOrgAISettings:
      getOrgAISettings ??
      createTestOrgAISettingsGetter({ orgAIConfig, orgAIConfigStatus }),
    recordAuditEvent: noopAuditRecorder,
    createAuditRecorder: () => noopAuditRecorder,
  });

const createOrgAIConfig = (): OrgAIConfig => ({
  providers: [{ provider: "openai", apiKey: "test-api-key" }],
  overrideModels: {
    chat: { provider: "openai", modelId: "gpt-4.1" },
    fast: { provider: "openai", modelId: "gpt-4.1-mini" },
    pdf: { provider: "openai", modelId: "gpt-4.1" },
    reasoning: { provider: "openai", modelId: "o3" },
  },
  decision: null,
});

describe("createSafeRootHandler member AI access", () => {
  const unreadableLedger: SafeDb = async <T>() =>
    Result.err<T, SafeDbError>(
      new DatabaseError({ message: "the ledger should not be read" }),
    );

  test("applies chart member AI access before model dispatch", async () => {
    let bodyRan = false;
    const endpoint = createSafeRootHandler(
      { ...tableChart.config, contract: "patch" },
      async function* () {
        bodyRan = true;
        return Result.ok({ ok: true });
      },
    );
    const result = await endpoint.handler(
      createContext(endpoint, unreadableLedger, {
        orgAIConfig: createOrgAIConfig(),
        orgAIConfigStatus: ORG_AI_CONFIG_STATUS.memberAssignmentRequired,
      }),
    );
    expect(bodyRan).toBe(false);
    if (!("code" in result)) {
      throw new Error("Expected an AI access response");
    }
    expect(result.code).toBe(403);
    expect(result.response).toMatchObject({
      code: AI_MEMBER_ASSIGNMENT_REQUIRED_ERROR_CODE,
    });
  });

  test("refuses an AI handler for a member without a seat assignment, own key included", async () => {
    testState.setConfig("USAGE_ENFORCEMENT_ENABLED", true);

    let bodyRan = false;
    const endpoint = createSafeRootHandler(
      {
        effect: "read",
        contract: "patch",
        permissions: { workspace: ["read"] },
        accountAccess: ACCOUNT_ACCESS.sandbox,
        mcp: { type: "internal", reason: "health_infra" },
        requiresUsage: { actionType: "chat", laneRouting: true },
      },
      async function* () {
        bodyRan = true;
        return Result.ok({ ok: true });
      },
    );

    const result = await endpoint.handler(
      createContext(endpoint, unreadableLedger, {
        orgAIConfig: createOrgAIConfig(),
        orgAIConfigStatus: ORG_AI_CONFIG_STATUS.memberAssignmentRequired,
      }),
    );

    expect(bodyRan).toBe(false);
    if (!("code" in result)) {
      throw new Error("expected a status response");
    }
    expect({ status: result.code, body: result.response }).toEqual({
      status: 403,
      body: {
        code: AI_MEMBER_ASSIGNMENT_REQUIRED_ERROR_CODE,
        message:
          "AI is available only to members with an assigned seat in this " +
          "organization. Ask an organization admin to assign you one.",
      },
    });
  });

  test("leaves an action the member's computer may run to its owner when no cloud model is usable", async () => {
    testState.setConfig("USAGE_ENFORCEMENT_ENABLED", true);
    testState.setConfig("REQUIRE_PERSONAL_AI_KEY", true);
    const answer = async (
      actionKind: "time-entries.polish-narrative" | "editor.autocomplete",
      orgAIConfigStatus: OrgAIConfigStatus,
    ) => {
      const endpoint = createSafeRootHandler(
        {
          effect: "write",
          contract: "patch",
          permissions: { workspace: ["read"] },
          accountAccess: ACCOUNT_ACCESS.sandbox,
          mcp: { type: "internal", reason: "health_infra" },
          actionAdmission: { type: "handler", actionKind },
          requiresUsage: { actionType: "chat", modelTask: "short-text" },
        },
        async function* () {
          return Result.ok({ ran: true });
        },
      );
      const result = await endpoint.handler(
        createContext(endpoint, unreadableLedger, { orgAIConfigStatus }),
      );
      return "code" in result ? result.response : result;
    };

    for (const status of [
      ORG_AI_CONFIG_STATUS.ok,
      ORG_AI_CONFIG_STATUS.ownKeyRequired,
    ]) {
      expect(await answer("time-entries.polish-narrative", status)).toEqual({
        ran: true,
      });
    }
    // Who may start AI work at all is refused as before, and so is an action
    // only a cloud model runs.
    expect(
      await answer(
        "time-entries.polish-narrative",
        ORG_AI_CONFIG_STATUS.memberAssignmentRequired,
      ),
    ).toMatchObject({ code: AI_MEMBER_ASSIGNMENT_REQUIRED_ERROR_CODE });
    // Settings that cannot be read leave it to the seat, which this ledger
    // cannot read either.
    expect(
      await answer(
        "time-entries.polish-narrative",
        ORG_AI_CONFIG_STATUS.unreadable,
      ),
    ).toMatchObject({ code: AI_CONFIG_UNREADABLE_ERROR_CODE });
    expect(
      await answer("editor.autocomplete", ORG_AI_CONFIG_STATUS.ownKeyRequired),
    ).toMatchObject({ code: AI_FAILURE_CODES.own_key_required });
  });

  test("runs a handler that declares no AI usage for the same member", async () => {
    const endpoint = createSafeRootHandler(
      {
        effect: "read",
        contract: "patch",
        permissions: { workspace: ["read"] },
        accountAccess: ACCOUNT_ACCESS.sandbox,
        mcp: { type: "internal", reason: "health_infra" },
      },
      async function* () {
        return Result.ok({ ok: true });
      },
    );

    const result = await endpoint.handler(
      createContext(endpoint, unreadableLedger, {
        orgAIConfigStatus: ORG_AI_CONFIG_STATUS.memberAssignmentRequired,
      }),
    );

    expect(result).toEqual({ ok: true });
  });
});

describe("createSafeRootHandler permission gate", () => {
  test("denies the handler when the member role lacks the permission", async () => {
    let bodyRan = false;
    const endpoint = createSafeRootHandler(
      {
        effect: "read",
        contract: "patch",
        permissions: { organization: ["delete"] },
        accountAccess: ACCOUNT_ACCESS.standard,
        mcp: { type: "internal", reason: "health_infra" },
      },
      async function* () {
        bodyRan = true;
        return Result.ok({ ok: true });
      },
    );
    const safeDb: SafeDb = async <T>() =>
      Result.err<T, SafeDbError>(
        new DatabaseError({ message: "db should not be read on deny" }),
      );

    const result = await endpoint.handler(
      createContext(endpoint, safeDb, { role: "member" }),
    );

    expect(bodyRan).toBe(false);
    if (!("code" in result)) {
      throw new Error("expected a status response");
    }
    expect(result.code).toBe(403);
    expect(result.response).toEqual({
      code: "forbidden",
      message: "Forbidden",
    });
  });

  test("runs the handler when the role holds the permission", async () => {
    let bodyRan = false;
    const endpoint = createSafeRootHandler(
      {
        effect: "read",
        contract: "patch",
        permissions: { organization: ["delete"] },
        accountAccess: ACCOUNT_ACCESS.standard,
        mcp: { type: "internal", reason: "health_infra" },
      },
      async function* () {
        bodyRan = true;
        return Result.ok({ ok: true });
      },
    );
    const safeDb: SafeDb = async <T>() =>
      Result.err<T, SafeDbError>(new DatabaseError({ message: "unused" }));

    const result = await endpoint.handler(
      createContext(endpoint, safeDb, { role: "owner" }),
    );

    expect(bodyRan).toBe(true);
    expect(result).toEqual({ ok: true });
  });
});

describe("createSafeRootHandler refusal answer", () => {
  const unusedDb: SafeDb = async <T>() =>
    Result.err<T, SafeDbError>(new DatabaseError({ message: "unused" }));
  const answer = new HandlerError({
    status: 409,
    message: "An earlier attempt was accepted",
  });
  const run = async ({
    answerRefusal,
    outcome,
    role,
  }: {
    answerRefusal: () => Promise<HandlerError | undefined>;
    outcome: Result<{ ok: boolean }, HandlerError>;
    role: "owner" | "member";
  }) => {
    const endpoint = createSafeRootHandler(
      {
        effect: "read",
        contract: "patch",
        permissions: { organization: ["delete"] },
        accountAccess: ACCOUNT_ACCESS.standard,
        mcp: { type: "internal", reason: "health_infra" },
      },
      async function* () {
        return outcome;
      },
      { answerRefusal },
    );
    return await endpoint.handler(createContext(endpoint, unusedDb, { role }));
  };
  const invalid = Result.err(
    new HandlerError({ status: 400, message: "Invalid request" }),
  );

  test.each([
    {
      name: "a check before the handler",
      outcome: Result.ok({ ok: true }),
      role: "member",
    },
    { name: "the handler", outcome: invalid, role: "owner" },
  ] as const)("replaces a refusal by $name", async ({ outcome, role }) => {
    expect(
      await run({ answerRefusal: async () => answer, outcome, role }),
    ).toMatchObject({
      code: 409,
      response: { message: "An earlier attempt was accepted" },
    });
  });

  test("keeps the refusal when the route has nothing to say", async () => {
    expect(
      await run({
        answerRefusal: async () => undefined,
        outcome: invalid,
        role: "owner",
      }),
    ).toMatchObject({ code: 400, response: { message: "Invalid request" } });
  });

  test("does not run for a request that succeeds", async () => {
    let answers = 0;
    expect(
      await run({
        answerRefusal: async () => {
          answers += 1;
          return answer;
        },
        outcome: Result.ok({ ok: true }),
        role: "owner",
      }),
    ).toEqual({ ok: true });
    expect(answers).toBe(0);
  });
});

test("safe handlers group plain errors by declared route across source-line moves", async () => {
  const analytics = installRecordingAnalytics();
  const recordingLogger = installRecordingLogger();
  let sourceLine = 100;
  const createFailingEndpoint = () =>
    createSafeRootHandler(
      {
        effect: "read",
        contract: "patch",
        permissions: { workspace: ["read"] },
        accountAccess: ACCOUNT_ACCESS.sandbox,
        mcp: { type: "internal", reason: "health_infra" },
      },
      async function* () {
        const error = new Error("Handler failed");
        error.stack = `Error: Handler failed\n    at performOperation (/app/operation.ts:${sourceLine}:9)`;
        return Result.ok(await Promise.reject(error));
      },
    );
  const first = createFailingEndpoint();
  const second = createFailingEndpoint();
  const safeDb: SafeDb = async <T>() =>
    Result.err<T, SafeDbError>(new DatabaseError({ message: "unused" }));
  const app = serveForTest(
    createHttpApp({
      middleware: [],
      routes: routes({
        "/first/:entityId": {
          GET: {
            access: "public",
            config: { effect: "read" },
            run: async ({ ctx, route }) =>
              await first.handler({
                ...createContext(first, safeDb),
                request: ctx.request,
                route,
              }),
          },
        },
        "/second/:entityId": {
          GET: {
            access: "public",
            config: { effect: "read" },
            run: async ({ ctx, route }) =>
              await second.handler({
                ...createContext(second, safeDb),
                request: ctx.request,
                route,
              }),
          },
        },
      }),
    }),
  );
  try {
    for (const path of [
      "/first/first-private-id",
      "/second/second-private-id",
    ]) {
      const response = await app.fetch(
        new Request(`https://example.test${path}`),
      );
      expect(response.status).toBe(500);
    }
    const original = analytics.exceptions();
    expect(original).toHaveLength(2);
    const firstFingerprint =
      original.at(0)?.properties["$exception_fingerprint"];
    const secondFingerprint =
      original.at(1)?.properties["$exception_fingerprint"];
    expect(firstFingerprint).toContain("/first/:entityId");
    expect(secondFingerprint).toContain("/second/:entityId");
    expect(firstFingerprint).not.toBe(secondFingerprint);
    expect(JSON.stringify(original)).not.toContain("private-id");

    sourceLine += 10;
    resetCaptureWindows();
    const shifted = await app.fetch(
      new Request("https://example.test/first/another-private-id"),
    );
    expect(shifted.status).toBe(500);
    const captures = analytics.exceptions();
    expect(captures).toHaveLength(3);
    expect(captures.at(2)?.properties["$exception_fingerprint"]).toBe(
      firstFingerprint,
    );
    expect(captures.at(2)?.properties["error.cause.frame"]).not.toBe(
      captures.at(0)?.properties["error.cause.frame"],
    );
  } finally {
    await app.stop();
    recordingLogger.restore();
    analytics.restore();
  }
});

test("safe handlers preserve request scope through shared helpers and detached rejections", async () => {
  const analytics = installRecordingAnalytics();
  const logs = installRecordingLogger();
  const endpoint = createSafeRootHandler(
    {
      effect: "read",
      contract: "patch",
      permissions: { workspace: ["read"] },
      accountAccess: ACCOUNT_ACCESS.sandbox,
      mcp: { type: "internal", reason: "health_infra" },
    },
    async function* () {
      captureError(
        new Error("Shared failure"),
        handlerErrorContext("test.sharedCapture"),
      );
      detached(async () => {
        throw new Error("Detached failure");
      }, "test.shared-detached");
      return Result.ok({ ok: true });
    },
  );
  const safeDb: SafeDb = async <T>() =>
    Result.err<T, SafeDbError>(new DatabaseError({ message: "unused" }));
  const app = serveForTest(
    createHttpApp({
      middleware: [],
      routes: routes({
        "/first/:id": {
          GET: {
            access: "public",
            config: { effect: "read" },
            run: async ({ ctx, route }) =>
              await endpoint.handler({
                ...createContext(endpoint, safeDb),
                request: ctx.request,
                route,
              }),
          },
        },
        "/second/:id": {
          GET: {
            access: "public",
            config: { effect: "read" },
            run: async ({ ctx, route }) =>
              await endpoint.handler({
                ...createContext(endpoint, safeDb),
                request: ctx.request,
                route,
              }),
          },
        },
      }),
    }),
  );
  try {
    for (const path of ["/first/private-first", "/second/private-second"]) {
      const response = await app.fetch(
        new Request(`https://example.test${path}`),
      );
      expect(response.status).toBe(200);
    }
    const fingerprints = analytics
      .exceptions()
      .map(({ properties }) => properties["$exception_fingerprint"]);
    expect(fingerprints).toHaveLength(4);
    expect(new Set(fingerprints).size).toBe(4);
    expect(
      fingerprints.filter(
        (key) => typeof key === "string" && key.includes("/first/:id"),
      ),
    ).toHaveLength(2);
    expect(
      fingerprints.filter(
        (key) => typeof key === "string" && key.includes("/second/:id"),
      ),
    ).toHaveLength(2);
    expect(JSON.stringify(fingerprints)).not.toContain("private-first");
    expect(JSON.stringify(fingerprints)).not.toContain("private-second");
  } finally {
    await app.stop();
    logs.restore();
    analytics.restore();
  }
});

describe("request.failed severity", () => {
  const runFailingHandler = async (error: SafeDbError | HandlerError) => {
    const analytics = installRecordingAnalytics();
    const recordingLogger = installRecordingLogger();
    try {
      const endpoint = createSafeRootHandler(
        {
          effect: "read",
          contract: "patch",
          permissions: { workspace: ["read"] },
          accountAccess: ACCOUNT_ACCESS.sandbox,
          mcp: { type: "internal", reason: "health_infra" },
        },
        async function* () {
          return Result.err(error);
        },
      );
      const safeDb: SafeDb = async <T>() =>
        Result.err<T, SafeDbError>(new DatabaseError({ message: "unused" }));

      const response = await endpoint.handler(createContext(endpoint, safeDb));

      return {
        response,
        failures: recordingLogger.records.filter(
          (record) =>
            record.message === "request.failed" ||
            record.message === "limiter_admission.unavailable",
        ),
        exceptions: analytics.exceptions(),
      };
    } finally {
      recordingLogger.restore();
      analytics.restore();
    }
  };

  test.each(["outside", "absent", "empty", "present"] as const)(
    "keeps ordered request identity fields for %s context IDs",
    async (mode) => {
      const error = new HandlerError({ status: 400, message: "Invalid input" });
      const result =
        mode === "outside"
          ? await runFailingHandler(error)
          : await runWithRequestIdScope(async () => {
              openRequestContext();
              if (mode !== "absent") {
                enrichRequestContext({
                  posthogDistinctId:
                    mode === "present" ? "fixture-distinct" : "",
                  sessionId: mode === "present" ? "fixture-session" : "",
                  organizationId:
                    mode === "present" ? "fixture-organization" : "",
                });
              }
              const contextBefore = { ...getRequestContext() };
              const outcome = await runFailingHandler(error);
              expect(getRequestContext()).toMatchObject(contextBefore);
              return outcome;
            });
      expect(result.failures).toHaveLength(1);
      const attributes = result.failures.at(0)?.attributes;
      expect(attributes).toMatchObject({
        "http.status_code": 400,
        "error.type": "HandlerError",
      });
      const keys = Object.keys(attributes ?? {});
      const contextKeys = [
        "request.id",
        "posthogDistinctId",
        "sessionId",
        "enduser.organization_id",
      ];
      const expectedContextKeys =
        mode === "present" ? contextKeys : ["request.id"];
      expect(keys.filter((key) => contextKeys.includes(key))).toEqual(
        mode === "outside" ? [] : expectedContextKeys,
      );
      if (mode !== "outside") {
        expect(attributes?.["request.id"]).toMatch(/^req_[a-f0-9]+$/u);
        expect(keys.indexOf("request.id")).toBeGreaterThan(
          keys.indexOf("error.type"),
        );
      }
      if (mode === "present") {
        expect(attributes).toMatchObject({
          posthogDistinctId: "fixture-distinct",
          sessionId: "fixture-session",
          "enduser.organization_id": "fixture-organization",
        });
      }
      expect(result.exceptions).toEqual([]);
    },
  );

  test("grades a row-level security denial as a client outcome", async () => {
    const { response, failures, exceptions } = await runFailingHandler(
      new DatabaseRlsError({
        message: "Database row-level security rejected the request",
      }),
    );

    if (!("code" in response)) {
      throw new Error("expected a status response");
    }
    expect(response.code).toBe(400);
    expect(failures).toHaveLength(1);
    expect(failures[0]?.severityText).toBe("WARN");
    expect(failures[0]?.attributes?.["http.status_code"]).toBe(400);
    // The grade changes, the report does not: a denial still reaches capture.
    expect(exceptions).toHaveLength(1);
  });

  test("names the rejecting frame on a handler-returned client error", async () => {
    const { response, failures, exceptions } = await runFailingHandler(
      new HandlerError({ status: 400, message: "Invalid chat tool arguments" }),
    );

    if (!("code" in response)) {
      throw new Error("expected a status response");
    }
    expect(response.code).toBe(400);
    expect(failures).toHaveLength(1);
    expect(failures[0]?.severityText).toBe("WARN");
    expect(failures[0]?.attributes?.["http.status_code"]).toBe(400);
    // `error.type` reads `HandlerError` at every site that rejects a request
    // payload, so the frame is the only attribute that says which one fired.
    expect(failures[0]?.attributes?.["error.frame"]).toContain(
      "api-handlers.test.ts",
    );
    // An answered client outcome is logged, not reported.
    expect(exceptions).toHaveLength(0);
  });

  test("an operator feature refusal is a warning without exception capture", async () => {
    const refusal =
      ACTION_ADMISSION_REFUSALS[ACTION_ADMISSION_CODES.featureDisabled];
    const { response, failures, exceptions } = await runFailingHandler(
      new HandlerError({
        status: refusal.status,
        code: ACTION_ADMISSION_CODES.featureDisabled,
        message: refusal.message,
      }),
    );
    expect(response).toMatchObject({ code: 503 });
    expect(failures).toHaveLength(1);
    expect(failures.at(0)?.severityText).toBe("WARN");
    expect(exceptions).toEqual([]);
  });

  test("an unavailable admission store is observed as a transient warning", async () => {
    const refusal =
      ACTION_ADMISSION_REFUSALS[ACTION_ADMISSION_CODES.storeUnavailable];
    const { response, failures, exceptions } = await runFailingHandler(
      new HandlerError({
        status: refusal.status,
        code: ACTION_ADMISSION_CODES.storeUnavailable,
        message: refusal.message,
      }),
    );
    expect(response).toMatchObject({ code: 503 });
    expect(failures.at(0)?.severityText).toBe("WARN");
    expect(exceptions).toHaveLength(0);
  });

  test("grades a database failure as a server fault", async () => {
    const { response, failures } = await runFailingHandler(
      new DatabaseError({ message: "connection closed" }),
    );

    if (!("code" in response)) {
      throw new Error("expected a status response");
    }
    expect(response.code).toBe(500);
    expect(failures).toHaveLength(1);
    expect(failures[0]?.severityText).toBe("ERROR");
    expect(failures[0]?.attributes?.["http.status_code"]).toBe(500);
  });
});

describe("a mapped status survives the transport wrapper", () => {
  const runEndpoint = async (
    body: Parameters<typeof createSafeRootHandler>[1],
  ) => {
    const analytics = installRecordingAnalytics();
    const recordingLogger = installRecordingLogger();
    try {
      const endpoint = createSafeRootHandler(
        {
          effect: "read",
          contract: "patch",
          permissions: { workspace: ["read"] },
          accountAccess: ACCOUNT_ACCESS.sandbox,
          mcp: { type: "internal", reason: "health_infra" },
        },
        body,
      );
      const safeDb: SafeDb = async <T>() =>
        Result.err<T, SafeDbError>(new DatabaseError({ message: "unused" }));

      return await endpoint.handler(createContext(endpoint, safeDb));
    } finally {
      recordingLogger.restore();
      analytics.restore();
    }
  };

  test("raw and wrapped admission outcomes survive returned and thrown safe handlers", async () => {
    testState.setConfig(
      "ACTION_LIMIT_CONTACT_URL",
      "https://example.test/contact",
    );
    for (const reason of [
      "busy",
      "period_exhausted",
      "not_enabled",
      "store_unavailable",
    ] as const) {
      const refusal = new ActionAdmissionError({
        reason,
        message: "Private coordination detail",
      });
      const metadata = ACTION_ADMISSION_REFUSALS[refusal.code];
      for (const wrapped of [
        refusal,
        new UnhandledException({ cause: refusal }),
        new HandlerError({
          status: 500,
          message: "Request failed",
          cause: refusal,
        }),
      ]) {
        for (const mode of ["return", "throw"] as const) {
          const response = await runEndpoint(async function* () {
            if (mode === "throw") {
              throw new Error("Action admission refused", { cause: wrapped });
            }
            return Result.err(wrapped);
          });
          expect(response).toMatchObject({
            code: metadata.status,
            response: {
              code: refusal.code,
              message: metadata.message,
              retryable: metadata.retryable,
              ...(metadata.status === 403
                ? { contactUrl: env.ACTION_LIMIT_CONTACT_URL }
                : {}),
            },
          });
        }
      }
    }
  });

  test("unavailable wrapper causes still produce the sanitized boundary response", async () => {
    const error = Object.defineProperty(new Error("Request failed"), "cause", {
      get: () => {
        throw new Error("Cause unavailable");
      },
    });
    for (const mode of ["return", "throw"] as const) {
      const response = await runEndpoint(async function* () {
        if (mode === "throw") {
          throw error;
        }
        return Result.err(new UnhandledException({ cause: error }));
      });
      expect(response).toMatchObject({
        code: 500,
        response: {
          code: "internal_server_error",
          message: "Internal server error",
        },
      });
    }
  });

  const upstreamRefusal = () =>
    new HandlerError({
      status: 503,
      code: "internal_error",
      message: "Search is temporarily unavailable",
    });

  test("preserves actionable hints and issues on safe error responses", async () => {
    const issues: ApiFileSecurityIssue[] = [
      {
        code: "ooxml_attached_template",
        message: "Document contains an external Word template link",
        path: "file",
        remediation: "remove_attached_template",
      },
    ];
    const response = await runEndpoint(async function* () {
      return Result.err(
        new HandlerError({
          code: API_FILE_SECURITY_REJECTED_ERROR_CODE,
          status: 422,
          message: "File rejected by a security rule",
          hint: "Remove the attached template link and upload again.",
          issues,
        }),
      );
    });

    if (!("code" in response)) {
      throw new Error("expected a status response");
    }
    expect(response.code).toBe(422);
    expect(response.response).toEqual({
      code: API_FILE_SECURITY_REJECTED_ERROR_CODE,
      message: "File rejected by a security rule",
      hint: "Remove the attached template link and upload again.",
      issues,
    });
  });

  test("clause directive refusals preserve linked identity at the HTTP boundary", async () => {
    const clause = { slotKey: "@clause:Terms", id: "cls_1", name: "Terms" };
    const response = await runEndpoint(async function* () {
      return Result.err(
        new HandlerError({
          status: 422,
          code: "clause_directives_invalid",
          retryable: false,
          message:
            "Clause Terms (cls_1) in slot @clause:Terms has invalid directives.",
          hint: "Use list_clauses with clause_id, then save_clause with snapshot_version=true.",
          clause,
          issues: [{ path: "body.2", message: "Paragraph 3: unclosed if" }],
        }),
      );
    });
    expect(response).toMatchObject({
      code: 422,
      response: {
        code: "clause_directives_invalid",
        retryable: false,
        clause,
        hint: "Use list_clauses with clause_id, then save_clause with snapshot_version=true.",
        issues: [{ path: "body.2", message: "Paragraph 3: unclosed if" }],
      },
    });
  });

  // Result.tryPromise answers a throw with UnhandledException, so an upstream
  // status mapped deep inside the wrapped call reaches the boundary nested.
  test("a status thrown through Result.tryPromise is answered, not graded 500", async () => {
    const response = await runEndpoint(async function* () {
      const value = yield* Result.await(
        Result.tryPromise({
          try: async () => {
            throw new Error("Upstream request refused", {
              cause: upstreamRefusal(),
            });
          },
          catch: (cause) =>
            new UnhandledException({
              cause: cause instanceof Error ? cause.cause : cause,
            }),
        }),
      );

      return Result.ok({ value });
    });

    if (!("code" in response)) {
      throw new Error("expected a status response");
    }
    expect(response.code).toBe(503);
    expect(response.response.message).toBe("Search is temporarily unavailable");
  });

  // Result.gen answers a throw out of the generator body with a Panic.
  test("a status thrown straight out of the handler body is answered", async () => {
    const response = await runEndpoint(async function* () {
      throw upstreamRefusal();
    });

    if (!("code" in response)) {
      throw new Error("expected a status response");
    }
    expect(response.code).toBe(503);
  });

  test("an untyped failure is still graded a server fault", async () => {
    const response = await runEndpoint(async function* () {
      const value = yield* Result.await(
        Result.tryPromise(async () => {
          throw new Error("engine socket closed");
        }),
      );

      return Result.ok({ value });
    });

    if (!("code" in response)) {
      throw new Error("expected a status response");
    }
    expect(response.code).toBe(500);
  });
});

describe("a request its caller cancelled", () => {
  const runEndpoint = async (
    request: Request,
    body: Parameters<typeof createSafeRootHandler>[1],
  ) => {
    const analytics = installRecordingAnalytics();
    const recordingLogger = installRecordingLogger();
    try {
      const endpoint = createSafeRootHandler(
        {
          effect: "read",
          contract: "patch",
          permissions: { workspace: ["read"] },
          accountAccess: ACCOUNT_ACCESS.sandbox,
          mcp: { type: "internal", reason: "health_infra" },
        },
        body,
      );
      const safeDb: SafeDb = async <T>() =>
        Result.err<T, SafeDbError>(new DatabaseError({ message: "unused" }));

      return await endpoint.handler(
        createContext(endpoint, safeDb, { request }),
      );
    } finally {
      recordingLogger.restore();
      analytics.restore();
    }
  };

  // A search answers a caller that leaves with its own signal's reason, which
  // the route's Result.tryPromise wraps as UnhandledException.
  test("a caller that leaves its search is answered as a client outcome, not a 500", async () => {
    const answers = createPublicSearchAnswers<{ hits: number }>({
      limits: { maxEntries: 4, maxBytes: 4096, ttlMs: 1000 },
      now: () => 0,
    });
    const caller = new AbortController();
    const request = new Request("https://example.test/case/decisions/search", {
      signal: caller.signal,
    });
    const response = await runEndpoint(request, async function* () {
      const { signal } = request;
      const answer = answers.search({
        key: "cancelled-search",
        signal,
        cacheable: () => false,
        run: async () =>
          await new Promise<{ hits: number }>((_resolve, reject) => {
            signal.addEventListener(
              "abort",
              () => {
                const reason: unknown = signal.reason;
                reject(
                  reason instanceof Error
                    ? reason
                    : new Error("Search aborted", { cause: reason }),
                );
              },
              { once: true },
            );
          }),
      });
      caller.abort();
      const value = yield* Result.await(
        Result.tryPromise(async () => await answer),
      );

      return Result.ok({ value });
    });

    if (!("code" in response)) {
      throw new Error("expected a status response");
    }
    expect(response.code).toBe(400);
    expect(response.response).toMatchObject({ code: "request_aborted" });
  });

  test("another abort after the caller left is still graded a server fault", async () => {
    const caller = new AbortController();
    const request = new Request("https://example.test/case/decisions/search", {
      signal: caller.signal,
    });
    const response = await runEndpoint(request, async function* () {
      caller.abort();
      const value = yield* Result.await(
        Result.tryPromise(async () => {
          throw new DOMException("The operation timed out.", "TimeoutError");
        }),
      );

      return Result.ok({ value });
    });

    if (!("code" in response)) {
      throw new Error("expected a status response");
    }
    expect(response.code).toBe(500);
  });
});

describe("errorCauseChainAttributes", () => {
  test("records the status of a typed cause behind a generic wrapper", () => {
    const cause = new HandlerError({ status: 403, message: "byok missing" });
    const wrapper = new HandlerError({
      status: 500,
      message: "Failed to suggest template fields",
      cause,
    });

    expect(errorCauseChainAttributes(wrapper)).toEqual({
      "error.cause.type": "HandlerError",
      "error.cause.status_code": 403,
    });
  });

  test("walks nested causes and omits the status of untyped levels", () => {
    const root = new HandlerError({
      status: 502,
      code: "internal_error",
      message: "upstream",
    });
    const middle = new Error("adapter", { cause: root });
    const wrapper = new HandlerError({
      status: 500,
      message: "generic",
      cause: middle,
    });

    expect(errorCauseChainAttributes(wrapper)).toEqual({
      "error.cause.type": "Error",
      "error.cause2.type": "HandlerError",
      "error.cause2.status_code": 502,
    });
  });

  test("stops on a cause cycle", () => {
    const first = new Error("first");
    const second = new Error("second", { cause: first });
    Object.defineProperty(first, "cause", { value: second });

    expect(errorCauseChainAttributes(first)).toEqual({
      "error.cause.type": "Error",
    });
  });
});

describe("authorizeHandlerRunSize", () => {
  const organizationId = toSafeId<"organization">(
    "019e7000-0000-7000-8000-000000000002",
  );
  const userId = toSafeId<"user">("019e7000-0000-7000-8000-000000000001");

  const baseInput = {
    metering: { actionType: "doc_review", modelTask: "pdf" },
    organizationId,
    orgAIConfig: null,
    workspaceId: null,
    userId,
  } as const;

  const untouchableDb: SafeDb = asTestRaw<SafeDb>(async () => {
    throw new DatabaseError({ message: "ledger must not be touched" });
  });

  const availableDb = (available: number): SafeDb =>
    asTestRaw<SafeDb>(async () => Result.ok({ ok: true, available }));

  const overLimitDb = (required: number, available: number): SafeDb =>
    asTestRaw<SafeDb>(async () =>
      Result.ok({
        ok: false,
        error: new UsageLimitExceededError({
          message: `Usage limit exceeded: need ${required}, have ${available}`,
          required,
          available,
          reason: "usage_limit_exceeded",
        }),
      }),
    );

  const withInstanceEnforcement = async (
    fn: () => Promise<void>,
  ): Promise<void> => {
    testState.patchConfig({
      USAGE_ENFORCEMENT_ENABLED: true,
      AI_PROVIDER: "openai",
      OPENAI_API_KEY: "test-openai-instance-key",
    });
    await fn();
  };

  test("no-op while enforcement is off", async () => {
    testState.setConfig("USAGE_ENFORCEMENT_ENABLED", false);
    const outcome = await authorizeHandlerRunSize({
      ...baseInput,
      estimatedUnits: 10_000,
      confirmedUnits: undefined,
      safeDb: untouchableDb,
    });
    expect(Result.isOk(outcome)).toBe(true);
  });

  test("a zero estimate never touches the ledger", async () => {
    await withInstanceEnforcement(async () => {
      const outcome = await authorizeHandlerRunSize({
        ...baseInput,
        estimatedUnits: 0,
        confirmedUnits: undefined,
        safeDb: untouchableDb,
      });
      expect(Result.isOk(outcome)).toBe(true);
    });
  });

  test("no-op for BYOK settlements", async () => {
    await withInstanceEnforcement(async () => {
      const byokConfig: OrgAIConfig = {
        providers: [{ provider: "openai", apiKey: "test-api-key" }],
        overrideModels: {
          chat: { provider: "openai", modelId: "gpt-5.6" },
          fast: { provider: "openai", modelId: "gpt-5.4-mini" },
          pdf: { provider: "openai", modelId: "gpt-5.6" },
          reasoning: { provider: "openai", modelId: "gpt-5.6" },
        },
        decision: null,
      };
      const outcome = await authorizeHandlerRunSize({
        ...baseInput,
        orgAIConfig: byokConfig,
        estimatedUnits: 10_000,
        confirmedUnits: undefined,
        safeDb: untouchableDb,
      });
      expect(Result.isOk(outcome)).toBe(true);
    });
  });

  test("small runs pass once the whole estimate is affordable", async () => {
    await withInstanceEnforcement(async () => {
      const outcome = await authorizeHandlerRunSize({
        ...baseInput,
        estimatedUnits: 10,
        confirmedUnits: undefined,
        safeDb: availableDb(500),
      });
      expect(Result.isOk(outcome)).toBe(true);
    });
  });

  test("an unaffordable estimate answers the over-limit shape, not a confirmation", async () => {
    await withInstanceEnforcement(async () => {
      const outcome = await authorizeHandlerRunSize({
        ...baseInput,
        estimatedUnits: 800,
        confirmedUnits: undefined,
        safeDb: overLimitDb(800, 30),
      });
      expect(Result.isError(outcome) ? outcome.error : outcome).toMatchObject({
        status: 402,
        code: "usage_limit_exceeded",
        usage: { required: 800, available: 30 },
      });
    });
  });

  test("a large unconfirmed run answers 428 carrying the estimate", async () => {
    await withInstanceEnforcement(async () => {
      const outcome = await authorizeHandlerRunSize({
        ...baseInput,
        estimatedUnits: 120,
        confirmedUnits: undefined,
        safeDb: availableDb(500),
      });
      expect(Result.isError(outcome) ? outcome.error : outcome).toMatchObject({
        status: 428,
        code: "usage_confirmation_required",
        confirmation: { estimatedUnits: 120, availableUnits: 500 },
      });
    });
  });

  test("a stale lower confirmation does not cover a grown estimate", async () => {
    await withInstanceEnforcement(async () => {
      const outcome = await authorizeHandlerRunSize({
        ...baseInput,
        estimatedUnits: 120,
        confirmedUnits: 60,
        safeDb: availableDb(500),
      });
      expect(Result.isError(outcome) ? outcome.error : outcome).toMatchObject({
        status: 428,
      });
    });
  });

  test("restating the estimate lets the run proceed", async () => {
    await withInstanceEnforcement(async () => {
      const outcome = await authorizeHandlerRunSize({
        ...baseInput,
        estimatedUnits: 120,
        confirmedUnits: 120,
        safeDb: availableDb(500),
      });
      expect(Result.isOk(outcome)).toBe(true);
    });
  });
});

describe("provider failure HTTP response", () => {
  for (const cassette of providerCallErrorCassettes()) {
    test(`provider failure returns a fixed HTTP message with ${cassette.scenario}/${cassette.variant ?? "base"}`, async () => {
      const replay = installProviderWireReplay({ retryAfterMs: 1 });
      const analytics = installRecordingAnalytics();
      const logs = installRecordingLogger();
      testState.setConfig("USE_MOCK_AI", false);
      try {
        replay.serve(cassette);
        const model = instanceWireErrorModel(cassette.model);
        const endpoint = createSafeRootHandler(
          {
            effect: "read",
            contract: "patch",
            permissions: { workspace: ["read"] },
            accountAccess: ACCOUNT_ACCESS.sandbox,
            mcp: { type: "internal", reason: "health_infra" },
          },
          async function* () {
            const generated = await Result.tryPromise(async () =>
              generateTanStackTextForTask({
                tenantWorkspaceIds: [],
                caching: { enabled: false, reason: "org-disabled" },
                serviceTier: "standard",
                orgAIConfig: null,
                dataClass: "public_corpus",
                task: "chat",
                organizationId: null,
                userId: null,
                admission: NO_ORGANIZATION_MODEL_DISPATCH,
                prompt: "Draft a memo",
                finishPolicy: "require-complete",
                resolveTextModel: async () => model,
              }),
            );
            if (Result.isError(generated)) {
              if (!(generated.error.cause instanceof HandlerError)) {
                throw generated.error;
              }
              return Result.err(generated.error.cause);
            }
            return Result.ok({ text: generated.value });
          },
        );
        const safeDb: SafeDb = async <T>() =>
          Result.err<T, SafeDbError>(new DatabaseError({ message: "unused" }));
        const response = await endpoint.handler(
          createContext(endpoint, safeDb),
        );
        if (!("code" in response)) {
          throw new TypeError("The fixture returns a status response");
        }
        expect(response.code).toBe(502);
        expect(response.response).toMatchObject({
          message: PROVIDER_CALL_ERROR_MESSAGE,
        });
        expect(replay.requests().length).toBeGreaterThan(0);
        expect(logs.records.length).toBeGreaterThan(0);
        expect(
          JSON.stringify({
            response,
            logs: logs.records,
            analytics: analytics.events,
          }),
        ).not.toContain(providerCallErrorSentinel(cassette));
      } finally {
        logs.restore();
        analytics.restore();
        replay.restore();
      }
    });
  }
});

test("BYOK provider diagnostics cross HTTP as a top-level field without entering telemetry", async () => {
  const error = createProviderCallError({
    model: { provider: "openai", keySource: "byok" },
    status: 502,
    evidence: {
      error: {
        code: "insufficient_quota",
        message: "Provider quota reason in full",
      },
    },
  });
  const endpoint = createSafeRootHandler(
    {
      effect: "read",
      contract: "patch",
      permissions: { workspace: ["read"] },
      accountAccess: ACCOUNT_ACCESS.sandbox,
      mcp: { type: "internal", reason: "health_infra" },
    },
    async function* () {
      return Result.err(error);
    },
  );
  const safeDb: SafeDb = async <T>() =>
    Result.err<T, SafeDbError>(new DatabaseError({ message: "unused" }));
  const response = await endpoint.handler(createContext(endpoint, safeDb));
  if (!("code" in response)) {
    throw new TypeError("Expected error response");
  }
  expect(response.response).toMatchObject({
    message: PROVIDER_CALL_ERROR_MESSAGE,
    providerDiagnostic: error.providerDiagnostic,
  });
  expect(JSON.stringify(error.toJSON())).not.toContain("Provider quota reason");
});
