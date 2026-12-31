import { Result } from "better-result";
import { afterAll, describe, expect, spyOn, test } from "bun:test";
import { and, eq } from "drizzle-orm";
import * as v from "valibot";

import { testModelAnalytics } from "@/api/tests/helpers/model-analytics";

import "@/api/tests/setup-env";

import { SKILL_REF_HREF_PREFIX } from "@stll/api-contract";
import { AI_FAILURE_CODES } from "@stll/api-contract/ai-errors";
import { MEMBER_ACCESS_LOST_CODE } from "@stll/api-contract/refusal-constants";
import { createTestClock } from "@stll/test-kit";
import { createTestState } from "@stll/test-state";

import { member, user as authUser } from "@/api/db/auth-schema";
import type { SafeDb } from "@/api/db/safe-db";
import {
  agentSkillResources,
  entities,
  entityVersions,
  templates,
  workspaceMembers,
} from "@/api/db/schema";
import { createScopedDb, markRlsDatabase } from "@/api/db/scoped";
import { registerMockAI } from "@/api/dev/register-mock-ai";
import { env } from "@/api/env";
import { initBuiltinReportTemplates } from "@/api/handlers/reports/builtin-templates";
import { reportExportStart } from "@/api/handlers/reports/report-export-queue";
import { createConditionPreviewHandler } from "@/api/handlers/templates/condition-decisions/get";
import { createFillTemplateToWorkspace } from "@/api/handlers/templates/fills/create";
import { isHttpStatusResponse } from "@/api/http/status";
import { ORG_AI_CONFIG_STATUS } from "@/api/lib/ai-config-loader-core";
import { openMemberCalls } from "@/api/lib/ai-execution/member-action";
import { aiWorkSettings } from "@/api/lib/ai-execution/member-ai-access";
import { grantThirdPartyOutboundPermit } from "@/api/lib/auth/third-party-outbound-permit";
import { createSafeId, type SafeId } from "@/api/lib/branded-types";
import { createLocalRunBell } from "@/api/lib/desktop-runner/doorbell";
import { MAX_OPEN_COMPLETIONS_PER_MEMBER } from "@/api/lib/desktop-runner/store";
import {
  buildAiConditionDecider,
  buildAiFieldGenerator,
} from "@/api/lib/docx/ai-field-generator";
import { resolveAiFields } from "@/api/lib/docx/resolve-ai-fields";
import * as requestBudgetModule from "@/api/lib/load/request-budget";
import { REQUEST_WORK_LIMIT_MS } from "@/api/lib/load/request-time-limits";
import { createModelActionAdmitter } from "@/api/lib/rate-limit/model-action-admission";
import { admitFixtureModelDispatch } from "@/api/lib/rate-limit/model-dispatch-admission";
import { fillReserveMs } from "@/api/lib/templates/fill-request-time";
import { decideTemplateConditions } from "@/api/lib/templates/template-decide-conditions";
import { buildTemplateFillAiWiring } from "@/api/lib/templates/template-fill-usage";
import { MANAGED_MODEL_TIER } from "@/api/lib/usage/managed-model-tier";
import type { DecisionModel } from "@/api/lib/workflow/decisions/decision-model";
import { handleMcpToolCall } from "@/api/mcp/tools";
import type { AuthorizedMcpRequestContext } from "@/api/mcp/write-tool-authority";
import { insertTestSkill } from "@/api/tests/helpers/agent-skill-db";
import {
  codeOfMessage,
  createAiTextWork,
  FILLED_TEMPLATE,
  keylessSettings,
  type ProofCompletionDeps,
  type ProofDeps,
} from "@/api/tests/helpers/ai-text-work";
import { authorizedMcpContextForTest } from "@/api/tests/helpers/authorized-mcp-context";
import { createComputerBell } from "@/api/tests/helpers/completion-computer";
import { type FakeS3, startFakeS3 } from "@/api/tests/helpers/fake-s3";
import {
  createTestHandlerContext,
  NO_AUDIT,
} from "@/api/tests/helpers/handler-context";
import {
  initAgentAuthTestDb,
  releaseAgentAuthTestDb,
} from "@/api/tests/helpers/mock-agent-auth-db";
import { testOrganizationStateDb } from "@/api/tests/helpers/model-dispatch-admission";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { driverScopedDb } from "@/api/tests/helpers/test-transaction";
import {
  createTestIds,
  setupRlsTestData,
} from "@/api/tests/security/rls-helpers";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import type { TestDatabase } from "@/api/tests/security/test-utils";

/**
 * An action that asks a model for many texts, a template fill or a report
 * export, on the member's computer: how its texts share the computer, what the
 * cloud still writes, and what is left when either goes away.
 */

let testDb: TestDatabase;
let ids: TestIds;
let store: FakeS3;

const testState = createTestState({ file: import.meta.path, config: env });

const {
  memberSafeDb,
  seedTemplate,
  proofDeps,
  inMatter,
  fillTemplate,
  queueExport,
  exportActor,
  runExport,
  setPolicy,
  setAgents,
  disconnect,
  serving,
  seedAiTemplates,
} = createAiTextWork({
  world: () => ({ db: testDb, ids, store }),
  cloudObjects: () => [
    conditionAnswer("answer", 1),
    conditionAnswer("consumer", 1),
  ],
});

testState.beforeAll(() => {
  registerMockAI();
});

// timeout: booting the full PGlite schema can exceed the default hook budget.
testState.beforeAll(async () => {
  testDb = await initAgentAuthTestDb();
  ids = createTestIds();
  await setupRlsTestData(testDb, ids);
  await testDb
    .update(authUser)
    .set({ emailVerified: true })
    .where(eq(authUser.id, ids.userA1));
  await setAgents("on");
  store = startFakeS3();
  await seedAiTemplates();
}, 60_000);

afterAll(async () => {
  store.stop();
  await releaseAgentAuthTestDb();
});

/** What a place answers a yes/no condition, to a fill and to its preview. */
const conditionAnswer = (id: string, noul: 0 | 1) => ({
  answers: [{ id, answer: { type: "noul", noul }, evidence: null }],
});

/** The built-in report with a summary that a model writes. */
const NARRATIVE_REPORT = "table-report";

/** For a fill whose time does not depend on its document. */
const UNWEIGHED = async () => await Promise.resolve(0);

describe("work of many AI texts on the member's computer", () => {
  const withoutKey = () => {
    testState.setConfig("USE_MOCK_AI", false);
    testState.setConfig("REQUIRE_PERSONAL_AI_KEY", true);
  };
  const withCloudModel = () => {
    testState.setConfig("USE_MOCK_AI", true);
    testState.setConfig("REQUIRE_PERSONAL_AI_KEY", false);
  };
  const fieldMarkers = (count: number) =>
    Array.from(
      { length: count },
      (_, index) =>
        `{{ part_${String(index)} | ai("Write part ${String(index)}") }}`,
    );
  const leaveMatter = async () =>
    await testDb
      .delete(workspaceMembers)
      .where(
        and(
          eq(workspaceMembers.workspaceId, ids.wsA1),
          eq(workspaceMembers.userId, ids.userA1),
        ),
      )
      .returning();

  /** Neither a key nor a cloud model, in a deployment that allows its own. */
  const withoutCloud = () => {
    testState.setConfig("USE_MOCK_AI", false);
    testState.setConfig("REQUIRE_PERSONAL_AI_KEY", false);
  };
  const setRole = async (role: "member" | "external") => {
    await testDb
      .update(member)
      .set({ role })
      .where(
        and(eq(member.organizationId, ids.orgA), eq(member.userId, ids.userA1)),
      );
  };

  /** A decision model that says yes, and how often it was asked. */
  const countingDecisionModel = () => {
    const asked = { times: 0 };
    const decisionModel = asTestRaw<DecisionModel>({
      provider: "typesafe",
      model: "jev-test",
      keySource: "byok",
      ask: async ({ questions }: { questions: Record<string, unknown> }) => {
        asked.times += 1;
        return await Promise.resolve(
          Result.ok({
            answers: Object.fromEntries(
              Object.keys(questions).map((id) => [
                id,
                { type: "noul", noul: 1 },
              ]),
            ),
            model: "jev-test",
            usage: { inputTokens: 1, outputTokens: 1 },
          }),
        );
      },
    });
    return { asked, decisionModel };
  };

  /** Store a template whose one section stands or falls with a condition. */
  const seedConditionTemplate = async () => {
    const templateId = createSafeId<"template">();
    await seedTemplate(templateId, "document", [
      '{% if consumer | checkbox | ai("Is this a consumer contract?") %}',
      "Consumer terms.",
      "{% endif %}",
    ]);
    await testDb
      .update(templates)
      .set({
        manifest: {
          version: 1,
          fields: [
            {
              path: "consumer",
              inputType: "boolean",
              aiPrompt: "Is this a consumer contract?",
            },
          ],
          clauseSlots: [],
        },
      })
      .where(eq(templates.id, templateId));
    return templateId;
  };

  type PreviewOptions = {
    templateId: SafeId<"template">;
    decisionModel?: DecisionModel | null;
  };

  /** What the form shows of the template's one condition before the fill. */
  const previewCondition = async (
    completionDeps: ProofCompletionDeps,
    { decisionModel, templateId }: PreviewOptions,
  ) => {
    const previewed: unknown = await createConditionPreviewHandler({
      completionDeps,
      decideConditions: async (options) =>
        await decideTemplateConditions({ ...options, client: decisionModel }),
    }).handler(
      asTestRaw<never>(
        createTestHandlerContext<Record<string, unknown>>({
          audit: NO_AUDIT,
          session: { activeOrganizationId: ids.orgA },
          user: { id: ids.userA1 },
          safeDb: memberSafeDb(),
          scopedDb: driverScopedDb(
            createScopedDb(markRlsDatabase(testDb), [], ids.orgA, ids.userA1),
          ),
          getOrgAISettings: async () =>
            await Promise.resolve(keylessSettings(ORG_AI_CONFIG_STATUS.ok)),
          params: { templateId },
          body: { values: {} },
          request: new Request("https://api.example.test/conditions"),
        }),
      ),
    );
    // Refused as a whole, it shows no answer either.
    if (isHttpStatusResponse(previewed)) {
      return { state: "undecided", reason: "refused" };
    }
    return v.parse(
      v.object({ conditions: v.tuple([v.object({ decision: v.unknown() })]) }),
      previewed,
    ).conditions[0].decision;
  };

  type OpenWorkOptions = {
    decisionModel?: DecisionModel | null;
    /** An export unless named: a fill waits in its request. */
    work?: "export" | "fill";
  };

  /** The model work of one export or fill, as its caller opens it. */
  const openWork = async (
    completionDeps: ProofCompletionDeps,
    { decisionModel, work = "export" }: OpenWorkOptions = {},
  ) => {
    const actionKind =
      work === "fill" ? "templates.fill" : "report-export.background";
    const settings = aiWorkSettings(keylessSettings(ORG_AI_CONFIG_STATUS.ok));
    const { managedAIResidency, orgAIConfig } = settings;
    const { calls } = await openMemberCalls({
      actionKind,
      completionDeps,
      mode: work === "fill" ? "request" : "background",
      organizationId: ids.orgA,
      reads: null,
      safeDb: memberSafeDb(),
      settings,
      task: "short-text",
      userId: ids.userA1,
    });
    const shared = {
      skillContext: { type: "plain-text" as const },
      aiAnalytics: testModelAnalytics(),
      admission: admitFixtureModelDispatch({
        userId: ids.userA1,
        organizationId: ids.orgA,
        actionKind,
        modelTier: MANAGED_MODEL_TIER.standard,
      }),
      calls,
      managedAIResidency,
      operationSignal: new AbortController().signal,
      orgAIConfig,
      organizationId: ids.orgA,
      tenantWorkspaceIds: [],
    };
    return {
      generateAiValue: buildAiFieldGenerator(shared),
      decideAiCondition: buildAiConditionDecider({ ...shared, decisionModel }),
      ranOn: calls.ranOn,
    };
  };

  /** An MCP session of the member's, over the fixture's own records. */
  const mcpContext = (
    completionDeps: ProofCompletionDeps,
    request?: Request,
  ): AuthorizedMcpRequestContext =>
    authorizedMcpContextForTest({
      ...(request === undefined ? {} : { request }),
      ...inMatter(),
      accessibleWorkspaceIds: [ids.wsA1],
      accessibleWorkspaceIdSet: new Set<string>([ids.wsA1]),
      accessibleWorkspaceStatusById: new Map([[ids.wsA1, "active" as const]]),
      accessibleWorkspaces: [],
      grantedScopes: [],
      memberRole: "owner",
      organizationId: ids.orgA,
      recordAuditEvent: async () => await Promise.resolve(),
      userId: ids.userA1,
      userEmail: "member@example.test",
      thirdPartyOutboundPermit: grantThirdPartyOutboundPermit(),
      testDependencies: {
        completionDeps,
        loadOrgSettingsForAuth: async () =>
          await Promise.resolve(keylessSettings(ORG_AI_CONFIG_STATUS.ok)),
      },
    });

  /** A computer whose member gets a read-only role while it writes the last text. */
  const servingWhileDemoted = async () => {
    const served = await serving([
      {
        type: "answer",
        text: "Written.",
        beforeAnswer: async () => await setRole("external"),
      },
    ]);
    return {
      deps: served.deps,
      received: served.computer.received,
      [Symbol.asyncDispose]: async () => {
        await served[Symbol.asyncDispose]();
        await setRole("member");
      },
    };
  };

  /** A computer whose member leaves the matter while it writes the last text. */
  const servingWhileLeaving = async () => {
    const left: (typeof workspaceMembers.$inferSelect)[] = [];
    const served = await serving([
      {
        type: "answer",
        text: "Written.",
        beforeAnswer: async () => {
          left.push(...(await leaveMatter()));
        },
      },
    ]);
    return {
      deps: served.deps,
      left,
      received: served.computer.received,
      [Symbol.asyncDispose]: async () => {
        await served[Symbol.asyncDispose]();
        if (left.length > 0) {
          await testDb.insert(workspaceMembers).values(left);
        }
      },
    };
  };
  const documents = async () =>
    await testDb.$count(entities, eq(entities.workspaceId, ids.wsA1));

  type SaveFillOptions = {
    templateId: SafeId<"template">;
    signal?: AbortSignal;
  };

  /** Fill a template into the fixture's matter, as its member. */
  const saveFill = async (
    deps: ProofCompletionDeps,
    { templateId, signal }: SaveFillOptions,
  ): Promise<unknown> =>
    await createFillTemplateToWorkspace(deps).handler(
      asTestRaw<never>(
        createTestHandlerContext<Record<string, unknown>>({
          audit: () => undefined,
          session: { activeOrganizationId: ids.orgA },
          user: { id: ids.userA1 },
          ...inMatter(),
          getOrgAISettings: async () =>
            await Promise.resolve(keylessSettings(ORG_AI_CONFIG_STATUS.ok)),
          params: { workspaceId: ids.wsA1, templateId },
          body: { values: {} },
          request: new Request(
            "https://api.example.test/fills",
            signal === undefined ? {} : { signal },
          ),
        }),
      ),
    );

  /** No computer; `onText` runs before the cloud writes each text. */
  const cloudAlone = async (
    onText: (options: {
      abortSignal?: AbortSignal | undefined;
    }) => Promise<void>,
  ) => {
    await setPolicy("off");
    const { cloud, deps } = proofDeps(
      createLocalRunBell(),
      createComputerBell(),
    );
    return {
      cloud,
      deps: (safeDb: SafeDb): ProofDeps => {
        const base = deps(safeDb);
        return {
          ...base,
          generateText: async (options) => {
            await onText(options);
            return await base.generateText(options);
          },
        };
      },
      [Symbol.asyncDispose]: async () => {
        await setPolicy("preferred");
      },
    };
  };

  test("a fill waits for a place on a full computer, then writes every field", async () => {
    withoutKey();
    const templateId = createSafeId<"template">();
    await seedTemplate(templateId, "document", fieldMarkers(4));
    await using served = await serving([{ type: "answer", text: "Written." }]);
    let counts = 0;
    const full = (safeDb: SafeDb): ProofDeps => {
      const base = served.deps(safeDb);
      return {
        ...base,
        control: {
          ...base.control,
          countOpenCompletionRuns: async (owner) => {
            counts += 1;
            return counts <= 3
              ? Result.ok(MAX_OPEN_COMPLETIONS_PER_MEMBER)
              : await base.control.countOpenCompletionRuns(owner);
          },
        },
      };
    };
    const filled = await fillTemplate(full, templateId);
    expect(filled.aiFieldErrors).toEqual([]);
    expect(filled.paragraphs.map(({ text }) => text)).toEqual(
      Array.from({ length: 4 }, () => "Written."),
    );
    expect(served.computer.received).toHaveLength(4);
    expect(served.cloud.dispatches).toBe(0);
  });

  test("a fill that waits for a place draws its one action once", async () => {
    withoutKey();
    await using served = await serving([{ type: "answer", text: "Written." }]);
    let counts = 0;
    let drawn = 0;
    const admitModelAction = createModelActionAdmitter({
      organizationId: ids.orgA,
      userId: ids.userA1,
      organizationStateDb: testOrganizationStateDb,
      actionKind: "templates.fill",
    });
    const { aiFill } = buildTemplateFillAiWiring({
      templateSkills: { type: "member" },
      organizationId: ids.orgA,
      userId: ids.userA1,
      safeDb: memberSafeDb(),
      scopedDb: driverScopedDb(
        createScopedDb(markRlsDatabase(testDb), [], ids.orgA, ids.userA1),
      ),
      feature: "templates.fill",
      getOrgAISettings: async () =>
        await Promise.resolve(keylessSettings(ORG_AI_CONFIG_STATUS.ok)),
      admitModelAction: async (run) => {
        drawn += 1;
        return await admitModelAction(run);
      },
      completionDeps: (safeDb) => {
        const base = served.deps(safeDb);
        return {
          ...base,
          control: {
            ...base.control,
            countOpenCompletionRuns: async (owner) => {
              counts += 1;
              return counts <= 3
                ? Result.ok(MAX_OPEN_COMPLETIONS_PER_MEMBER)
                : await base.control.countOpenCompletionRuns(owner);
            },
          },
        };
      },
    });
    const filled = await aiFill(
      async ({ generateAiValue }) =>
        await Promise.all(
          ["first", "second"].map(
            async (fieldPath) =>
              await generateAiValue?.({
                prompt: "Summarize the lease",
                fieldPath,
                values: {},
              }),
          ),
        ),
      UNWEIGHED,
    );
    expect(filled).toEqual({
      type: "admitted",
      value: [
        { type: "drafted", value: "Written." },
        { type: "drafted", value: "Written." },
      ],
    });
    expect(drawn).toBe(1);
    expect(served.cloud.dispatches).toBe(0);
  });

  test("a condition AI decides is answered on the computer by the fill, and left open before it", async () => {
    withoutKey();
    const templateId = await seedConditionTemplate();
    await using served = await serving([
      { type: "answer", text: JSON.stringify(conditionAnswer("answer", 1)) },
    ]);
    expect(await previewCondition(served.deps, { templateId })).toEqual({
      state: "undecided",
      reason: "at-generation",
    });
    expect(served.computer.received).toEqual([]);
    const filled = await fillTemplate(served.deps, templateId);
    expect(filled.paragraphs.map(({ text }) => text)).toContain(
      "Consumer terms.",
    );
    expect(served.computer.received).toHaveLength(1);
    expect(served.cloud.dispatches).toBe(0);
  });

  test("a preview names no answer from another place than the fill asks", async () => {
    const templateId = await seedConditionTemplate();
    const places = {
      cloudModel: [true, false],
      decisions: [true, false],
      computer: ["ready", "full", "away"],
      switchedOff: ["nobody", "member", "organization"],
    } as const;
    const seen = { computer: 0, decision_model: 0, generative_model: 0 };
    for (const cloudModel of places.cloudModel) {
      for (const decisions of places.decisions) {
        for (const computer of places.computer) {
          for (const switchedOff of places.switchedOff) {
            const at = { cloudModel, decisions, computer, switchedOff };
            if (cloudModel) {
              withCloudModel();
            } else {
              withoutCloud();
            }
            // The computer says no and everything else yes.
            await using served = await serving([
              {
                type: "answer",
                text: JSON.stringify(conditionAnswer("answer", 0)),
              },
            ]);
            if (computer === "away") {
              await disconnect(served.binding.desktopId);
            }
            if (switchedOff === "member") {
              await setAgents("off");
            }
            if (switchedOff === "organization") {
              await setPolicy("off");
            }
            const { asked, decisionModel } = countingDecisionModel();
            const model = decisions ? decisionModel : null;
            const full = (safeDb: SafeDb): ProofDeps => {
              const base = served.deps(safeDb);
              return {
                ...base,
                control: {
                  ...base.control,
                  countOpenCompletionRuns: async () =>
                    await Promise.resolve(
                      Result.ok(MAX_OPEN_COMPLETIONS_PER_MEMBER),
                    ),
                },
              };
            };
            const preview = previewCondition(
              computer === "full" ? full : served.deps,
              { templateId, decisionModel: model },
            );
            const shown = v.parse(
              v.variant("state", [
                v.object({ state: v.literal("undecided"), reason: v.string() }),
                v.object({
                  state: v.literal("decided"),
                  decidedBy: v.string(),
                  value: v.boolean(),
                }),
              ]),
              await preview,
            );
            const sent = asked.times + served.cloud.dispatches;
            expect({ at, received: served.computer.received }).toEqual({
              at,
              received: [],
            });
            // A computer that was only full is free by the time of the fill.
            const work = await openWork(served.deps, {
              decisionModel: model,
              work: "fill",
            });
            const filled = await work.decideAiCondition?.({
              prompt: "Is this a consumer contract?",
              fieldPath: "consumer",
              values: {},
            });
            const onComputer = served.computer.received.length > 0;
            expect({ at, onComputer }).toEqual({
              at,
              onComputer: computer !== "away" && switchedOff === "nobody",
            });
            if (onComputer) {
              seen.computer += 1;
              expect(filled).toMatchObject({ value: false });
              expect({ at, shown, sent }).toEqual({
                at,
                shown: { state: "undecided", reason: "at-generation" },
                sent: 0,
              });
            } else if (shown.state === "decided") {
              expect({ at, filled }).toMatchObject({
                at,
                filled: { decidedBy: shown.decidedBy, value: shown.value },
              });
              if (shown.decidedBy === "decision_model") {
                seen.decision_model += 1;
              } else {
                seen.generative_model += 1;
              }
            } else {
              // No AI decides it later either.
              expect({ at, reason: shown.reason }).not.toEqual({
                at,
                reason: "at-generation",
              });
              expect({ at, filled }).toMatchObject({
                at,
                filled: { decidedBy: "undecided" },
              });
            }
            await setAgents("on");
            await setPolicy("preferred");
          }
        }
      }
    }
    // Of nine states of the computer two take the condition.
    expect(seen).toEqual({
      computer: 8,
      decision_model: 14,
      generative_model: 7,
    });
  });

  test("a fill into a matter sends nothing once its member has left the matter", async () => {
    withoutKey();
    await using served = await serving([{ type: "answer", text: "Written." }]);
    let left: (typeof workspaceMembers.$inferSelect)[] = [];
    try {
      const response: unknown = await createFillTemplateToWorkspace(
        served.deps,
      ).handler(
        asTestRaw<never>(
          createTestHandlerContext<Record<string, unknown>>({
            audit: () => undefined,
            session: { activeOrganizationId: ids.orgA },
            user: { id: ids.userA1 },
            ...inMatter(),
            getOrgAISettings: async () => {
              left = await leaveMatter();
              return keylessSettings(ORG_AI_CONFIG_STATUS.ok);
            },
            params: { workspaceId: ids.wsA1, templateId: FILLED_TEMPLATE },
            body: { values: {} },
            request: new Request("https://api.example.test/fills"),
          }),
        ),
      );
      expect(left).toHaveLength(1);
      expect(JSON.stringify(response)).not.toContain("Written.");
      expect(served.computer.received).toEqual([]);
      expect(served.cloud.dispatches).toBe(0);
    } finally {
      if (left.length > 0) {
        await testDb.insert(workspaceMembers).values(left);
      }
    }
  });

  test("a fill stores no document for a member who left the matter while its last text was written", async () => {
    withoutKey();
    const before = await documents();
    await using served = await servingWhileLeaving();
    const response = await saveFill(served.deps, {
      templateId: FILLED_TEMPLATE,
    });
    expect(served.left).toHaveLength(1);
    expect(served.received).toHaveLength(1);
    expect(await documents()).toBe(before);
    expect(JSON.stringify(response)).toContain("no longer have access");
  });

  test("a fill tells a member whose role changed meanwhile that the role is why nothing was stored", async () => {
    withoutKey();
    const before = await documents();
    await using served = await servingWhileDemoted();
    const response = JSON.stringify(
      await saveFill(served.deps, { templateId: FILLED_TEMPLATE }),
    );
    expect(served.received).toHaveLength(1);
    expect(await documents()).toBe(before);
    expect(response).toContain(MEMBER_ACCESS_LOST_CODE.role);
    expect(response).not.toContain("access to a matter");
  });

  test("a fill says agents were turned off only for the texts after one the computer wrote", async () => {
    withoutKey();
    const templateId = createSafeId<"template">();
    await seedTemplate(templateId, "document", fieldMarkers(2));
    const codes = async (deps: ProofCompletionDeps) =>
      (await fillTemplate(deps, templateId)).aiFieldErrors.map(
        ({ code }) => code,
      );
    await using served = await serving([
      {
        type: "answer",
        text: "Written.",
        beforeAnswer: async () => await setAgents("off"),
      },
    ]);
    try {
      expect(await codes(served.deps)).toEqual([
        AI_FAILURE_CODES.local_runner_turned_off,
      ]);
      expect(await codes(served.deps)).toEqual([
        AI_FAILURE_CODES.role_not_configured,
        AI_FAILURE_CODES.role_not_configured,
      ]);
      expect(served.computer.received).toHaveLength(1);
    } finally {
      await setAgents("on");
    }
  });

  test("an agent's fill stores neither a document nor a version for a member who left the matter meanwhile", async () => {
    withoutKey();
    const save = async (
      deps: ProofCompletionDeps,
      target:
        | { action: "create_document" }
        | { action: "create_version"; document_id: string },
    ) =>
      await handleMcpToolCall({
        args: {
          template_id: FILLED_TEMPLATE,
          matter_id: ids.wsA1,
          values: {},
          idempotency_key: Bun.randomUUIDv7(),
          ...target,
        },
        context: mcpContext(deps),
        toolName: "save_filled_template",
      });
    const saved: unknown = await (async () => {
      await using served = await serving([
        { type: "answer", text: "Written." },
      ]);
      return await saveFill(served.deps, { templateId: FILLED_TEMPLATE });
    })();
    const { entityId } = v.parse(v.object({ entityId: v.string() }), saved);
    const versions = async () => await testDb.$count(entityVersions);
    const before = [await documents(), await versions()];
    for (const target of [
      { action: "create_document" },
      { action: "create_version", document_id: entityId },
    ] as const) {
      await using served = await servingWhileLeaving();
      const result = await save(served.deps, target);
      expect(served.left).toHaveLength(1);
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result.content)).toContain("not_found");
      expect([await documents(), await versions()]).toEqual(before);
    }
  });

  test("with a cloud model too, a computer writes every field of a saved document, which says so", async () => {
    withCloudModel();
    const templateId = createSafeId<"template">();
    await seedTemplate(templateId, "document", fieldMarkers(6));
    await using served = await serving([{ type: "answer", text: "Written." }]);
    const saved = await saveFill(served.deps, { templateId });
    expect(saved).toMatchObject({
      aiFieldErrors: [],
      ranOn: { target: "desktop", harness: "claude-code" },
    });
    expect(served.computer.received).toHaveLength(6);
    expect(served.cloud.dispatches).toBe(0);
  });

  test("with a cloud model too, rows asked at once wait for their places on the computer", async () => {
    withCloudModel();
    await using served = await serving([{ type: "answer", text: "Written." }]);
    const { aiFill, ranOn } = buildTemplateFillAiWiring({
      templateSkills: { type: "member" },
      organizationId: ids.orgA,
      userId: ids.userA1,
      safeDb: memberSafeDb(),
      scopedDb: driverScopedDb(
        createScopedDb(markRlsDatabase(testDb), [], ids.orgA, ids.userA1),
      ),
      feature: "templates.fill",
      getOrgAISettings: async () =>
        await Promise.resolve(keylessSettings(ORG_AI_CONFIG_STATUS.ok)),
      completionDeps: served.deps,
    });
    const rows = Array.from({ length: 10 }, (_, index) => ({ index }));
    await aiFill(
      async ({ generateAiValue }) =>
        await resolveAiFields({
          values: { rows },
          fields: [{ path: "rows.text", inputType: "text", aiPrompt: "Write" }],
          generate: generateAiValue,
        }),
      UNWEIGHED,
    );
    expect(rows).toEqual(
      Array.from({ length: 10 }, (_, index) => ({ index, text: "Written." })),
    );
    expect(ranOn()).toEqual({ target: "desktop", harness: "claude-code" });
    expect(served.cloud.dispatches).toBe(0);
  });

  test("the fields after a computer that stopped are written in the cloud, and the fill says so", async () => {
    withCloudModel();
    const templateId = createSafeId<"template">();
    await seedTemplate(templateId, "document", fieldMarkers(6));
    await using served = await serving([
      { type: "answer", text: "Written." },
      { type: "finish", outcome: "failed" },
    ]);
    const saved = await saveFill(served.deps, { templateId });
    expect(saved).toMatchObject({
      aiFieldErrors: [],
      ranOn: { target: "mixed", calls: { desktop: 1, cloud: 5 } },
    });
  });

  test("a condition asks the decision model only once no computer takes it", async () => {
    withCloudModel();
    const { asked, decisionModel } = countingDecisionModel();
    const condition = {
      prompt: "Is this a consumer contract?",
      fieldPath: "consumer",
      values: {},
    };
    {
      await using served = await serving([
        {
          type: "answer",
          text: JSON.stringify({
            answers: [
              {
                id: "answer",
                answer: { type: "noul", noul: 1 },
                evidence: null,
              },
            ],
          }),
        },
      ]);
      const work = await openWork(served.deps, { decisionModel });
      expect(await work.decideAiCondition?.(condition)).toMatchObject({
        decidedBy: "generative_model",
        value: true,
      });
      expect(asked.times).toBe(0);
      expect(work.ranOn()).toMatchObject({ target: "desktop" });
    }
    await using none = await cloudAlone(async () => await Promise.resolve());
    const work = await openWork(none.deps, { decisionModel });
    expect(await work.decideAiCondition?.(condition)).toMatchObject({
      decidedBy: "decision_model",
      value: true,
    });
    expect(asked.times).toBe(1);
    expect(work.ranOn()).toEqual({ target: "cloud" });
  });

  test("a fill that needs time after its texts leaves the cloud half of theirs", async () => {
    const limitOf = async (requestMs?: number) => {
      await using served = await serving([]);
      const { calls } = await openMemberCalls({
        actionKind: "templates.fill",
        completionDeps: (safeDb) => ({ ...served.deps(safeDb), now: () => 0 }),
        mode: "request",
        organizationId: ids.orgA,
        reads: null,
        requestMs,
        safeDb: memberSafeDb(),
        settings: aiWorkSettings(keylessSettings(ORG_AI_CONFIG_STATUS.ok)),
        task: "short-text",
        userId: ids.userA1,
      });
      const asked = await calls.run({
        signal: undefined,
        call: async ({ cloudAnswers, deadlineMs }) =>
          await Promise.resolve(Result.ok({ cloudAnswers, deadlineMs })),
      });
      return asked.unwrap();
    };
    // The owner gives the computer half of a limit the cloud shares.
    withCloudModel();
    expect(await limitOf()).toEqual({ cloudAnswers: true, deadlineMs: 40_000 });
    expect(await limitOf(22_000)).toEqual({
      cloudAnswers: true,
      deadlineMs: 22_000,
    });
    withoutKey();
    expect(await limitOf()).toEqual({
      cloudAnswers: false,
      deadlineMs: 45_000,
    });
    expect(await limitOf(22_000)).toEqual({
      cloudAnswers: false,
      deadlineMs: 22_000,
    });
  });

  test("the first text of an export has as long on the computer as every later one", async () => {
    withCloudModel();
    const workTime = createTestClock();
    // The wait for the answer looks at its time before the answer is there.
    const looked = { at: Promise.withResolvers<undefined>() };
    await using served = await serving([
      {
        type: "answer",
        text: "Written.",
        beforeAnswer: async () => {
          await workTime.advance(120_000);
          looked.at = Promise.withResolvers<undefined>();
          await looked.at.promise;
        },
      },
    ]);
    let stopped = 0;
    const { generateAiValue } = await openWork((safeDb) => {
      const base = served.deps(safeDb);
      return {
        ...base,
        answerMs: 90_000,
        control: {
          ...base.control,
          cancelRun: async (options) => {
            stopped += 1;
            return await base.control.cancelRun(options);
          },
        },
        now: () => {
          looked.at.resolve(undefined);
          return workTime.now();
        },
      };
    });
    for (const fieldPath of ["first", "second"]) {
      expect(
        await generateAiValue?.({ prompt: "Write", fieldPath, values: {} }),
      ).toEqual({ type: "drafted", value: "Written." });
    }
    // An answer that arrives while its run is being stopped is still taken.
    expect(stopped).toBe(0);
    expect(served.cloud.dispatches).toBe(0);
  });

  test("a fill keeps the fields a computer wrote before it stopped, and names the rest with the reason", async () => {
    withoutKey();
    const templateId = createSafeId<"template">();
    await seedTemplate(templateId, "document", fieldMarkers(3));
    await using served = await serving([
      { type: "answer", text: "Written." },
      { type: "finish", outcome: "failed" },
    ]);
    const filled = await fillTemplate(served.deps, templateId);
    expect(filled.paragraphs.at(0)?.text).toBe("Written.");
    expect(filled.aiFieldErrors).toHaveLength(2);
    expect(
      filled.aiFieldErrors.map(({ message }) => codeOfMessage(message)),
    ).toEqual([
      AI_FAILURE_CODES.local_runner_failed,
      AI_FAILURE_CODES.local_runner_failed,
    ]);
    expect(served.cloud.dispatches).toBe(0);
  });

  test("a skill an instruction links reaches the computer as text, with the files it leaves out named", async () => {
    withoutKey();
    const slug = `lease-style-${Bun.randomUUIDv7().slice(-8)}`;
    const skillId = await insertTestSkill(testDb, {
      organizationId: ids.orgA,
      userId: ids.userA1,
      slug,
      body: "Write in the firm's lease style.",
    });
    await testDb.insert(agentSkillResources).values({
      id: createSafeId<"agentSkillResource">(),
      skillId,
      organizationId: ids.orgA,
      path: "references/examples.md",
      content: "An example.",
      sizeBytes: 11,
    });
    const templateId = createSafeId<"template">();
    await seedTemplate(templateId, "document", [
      `{{ summary | ai("Apply [style](${SKILL_REF_HREF_PREFIX}${slug})") }}`,
    ]);
    await using served = await serving([{ type: "answer", text: "Written." }]);
    const filled = await fillTemplate(served.deps, templateId);
    expect(filled.aiFieldErrors).toEqual([]);
    const sent = JSON.stringify(served.computer.received.at(0));
    expect(sent).toContain("Write in the firm's lease style.");
    expect(sent).toContain("references/examples.md");
    expect(sent).not.toContain("load-skill");
  });

  test("long work gives the computer's places in the order of asking, beside other work of the same member", async () => {
    withoutKey();
    // Ten answers take the five minutes that one call may take.
    const workTime = createTestClock();
    await using served = await serving([
      {
        type: "answer",
        text: "Written.",
        beforeAnswer: async () => await workTime.advance(30_000),
      },
    ]);
    const fast = (safeDb: SafeDb): ProofDeps => ({
      ...served.deps(safeDb),
      now: workTime.now,
    });
    const writeRows = async (count: number) => {
      const { generateAiValue } = await openWork(fast);
      const rows = Array.from({ length: count }, (_, index) => ({ index }));
      const { errors } = await resolveAiFields({
        values: { rows },
        fields: [{ path: "rows.text", inputType: "text", aiPrompt: "Write" }],
        generate: generateAiValue,
      });
      expect(errors).toEqual([]);
      expect(rows).toEqual(
        Array.from({ length: count }, (_, index) => ({
          index,
          text: "Written.",
        })),
      );
    };
    await Promise.all([writeRows(60), writeRows(20)]);
    expect(served.computer.received).toHaveLength(80);
    expect(served.cloud.dispatches).toBe(0);
  });

  test("conditions asked at once stay on the computer that took the first and failed", async () => {
    withCloudModel();
    await using served = await serving([{ type: "finish", outcome: "failed" }]);
    const { decideAiCondition } = await openWork(served.deps);
    const decided = await Promise.all(
      ["first", "second", "third"].map(
        async (prompt) =>
          await decideAiCondition?.({ prompt, fieldPath: prompt, values: {} }),
      ),
    );
    expect(decided).toEqual(
      Array.from({ length: 3 }, () => ({
        decidedBy: "undecided",
        reason: "failed",
      })),
    );
    expect(served.computer.received).toHaveLength(1);
    expect(served.cloud.dispatches).toBe(0);
  });

  test("an export whose computer fails on the first text ends there, although a cloud model could answer", async () => {
    withCloudModel();
    const templateId = createSafeId<"template">();
    await seedTemplate(templateId, "report", fieldMarkers(2));
    await using served = await serving([{ type: "finish", outcome: "failed" }]);
    const failed = await runExport(served.deps, await queueExport(templateId));
    expect(failed).toMatchObject({ status: "failed", resultS3Key: null });
    expect(codeOfMessage(failed.error ?? "")).toBe(
      AI_FAILURE_CODES.local_runner_failed,
    );
    expect(served.computer.received).toHaveLength(1);
    expect(served.cloud.dispatches).toBe(0);
  });

  test("a field too long for the computer leaves the others of its fill to it", async () => {
    withoutKey();
    const templateId = createSafeId<"template">();
    await seedTemplate(templateId, "document", fieldMarkers(2));
    await using served = await serving([{ type: "answer", text: "Written." }]);
    let starts = 0;
    const filled = await fillTemplate((safeDb) => {
      const base = served.deps(safeDb);
      return {
        ...base,
        control: {
          ...base.control,
          startCompletionRun: async (options) => {
            starts += 1;
            return starts === 1
              ? Result.ok({ type: "too_large" as const })
              : await base.control.startCompletionRun(options);
          },
        },
      };
    }, templateId);
    expect(filled.aiFieldErrors).toHaveLength(1);
    expect(filled.paragraphs.at(1)?.text).toBe("Written.");
  });

  /** No computer; the member loses the matter once the cloud wrote one text. */
  const leavingAfterFirstCloudText = async () => {
    await setPolicy("preferred");
    const { cloud, deps } = proofDeps(
      createLocalRunBell(),
      createComputerBell(),
    );
    const left: (typeof workspaceMembers.$inferSelect)[] = [];
    return {
      cloud,
      left,
      deps: (safeDb: SafeDb): ProofDeps => {
        const base = deps(safeDb);
        return {
          ...base,
          generateText: async (options) => {
            const text = await base.generateText(options);
            left.push(...(await leaveMatter()));
            return text;
          },
        };
      },
      [Symbol.asyncDispose]: async () => {
        await setAgents("on");
        if (left.length > 0) {
          await testDb.insert(workspaceMembers).values(left);
        }
      },
    };
  };

  for (const agents of ["on", "off"] as const) {
    test(`the cloud writes no further text for a member who left the matter, with agents ${agents}`, async () => {
      withCloudModel();
      const reportId = createSafeId<"template">();
      await seedTemplate(reportId, "report", fieldMarkers(3));
      {
        await using work = await leavingAfterFirstCloudText();
        await setAgents(agents);
        const failed = await runExport(work.deps, await queueExport(reportId));
        expect(failed).toMatchObject({ status: "failed", resultS3Key: null });
        expect(failed.error).toContain("no longer have access");
        expect(work.cloud.dispatches).toBe(1);
      }
      const documentId = createSafeId<"template">();
      await seedTemplate(documentId, "document", fieldMarkers(3));
      await using work = await leavingAfterFirstCloudText();
      await setAgents(agents);
      await saveFill(work.deps, { templateId: documentId });
      expect(work.left).toHaveLength(1);
      expect(work.cloud.dispatches).toBe(1);
    });
  }

  test("a report is completed without its narrative only while AI on computers is switched off", async () => {
    testState.setConfig("USE_MOCK_AI", false);
    testState.setConfig("REQUIRE_PERSONAL_AI_KEY", false);
    await setPolicy("preferred");
    await initBuiltinReportTemplates();
    const { cloud, deps } = proofDeps(
      createLocalRunBell(),
      createComputerBell(),
    );
    const report = async () =>
      await runExport(deps, await queueExport({ builtin: NARRATIVE_REPORT }));
    // The member's computer sleeps: it could write the summary.
    expect(await report()).toMatchObject({
      status: "failed",
      resultS3Key: null,
      errorCode: AI_FAILURE_CODES.local_runner_no_computer,
    });
    await setAgents("off");
    try {
      expect(await report()).toMatchObject({
        status: "completed",
        error: null,
        errorCode: null,
      });
    } finally {
      await setAgents("on");
    }
    await setPolicy("off");
    try {
      expect(await report()).toMatchObject({ status: "completed" });
    } finally {
      await setPolicy("preferred");
    }
    expect(cloud.dispatches).toBe(0);
  });

  test("an export is planned on the computer that will take it, and one planned in the cloud asks none", async () => {
    withCloudModel();
    const templateId = createSafeId<"template">();
    await seedTemplate(templateId, "report", fieldMarkers(1));
    const ai = (completionDeps: ProofCompletionDeps) => ({
      completionDeps,
      loadSettings: async () =>
        await Promise.resolve(keylessSettings(ORG_AI_CONFIG_STATUS.ok)),
    });
    const exportId = await queueExport(templateId);
    const actor = exportActor(exportId);
    {
      await using served = await serving([
        { type: "answer", text: "Written." },
      ]);
      expect(await reportExportStart(actor, { ai: ai(served.deps) })).toBe(
        "computer",
      );
      expect(
        await reportExportStart(actor, {
          ai: ai(served.deps),
          aiNarrative: false,
        }),
      ).toBe("cloud");
      const done = await runExport(served.deps, exportId, undefined, "cloud");
      expect(done).toMatchObject({ status: "completed" });
      expect(served.computer.received).toEqual([]);
      expect(served.cloud.dispatches).toBe(1);
    }
    await using none = await cloudAlone(async () => await Promise.resolve());
    expect(await reportExportStart(actor, { ai: ai(none.deps) })).toBe("cloud");
  });

  /** The cloud writes two texts; the fill's time ends while it writes the third. */
  const endingAfterTwoTexts = async () => {
    const fillLimit = new AbortController();
    const textsMs = REQUEST_WORK_LIMIT_MS - fillReserveMs("docx", 0);
    let limitsSet = 0;
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    let asked = 0;
    const slow = await cloudAlone(async ({ abortSignal }) => {
      asked += 1;
      if (asked <= 2) {
        return;
      }
      const ended = Promise.withResolvers<never>();
      abortSignal?.addEventListener("abort", () =>
        ended.reject(abortSignal.reason),
      );
      fillLimit.abort(new DOMException("ended", "TimeoutError"));
      await ended.promise;
    });
    return {
      ...slow,
      timeout: (ms: number) => {
        // What the document leaves the texts, less the reads before them.
        if (ms > textsMs || ms < textsMs - 2000) {
          return timeout(ms);
        }
        limitsSet += 1;
        return fillLimit.signal;
      },
      limitsSet: () => limitsSet,
    };
  };

  test("a fill ends within its request, with the fields it had no time for named", async () => {
    withCloudModel();
    const templateId = createSafeId<"template">();
    await seedTemplate(templateId, "document", fieldMarkers(6));
    await using slow = await endingAfterTwoTexts();
    const limits = spyOn(AbortSignal, "timeout").mockImplementation(
      slow.timeout,
    );
    try {
      const filled = await fillTemplate(slow.deps, templateId);
      const written = filled.paragraphs.filter(
        ({ text }) => text === "Cloud narrative.",
      );
      expect(written).toHaveLength(2);
      expect(filled.aiFieldErrors.map(({ code }) => code)).toEqual(
        Array.from({ length: 4 }, () => AI_FAILURE_CODES.deadline_exceeded),
      );
      expect(slow.cloud.dispatches).toBe(2);
      expect(slow.limitsSet()).toBe(1);
    } finally {
      limits.mockRestore();
    }
  });

  test("an agent's fill over HTTP ends within its request, with the fields it had no time for named", async () => {
    withCloudModel();
    const templateId = createSafeId<"template">();
    await seedTemplate(templateId, "document", fieldMarkers(6));
    await using slow = await endingAfterTwoTexts();
    const limits = spyOn(AbortSignal, "timeout").mockImplementation(
      slow.timeout,
    );
    try {
      const result = await handleMcpToolCall({
        args: {
          template_id: templateId,
          values: {},
          completion_mode: "allow_partial",
        },
        context: mcpContext(
          slow.deps,
          new Request("http://localhost/mcp", { method: "POST" }),
        ),
        toolName: "fill_template",
      });
      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).toMatchObject({
        completionStatus: "partial",
        aiFieldErrors: Array.from({ length: 4 }, () => ({
          reason: expect.any(String),
        })),
      });
      expect(slow.cloud.dispatches).toBe(2);
      expect(slow.limitsSet()).toBe(1);
    } finally {
      limits.mockRestore();
    }
  });

  test("an agent's save over HTTP ends within its request: it stores the texts written, or refuses an incomplete document", async () => {
    withCloudModel();
    const templateId = createSafeId<"template">();
    await seedTemplate(templateId, "document", fieldMarkers(6));
    const save = async (mode: "allow_partial" | "require_complete") => {
      const before = await documents();
      await using slow = await endingAfterTwoTexts();
      const limits = spyOn(AbortSignal, "timeout").mockImplementation(
        slow.timeout,
      );
      try {
        const result = await handleMcpToolCall({
          args: {
            action: "create_document",
            template_id: templateId,
            matter_id: ids.wsA1,
            values: {},
            idempotency_key: Bun.randomUUIDv7(),
            completion_mode: mode,
          },
          context: mcpContext(
            slow.deps,
            new Request("http://localhost/mcp", { method: "POST" }),
          ),
          toolName: "save_filled_template",
        });
        expect(slow.cloud.dispatches).toBe(2);
        expect(slow.limitsSet()).toBe(1);
        return { result, stored: (await documents()) - before };
      } finally {
        limits.mockRestore();
      }
    };

    const partial = await save("allow_partial");
    expect(partial.result.isError).not.toBe(true);
    expect(partial.result.structuredContent).toMatchObject({
      completionStatus: "partial",
      aiFieldErrors: Array.from({ length: 4 }, () => ({
        reason: expect.any(String),
      })),
    });
    expect(partial.stored).toBe(1);

    const refused = await save("require_complete");
    expect(refused.result.isError).toBe(true);
    expect(JSON.stringify(refused.result.content)).toContain(
      "the time for AI texts ran out",
    );
    expect(refused.stored).toBe(0);
  });

  /** The cloud writes at once, but each text takes 30 s of the clock. */
  const writingSlowly = async () => {
    const time = createTestClock();
    const openBudget = requestBudgetModule.createRequestBudget;
    const budgets = spyOn(
      requestBudgetModule,
      "createRequestBudget",
    ).mockImplementation((options) =>
      openBudget({
        ...options,
        clock: { now: time.now, expiry: () => new AbortController().signal },
      }),
    );
    const limits = spyOn(AbortSignal, "timeout");
    const slow = await cloudAlone(async () => {
      await time.advance(30_000);
    });
    return {
      ...slow,
      /** Whether a limit over the texts of the whole fill was set. */
      limitedAsAWhole: () =>
        limits.mock.calls.some(
          ([ms]) => ms > 30_000 && ms < REQUEST_WORK_LIMIT_MS,
        ),
      [Symbol.asyncDispose]: async () => {
        limits.mockRestore();
        budgets.mockRestore();
        await slow[Symbol.asyncDispose]();
      },
    };
  };

  test("a tool's fill no web request waits for writes every text, however long they take", async () => {
    withCloudModel();
    const templateId = createSafeId<"template">();
    await seedTemplate(templateId, "document", fieldMarkers(4));
    await using slow = await writingSlowly();
    const result = await handleMcpToolCall({
      args: { template_id: templateId, values: {} },
      context: mcpContext(slow.deps),
      toolName: "fill_template",
    });
    expect(result.isError).not.toBe(true);
    expect(slow.cloud.dispatches).toBe(4);
    expect(slow.limitedAsAWhole()).toBe(false);
  });

  test("a save in the cloud writes every text and stores the document, however long they take", async () => {
    withCloudModel();
    const templateId = createSafeId<"template">();
    await seedTemplate(templateId, "document", fieldMarkers(4));
    await using slow = await writingSlowly();
    const before = await documents();
    expect(await saveFill(slow.deps, { templateId })).toMatchObject({
      completionStatus: "complete",
      aiFieldErrors: [],
    });
    expect(slow.cloud.dispatches).toBe(4);
    expect(slow.limitedAsAWhole()).toBe(false);
    expect(await documents()).toBe(before + 1);
  });

  test("a save finishes in the cloud after its page is closed", async () => {
    withCloudModel();
    const templateId = createSafeId<"template">();
    await seedTemplate(templateId, "document", fieldMarkers(3));
    const page = new AbortController();
    await using slow = await cloudAlone(async () => {
      page.abort();
      await Promise.resolve();
    });
    const before = await documents();
    expect(
      await saveFill(slow.deps, { templateId, signal: page.signal }),
    ).toMatchObject({ completionStatus: "complete", aiFieldErrors: [] });
    expect(slow.cloud.dispatches).toBe(3);
    expect(await documents()).toBe(before + 1);
  });

  test("a save finishes on the member's computer after its page is closed", async () => {
    withoutKey();
    const templateId = createSafeId<"template">();
    await seedTemplate(templateId, "document", fieldMarkers(3));
    const page = new AbortController();
    await using served = await serving([
      {
        type: "answer",
        text: "Written.",
        beforeAnswer: async () => {
          page.abort();
          await Promise.resolve();
        },
      },
    ]);
    const before = await documents();
    expect(
      await saveFill(served.deps, { templateId, signal: page.signal }),
    ).toMatchObject({ completionStatus: "complete", aiFieldErrors: [] });
    expect(served.computer.received).toHaveLength(3);
    expect(await documents()).toBe(before + 1);
  });

  test("an export whose computer leaves halfway fails with the reason, stores no file and never moves to a cloud model", async () => {
    withCloudModel();
    const templateId = createSafeId<"template">();
    await seedTemplate(templateId, "report", fieldMarkers(3));
    {
      await using served = await serving([
        { type: "answer", text: "Written." },
        { type: "finish", outcome: "failed" },
      ]);
      const failed = await runExport(
        served.deps,
        await queueExport(templateId),
      );
      expect(failed).toMatchObject({ status: "failed", resultS3Key: null });
      expect(codeOfMessage(failed.error ?? "")).toBe(
        AI_FAILURE_CODES.local_runner_failed,
      );
      expect(served.computer.received).toHaveLength(2);
      expect(served.cloud.dispatches).toBe(0);
    }
    // Started again, it finishes.
    await using served = await serving([{ type: "answer", text: "Written." }]);
    const again = await runExport(served.deps, await queueExport(templateId));
    expect(again).toMatchObject({ status: "completed", error: null });
    expect(served.computer.received).toHaveLength(3);
  });

  test("an export stops asking the computer once its member leaves the matter or turns AI on it off", async () => {
    withCloudModel();
    const templateId = createSafeId<"template">();
    await seedTemplate(templateId, "report", fieldMarkers(2));
    const afterFirst =
      (deps: ProofCompletionDeps, change: () => Promise<void>) =>
      (safeDb: SafeDb): ProofDeps => {
        const base = deps(safeDb);
        return {
          ...base,
          control: {
            ...base.control,
            startCompletionRun: async (options) => {
              const started = await base.control.startCompletionRun(options);
              await change();
              return started;
            },
          },
        };
      };
    const left: (typeof workspaceMembers.$inferSelect)[] = [];
    try {
      await using served = await serving([
        { type: "answer", text: "Written." },
      ]);
      const failed = await runExport(
        afterFirst(served.deps, async () => {
          left.push(...(await leaveMatter()));
        }),
        await queueExport(templateId),
      );
      expect(failed).toMatchObject({
        status: "failed",
        resultS3Key: null,
        errorCode: MEMBER_ACCESS_LOST_CODE.matter,
      });
      expect(served.computer.received).toHaveLength(1);
      expect(served.cloud.dispatches).toBe(0);
    } finally {
      if (left.length > 0) {
        await testDb.insert(workspaceMembers).values(left);
      }
    }
    try {
      await using served = await serving([
        { type: "answer", text: "Written." },
      ]);
      const failed = await runExport(
        afterFirst(served.deps, async () => {
          await setAgents("off");
        }),
        await queueExport(templateId),
      );
      expect(failed).toMatchObject({
        status: "failed",
        resultS3Key: null,
        errorCode: AI_FAILURE_CODES.local_runner_turned_off,
      });
      expect(served.computer.received).toHaveLength(1);
      expect(served.cloud.dispatches).toBe(0);
    } finally {
      await setAgents("on");
    }
  });

  test("an export names the role of a member who may no longer create documents", async () => {
    withoutKey();
    const templateId = createSafeId<"template">();
    await seedTemplate(templateId, "report", fieldMarkers(2));
    await using served = await servingWhileDemoted();
    expect(
      await runExport(served.deps, await queueExport(templateId)),
    ).toMatchObject({
      status: "failed",
      resultS3Key: null,
      errorCode: MEMBER_ACCESS_LOST_CODE.role,
    });
    expect(served.received).toHaveLength(1);
  });

  test("an export sends nothing of a matter its member left before the first text", async () => {
    withoutKey();
    await using served = await serving([{ type: "answer", text: "Written." }]);
    let left: (typeof workspaceMembers.$inferSelect)[] = [];
    try {
      const failed = await runExport(
        served.deps,
        await queueExport(),
        async () => {
          left = await leaveMatter();
          return keylessSettings(ORG_AI_CONFIG_STATUS.ok);
        },
      );
      expect(left).toHaveLength(1);
      expect(failed).toMatchObject({ status: "failed", resultS3Key: null });
      expect(failed.error).toContain("no longer have access");
      expect(served.computer.received).toEqual([]);
      expect(served.cloud.dispatches).toBe(0);
    } finally {
      if (left.length > 0) {
        await testDb.insert(workspaceMembers).values(left);
      }
    }
  });
});
