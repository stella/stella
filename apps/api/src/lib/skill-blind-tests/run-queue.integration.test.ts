/**
 * What a blind test may know, driven through the start handler and the worker
 * on a real (PGlite) database under row security, with only the model's
 * transport scripted. Every text a run must not see carries a marker of its
 * own, and every request the model gets is searched for them.
 */

import { panic, Result } from "better-result";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  setDefaultTimeout,
  spyOn,
  test,
} from "bun:test";
import { and, eq, inArray, sql } from "drizzle-orm";

import {
  SKILL_BLIND_TEST_LIMITS,
  SKILL_BLIND_TEST_STATUSES,
} from "@stll/api-contract/skill-blind-test";
import type {
  SkillBlindTestDecisionChange,
  SkillBlindTestStatus,
} from "@stll/api-contract/skill-blind-test";
import { rejectionOf } from "@stll/property-testing/rejection";
import { createTestClock } from "@stll/test-kit";

import { member } from "@/api/db/auth-schema";
import type { SafeDb } from "@/api/db/safe-db";
import {
  agentSkillDrafts,
  agentSkillGrants,
  agentSkillResources,
  agentSkills,
  aiMemories,
  auditLogs,
  chatMessages,
  chatThreads,
  entities,
  entityVersionAiSummaries,
  entityVersions,
  extractedContent,
  fields,
  legalHolds,
  skillBlindTests,
  skillBuilds,
  workspaceMembers,
  workspaces,
} from "@/api/db/schema";
import { createSafeDb } from "@/api/db/scoped";
import { toPersistedChatMessageContentV3 } from "@/api/handlers/chat/chat-message-parts";
import { createConfirmSkillBlindTestPoints } from "@/api/handlers/skill-blind-tests/confirm-points";
import { createStartSkillBlindTest } from "@/api/handlers/skill-blind-tests/create";
import decidePoint from "@/api/handlers/skill-blind-tests/decide";
import deleteTest from "@/api/handlers/skill-blind-tests/delete";
import getTest from "@/api/handlers/skill-blind-tests/get";
import listTests from "@/api/handlers/skill-blind-tests/list";
import { createRunSkillBlindTestAgain } from "@/api/handlers/skill-blind-tests/run-again";
import stopTest from "@/api/handlers/skill-blind-tests/stop";
import deleteSkill from "@/api/handlers/skills/delete";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import type { AuditEvent } from "@/api/lib/audit-log";
import { createSafeId, toSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { encryptContent } from "@/api/lib/content-encryption";
import { withAggregateTransaction } from "@/api/lib/db/aggregate-lock";
import { logger } from "@/api/lib/observability/logger";
import { openAICompatibleDeploymentModel } from "@/api/lib/openai-compatible/config";
import { isPgConstraintError, PG_ERROR } from "@/api/lib/pg-error";
import { createRootRunActor } from "@/api/lib/root-scoped-db";
import { brandPersistedSkillBlindTestId } from "@/api/lib/safe-id-boundaries";
import { DueSlot } from "@/api/lib/scheduler/due-slot";
import { sweepSkillBlindTests } from "@/api/lib/scheduler/tasks/skill-blind-test-retention";
import type {
  SchedulerDb,
  SchedulerTaskContext,
} from "@/api/lib/scheduler/types";
import {
  ANSWER_OUTPUT_TOKENS,
  BLIND_TEST_TOKEN_CEILING,
  COMPARISON_OUTPUT_TOKENS,
  MIN_OUTPUT_TOKENS,
  tokensForChars,
  UNLISTED_MODEL_OUTPUT_TOKENS,
} from "@/api/lib/skill-blind-tests/contract";
import { loadBlindTestSkill } from "@/api/lib/skill-blind-tests/eligibility";
import { planBlindTestCalls } from "@/api/lib/skill-blind-tests/estimate";
import { answerPromptChars } from "@/api/lib/skill-blind-tests/output-budget";
import {
  CAUSES_PROMPT,
  MATCHING_PROMPT,
} from "@/api/lib/skill-blind-tests/prompts";
import { skillBlindTestQueue } from "@/api/lib/skill-blind-tests/run-queue";
import type { resolveTanStackTextModel } from "@/api/lib/tanstack-ai-generate";
import type { ResolvedTanStackTextModel } from "@/api/lib/tanstack-ai-models";
import {
  handlerFailure,
  insertTestSkill,
  skillHandlerContext,
} from "@/api/tests/helpers/agent-skill-db";
import { createScriptedTextAdapter } from "@/api/tests/helpers/chat-round-trip";
import type { ScriptedTurn } from "@/api/tests/helpers/chat-round-trip";
import { testModelAdmission } from "@/api/tests/helpers/model-dispatch-admission";
import {
  installRecordingAnalytics,
  installRecordingLogger,
} from "@/api/tests/helpers/recording-telemetry";
import { skillBlindTestStateFields } from "@/api/tests/helpers/skill-blind-test-state-fields";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { applicationRoleDatabase } from "@/api/tests/helpers/test-transaction";
import {
  skillBlindTestDetailScalingScenario,
  skillBlindTestListScalingScenario,
} from "@/api/tests/read-scaling/skill-blind-tests";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import type { TestDatabase } from "@/api/tests/security/test-utils";

// timeout: Boot the shared PGlite engine and complete schema before assertions.
setDefaultTimeout(120_000);

/** One marker per place a matter keeps what it ended in. */
const MARKER = {
  outcome: "MARKEROUTCOME",
  outcomeName: "MARKEROUTCOMENAME",
  earlierVersion: "MARKEREARLIERVERSION",
  chat: "MARKERCHAT",
  memory: "MARKERMEMORY",
  summary: "MARKERSUMMARY",
  documentName: "MARKERDOCUMENTNAME",
  matterName: "MARKERMATTERNAME",
} as const;

const OUTCOME_QUOTE = "The claim for the contractual penalty is dismissed";
const OUTCOME_TEXT = `${MARKER.outcome} ${OUTCOME_QUOTE} because the notice came late. The applicant bears the costs.`;
const CONTRACT_TEXT =
  "The supplier delivers the machine by 1 March 2026. A penalty of 500 is due for each day of delay after a written notice.";
const LETTER_TEXT =
  "The buyer sent the notice on 9 June 2026 and asked for the penalty.";
const SKILL_FILE_TEXT = "Check whether the written notice came in time.";
const SKILL_ANSWER = "The penalty is not due, because the notice came late.";
const PLAIN_ANSWER = "The penalty is due for each day of delay.";

let testDb: TestDatabase;
let ids: TestIds;
let skillId: SafeId<"agentSkill">;
let outcomeId: SafeId<"entity">;
let earlierId: SafeId<"entity">;
let contractId: SafeId<"entity">;
let letterId: SafeId<"entity">;
let threadId: SafeId<"chatThread">;

/** Files are the same only where a test says so. */
const insertDocument = async (
  name: string,
  text: string,
  sha256Hex = Bun.randomUUIDv7().replaceAll("-", "").repeat(2),
) => {
  const entityId = createSafeId<"entity">();
  const versionId = createSafeId<"entityVersion">();
  const fieldId = createSafeId<"field">();
  const fileId = Bun.randomUUIDv7();
  await testDb.insert(entities).values({
    id: entityId,
    workspaceId: ids.wsA1,
    kind: "document",
    name,
  });
  await testDb.insert(entityVersions).values({
    id: versionId,
    workspaceId: ids.wsA1,
    entityId,
  });
  await testDb
    .update(entities)
    .set({ currentVersionId: versionId })
    .where(eq(entities.id, entityId));
  await testDb.insert(fields).values({
    id: fieldId,
    workspaceId: ids.wsA1,
    propertyId: ids.filePropertyA1,
    entityVersionId: versionId,
    content: {
      version: 1,
      type: "file",
      id: toSafeId<"userFile">(fileId),
      fileName: `${name}.txt`,
      mimeType: "text/plain",
      sizeBytes: text.length,
      encrypted: false,
      sha256Hex,
      pdfFileId: null,
    },
  });
  const sealed = await encryptContent(ids.orgA, text);
  await testDb.insert(extractedContent).values({
    entityId,
    organizationId: ids.orgA,
    workspaceId: ids.wsA1,
    sourceEntityVersionId: versionId,
    sourceFieldId: fieldId,
    sourceFileId: fileId,
    sourceSha256Hex: sha256Hex,
    ciphertext: sealed.ciphertext,
    iv: sealed.iv,
    charCount: text.length,
    language: "en",
  });
  return { entityId, versionId };
};

beforeAll(async () => {
  ({ testDb, ids } = await getRlsFixture());
  await testDb
    .update(workspaces)
    .set({ name: MARKER.matterName })
    .where(eq(workspaces.id, ids.wsA1));
  const outcome = await insertDocument(MARKER.outcomeName, OUTCOME_TEXT);
  outcomeId = outcome.entityId;
  earlierId = (
    await insertDocument(
      "Draft",
      OUTCOME_TEXT.replace(MARKER.outcome, () => MARKER.earlierVersion),
    )
  ).entityId;
  contractId = (await insertDocument(MARKER.documentName, CONTRACT_TEXT))
    .entityId;
  letterId = (await insertDocument("Letter", LETTER_TEXT)).entityId;
  await testDb.insert(entityVersionAiSummaries).values({
    id: createSafeId<"entityVersionAiSummary">(),
    organizationId: ids.orgA,
    workspaceId: ids.wsA1,
    entityId: outcomeId,
    entityVersionId: outcome.versionId,
    promptVersion: 1,
    sourceTextHash: "d".repeat(64),
    summary: `${MARKER.summary} the claim was dismissed`,
    language: "en",
    modelProvider: "anthropic",
    modelId: "claude-haiku-4-5-20251001",
  });
  await testDb.insert(aiMemories).values({
    id: createSafeId<"aiMemory">(),
    organizationId: ids.orgA,
    workspaceId: ids.wsA1,
    scope: "workspace",
    kind: "preference",
    content: `${MARKER.memory} the claim was dismissed`,
    dedupKey: "e".repeat(64),
    source: "user",
    status: "active",
    createdBy: ids.userA1,
  });
  threadId = createSafeId<"chatThread">();
  await testDb.insert(chatThreads).values({
    id: threadId,
    organizationId: ids.orgA,
    userId: ids.userA1,
    title: `${MARKER.chat} title`,
    workspaceId: ids.wsA1,
  });
  await testDb.insert(chatMessages).values({
    id: createSafeId<"chatMessage">(),
    threadId,
    userId: ids.userA1,
    workspaceId: ids.wsA1,
    role: "user",
    content: toPersistedChatMessageContentV3({
      data: [{ type: "text", content: `${MARKER.chat} it was dismissed` }],
    }),
  });
  skillId = await insertTestSkill(testDb, {
    organizationId: ids.orgA,
    userId: ids.userA1,
    body: "Read [notices](references/notices.md) first.",
  });
  await testDb.insert(agentSkillResources).values({
    id: createSafeId<"agentSkillResource">(),
    organizationId: ids.orgA,
    skillId,
    path: "references/notices.md",
    content: SKILL_FILE_TEXT,
    sizeBytes: SKILL_FILE_TEXT.length,
  });
});

afterEach(async () => {
  await testDb.delete(skillBlindTests);
  await testDb.delete(legalHolds);
});

afterAll(async () => {
  await releaseRlsFixture();
});

type Fields = {
  auditEvents?: AuditEvent[];
  body?: unknown;
  params?: unknown;
};
type Caller = "author" | "colleague";

/** What the session finds the matter in, as its access check reports it. */
const matterStatus = async () =>
  (
    await testDb
      .select({ status: workspaces.status })
      .from(workspaces)
      .where(eq(workspaces.id, ids.wsA1))
  ).at(0)?.status ?? panic("Missing matter");

// oxlint-disable-next-line typescript/no-unnecessary-type-parameters -- the type parameter IS the API: callers pin the handler's own context type per call
const contextFor = <TContext>(
  request: Fields,
  caller: Caller = "author",
): TContext => {
  const userId = caller === "author" ? ids.userA1 : ids.userA2;
  return {
    ...skillHandlerContext<TContext>({
      testDb,
      organizationId: ids.orgA,
      userId,
      ...request,
    }),
    // A session's handle covers the matters its person may open.
    safeDb: asTestRaw<SafeDb>(
      createSafeDb(testDb, [ids.wsA1], ids.orgA, userId),
    ),
    getWorkspaceAccess: async (id: SafeId<"workspace">) =>
      id === ids.wsA1 ? { id, status: await matterStatus() } : null,
    getOrgAISettings: async () =>
      await Promise.resolve({ orgAIConfig: null, orgAIConfigStatus: "ok" }),
    modelAdmission: testModelAdmission(ids.orgA, "skill-blind-tests.start"),
    request: new Request("https://example.test/skill-blind-tests"),
  };
};

const isSuccess = <T>(result: T): result is Exclude<T, { code: number }> =>
  handlerFailure(result) === null;
const succeeded = <T>(result: T): Exclude<T, { code: number }> =>
  isSuccess(result)
    ? result
    : panic(`Expected success, got ${JSON.stringify(handlerFailure(result))}`);

const queued: string[] = [];
const startJob = async (job: { id: string }) => {
  queued.push(job.id);
  return await Promise.resolve(Result.ok());
};
const start = createStartSkillBlindTest({
  startJob,
  resolveTextModel: asTestRaw<typeof resolveTanStackTextModel>(
    async (options: { modelId?: string | undefined }) =>
      await capturingModel().resolveTextModel(options),
  ),
});
const confirm = createConfirmSkillBlindTestPoints({ startJob });
const runAgain = createRunSkillBlindTestAgain({ startJob });

type StartOverrides = {
  outcomeEntityId?: SafeId<"entity">;
  documentEntityIds?: SafeId<"entity">[];
  caller?: Caller;
};
const startTest = async ({ caller, ...overrides }: StartOverrides = {}) =>
  succeeded(
    await start.handler(
      contextFor(
        {
          body: {
            skillId,
            workspaceId: ids.wsA1,
            outcomeEntityId: outcomeId,
            documentEntityIds: [contractId, letterId],
            ...overrides,
          },
        },
        caller,
      ),
    ),
  );
const startedId = async () => {
  const outcome = await startTest();
  return outcome.type === "started"
    ? outcome.id
    : panic(`Expected a started test, got ${JSON.stringify(outcome)}`);
};

const confirmedId = async () => {
  const id = await startedId();
  await work(id);
  await confirmPoints(id);
  return id;
};

type Captured = {
  kind: "answer" | "structured";
  /** `provider/model`, as a test stores it. */
  modelRef: string;
  text: string;
};

const STRUCTURED = {
  points: {
    points: [
      {
        kind: "conclusion",
        text: "The claim is dismissed.",
        quote: OUTCOME_QUOTE,
      },
      { kind: "conclusion", text: "Invented.", quote: "never in the outcome" },
    ],
  },
  matching: (text: string) => ({
    points: [
      {
        id: "p1",
        answers: ["A", "B"].map((answer) => {
          const isSkill = text.includes(
            JSON.stringify({ label: answer, text: SKILL_ANSWER }),
          );
          return isSkill
            ? {
                answer,
                reading: "same",
                outcomeQuote: OUTCOME_QUOTE,
                answerQuote: "The penalty is not due",
              }
            : {
                answer,
                reading: "different",
                outcomeQuote: OUTCOME_QUOTE,
                answerQuote: "The penalty is due",
              };
        }),
      },
    ],
    extras: [],
  }),
} as const;

/** The two tool calls and the answer of a run with the skill, then the run
 *  without it. */
const ANSWER_TURNS: readonly ScriptedTurn[] = [
  { type: "tool-call", toolName: "load-skill", arguments: "{}" },
  {
    type: "tool-call",
    toolName: "read-skill-resource",
    arguments: JSON.stringify({ path: "references/notices.md" }),
    toolCallId: "read-file",
  },
  { type: "text", text: SKILL_ANSWER, finishReason: "stop" },
  { type: "text", text: PLAIN_ANSWER, finishReason: "stop" },
];

const DEFAULT_MODEL = "blind-test-model";
/** Tells the request for the causes from the one for the matching. */
const MATCHING_OPENING = MATCHING_PROMPT.slice(0, 60);
const CAUSES_OPENING = CAUSES_PROMPT.slice(0, 60);

type CapturingModelOptions = {
  onAnswer?: (requests: readonly Captured[]) => Promise<void>;
  onCauses?: () => Promise<unknown>;
  onPoints?: () => Promise<void>;
  modelOptions?: Record<string, unknown>;
  turns?: readonly ScriptedTurn[];
  /** The model the settings lead to now. */
  current?: string;
  /** The window of a model the organization runs itself. */
  contextWindowTokens?: number;
  /** The models that can be asked for by name. */
  reachable?: readonly string[];
};

/** A model whose transport records every request it is given. */
const capturingModel = ({
  contextWindowTokens,
  current = DEFAULT_MODEL,
  onAnswer,
  modelOptions = {},
  onCauses = async () => await Promise.resolve({ points: [] }),
  onPoints,
  reachable = [current],
  turns = ANSWER_TURNS,
}: CapturingModelOptions = {}) => {
  const requests: Captured[] = [];
  const scripted = createScriptedTextAdapter(turns);
  const modelNamed = (modelId: string) =>
    asTestRaw<ResolvedTanStackTextModel>({
      keySource: "instance",
      modelId,
      modelOptions,
      ...(contextWindowTokens === undefined
        ? { provider: "openai" }
        : {
            provider: "openai_compatible",
            deployment: openAICompatibleDeploymentModel({
              id: modelId,
              toolCalling: "supported",
              replyStart: "answer",
              contextWindowTokens,
            }),
          }),
      adapter: {
        ...scripted,
        async *chatStream(chat: Parameters<typeof scripted.chatStream>[0]) {
          requests.push({
            kind: "answer",
            modelRef: `openai/${modelId}`,
            text: JSON.stringify(chat),
          });
          await onAnswer?.(requests);
          yield* scripted.chatStream(chat);
        },
        structuredOutput: async ({
          chatOptions,
        }: Parameters<typeof scripted.structuredOutput>[0]) => {
          const text = JSON.stringify(chatOptions);
          requests.push({
            kind: "structured",
            modelRef: `openai/${modelId}`,
            text,
          });
          if (text.includes(CAUSES_OPENING)) {
            const causes = await onCauses();
            return { data: causes, rawText: JSON.stringify(causes) };
          }
          if (!text.includes(MATCHING_OPENING)) {
            await onPoints?.();
          }
          const data = text.includes(MATCHING_OPENING)
            ? STRUCTURED.matching(
                chatOptions.messages
                  .map(({ content }) =>
                    typeof content === "string"
                      ? content
                      : JSON.stringify(content),
                  )
                  .join("\n"),
              )
            : STRUCTURED.points;
          return await Promise.resolve({ data, rawText: JSON.stringify(data) });
        },
      },
    });
  return {
    requests,
    resolveTextModel: async ({ modelId }: { modelId?: string | undefined }) =>
      await Promise.resolve(
        modelNamed(
          reachable.find((name) => modelId === `openai::${name}`) ?? current,
        ),
      ),
  };
};

const actorOf = (id: string) =>
  createRootRunActor(
    {
      organizationId: ids.orgA,
      workspaceId: ids.wsA1,
      userId: ids.userA1,
      runId: id,
    },
    brandPersistedSkillBlindTestId,
    applicationRoleDatabase(testDb),
  );

const work = async (id: string, model = capturingModel()) => {
  await skillBlindTestQueue.processRun({
    actor: actorOf(id),
    admission: testModelAdmission(ids.orgA, "skill-blind-tests.background"),
    context: {
      endAsSystem: async (run) =>
        await withAggregateTransaction(asTestRaw<SchedulerDb>(testDb), run),
      resolveTextModel: asTestRaw<typeof resolveTanStackTextModel>(
        model.resolveTextModel,
      ),
      random: () => 0.9,
    },
  });
  return model.requests;
};

const open = async (testId: string, caller: Caller = "author") =>
  await getTest.handler(contextFor({ params: { testId } }, caller));

const pointsOf = async (testId: string) => {
  const opened = succeeded(await open(testId));
  return opened.access.type === "open"
    ? opened.access.points
    : panic("Expected an open test");
};

const confirmPoints = async (testId: string) =>
  succeeded(
    await confirm.handler(
      contextFor({
        params: { testId },
        body: { points: await pointsOf(testId) },
      }),
    ),
  );

const rowOf = async (id: string) =>
  (
    await testDb
      .select()
      .from(skillBlindTests)
      .where(eq(skillBlindTests.id, brandPersistedSkillBlindTestId(id)))
  ).at(0) ?? panic("Missing blind test row");

/** The scores the list of the skill's tests shows, newest first. */
const scoresInList = async () =>
  succeeded(
    await listTests.handler(contextFor({ params: { skillId } })),
  ).tests.map(({ score }) => score);

const placeHold = async () => {
  await testDb.insert(legalHolds).values({
    id: createSafeId<"legalHold">(),
    organizationId: ids.orgA,
    scopeType: "matter",
    workspaceId: ids.wsA1,
    reason: "Fixture",
    placedBy: ids.userA1,
  });
};

describe("what a blind run is given", () => {
  test("no request of a run holds the outcome, an earlier version, a chat, a memory, a summary or a name", async () => {
    const id = await startedId();
    const pointRequests = await work(id);
    // The points come from the outcome, so this request must hold it: the
    // proof that the markers would show if they reached a run.
    expect(pointRequests).toHaveLength(1);
    expect(pointRequests.at(0)?.text).toContain(MARKER.outcome);

    await confirmPoints(id);
    const requests = await work(id);
    const answers = requests.filter(({ kind }) => kind === "answer");
    expect(answers).toHaveLength(ANSWER_TURNS.length);
    for (const { text } of answers) {
      expect(text).toContain("The supplier delivers the machine");
      expect(text).toContain("The buyer sent the notice");
      expect(text).not.toContain(OUTCOME_QUOTE);
      for (const marker of Object.values(MARKER)) {
        expect(text).not.toContain(marker);
      }
    }
    // Only the run with the skill is offered it or its files.
    expect(answers.at(2)?.text).toContain(SKILL_FILE_TEXT);
    expect(answers.at(3)?.text).not.toContain("load-skill");
    expect(answers.at(3)?.text).not.toContain(SKILL_FILE_TEXT);

    // What is kept beside the outcome reaches no request at all.
    for (const { text } of [...pointRequests, ...requests]) {
      for (const marker of [
        MARKER.earlierVersion,
        MARKER.chat,
        MARKER.memory,
        MARKER.summary,
        MARKER.outcomeName,
        MARKER.documentName,
        MARKER.matterName,
      ]) {
        expect(text).not.toContain(marker);
      }
    }
    expect((await rowOf(id)).status).toBe("completed");
  });

  test("an earlier version of the outcome is refused before any model call", async () => {
    expect(
      await startTest({ documentEntityIds: [contractId, earlierId] }),
    ).toEqual({
      type: "documents",
      problems: [{ entityId: earlierId, problem: "shared_passage" }],
    });
    expect(
      await startTest({ documentEntityIds: [contractId, outcomeId] }),
    ).toEqual({
      type: "documents",
      problems: [{ entityId: outcomeId, problem: "is_outcome" }],
    });
  });
});

describe("a second copy of the outcome", () => {
  const SHORT = "The appeal is dismissed.";
  const HASH = "a".repeat(64);

  test.each([
    { copy: "the same file", text: "The appeal is upheld.", hash: HASH },
    {
      copy: "the same words",
      text: ` ${SHORT.toUpperCase()}\n`,
      hash: undefined,
    },
  ])("is refused however short: $copy", async ({ hash, text }) => {
    const outcome = await insertDocument("Short", SHORT, HASH);
    const copy = await insertDocument("Copy", text, hash);
    expect(
      await startTest({
        outcomeEntityId: outcome.entityId,
        documentEntityIds: [contractId, copy.entityId],
      }),
    ).toEqual({
      type: "documents",
      problems: [{ entityId: copy.entityId, problem: "near_duplicate" }],
    });
  });
});

describe("the order of a blind test", () => {
  test("the author settles the points before any answer exists", async () => {
    const id = await startedId();
    await work(id);
    const waiting = await rowOf(id);
    expect(waiting.status).toBe("awaiting_points");
    expect(waiting.skillAnswerCiphertext).toBeNull();
    // A point whose quote the outcome does not hold is dropped.
    expect(await pointsOf(id)).toEqual([
      expect.objectContaining({ id: "p1", quote: OUTCOME_QUOTE }),
    ]);
    // A second delivery of the job has nothing to do.
    expect(await work(id)).toHaveLength(0);

    await confirmPoints(id);
    await work(id);
    const done = succeeded(await open(id));
    expect(done.access).toMatchObject({
      type: "open",
      results: {
        results: [
          {
            withSkill: { verdict: "found", quote: "The penalty is not due" },
            withoutSkill: { verdict: "different" },
          },
        ],
        skillAnswer: {
          text: SKILL_ANSWER,
          filesOpened: ["SKILL.md", "references/notices.md"],
        },
        plainAnswer: { text: PLAIN_ANSWER, filesOpened: [] },
      },
    });
  });

  test("a stopped test keeps the answer it paid for and goes on from there", async () => {
    const id = await startedId();
    await work(id);
    await confirmPoints(id);
    let calls = 0;
    await work(
      id,
      capturingModel({
        onAnswer: async () => {
          calls += 1;
          if (calls === 3) {
            succeeded(
              await stopTest.handler(contextFor({ params: { testId: id } })),
            );
          }
        },
      }),
    );
    const stopped = await rowOf(id);
    expect(stopped.status).toBe("stopped");
    expect(stopped.skillAnswerCiphertext).not.toBeNull();
    expect(stopped.plainAnswerCiphertext).toBeNull();

    succeeded(await runAgain.handler(contextFor({ params: { testId: id } })));
    const requests = await work(
      id,
      capturingModel({ turns: ANSWER_TURNS.slice(3) }),
    );
    expect(requests.filter(({ kind }) => kind === "answer")).toHaveLength(1);
    expect((await rowOf(id)).status).toBe("completed");
  });

  test("an answer that arrives after a stop is kept, and no second run starts beside it", async () => {
    const id = await confirmedId();
    const again = async () =>
      await runAgain.handler(contextFor({ params: { testId: id } }));
    await work(
      id,
      capturingModel({
        onAnswer: async (requests) => {
          if (requests.length === 3) {
            succeeded(
              await stopTest.handler(contextFor({ params: { testId: id } })),
            );
            expect(handlerFailure(await again())?.code).toBe(409);
          }
        },
      }),
    );
    const stopped = await rowOf(id);
    expect(stopped.status).toBe("stopped");
    expect(stopped.skillAnswerCiphertext).not.toBeNull();
    expect(stopped.runToken).toBeNull();

    succeeded(await again());
    const requests = await work(
      id,
      capturingModel({ turns: ANSWER_TURNS.slice(3) }),
    );
    expect(requests.filter(({ kind }) => kind === "answer")).toHaveLength(1);
  });

  const stop = async (id: string) => {
    succeeded(await stopTest.handler(contextFor({ params: { testId: id } })));
  };
  const again = async (id: string) => {
    succeeded(await runAgain.handler(contextFor({ params: { testId: id } })));
  };

  test("points that arrive after a stop are offered by the next run, not listed again", async () => {
    const id = await startedId();
    const first = await work(
      id,
      capturingModel({ onPoints: async () => await stop(id) }),
    );
    expect(first).toHaveLength(1);
    const stopped = await rowOf(id);
    expect(stopped.status).toBe("stopped");
    expect(stopped.pointsCiphertext).not.toBeNull();
    expect(stopped.pointsConfirmedAt).toBeNull();

    await again(id);
    expect(await work(id)).toHaveLength(0);
    expect((await rowOf(id)).status).toBe("awaiting_points");
    expect(await pointsOf(id)).toEqual([
      expect.objectContaining({ id: "p1", quote: OUTCOME_QUOTE }),
    ]);
  });

  test("a call the provider turned away is not sent again after a stop", async () => {
    const id = await confirmedId();
    const requests = await work(
      id,
      capturingModel({
        onAnswer: async () => {
          await stop(id);
          throw Object.assign(new Error("Too many requests"), {
            statusCode: 429,
          });
        },
      }),
    );
    expect(requests).toHaveLength(1);
    expect((await rowOf(id)).status).toBe("stopped");
  });

  test("a call the provider turned away is sent again while the test runs", async () => {
    const id = await confirmedId();
    let isFirst = true;
    const requests = await work(
      id,
      capturingModel({
        onAnswer: async () => {
          if (isFirst) {
            isFirst = false;
            throw Object.assign(new Error("Too many requests"), {
              statusCode: 429,
            });
          }
          await Promise.resolve();
        },
      }),
    );
    expect(requests.filter(({ kind }) => kind === "answer")).toHaveLength(
      ANSWER_TURNS.length + 1,
    );
    expect((await rowOf(id)).status).toBe("completed");
  });

  test("causes that arrive after a stop finish the next run without a call", async () => {
    const id = await confirmedId();
    const first = await work(
      id,
      capturingModel({
        turns: [
          { type: "text", text: "The penalty is due.", finishReason: "stop" },
          { type: "text", text: PLAIN_ANSWER, finishReason: "stop" },
        ],
        onCauses: async () => {
          await stop(id);
          return {
            points: [
              { id: "p1", skill: null, fact: { needed: false, quote: null } },
            ],
          };
        },
      }),
    );
    expect(first.filter(({ kind }) => kind === "structured")).toHaveLength(2);
    expect((await rowOf(id)).status).toBe("stopped");

    await again(id);
    expect(await work(id)).toHaveLength(0);
    expect((await rowOf(id)).status).toBe("completed");
    expect(succeeded(await open(id)).access).toMatchObject({
      results: { results: [{ cause: { type: "not_in_skill" } }] },
    });
  });

  test("a call counts against the ceiling before it is made, and at what it used after it", async () => {
    const id = await confirmedId();
    const whileCalling: number[] = [];
    const usage = { completionTokens: 40, promptTokens: 60, totalTokens: 100 };
    const requests = await work(
      id,
      capturingModel({
        turns: ANSWER_TURNS.map((turn) => ({ ...turn, usage })),
        onAnswer: async () => {
          whileCalling.push((await rowOf(id)).reservedTokens);
        },
      }),
    );
    const answers = requests.filter(({ kind }) => kind === "answer");
    expect(whileCalling).toHaveLength(answers.length);
    const settledBefore = (await rowOf(id)).reservedTokens;
    for (const [index, counted] of whileCalling.entries()) {
      // What the earlier calls used, and the whole allowance of this one.
      expect(counted).toBeGreaterThanOrEqual(
        index * usage.totalTokens + ANSWER_OUTPUT_TOKENS,
      );
    }
    // The scripted comparison reports no use and stays counted in full.
    expect(settledBefore).toBeLessThan(
      answers.length * usage.totalTokens + 3 * COMPARISON_OUTPUT_TOKENS,
    );
  });

  test("a worker that dies in a call leaves it counted, and the next run keeps to the ceiling", async () => {
    const id = await confirmedId();
    let counted = 0;
    await work(
      id,
      capturingModel({
        onAnswer: async () => {
          counted = (await rowOf(id)).reservedTokens;
          return panic("The worker is gone");
        },
      }),
    );
    expect(counted).toBeGreaterThan(ANSWER_OUTPUT_TOKENS);
    expect((await rowOf(id)).reservedTokens).toBeGreaterThanOrEqual(counted);
    await testDb
      .update(skillBlindTests)
      .set({ reservedTokens: BLIND_TEST_TOKEN_CEILING - 1 })
      .where(eq(skillBlindTests.id, brandPersistedSkillBlindTestId(id)));
    succeeded(await runAgain.handler(contextFor({ params: { testId: id } })));
    expect(await work(id)).toHaveLength(0);
    expect(await rowOf(id)).toMatchObject({
      status: "failed",
      errorCode: "token_limit",
    });
  });

  const outputLimitIn = (text: string) =>
    Number(
      /"max_output_tokens":(\d+)/u.exec(text)?.[1] ??
        panic("The request states no output limit"),
    );

  test.each([
    {
      model: "a listed model",
      current: "gpt-5.4-mini",
      modelOptions: {},
      limit: ANSWER_OUTPUT_TOKENS,
    },
    {
      model: "a listed model that reasons",
      current: "gpt-5.4-mini",
      modelOptions: { reasoning: { effort: "medium" } },
      limit: ANSWER_OUTPUT_TOKENS + 8192,
    },
    {
      model: "a model without a known limit",
      current: DEFAULT_MODEL,
      modelOptions: {},
      limit: UNLISTED_MODEL_OUTPUT_TOKENS,
    },
  ])(
    "every call of $model is counted at the limit its request carries",
    async ({ current, limit, modelOptions }) => {
      const id = await confirmedId();
      const counted: number[] = [];
      const usage = {
        completionTokens: 40,
        promptTokens: 60,
        totalTokens: 100,
      };
      const before = (await rowOf(id)).reservedTokens;
      const requests = await work(
        id,
        capturingModel({
          current,
          modelOptions,
          turns: ANSWER_TURNS.map((turn) => ({ ...turn, usage })),
          onAnswer: async () => {
            // The earlier calls stand at what they used.
            const { reservedTokens } = await rowOf(id);
            const settled = before + counted.length * usage.totalTokens;
            counted.push(reservedTokens - settled);
          },
        }),
      );
      const answers = requests.filter(({ kind }) => kind === "answer");
      expect(answers).toHaveLength(ANSWER_TURNS.length);
      expect(counted).toHaveLength(answers.length);
      for (const [index, { text }] of answers.entries()) {
        expect(outputLimitIn(text)).toBe(limit);
        expect(counted[index]).toBeGreaterThan(limit);
      }
      for (const { kind, text } of requests) {
        if (kind === "structured") {
          expect(outputLimitIn(text)).toBeGreaterThanOrEqual(
            COMPARISON_OUTPUT_TOKENS,
          );
        }
      }
    },
  );

  test.each([
    { model: "a listed model", current: "gpt-5.4-mini", modelOptions: {} },
    {
      model: "a listed model that reasons",
      current: "gpt-5.4-mini",
      modelOptions: { reasoning: { effort: "high" } },
    },
    {
      model: "a model without a known limit",
      current: DEFAULT_MODEL,
      modelOptions: {},
    },
  ])(
    "what $model is planned to take covers what its run sets aside",
    async ({ current, modelOptions }) => {
      // A call that reports no use stays counted at all that was set aside.
      const usage = { completionTokens: 0, promptTokens: 0, totalTokens: 0 };
      const wrong = { type: "text", finishReason: "stop", usage } as const;
      const model = capturingModel({
        current,
        modelOptions,
        turns: [
          ...ANSWER_TURNS.slice(0, 2).map((turn) => ({ ...turn, usage })),
          { ...wrong, text: "The penalty is due." },
          { ...wrong, text: PLAIN_ANSWER },
        ],
      });
      const id = await startedId();
      await work(id, model);
      await confirmPoints(id);
      await work(id, model);
      const row = await rowOf(id);
      expect(row.status).toBe("completed");

      const resolved = await model.resolveTextModel({});
      const planned = planBlindTestCalls({
        answering: resolved,
        comparing: resolved,
        documents: [CONTRACT_TEXT, LETTER_TEXT],
        outcome: OUTCOME_TEXT,
        skill: {
          id: skillId,
          name: "skill",
          description: "",
          files: [
            { path: "SKILL.md", content: "" },
            { path: "references/notices.md", content: SKILL_FILE_TEXT },
          ],
        },
      });
      const plannedTokens = planned.reduce(
        (total, { inputTokensPerCall, outputTokensPerCall, plannedCalls }) =>
          total + plannedCalls * (inputTokensPerCall + outputTokensPerCall),
        0,
      );
      expect(model.requests).toHaveLength(ANSWER_TURNS.length + 3);
      expect(row.reservedTokens).toBeGreaterThan(0);
      expect(plannedTokens).toBeGreaterThanOrEqual(row.reservedTokens);
    },
  );

  const startOn = async (model: ReturnType<typeof capturingModel>) =>
    succeeded(
      await createStartSkillBlindTest({
        startJob,
        resolveTextModel: asTestRaw<typeof resolveTanStackTextModel>(
          model.resolveTextModel,
        ),
      }).handler(
        contextFor({
          body: {
            skillId,
            workspaceId: ids.wsA1,
            outcomeEntityId: outcomeId,
            documentEntityIds: [contractId, letterId],
          },
        }),
      ),
    );

  test("every call to a model with a stated window fits into it", async () => {
    const contextWindowTokens = 8192;
    const model = capturingModel({ contextWindowTokens });
    const outcome = await startOn(model);
    const id =
      outcome.type === "started" ? outcome.id : panic("Expected a start");
    await work(id, model);
    await confirmPoints(id);
    await work(id, model);
    expect((await rowOf(id)).status).toBe("completed");
    expect(model.requests).toHaveLength(ANSWER_TURNS.length + 2);
    for (const { text } of model.requests) {
      const limit = Number(/"max_tokens":(\d+)/u.exec(text)?.[1]);
      expect(limit).toBeGreaterThanOrEqual(MIN_OUTPUT_TOKENS);
      expect(limit).toBeLessThan(contextWindowTokens);
    }
    const answer = model.requests.find(({ kind }) => kind === "answer")?.text;
    expect(
      Number(/"max_tokens":(\d+)/u.exec(answer ?? "")?.[1]) +
        tokensForChars(
          answerPromptChars({
            documents: [CONTRACT_TEXT, LETTER_TEXT],
            skill: null,
          }) + SKILL_FILE_TEXT.length,
        ),
    ).toBeLessThanOrEqual(contextWindowTokens);
  });

  test("a window with no room for an answer is said before the start", async () => {
    const model = capturingModel({ contextWindowTokens: 2048 });
    expect(await startOn(model)).toEqual({ type: "too_long", what: "model" });
    expect(await testDb.select().from(skillBlindTests)).toHaveLength(0);
    expect(model.requests).toHaveLength(0);
  });

  test("the units shown before a start follow the limit of the calls", async () => {
    const unitsFor = async (modelOptions: Record<string, unknown>) => {
      const model = capturingModel({ current: "gpt-5.4-mini", modelOptions });
      const outcome = await startOn(model);
      const { confirmedUnits } = await rowOf(
        outcome.type === "started" ? outcome.id : panic("Expected a start"),
      );
      await testDb.delete(skillBlindTests);
      return confirmedUnits;
    };
    expect(await unitsFor({ reasoning: { effort: "high" } })).toBeGreaterThan(
      await unitsFor({}),
    );
  });

  test("a failed search for causes leaves the comparison standing, and says so", async () => {
    const id = await confirmedId();
    let stored: Buffer | null = null;
    await work(
      id,
      capturingModel({
        turns: [
          { type: "text", text: "The penalty is due.", finishReason: "stop" },
          { type: "text", text: PLAIN_ANSWER, finishReason: "stop" },
        ],
        onCauses: async () => {
          stored = (await rowOf(id)).comparisonCiphertext;
          return panic("The provider failed");
        },
      }),
    );
    expect(stored).not.toBeNull();
    expect((await rowOf(id)).status).toBe("completed");
    expect(succeeded(await open(id)).access).toMatchObject({
      results: {
        results: [
          {
            withSkill: { verdict: "different" },
            cause: { type: "not_examined" },
          },
        ],
      },
    });
  });

  /** A test stopped between its two answers, both of `first`. */
  const stoppedBetweenAnswers = async (first: string) => {
    const id = await confirmedId();
    await work(
      id,
      capturingModel({
        current: first,
        onAnswer: async (requests) => {
          if (requests.length === 3) {
            succeeded(
              await stopTest.handler(contextFor({ params: { testId: id } })),
            );
          }
        },
      }),
    );
    succeeded(await runAgain.handler(contextFor({ params: { testId: id } })));
    return id;
  };

  test("a changed setting does not change the model of the second answer", async () => {
    const id = await stoppedBetweenAnswers("model-one");
    const requests = await work(
      id,
      capturingModel({
        current: "model-two",
        reachable: ["model-one", "model-two"],
        turns: ANSWER_TURNS.slice(3),
      }),
    );
    expect(
      requests
        .filter(({ kind }) => kind === "answer")
        .map(({ modelRef }) => modelRef),
    ).toEqual(["openai/model-one"]);
    expect((await rowOf(id)).modelRef).toBe("openai/model-one");
  });

  test("both answers are made again when the first one's model is gone", async () => {
    const id = await stoppedBetweenAnswers("model-one");
    const requests = await work(id, capturingModel({ current: "model-two" }));
    const answers = requests.filter(({ kind }) => kind === "answer");
    expect(answers).toHaveLength(ANSWER_TURNS.length);
    expect(new Set(answers.map(({ modelRef }) => modelRef))).toEqual(
      new Set(["openai/model-two"]),
    );
    expect(await rowOf(id)).toMatchObject({
      modelRef: "openai/model-two",
      status: "completed",
    });
  });

  test("an expired test is not started again", async () => {
    const waiting = await startedId();
    await work(waiting);
    const points = await pointsOf(waiting);
    const params = { testId: waiting };
    await testDb.update(skillBlindTests).set({ expiresAt: new Date(0) });
    queued.length = 0;
    expect(
      handlerFailure(
        await confirm.handler(contextFor({ params, body: { points } })),
      )?.code,
    ).toBe(404);
    await testDb.update(skillBlindTests).set({
      ...skillBlindTestStateFields("stopped"),
      status: "stopped",
    });
    expect(
      handlerFailure(await runAgain.handler(contextFor({ params })))?.code,
    ).toBe(404);
    expect(queued).toEqual([]);
  });

  test("a test carries the fields of its own status only", async () => {
    const id = await startedId();
    const write = async (
      status: SkillBlindTestStatus,
      changed: Partial<ReturnType<typeof skillBlindTestStateFields>>,
    ) =>
      await testDb
        .update(skillBlindTests)
        .set({ ...skillBlindTestStateFields(status), ...changed, status })
        .where(eq(skillBlindTests.id, brandPersistedSkillBlindTestId(id)));
    const foreign = {
      queued: { errorCode: "internal" },
      running: { startedAt: null },
      awaiting_points: { pointsCiphertext: null, pointsIv: null },
      completed: { comparisonCiphertext: null, comparisonIv: null },
      failed: { errorCode: null },
      stopped: { finishedAt: null },
    } as const satisfies Record<
      SkillBlindTestStatus,
      Partial<ReturnType<typeof skillBlindTestStateFields>>
    >;
    for (const status of SKILL_BLIND_TEST_STATUSES) {
      await write(status, {});
      expect(
        isPgConstraintError(
          await rejectionOf(write(status, foreign[status])),
          PG_ERROR.CHECK_VIOLATION,
          "skill_blind_tests_state_fields_check",
        ),
      ).toBe(true);
    }
  });

  test("one organization runs one test at a time", async () => {
    await startedId();
    expect(
      handlerFailure(
        await start.handler(
          contextFor({
            body: {
              skillId,
              workspaceId: ids.wsA1,
              outcomeEntityId: outcomeId,
              documentEntityIds: [contractId],
            },
          }),
        ),
      )?.code,
    ).toBe(409);
  });
});

describe("who may use a matter and see a test", () => {
  /** A confirmed test whose job is delivered after `revoke`. */
  const expectNothingReadAfter = async (revoke: () => Promise<unknown>) => {
    const id = await startedId();
    await work(id);
    await confirmPoints(id);
    const memberships = await testDb
      .select()
      .from(workspaceMembers)
      .where(eq(workspaceMembers.userId, ids.userA1));
    const organizationMembership = await testDb
      .select()
      .from(member)
      .where(eq(member.id, ids.memberA1org));
    await revoke();
    expect(await work(id)).toHaveLength(0);
    const row = await rowOf(id);
    expect(row.skillAnswerCiphertext).toBeNull();
    expect(row.status).not.toBe("completed");
    await testDb
      .insert(member)
      .values(organizationMembership)
      .onConflictDoNothing();
    await testDb
      .insert(workspaceMembers)
      .values(memberships)
      .onConflictDoNothing();
  };

  test("a run stops when its requester no longer has access to the matter", async () => {
    await expectNothingReadAfter(async () => {
      await testDb
        .delete(workspaceMembers)
        .where(
          and(
            eq(workspaceMembers.workspaceId, ids.wsA1),
            eq(workspaceMembers.userId, ids.userA1),
          ),
        );
      expect(await startTest()).toEqual({
        type: "refused",
        reason: "not_matter_member",
      });
    });
  });

  test("a run stops when its requester has left the organization", async () => {
    await expectNothingReadAfter(
      async () =>
        await testDb.delete(member).where(eq(member.id, ids.memberA1org)),
    );
  });

  test("a legal hold placed during a run ends it and keeps the test", async () => {
    const id = await startedId();
    await work(id);
    await confirmPoints(id);
    const requests = await work(id, capturingModel({ onAnswer: placeHold }));
    expect(requests).toHaveLength(1);
    expect(await rowOf(id)).toMatchObject({
      status: "failed",
      errorCode: "legal_hold",
    });
    expect(succeeded(await open(id)).access).toEqual({
      type: "refused",
      reason: "legal_hold",
    });
    expect(
      handlerFailure(
        await deleteTest.handler(contextFor({ params: { testId: id } })),
      ),
    ).not.toBeNull();
    expect((await rowOf(id)).id).toBe(brandPersistedSkillBlindTestId(id));
    expect(await startTest()).toEqual({
      type: "refused",
      reason: "legal_hold",
    });
  });

  test("only the author reads, decides or deletes a test", async () => {
    const id = await startedId();
    const params = { testId: id };
    expect(handlerFailure(await open(id, "colleague"))?.code).toBe(404);
    expect(
      handlerFailure(
        await deleteTest.handler(contextFor({ params }, "colleague")),
      )?.code,
    ).toBe(404);
    expect(
      succeeded(
        await listTests.handler(
          contextFor({ params: { skillId } }, "colleague"),
        ),
      ).tests,
    ).toEqual([]);
    succeeded(await deleteTest.handler(contextFor({ params })));
    expect(handlerFailure(await open(id))?.code).toBe(404);
  });
});

describe("a skill its author may no longer open", () => {
  /** The skill is a colleague's, shared with the author alone. */
  const share = async () =>
    await testDb
      .insert(agentSkillGrants)
      .values({
        organizationId: ids.orgA,
        skillId,
        granteeType: "user",
        granteeUserId: ids.userA1,
        tier: "edit",
      })
      .onConflictDoNothing();
  const unshare = async () => {
    await testDb
      .delete(agentSkillGrants)
      .where(eq(agentSkillGrants.skillId, skillId));
  };

  beforeEach(async () => {
    await testDb
      .update(agentSkills)
      .set({ scope: "team", userId: ids.userA2 })
      .where(eq(agentSkills.id, skillId));
    await unshare();
    await share();
  });
  afterEach(async () => {
    await unshare();
    await testDb
      .update(agentSkills)
      .set({ scope: "private", userId: ids.userA1 })
      .where(eq(agentSkills.id, skillId));
  });

  test("a reader loses test access even when the publication stays visible", async () => {
    const id = await startedId();
    await testDb
      .update(agentSkillGrants)
      .set({ tier: "view" })
      .where(eq(agentSkillGrants.skillId, skillId));
    expect(handlerFailure(await open(id))?.code).toBe(404);
    expect(await work(id)).toHaveLength(0);
    expect((await rowOf(id)).status).toBe("stopped");
    expect(await startTest()).toMatchObject({
      type: "refused",
      reason: "skill_unavailable",
    });
  });

  test("its tests answer as ones that do not exist, until it is shared again", async () => {
    const id = await confirmedId();
    await work(id);
    expect(succeeded(await open(id)).access.type).toBe("open");
    await unshare();
    const params = { testId: id };
    const missing = handlerFailure(await open(Bun.randomUUIDv7()));
    expect(handlerFailure(await open(id))).toEqual(missing);
    for (const response of [
      await deleteTest.handler(contextFor({ params })),
      await stopTest.handler(contextFor({ params })),
      await runAgain.handler(contextFor({ params })),
    ]) {
      expect(handlerFailure(response)).toEqual(missing);
    }
    expect((await rowOf(id)).status).toBe("completed");
    await share();
    expect(succeeded(await open(id)).access.type).toBe("open");
  });

  test("a run ends as stopped, keeps nothing it was answered and frees the slot", async () => {
    const id = await confirmedId();
    const requests = await work(id, capturingModel({ onAnswer: unshare }));
    expect(requests).toHaveLength(1);
    expect(await rowOf(id)).toMatchObject({
      status: "stopped",
      errorCode: null,
      finishedAt: expect.any(Date),
      runToken: null,
      skillAnswerCiphertext: null,
      plainAnswerCiphertext: null,
      comparisonCiphertext: null,
    });
    await share();
    expect((await startTest()).type).toBe("started");
  });

  test("a queued run ends as stopped before any request", async () => {
    const id = await startedId();
    await unshare();
    expect(await work(id)).toHaveLength(0);
    expect(await rowOf(id)).toMatchObject({
      status: "stopped",
      pointsCiphertext: null,
      runToken: null,
    });
  });
});

describe("the list of a skill's tests", () => {
  test.each([
    { stored: SKILL_BLIND_TEST_LIMITS.listed, truncated: false },
    { stored: SKILL_BLIND_TEST_LIMITS.listed + 1, truncated: true },
  ])(
    "with $stored tests says whether older ones are left out",
    async ({ stored, truncated }) => {
      const first = await startedId();
      succeeded(
        await stopTest.handler(contextFor({ params: { testId: first } })),
      );
      const row = await rowOf(first);
      const later = Array.from({ length: stored - 1 }, () =>
        createSafeId<"skillBlindTest">(),
      );
      await testDb
        .insert(skillBlindTests)
        .values(later.map((id) => ({ ...row, id })));
      const listed = succeeded(
        await listTests.handler(contextFor({ params: { skillId } })),
      );
      expect(listed.truncated).toBe(truncated);
      expect(listed.tests).toHaveLength(SKILL_BLIND_TEST_LIMITS.listed);
      // The oldest is the one left out.
      expect(listed.tests.some(({ id }) => id === first)).toBe(!truncated);
    },
  );
});

describe("a test on an archived matter", () => {
  const setStatus = async (status: "active" | "archived" | "deleting") =>
    await testDb
      .update(workspaces)
      .set({ status })
      .where(eq(workspaces.id, ids.wsA1));

  afterEach(async () => {
    await setStatus("active");
  });

  test("runs from the start to a decision for its member", async () => {
    await setStatus("archived");
    const id = await startedId();
    await work(id);
    await confirmPoints(id);
    await work(id);
    expect((await rowOf(id)).status).toBe("completed");
    expect(succeeded(await open(id)).access).toMatchObject({ type: "open" });
    expect(
      succeeded(
        await decidePoint.handler(
          contextFor({
            params: { testId: id },
            body: {
              answer: "withSkill",
              pointId: "p1",
              decision: "outcome_wrong",
            },
          }),
        ),
      ).decisions,
    ).toEqual({ p1: "outcome_wrong" });
  });

  test("goes on when the matter is archived between its steps", async () => {
    const id = await startedId();
    await work(id);
    await setStatus("archived");
    await confirmPoints(id);
    await work(id);
    expect((await rowOf(id)).status).toBe("completed");
  });

  test("is refused to a person who is not on the matter", async () => {
    await setStatus("archived");
    await testDb
      .delete(workspaceMembers)
      .where(
        and(
          eq(workspaceMembers.workspaceId, ids.wsA1),
          eq(workspaceMembers.userId, ids.userA2),
        ),
      );
    expect(await startTest({ caller: "colleague" })).toEqual({
      type: "refused",
      reason: "not_matter_member",
    });
    expect(await testDb.select().from(skillBlindTests)).toEqual([]);
  });

  test("is refused to a member who lost access, and shows no result", async () => {
    await setStatus("archived");
    const id = await startedId();
    await work(id);
    await confirmPoints(id);
    await work(id);
    const memberships = await testDb
      .delete(workspaceMembers)
      .where(
        and(
          eq(workspaceMembers.workspaceId, ids.wsA1),
          eq(workspaceMembers.userId, ids.userA1),
        ),
      )
      .returning();
    expect(succeeded(await open(id)).access).toEqual({
      type: "refused",
      reason: "not_matter_member",
    });
    expect(await scoresInList()).toEqual([null]);
    await testDb.insert(workspaceMembers).values(memberships);
  });

  test("is refused under a legal hold", async () => {
    await setStatus("archived");
    await placeHold();
    expect(await startTest()).toEqual({
      type: "refused",
      reason: "legal_hold",
    });
  });

  test("ends once the matter is being deleted", async () => {
    const id = await startedId();
    await work(id);
    await confirmPoints(id);
    await setStatus("deleting");
    expect(await work(id)).toHaveLength(0);
    expect(await rowOf(id)).not.toMatchObject({ status: "completed" });
  });
});

describe("deleting a skill", () => {
  const removeSkill = async (
    id: SafeId<"agentSkill">,
    auditEvents: AuditEvent[] = [],
  ) =>
    succeeded(
      await deleteSkill.handler(
        contextFor<Parameters<typeof deleteSkill.handler>[0]>({
          auditEvents,
          params: { skillId: id },
        }),
      ),
    );
  const sweep = async () =>
    await sweepSkillBlindTests(
      asTestRaw<SchedulerTaskContext>({
        db: testDb,
        dueAt: DueSlot.of({ nextRunAt: new Date(createTestClock().now()) }),
        logger,
        runId: createSafeId<"schedulerJobRun">(),
        scheduleContinuation: () => undefined,
        signal: new AbortController().signal,
      }),
    );
  /** A finished test of a skill of its own, held under `userId`. */
  const testOfNewSkill = async (userId: SafeId<"user">) => {
    const own = await insertTestSkill(testDb, {
      organizationId: ids.orgA,
      userId: ids.userA1,
    });
    const id = await startedId();
    await work(id);
    await testDb
      .update(skillBlindTests)
      .set({
        ...skillBlindTestStateFields("completed"),
        skillId: own,
        status: "completed",
        userId,
      })
      .where(eq(skillBlindTests.id, brandPersistedSkillBlindTestId(id)));
    return { id, own };
  };
  const remaining = async () =>
    (await testDb.select({ id: skillBlindTests.id }).from(skillBlindTests)).map(
      ({ id }) => id,
    );
  const removalsOf = async (id: string) =>
    await testDb
      .select({ userId: auditLogs.userId, workspaceId: auditLogs.workspaceId })
      .from(auditLogs)
      .where(
        and(
          eq(auditLogs.resourceId, id),
          eq(auditLogs.resourceType, AUDIT_RESOURCE_TYPE.SKILL_BLIND_TEST),
          eq(auditLogs.action, AUDIT_ACTION.DELETE),
        ),
      );

  test("deletes its author's tests with it", async () => {
    const { id, own } = await testOfNewSkill(ids.userA1);
    const recorded: AuditEvent[] = [];
    await removeSkill(own, recorded);
    expect(await remaining()).toEqual([]);
    expect(recorded).toContainEqual(
      expect.objectContaining({
        action: AUDIT_ACTION.DELETE,
        resourceId: id,
        resourceType: AUDIT_RESOURCE_TYPE.SKILL_BLIND_TEST,
        workspaceId: ids.wsA1,
      }),
    );
  });

  test("leaves a colleague's test to the sweep, which records it", async () => {
    const { id, own } = await testOfNewSkill(ids.userA2);
    await removeSkill(own);
    await sweep();
    expect(await remaining()).toEqual([]);
    expect(await removalsOf(id)).toEqual([
      { userId: ids.userA2, workspaceId: ids.wsA1 },
    ]);
  });

  test("keeps a test on legal hold until the hold is released", async () => {
    const { id, own } = await testOfNewSkill(ids.userA1);
    await placeHold();
    await removeSkill(own);
    await sweep();
    expect(await remaining()).toEqual([brandPersistedSkillBlindTestId(id)]);
    await testDb.delete(legalHolds);
    await sweep();
    expect(await remaining()).toEqual([]);
  });
});

describe("reading blind tests", () => {
  test("the list shows a score exactly where the page opens the results", async () => {
    const id = await confirmedId();
    await work(id);
    const agree = async (expected: "open" | "refused") => {
      expect(succeeded(await open(id)).access.type).toBe(expected);
      expect((await scoresInList()).at(0) === null).toBe(
        expected === "refused",
      );
    };
    const setMatter = async (status: "active" | "archived" | "deleting") =>
      await testDb
        .update(workspaces)
        .set({ status })
        .where(eq(workspaces.id, ids.wsA1));
    const setRole = async (role: "owner" | "external") =>
      await testDb
        .update(member)
        .set({ role })
        .where(eq(member.id, ids.memberA1org));
    const [before] = await testDb
      .select({ role: member.role })
      .from(member)
      .where(eq(member.id, ids.memberA1org));
    await agree("open");
    await setMatter("archived");
    await agree("open");
    await setMatter("deleting");
    await agree("refused");
    await setMatter("active");
    await setRole("external");
    await agree("refused");
    await testDb
      .update(member)
      .set({ role: before?.role ?? panic("Missing member") })
      .where(eq(member.id, ids.memberA1org));
    await placeHold();
    await agree("refused");
  });

  test("a provider error that quotes the request reaches telemetry without its text", async () => {
    const analytics = installRecordingAnalytics();
    const log = installRecordingLogger();
    const printed = spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const quoting = async () =>
        panic(`Refused: ${OUTCOME_TEXT} ${CONTRACT_TEXT}`);
      const answering = await confirmedId();
      await work(answering, capturingModel({ onAnswer: quoting }));
      expect((await rowOf(answering)).errorCode).toBe("answer_failed");
      succeeded(
        await runAgain.handler(contextFor({ params: { testId: answering } })),
      );
      await work(
        answering,
        capturingModel({
          turns: [
            { type: "text", text: "The penalty is due.", finishReason: "stop" },
            { type: "text", text: PLAIN_ANSWER, finishReason: "stop" },
          ],
          onCauses: quoting,
        }),
      );
      const sent = JSON.stringify([analytics.events, log.records]);
      // The development echo aside, the engine's own logger prints nothing.
      const engineOutput = printed.mock.calls.filter(([first]) =>
        String(first).includes("tanstack-ai"),
      );
      expect(analytics.events.length + log.records.length).toBeGreaterThan(0);
      expect(engineOutput).toEqual([]);
      expect(sent).toContain("ai.engine_failure");
      expect(sent).toContain("skillblindtest.answer_failed");
      expect(sent).not.toContain(MARKER.outcome);
      expect(sent).not.toContain("The supplier delivers the machine");
    } finally {
      printed.mockRestore();
      analytics.restore();
      log.restore();
    }
  });

  test("a list and a detail cost the same whatever they hold", async () => {
    const measure = async (testId: string) => ({
      list: (
        await skillBlindTestListScalingScenario.measure(
          contextFor({ params: { skillId } }),
        )
      ).statements,
      detail: (
        await skillBlindTestDetailScalingScenario.measure(
          contextFor({ params: { testId } }),
        )
      ).statements,
    });
    const first = await startedId();
    await work(first);
    const waiting = await measure(first);
    await confirmPoints(first);
    await work(first);
    await startedId();
    const finished = await measure(first);
    expect(finished.list).toBe(waiting.list);
    // The finished test adds its two answers, once each.
    expect(finished.detail - waiting.detail).toBeLessThanOrEqual(2);
  });
});

describe("a finished test", () => {
  test("a decision stands beside the verdict and can be taken back", async () => {
    const id = await startedId();
    await work(id);
    await confirmPoints(id);
    await work(id);
    const decide = async (
      decision: string | null,
      answer: SkillBlindTestDecisionChange["answer"] = "withSkill",
    ) =>
      succeeded(
        await decidePoint.handler(
          contextFor({
            params: { testId: id },
            body: { answer, pointId: "p1", decision },
          }),
        ),
      ).decisions;
    const found = { total: 1, withSkill: 1, withoutSkill: 0 };
    expect(await scoresInList()).toEqual([found]);
    expect(await decide("outcome_wrong")).toEqual({ p1: "outcome_wrong" });
    // The list takes the author's word, and nothing of it is stored.
    // The outcome is wrong for both answers, so the other one gains the point.
    expect(await scoresInList()).toEqual([
      { total: 1, withSkill: 0, withoutSkill: 1 },
    ]);
    expect(await decide("only_this_case")).toEqual({ p1: "only_this_case" });
    expect(await scoresInList()).toEqual([
      { total: 0, withSkill: 0, withoutSkill: 0 },
    ]);
    expect(await decide("outcome_wrong")).toEqual({ p1: "outcome_wrong" });
    expect(succeeded(await open(id)).access).toMatchObject({
      results: { results: [{ withSkill: { verdict: "found" } }] },
    });
    expect(await decide(null)).toEqual({});
    expect(await scoresInList()).toEqual([found]);
    // The other answer has a view of its own, beside the first and apart.
    expect(await decide("found", "withoutSkill")).toEqual({
      "p1:withoutSkill": "found",
    });
    expect(await scoresInList()).toEqual([
      { total: 1, withSkill: 1, withoutSkill: 1 },
    ]);
    expect(await decide("missed")).toEqual({
      p1: "missed",
      "p1:withoutSkill": "found",
    });
    expect(await scoresInList()).toEqual([
      { total: 1, withSkill: 0, withoutSkill: 1 },
    ]);
    expect(await decide(null)).toEqual({ "p1:withoutSkill": "found" });
    expect(await decide(null, "withoutSkill")).toEqual({});
    expect(await scoresInList()).toEqual([found]);
    await placeHold();
    expect(await scoresInList()).toEqual([null]);
  });

  test("says when the chat that built the skill read the matter", async () => {
    await testDb.insert(skillBuilds).values({
      id: createSafeId<"skillBuild">(),
      organizationId: ids.orgA,
      userId: ids.userA1,
      threadId,
      skillId,
      mode: "stella",
    });
    const id = await startedId();
    expect(succeeded(await open(id)).contaminations).toEqual([
      "build_chat_read_matter",
    ]);
    await testDb
      .delete(skillBuilds)
      .where(inArray(skillBuilds.skillId, [skillId]));
  });

  test("a test whose job was lost is closed, and a fresh one is left alone", async () => {
    const id = await startedId();
    const db = asTestRaw<SchedulerDb>(testDb);
    expect(await skillBlindTestQueue.reconcileStuck({ db })).toBe(0);
    // A time PostgreSQL wrote itself is finer than a JavaScript date.
    await testDb
      .update(skillBlindTests)
      .set({ updatedAt: sql`now() - interval '2 days 0.000001 seconds'` })
      .where(eq(skillBlindTests.id, toSafeId<"skillBlindTest">(id)));
    expect(await skillBlindTestQueue.reconcileStuck({ db })).toBe(1);
    expect(await rowOf(id)).toMatchObject({
      status: "failed",
      errorCode: "internal",
    });
  });

  test("a skill changed after the start is not run", async () => {
    const id = await startedId();
    await work(id);
    await confirmPoints(id);
    await testDb
      .update(skillBlindTests)
      .set({ skillContentHash: "f".repeat(64) })
      .where(eq(skillBlindTests.id, id));
    expect(await work(id)).toHaveLength(0);
    expect((await rowOf(id)).errorCode).toBe("skill_changed");
  });
});

describe("the copy of a skill a test uses", () => {
  const DRAFT_BODY = "Read the notices before the contract.";
  const PUBLISHED_BODY = "Read the contract.";
  const tested = async (
    role: "admin" | "member",
    publication: "published" | "unpublished",
  ) => {
    const teamSkillId = await insertTestSkill(testDb, {
      organizationId: ids.orgA,
      userId: ids.userAdmin,
      body: publication === "published" ? PUBLISHED_BODY : DRAFT_BODY,
      publication,
      scope: "team",
    });
    if (publication === "published") {
      await testDb.insert(agentSkillDrafts).values({
        organizationId: ids.orgA,
        skillId: teamSkillId,
        baseBodySha256: "a".repeat(64),
        body: DRAFT_BODY,
        contentHash: "b".repeat(64),
      });
    }
    const membership = and(
      eq(member.organizationId, ids.orgA),
      eq(member.userId, ids.userA2),
    );
    await testDb.update(member).set({ role }).where(membership);
    try {
      const loaded = await loadBlindTestSkill(
        asTestRaw<SafeDb>(
          createSafeDb(testDb, [ids.wsA1], ids.orgA, ids.userA2),
        ),
        {
          organizationId: ids.orgA,
          skillId: teamSkillId,
          userId: ids.userA2,
          workspaceId: ids.wsA1,
        },
      );
      const outcome = loaded.unwrap();
      return outcome.type === "refused"
        ? outcome.refusal
        : outcome.skill.files.map(({ content }) => content);
    } finally {
      await testDb.update(member).set({ role: "member" }).where(membership);
      await testDb.delete(agentSkills).where(eq(agentSkills.id, teamSkillId));
    }
  };

  test("is the working one for its editors", async () => {
    expect(await tested("admin", "published")).toEqual([DRAFT_BODY]);
    expect(await tested("admin", "unpublished")).toEqual([DRAFT_BODY]);
  });

  test("is unavailable to readers even when published", async () => {
    expect(await tested("member", "published")).toBe("skill_unavailable");
    expect(await tested("member", "unpublished")).toBe("skill_unavailable");
  });
});
