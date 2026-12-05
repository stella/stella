import { Result } from "better-result";
import { afterAll, describe, expect, test } from "bun:test";
import { and, eq, inArray } from "drizzle-orm";
import * as v from "valibot";

import "@/api/tests/setup-env";

import { type AIRanOn, aiRanOnSchema } from "@stll/api-contract/ai-execution";
import {
  DESKTOP_RUNNER_LIMITS,
  DESKTOP_RUNNER_PROTOCOL,
  DESKTOP_RUNNER_TIMING,
  type DesktopRunnerServerMessage,
  desktopRunnerServerMessageSchema,
  parseDesktopRunnerFrame,
} from "@stll/api-contract/desktop-runner";
import { createTestClock } from "@stll/test-kit";
import { createTestState } from "@stll/test-state";

import { user as authUser } from "@/api/db/auth-schema";
import type { SafeDb } from "@/api/db/safe-db";
import type { ScopedDb } from "@/api/db/safe-db-types";
import {
  desktopRunnerCommands,
  desktopRunnerRuns,
  desktopRunners,
  documentUnderstandingRecords,
  extractedContent,
  featureEnrolments,
  fields,
  organizationSettings,
} from "@/api/db/schema";
import { createSafeDb, createScopedDb, markRlsDatabase } from "@/api/db/scoped";
import type { RlsDatabase } from "@/api/db/scoped";
import type { RootDatabase, Transaction } from "@/api/db/types";
import { registerMockAI } from "@/api/dev/register-mock-ai";
import { env } from "@/api/env";
import { createAskEmail } from "@/api/handlers/ai/ask-email";
import { createDraftEmail } from "@/api/handlers/ai/draft-email";
import { createSummarizeEmail } from "@/api/handlers/ai/summarize";
import { createPolishTimeEntryNarrative } from "@/api/handlers/time-entries/polish-narrative";
import { loadOrgAISettings } from "@/api/lib/ai-config-loader";
import { ORG_AI_CONFIG_STATUS } from "@/api/lib/ai-config-loader-core";
import {
  customerCompletionDeps,
  type CustomerObjectDeps,
  type CustomerTextDeps,
  generateCustomerObject,
} from "@/api/lib/ai-execution/customer-completion";
import { readDesktopAIActionPolicy } from "@/api/lib/ai-execution/desktop-ai-actions";
import { OWNED_COMPLETION_KINDS } from "@/api/lib/ai-execution/owned-kinds";
import type { SafeId } from "@/api/lib/branded-types";
import { encryptContent } from "@/api/lib/content-encryption";
import { createDesktopRunnerControl } from "@/api/lib/desktop-runner/control";
import { createLocalRunBell } from "@/api/lib/desktop-runner/doorbell";
import {
  type DesktopRunnerDb,
  MAX_OPEN_COMPLETIONS_PER_MEMBER,
  persistRunMessage,
  recordRunAccepted,
} from "@/api/lib/desktop-runner/store";
import { executeDescriptionRun } from "@/api/lib/document-understanding/description-run";
import {
  composeDocumentStructure,
  fileReading,
} from "@/api/lib/document-understanding/layers";
import { readDocumentUnderstandingRecords } from "@/api/lib/document-understanding/read-record";
import { recordDocumentDescription } from "@/api/lib/document-understanding/record-description";
import { recordDocumentStructure } from "@/api/lib/document-understanding/record-structure";
import { ACTION_DESKTOP_PATHS } from "@/api/lib/rate-limit/action-desktop-paths";
import type { ActionKind } from "@/api/lib/rate-limit/action-kinds";
import { admitFixtureModelDispatch } from "@/api/lib/rate-limit/model-dispatch-admission";
import { MANAGED_MODEL_TIER } from "@/api/lib/usage/managed-model-tier";
import {
  createTestHandlerContext,
  NO_AUDIT,
} from "@/api/tests/helpers/handler-context";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import {
  createTestIds,
  setupRlsTestData,
} from "@/api/tests/security/rls-helpers";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import { getTestDb, releaseTestDb } from "@/api/tests/security/test-utils";
import type { TestDatabase } from "@/api/tests/security/test-utils";

/**
 * The proof that every action kind owned by the customer completion owner
 * runs on the member's computer: the real handler, the real runner control
 * and store, and a computer that reads its `run.start` and answers in the
 * runner protocol's own frames, while the cloud refuses every dispatch.
 */

let testDb: TestDatabase;
let ids: TestIds;

const testState = createTestState({ file: import.meta.path, config: env });

testState.beforeAll(() => {
  // The cloud the handler checks before any model call is the local mock;
  // the proof's own cloud generation counts dispatches and answers itself.
  testState.setConfig("USE_MOCK_AI", true);
  registerMockAI();
});

// timeout: booting the full PGlite schema can exceed the default hook budget.
testState.beforeAll(async () => {
  testDb = await getTestDb();
  ids = createTestIds();
  await setupRlsTestData(testDb, ids);
  // The narrative polish belongs to time and billing, which the member uses.
  await testDb
    .update(authUser)
    .set({ emailVerified: true })
    .where(eq(authUser.id, ids.userA1));
  await testDb
    .insert(featureEnrolments)
    .values({
      organizationId: ids.orgA,
      userId: ids.userA1,
      featureId: TIME_BILLING,
    })
    .onConflictDoNothing();
  // The file the description is asked of, as processing left it.
  await seedProcessedFile();
}, 60_000);

afterAll(releaseTestDb);

const HARNESS_VERSION = "2.1.333";
const clock = createTestClock();
const TIME_BILLING = "time-billing";

/** How the fake computer answers the completions it takes. */
type Behaviour =
  | { type: "answer"; text: string }
  | { type: "finish"; outcome: "limit_reached" };

const DAY_MS = 86_400_000;

/** A member's computer: connected, with Claude Code taking completions. */
const connectComputer = async () => {
  const desktopId = Bun.randomUUIDv7();
  const binding = {
    userId: ids.userA1,
    organizationId: ids.orgA,
    desktopId,
    deviceJkt: `jkt-${desktopId}`,
    keyId: `key-${desktopId}`,
  };
  await testDb.insert(desktopRunners).values({
    ...binding,
    connection: "connected",
    sessionId: Bun.randomUUIDv7(),
    instanceId: "api-proof",
    protocol: DESKTOP_RUNNER_PROTOCOL.current,
    appVersion: "1.4.0",
    sidecarVersion: "1.4.0",
    harnesses: [
      {
        id: "claude-code",
        state: "ready",
        version: HARNESS_VERSION,
        capabilities: ["completion"],
        approvalModes: ["ask"],
        models: [{ id: "sonnet", label: "Sonnet", isDefault: true }],
      },
    ],
    connectedAt: new Date(clock.now()),
    lastSeenAt: new Date(clock.now()),
  });
  return binding;
};

/**
 * The computer goes away, as a closed socket leaves it: not connected, and
 * last seen before the next case's computer, which a member's computers are
 * read newest first by.
 */
const disconnect = async (desktopId: string) => {
  await testDb
    .update(desktopRunners)
    .set({
      connection: "disconnected",
      lastSeenAt: new Date(clock.now() - DAY_MS),
    })
    .where(eq(desktopRunners.desktopId, desktopId));
};

/**
 * The doorbell the runner control rings when it queues a run for the
 * computer: the fake computer reads its queue once per ring, as a socket's
 * delivery would, never on a clock.
 */
const createComputerBell = () => {
  let rung = Promise.withResolvers<undefined>();
  return {
    ring: () => {
      rung.resolve(undefined);
    },
    next: async () => {
      await rung.promise;
      rung = Promise.withResolvers<undefined>();
    },
  };
};
type ComputerBell = ReturnType<typeof createComputerBell>;

/** A frame the computer sends, read the way the gateway reads it. */
const framed = (message: object) => {
  const frame = parseDesktopRunnerFrame(JSON.stringify(message));
  if (frame.type !== "message") {
    throw new Error(
      `the computer sent a frame the contract refuses: ${frame.type}`,
    );
  }
  return frame.message;
};

/**
 * Serve the computer's completions until `stop`: each queued `run.start`
 * is read as the wire schema reads it, accepted, and answered by
 * `behaviour`, through the store functions the gateway session uses.
 */
const serveComputer = (
  binding: Awaited<ReturnType<typeof connectComputer>>,
  behaviour: Behaviour,
  runBell: ReturnType<typeof createLocalRunBell>,
  bell: ComputerBell,
) => {
  const db = asTestRaw<DesktopRunnerDb>(testDb);
  const received: DesktopRunnerServerMessage[] = [];
  const served = new Set<string>();
  const stopped = Promise.withResolvers<"stopped">();
  const serving = (async () => {
    for (;;) {
      const woke = await Promise.race([
        bell.next().then(() => "rung" as const),
        stopped.promise,
      ]);
      if (woke === "stopped") {
        return;
      }
      // db-await-in-loop: one read of the computer's queue per doorbell ring
      const commands = await testDb
        .select({
          runId: desktopRunnerCommands.runId,
          payload: desktopRunnerCommands.payload,
        })
        .from(desktopRunnerCommands)
        .innerJoin(
          desktopRunnerRuns,
          eq(desktopRunnerRuns.runId, desktopRunnerCommands.runId),
        )
        .where(
          and(
            eq(desktopRunnerRuns.desktopId, binding.desktopId),
            eq(desktopRunnerCommands.kind, "run.start"),
          ),
        );
      for (const { runId, payload } of commands) {
        if (served.has(runId)) {
          continue;
        }
        served.add(runId);
        received.push(v.parse(desktopRunnerServerMessageSchema, payload));
        const now = new Date(clock.now());
        await recordRunAccepted(db, {
          binding,
          runId,
          now,
          leaseMs: DESKTOP_RUNNER_TIMING.leaseMs,
        });
        const messages =
          behaviour.type === "answer"
            ? [
                framed({
                  type: "run.event",
                  runId,
                  seq: 1,
                  chunk: {
                    type: "TEXT_MESSAGE_CONTENT",
                    messageId: "answer",
                    delta: behaviour.text,
                    timestamp: 1,
                  },
                }),
                framed({
                  type: "run.finished",
                  runId,
                  seq: 2,
                  outcome: "completed",
                  harnessSessionId: null,
                }),
              ]
            : [
                framed({
                  type: "run.finished",
                  runId,
                  seq: 1,
                  outcome: behaviour.outcome,
                  harnessSessionId: null,
                }),
              ];
        for (const message of messages) {
          if (message.type === "run.event" || message.type === "run.finished") {
            await persistRunMessage(db, {
              binding,
              message,
              now,
              leaseMs: DESKTOP_RUNNER_TIMING.leaseMs,
              limits: DESKTOP_RUNNER_LIMITS,
            });
          }
        }
        runBell.ring(runId);
      }
    }
  })();
  return {
    received,
    stop: async () => {
      stopped.resolve("stopped");
      await serving;
    },
  };
};

const DESCRIBED_TEXT =
  "# Lease agreement\n\nThe landlord lets the office floor to the tenant.";

/** The fixture's file field, as the description run reads its source. */
let describedSource: Parameters<typeof executeDescriptionRun>[0]["source"] =
  null;
let describedSha = "";
let describedFileId = "";

/** The text and structure of `entityA1`'s file, as processing stores them. */
const seedProcessedFile = async () => {
  const [field] = await testDb
    .select({ content: fields.content })
    .from(fields)
    .where(eq(fields.id, ids.fileFieldA1));
  const content = field?.content;
  if (content?.type !== "file") {
    throw new Error("the fixture's file field holds no file");
  }
  describedSha = content.sha256Hex;
  describedFileId = content.id;
  describedSource = {
    content,
    currentVersionId: ids.entityVersionA1,
    entityReadOnly: false,
    fieldEntityVersionId: ids.entityVersionA1,
    versionDeletedAt: null,
  };
  await testDb
    .delete(extractedContent)
    .where(eq(extractedContent.entityId, ids.entityA1));
  const sealed = await encryptContent(ids.orgA, DESCRIBED_TEXT);
  await testDb.insert(extractedContent).values({
    charCount: DESCRIBED_TEXT.length,
    ciphertext: sealed.ciphertext,
    entityId: ids.entityA1,
    iv: sealed.iv,
    language: "en",
    organizationId: ids.orgA,
    sourceEntityVersionId: ids.entityVersionA1,
    sourceFieldId: ids.fileFieldA1,
    sourceFileId: content.id,
    sourceSha256Hex: content.sha256Hex,
    workspaceId: ids.wsA1,
  });
  await recordDocumentStructure(asTestRaw<RootDatabase>(testDb), {
    source: "native",
    structure: composeDocumentStructure({
      format: content.mimeType,
      maxChars: 10_000,
      reading: fileReading("text"),
      text: DESCRIBED_TEXT,
      textIsMarkdown: true,
    }),
    target: {
      entityId: ids.entityA1,
      entityVersionId: ids.entityVersionA1,
      fieldId: ids.fileFieldA1,
      organizationId: ids.orgA,
      sourceFileId: content.id,
      sourceSha256Hex: content.sha256Hex,
      workspaceId: ids.wsA1,
    },
  });
};

/** What the cloud answers a description with. */
const CLOUD_DESCRIPTION = {
  summary: "Cloud description.",
  sections: [],
  documentTypeKey: null,
};

type ProofDeps = CustomerTextDeps & CustomerObjectDeps;

/** The completion collaborators of the proof: the cloud counts and answers. */
const proofDeps = (
  runBell: ReturnType<typeof createLocalRunBell>,
  bell: ComputerBell,
) => {
  const cloud = { dispatches: 0 };
  const control = createDesktopRunnerControl({
    db: asTestRaw<DesktopRunnerDb>(testDb),
    now: () => new Date(clock.now()),
    doorbell: {
      ring: bell.ring,
      listen: async () =>
        await Promise.resolve(async () => await Promise.resolve()),
    },
  });
  const deps = (safeDb: SafeDb): ProofDeps => ({
    ...customerCompletionDeps(safeDb),
    control,
    runBell,
    readPolicy: async (organizationId) =>
      (await readDesktopAIActionPolicy(safeDb, organizationId)).unwrap(),
    generateText: async () => {
      cloud.dispatches += 1;
      return await Promise.resolve("Cloud narrative.");
    },
    generateObject: async (options) => {
      cloud.dispatches += 1;
      return await Promise.resolve(
        v.parse(options.outputSchema, CLOUD_DESCRIPTION),
      );
    },
    answerMs: 10_000,
    pollMs: 50,
  });
  return { cloud, deps };
};

/**
 * What an owned kind's handler answered: its text, and where it ran, which
 * every owned kind's response must say (`ownedResult`).
 */
type KindRun = { text: string; ranOn: AIRanOn };

/**
 * One Outlook email action through its real handler: the email travels in
 * the request, and the handler answers with its text under `field`.
 */
const driveEmailHandler = async ({
  actionKind,
  handler,
  body,
  field,
}: {
  actionKind: (typeof OWNED_COMPLETION_KINDS)[number];
  handler: {
    handler: (context: never) => Promise<unknown>;
  };
  body: Record<string, unknown>;
  field: "summary" | "draft" | "answer";
}): Promise<KindRun> => {
  const context = createTestHandlerContext<Record<string, unknown>>({
    audit: NO_AUDIT,
    session: { activeOrganizationId: ids.orgA },
    user: { id: ids.userA1 },
    safeDb: memberSafeDb(),
    scopedDb: asTestRaw<ScopedDb>(
      createScopedDb(markRlsDatabase(testDb), [], ids.orgA, ids.userA1),
    ),
    modelAdmission: admitFixtureModelDispatch({
      userId: ids.userA1,
      organizationId: ids.orgA,
      actionKind,
      modelTier: MANAGED_MODEL_TIER.standard,
    }),
    orgAIConfig: null,
    orgAIConfigStatus: ORG_AI_CONFIG_STATUS.ok,
    managedAIResidency: "eu",
    promptCachingEnabled: false,
    getWorkspaceAccess: async () =>
      await Promise.reject(new Error("the email names no matter")),
    request: new Request("https://api.example.test/email"),
    body,
  });
  const response = await handler.handler(asTestRaw<never>(context));
  const answered = v.parse(v.record(v.string(), v.unknown()), response);
  const checked = v.safeParse(
    v.object({ text: v.string(), ranOn: aiRanOnSchema }),
    { text: answered[field], ranOn: answered["ranOn"] },
  );
  if (!checked.success) {
    throw new Error(
      `the handler answered ${JSON.stringify(response).slice(0, 400)}`,
    );
  }
  return { text: checked.output.text, ranOn: checked.output.ranOn };
};

/** How the proof drives each owned kind's real handler. */
const OWNED_KIND_DRIVERS: Record<
  (typeof OWNED_COMPLETION_KINDS)[number],
  (deps: ReturnType<typeof proofDeps>["deps"]) => Promise<KindRun>
> = {
  "documents.describe": async (deps) => {
    // The record keeps no description, so the run asks for one.
    await testDb
      .update(documentUnderstandingRecords)
      .set({
        descriptionBuiltAt: null,
        descriptionCiphertext: null,
        descriptionIv: null,
        descriptionVersion: null,
      })
      .where(eq(documentUnderstandingRecords.fieldId, ids.fileFieldA1));
    const outcome = (
      await executeDescriptionRun({
        database: asTestRaw<RootDatabase>(testDb),
        dependencies: {
          createAdmitter: () => async (work) =>
            Result.ok(
              await work({
                signal: new AbortController().signal,
                admission: admitFixtureModelDispatch({
                  userId: ids.userA1,
                  organizationId: ids.orgA,
                  actionKind: "documents.describe",
                  modelTier: MANAGED_MODEL_TIER.standard,
                }),
              }),
            ),
          describe: async (options, safeDb) =>
            await generateCustomerObject(options, deps(safeDb)),
          loadAISettings: loadOrgAISettings,
          recordDescription: recordDocumentDescription,
          rlsDatabase: asTestRaw<RlsDatabase<Transaction>>(testDb),
        },
        run: {
          entityId: ids.entityA1,
          entityVersionId: ids.entityVersionA1,
          fieldId: ids.fileFieldA1,
          organizationId: ids.orgA,
          requestedBy: ids.userA1,
          sourceFileId: describedFileId,
          sourceSha256Hex: describedSha,
          workspaceId: ids.wsA1,
        },
        source: describedSource,
      })
    ).unwrap("The description run settles");
    expect(outcome).toEqual({ type: "described" });
    const [record] = await readDocumentUnderstandingRecords({
      entityVersionId: ids.entityVersionA1,
      tx: asTestRaw<RootDatabase>(testDb),
      workspaceId: ids.wsA1,
    });
    const description = record?.description;
    if (description?.state !== "ready") {
      throw new Error(
        `the run recorded no description: ${JSON.stringify(description)}`,
      );
    }
    const { execution, summary } = description.content;
    if (execution === null) {
      throw new Error("the description records no model run");
    }
    return {
      text: summary,
      ranOn:
        execution.target === "desktop"
          ? { target: "desktop", harness: execution.harness }
          : { target: "cloud" },
    };
  },
  "time-entries.polish-narrative": async (deps) => {
    const handler = createPolishTimeEntryNarrative(deps);
    const workspaceId = ids.wsA1;
    const response = await handler.handler(
      createTestHandlerContext<Parameters<typeof handler.handler>[0]>({
        audit: NO_AUDIT,
        workspaceId,
        session: { activeOrganizationId: ids.orgA },
        user: { id: ids.userA1 },
        safeDb: asTestRaw<SafeDb>(
          createSafeDb(testDb, [workspaceId], ids.orgA, ids.userA1),
        ),
        scopedDb: asTestRaw<ScopedDb>(
          createScopedDb(
            markRlsDatabase(testDb),
            [workspaceId],
            ids.orgA,
            ids.userA1,
          ),
        ),
        modelAdmission: admitFixtureModelDispatch({
          userId: ids.userA1,
          organizationId: ids.orgA,
          actionKind: "time-entries.polish-narrative",
          modelTier: MANAGED_MODEL_TIER.standard,
        }),
        request: new Request("https://api.example.test/polish"),
        body: {
          narrative: "drafted lease review memo for client",
          instruction: "Make it concise.",
        },
      }),
    );
    const checked = v.safeParse(
      v.object({
        narrative: v.string(),
        ranOn: aiRanOnSchema,
      }),
      response,
    );
    if (!checked.success) {
      throw new Error(
        `the handler answered ${JSON.stringify(response).slice(0, 400)}`,
      );
    }
    const parsed = checked.output;
    return {
      text: parsed.narrative,
      ranOn: parsed.ranOn,
    };
  },
  "email.summarize": async (deps) =>
    await driveEmailHandler({
      actionKind: "email.summarize",
      handler: createSummarizeEmail(deps),
      body: { text: "Please confirm the lease signing on 5 May at 10:00." },
      field: "summary",
    }),
  "email.draft-reply": async (deps) =>
    await driveEmailHandler({
      actionKind: "email.draft-reply",
      handler: createDraftEmail(deps),
      body: {
        intent: "Confirm the time and thank them.",
        originalBody: "Can we sign the lease on 5 May at 10:00?",
      },
      field: "draft",
    }),
  "email.ask": async (deps) =>
    await driveEmailHandler({
      actionKind: "email.ask",
      handler: createAskEmail(deps),
      body: {
        question: "When is the signing?",
        originalBody: "Can we sign the lease on 5 May at 10:00?",
      },
      field: "answer",
    }),
};

/**
 * What the computer answers each owned kind with, carrying the nonce: the
 * text itself, or the structured answer the kind's schema asks for.
 */
const OWNED_KIND_ANSWERS: Record<
  (typeof OWNED_COMPLETION_KINDS)[number],
  (nonce: string) => string
> = {
  "documents.describe": (nonce) =>
    JSON.stringify({ summary: nonce, sections: [], documentTypeKey: null }),
  "time-entries.polish-narrative": (nonce) => nonce,
  "email.summarize": (nonce) => nonce,
  "email.draft-reply": (nonce) => nonce,
  "email.ask": (nonce) => nonce,
};

/**
 * How many runs an unusable answer takes on the computer: a structured kind
 * asks once more, with what did not match, before answering from the cloud.
 */
const OWNED_KIND_ANSWER_TURNS: Record<
  (typeof OWNED_COMPLETION_KINDS)[number],
  number
> = {
  "documents.describe": 2,
  "time-entries.polish-narrative": 1,
  "email.summarize": 1,
  "email.draft-reply": 1,
  "email.ask": 1,
};

/** The member the proof acts as. */
const memberOwner = () => ({ userId: ids.userA1, organizationId: ids.orgA });

/** The member's own database handle, outside any workspace. */
const memberSafeDb = () =>
  asTestRaw<SafeDb>(createSafeDb(testDb, [], ids.orgA, ids.userA1));

/** The runs a computer holds, by id. */
const runsOn = async (desktopId: string) =>
  (
    await testDb
      .select({ runId: desktopRunnerRuns.runId })
      .from(desktopRunnerRuns)
      .where(eq(desktopRunnerRuns.desktopId, desktopId))
  ).map(({ runId }) => runId);

/** Remove runs a case left open, with their queued commands. */
const dropRuns = async (runIds: readonly string[]) => {
  await testDb
    .delete(desktopRunnerCommands)
    .where(inArray(desktopRunnerCommands.runId, [...runIds]));
  await testDb
    .delete(desktopRunnerRuns)
    .where(inArray(desktopRunnerRuns.runId, [...runIds]));
};

const setPolicy = async (policy: "preferred" | "off") => {
  await testDb
    .insert(organizationSettings)
    .values({
      id: asTestRaw<SafeId<"organizationSettings">>(Bun.randomUUIDv7()),
      organizationId: ids.orgA,
      desktopAIActions: policy,
    })
    .onConflictDoUpdate({
      target: organizationSettings.organizationId,
      set: { desktopAIActions: policy },
    });
};

describe("every owned completion kind runs on the member's computer", () => {
  test("the drivers cover exactly the owned kinds, each declared a completion", () => {
    expect(Object.keys(OWNED_KIND_DRIVERS).toSorted()).toEqual(
      [...OWNED_COMPLETION_KINDS].toSorted(),
    );
    for (const kind of OWNED_COMPLETION_KINDS) {
      expect(ACTION_DESKTOP_PATHS[kind satisfies ActionKind].mode).toBe(
        "completion",
      );
    }
  });

  for (const kind of OWNED_COMPLETION_KINDS) {
    test(`${kind}: the computer's answer is the result, with no cloud dispatch`, async () => {
      await setPolicy("preferred");
      const runBell = createLocalRunBell();
      const binding = await connectComputer();
      const nonce = `Reviewed the lease (${Bun.randomUUIDv7()}).`;
      const bell = createComputerBell();
      const computer = serveComputer(
        binding,
        { type: "answer", text: OWNED_KIND_ANSWERS[kind](nonce) },
        runBell,
        bell,
      );
      const { cloud, deps } = proofDeps(runBell, bell);
      const result = await OWNED_KIND_DRIVERS[kind](deps).then(
        async (value) => {
          await computer.stop();
          return value;
        },
        async (error: unknown) => {
          await computer.stop();
          throw error;
        },
      );
      expect(computer.received).toHaveLength(1);
      expect(computer.received[0]).toMatchObject({
        type: "run.start",
        kind: "completion",
        harness: "claude-code",
        policy: { network: "closed", fs: "none" },
      });
      expect(result.text).toContain(nonce);
      expect(result.ranOn).toEqual({
        target: "desktop",
        harness: "claude-code",
      });
      expect(cloud.dispatches).toBe(0);
      await disconnect(binding.desktopId);
    });

    test(`${kind}: a harness at its limit, an empty answer, or an organization that keeps actions off answers from the cloud`, async () => {
      const cases: {
        policy: "preferred" | "off";
        behaviour: Behaviour;
        starts: number;
      }[] = [
        {
          policy: "preferred",
          behaviour: { type: "finish", outcome: "limit_reached" },
          starts: 1,
        },
        {
          policy: "preferred",
          behaviour: { type: "answer", text: "   " },
          starts: OWNED_KIND_ANSWER_TURNS[kind],
        },
        {
          policy: "off",
          behaviour: { type: "answer", text: "never asked" },
          starts: 0,
        },
      ];
      for (const { policy, behaviour, starts } of cases) {
        await setPolicy(policy);
        const runBell = createLocalRunBell();
        const binding = await connectComputer();
        const bell = createComputerBell();
        const computer = serveComputer(binding, behaviour, runBell, bell);
        const { cloud, deps } = proofDeps(runBell, bell);
        const result = await OWNED_KIND_DRIVERS[kind](deps).then(
          async (value) => {
            await computer.stop();
            return value;
          },
          async (error: unknown) => {
            await computer.stop();
            throw error;
          },
        );
        expect({ policy, behaviour, starts: computer.received.length }).toEqual(
          { policy, behaviour, starts },
        );
        expect(result.ranOn).toEqual({ target: "cloud" });
        expect(cloud.dispatches).toBe(1);
        await disconnect(binding.desktopId);
      }
      await setPolicy("preferred");
    });

    test(`${kind}: a member at the open completion limit answers from the cloud as desktop_busy, even when the owner's own count raced below it`, async () => {
      await setPolicy("preferred");
      const runBell = createLocalRunBell();
      const binding = await connectComputer();
      const bell = createComputerBell();
      const { cloud, deps } = proofDeps(runBell, bell);
      const owner = memberOwner();
      const held = deps(memberSafeDb()).control;
      // Runs the member already has open on the computer, which nothing
      // serves, so each stays open for the whole case.
      const open: string[] = [];
      for (let index = 0; index < MAX_OPEN_COMPLETIONS_PER_MEMBER; index += 1) {
        // db-await-in-loop: the store admits one completion at a time
        const started = await held.startCompletionRun({
          owner,
          desktopId: binding.desktopId,
          harness: "claude-code",
          harnessVersion: HARNESS_VERSION,
          model: "sonnet",
          reasoningEffort: null,
          instructions: "",
          messages: [{ role: "user", content: "hold" }],
        });
        const outcome = started.unwrap();
        expect(outcome.type).toBe("assigned");
        if (outcome.type === "assigned") {
          open.push(outcome.runId);
        }
      }
      // The owner read its count before another task filled the last slot:
      // the store's own check refuses the start, and the owner falls back.
      const racing = (safeDb: SafeDb): ProofDeps => {
        const base = deps(safeDb);
        return {
          ...base,
          control: {
            ...base.control,
            countOpenCompletionRuns: async () =>
              await Promise.resolve(Result.ok(0)),
          },
        };
      };
      const result = await OWNED_KIND_DRIVERS[kind](racing);
      expect(result.ranOn).toEqual({ target: "cloud" });
      expect(cloud.dispatches).toBe(1);
      expect((await runsOn(binding.desktopId)).toSorted()).toEqual(
        open.toSorted(),
      );
      await dropRuns(open);
      await disconnect(binding.desktopId);
    });
  }
});
