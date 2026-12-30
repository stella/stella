/**
 * Saving a document a chat drafted changes the chat, its message and the
 * matter. A turn of the same chat holds the chat's row while it writes
 * messages, and a stored message references the matter. Each test makes the
 * two sessions meet: one waits for the other, and the other must still be able
 * to finish. Its writes carry a lock timeout, so a wait in the reverse order
 * fails there instead of depending on which session Postgres cancels.
 */

import { panic, Result } from "better-result";
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { eq, sql } from "drizzle-orm";

import { CHAT_TOOL_EXECUTOR_METADATA_KEY } from "@stll/api-contract/chat";
import {
  CHAT_MESSAGE_EDIT_FORMAT,
  CHAT_MESSAGE_EDIT_TYPE,
} from "@stll/api-contract/chat-message-revisions";
import { CHAT_CLOUD_RUN_TARGET } from "@stll/api-contract/chat-run-target";
import { sha256Hex } from "@stll/sha256/node";
import { isNonNullObject } from "@stll/template-conditions/path";
import { dbClock } from "@stll/test-kit/db";
import { createTestState } from "@stll/test-state";

import { member, organization, user } from "@/api/db/auth-schema";
import type { SafeDb } from "@/api/db/safe-db";
import {
  chatMessages,
  chatThreads,
  chatTurns,
  entities,
  properties,
  workspaceMembers,
  workspaces,
} from "@/api/db/schema";
import { createSafeDb, markRlsDatabase } from "@/api/db/scoped";
import type { Transaction } from "@/api/db/types";
import { envBase } from "@/api/env-base";
import {
  toPersistableChatMessage,
  toPersistedChatMessageContentV3,
} from "@/api/handlers/chat/chat-message-parts";
import {
  finalizeAssistantTurn,
  persistClaimedReplayMessage,
  releaseAssistantTurn,
} from "@/api/handlers/chat/chat-message-persistence";
import {
  claimChatTurnForExecution,
  createChatTurnAcceptance,
  insertChatTurnAcceptanceOnTx,
} from "@/api/handlers/chat/chat-turn-persistence";
import { normalizeRevisionContent } from "@/api/handlers/chat/messages/revisions/normalize-revision-content";
import { writeChatMessageRevisionOnTx } from "@/api/handlers/chat/messages/revisions/revision-on-tx";
import type { ChatMessageRevisionChange } from "@/api/handlers/chat/messages/revisions/revision-on-tx";
import { serializeRevisionSnapshot } from "@/api/handlers/chat/messages/revisions/serialize-revision-snapshot";
import type { ChatPart, ChatTurnOutcome } from "@/api/handlers/chat/types";
import { uploadEntityHandler } from "@/api/handlers/entities/upload";
import { createSafeId, toSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { withChatRunPings } from "@/api/lib/chat/chat-run-pings";
import { changeStoredMessageContentOnTx } from "@/api/lib/chat/stored-message-content";
import { EMPTY_CHAT_THREAD_NAMES_READ } from "@/api/lib/chat/thread-names";
import { lockChatThreadForTurnOnTx } from "@/api/lib/db/aggregate-lock";
import { withGatedTestClients } from "@/api/tests/gated-test-database";
import type { GatedTestClientScope } from "@/api/tests/gated-test-database";
import { auditRecorderDouble } from "@/api/tests/helpers/audit-recorder-double";
import { mintAuthProviderId } from "@/api/tests/helpers/auth-provider-id";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import type { FakeS3 } from "@/api/tests/helpers/fake-s3";
import { deleteOrganizationsForTest } from "@/api/tests/helpers/organization-deletion";
import { waitForBlockedPid } from "@/api/tests/helpers/wait-for-blocked-pid";

// timeout: two PostgreSQL sessions meet at a lock barrier.
setDefaultTimeout(60_000);

const workerState = createTestState({
  file: import.meta.path,
  config: envBase,
});
const databaseUrl = process.env["DATABASE_URL"];
const runPostgresTests =
  process.env["STELLA_RUN_POSTGRES_TESTS"] === "true" &&
  databaseUrl !== undefined;

const FILE_NAME = "Engagement letter.txt";
const DOCUMENT_TEXT = "Engagement letter for the example matter";
const TOOL_CALL_ID = "draft-call";

type Client = ReturnType<GatedTestClientScope["openClient"]>;

type Scene = {
  draftMessageId: SafeId<"chatMessage">;
  observer: Client["sql"];
  organizationId: SafeId<"organization">;
  propertyId: SafeId<"property">;
  setup: Client;
  store: FakeS3;
  threadId: SafeId<"chatThread">;
  userId: SafeId<"user">;
  userMessageId: SafeId<"chatMessage">;
  workspaceId: SafeId<"workspace">;
};

type SeedOptions = Pick<Scene, "observer" | "setup" | "store">;

const DRAFT_PARTS = [
  {
    type: "tool-call",
    metadata: { [CHAT_TOOL_EXECUTOR_METADATA_KEY]: "client" },
    id: TOOL_CALL_ID,
    name: "create-document",
    arguments: "{}",
    input: {},
    state: "complete",
    output: { success: true, destination: "draft", fileName: FILE_NAME },
  },
] satisfies ChatPart[];

const ANSWER_TEXT = "The letter is ready.";
const ANSWER_PARTS = [
  ...DRAFT_PARTS,
  { type: "text", content: ANSWER_TEXT },
] satisfies ChatPart[];

const QUESTION_INPUT = {
  analysis: "The letter needs a date",
  questions: [{ question: "Which date?", reason: "It starts the engagement." }],
};
const QUESTION = {
  type: "tool-call",
  metadata: { [CHAT_TOOL_EXECUTOR_METADATA_KEY]: "client" },
  id: "ask-1",
  name: "ask-user",
  arguments: JSON.stringify(QUESTION_INPUT),
  input: QUESTION_INPUT,
  state: "input-complete",
} satisfies ChatPart;

const seed = async ({ observer, setup, store }: SeedOptions) => {
  const scene: Scene = {
    draftMessageId: createSafeId<"chatMessage">(),
    observer,
    organizationId: mintAuthProviderId<"organization">(),
    propertyId: createSafeId<"property">(),
    setup,
    store,
    threadId: createSafeId<"chatThread">(),
    userId: mintAuthProviderId<"user">(),
    userMessageId: createSafeId<"chatMessage">(),
    workspaceId: createSafeId<"workspace">(),
  };
  const { organizationId, threadId, userId, workspaceId } = scene;
  await setup.db.insert(organization).values({
    id: organizationId,
    name: "Drafted document",
    slug: organizationId,
    createdAt: dbClock.now(),
  });
  await setup.db.insert(user).values({
    id: userId,
    name: "Drafting member",
    email: `${userId}@example.test`,
  });
  await setup.db.insert(member).values({
    id: Bun.randomUUIDv7(),
    organizationId,
    userId,
    role: "owner",
    createdAt: dbClock.now(),
  });
  await setup.db.insert(workspaces).values({
    id: workspaceId,
    organizationId,
    name: "Drafted document matter",
    reference: workspaceId,
  });
  await setup.db.insert(workspaceMembers).values({ workspaceId, userId });
  await setup.db.insert(properties).values({
    id: scene.propertyId,
    workspaceId,
    name: "File",
    content: { type: "file", version: 1 },
    tool: { type: "manual-input", version: 1 },
    status: "fresh",
    system: true,
    kinds: ["document"],
  });
  await setup.db.insert(chatThreads).values({
    id: threadId,
    organizationId,
    title: "Drafted document",
    userId,
    workspaceId,
  });
  await setup.db.insert(chatMessages).values([
    {
      id: scene.userMessageId,
      threadId,
      workspaceId,
      userId,
      role: "user",
      content: toPersistedChatMessageContentV3({
        data: [{ type: "text", content: "Draft an engagement letter" }],
      }),
    },
    {
      id: scene.draftMessageId,
      threadId,
      workspaceId,
      userId,
      role: "assistant",
      content: toPersistedChatMessageContentV3({ data: DRAFT_PARTS }),
    },
  ]);
  return scene;
};

const withScene = async (
  run: (
    scene: Scene,
    openClient: GatedTestClientScope["openClient"],
  ) => Promise<void>,
) => {
  await withGatedTestClients(
    databaseUrl ?? panic("DATABASE_URL required"),
    async ({ openClient }) => {
      const setup = openClient();
      const observer = openClient().sql;
      const store = startFakeS3();
      workerState.setConfig("FEATURE_FILE_USAGE_LIMITS", false);
      let scene: Scene | undefined;
      try {
        scene = await seed({ observer, setup, store });
        await run(scene, openClient);
      } finally {
        store.stop();
        if (scene !== undefined) {
          await setup.db
            .delete(chatThreads)
            .where(eq(chatThreads.organizationId, scene.organizationId));
          await deleteOrganizationsForTest(setup.db, [scene.organizationId]);
          await setup.db.delete(user).where(eq(user.id, scene.userId));
        }
      }
    },
  );
};

const pidOf = async ({ db }: Client) => {
  const rows = await db
    .select({ pid: sql<number>`pg_backend_pid()` })
    .from(sql`(SELECT 1) AS backend_identity`);
  return rows.at(0)?.pid ?? panic("Backend identity missing");
};

const memberDb = (scene: Scene, client: Client): SafeDb =>
  createSafeDb(
    markRlsDatabase(client.db),
    [scene.workspaceId],
    scene.organizationId,
    scene.userId,
  );

/**
 * Postgres itself cancels the first transaction that stored a document, with
 * the code of a deadlock and after its last statement: a whole attempt is
 * rolled back, whichever session a real deadlock would have picked.
 */
const cancelFirstSave = (safeDb: SafeDb) => {
  const cancelledAttempts: string[] = [];
  const cancelling: SafeDb = async (run, retry) =>
    await safeDb(async (tx) => {
      const value = await run(tx);
      const stored = await tx.select({ id: entities.id }).from(entities);
      if (stored.length > 0 && cancelledAttempts.length === 0) {
        cancelledAttempts.push(...stored.map(({ id }) => id));
        await tx.execute(
          sql`DO $$ BEGIN RAISE EXCEPTION 'deadlock detected' USING ERRCODE = 'deadlock_detected'; END $$`,
        );
      }
      return value;
    }, retry);
  return { cancelledAttempts, safeDb: cancelling };
};

const saveDraft = async (
  scene: Scene,
  client: Client,
  safeDb = memberDb(scene, client),
) =>
  await Result.gen(() =>
    uploadEntityHandler({
      safeDb,
      processEntity: async () => await Promise.resolve(),
      organizationId: scene.organizationId,
      workspaceId: scene.workspaceId,
      userId: scene.userId,
      recordAuditEvent: auditRecorderDouble(),
      generatedDraft: {
        contentSha256Hex: sha256Hex(DOCUMENT_TEXT),
        messageId: scene.draftMessageId,
        threadId: scene.threadId,
        threadWorkspaceId: scene.workspaceId,
        toolCallId: TOOL_CALL_ID,
      },
      body: {
        file: new File([DOCUMENT_TEXT], FILE_NAME, { type: "text/plain" }),
        name: FILE_NAME,
        propertyId: scene.propertyId,
      },
    }),
  );

const draftMessageText = async (scene: Scene) => {
  const message = await scene.setup.db.query.chatMessages.findFirst({
    where: { id: { eq: scene.draftMessageId } },
    columns: { content: true },
  });
  return JSON.stringify(message?.content);
};

/** One document, one stored object, and the message names that document. */
const expectSavedOnce = async (
  scene: Scene,
  saved: Awaited<ReturnType<typeof saveDraft>>,
) => {
  const { entityId } = saved.unwrap();
  expect(
    await scene.setup.db
      .select({ id: entities.id })
      .from(entities)
      .where(eq(entities.workspaceId, scene.workspaceId)),
  ).toEqual([{ id: toSafeId<"entity">(entityId) }]);
  expect(scene.store.objects.size).toBe(1);
  expect(await draftMessageText(scene)).toContain(entityId);
};

/** The document stays saved: the same save again finds the one there is. */
const expectStaysSaved = async (
  scene: Scene,
  client: Client,
  saved: Awaited<ReturnType<typeof saveDraft>>,
) => {
  await expectSavedOnce(scene, saved);
  const repeated = await saveDraft(scene, client);
  expect(repeated.unwrap()).toEqual(saved.unwrap());
  await expectSavedOnce(scene, repeated);
};

const draftMessageWith = (scene: Scene, parts: ChatPart[]) =>
  toPersistableChatMessage({
    id: scene.draftMessageId,
    parts,
    role: "assistant",
  });

/** Starts the chat's turn; `end` stores its answer over the drafting message. */
const startTurn = async (scene: Scene, client: Client) => {
  const { organizationId, threadId, userId, userMessageId, workspaceId } =
    scene;
  const safeDb = memberDb(scene, client);
  const acceptance = createChatTurnAcceptance({
    source: { type: "member" },
    organizationId,
    threadId,
    userId,
    userMessageId,
    workspaceId,
  });
  const accepted = await withChatRunPings(
    async (pings) =>
      await safeDb(
        async (tx) =>
          await insertChatTurnAcceptanceOnTx({ acceptance, pings, tx }),
      ),
  );
  expect(accepted.unwrap()).toMatchObject({ type: "accepted" });
  const claimed = await claimChatTurnForExecution({
    acceptedTurnId: acceptance.id,
    incomingMessageId: userMessageId,
    incomingMessageRole: "user",
    organizationId,
    safeDb,
    threadId,
    userId,
    workspaceId,
  });
  const execution = claimed.unwrap() ?? panic("The turn was not claimed");
  const answerWrite = (parts: ChatPart[]) => ({
    execution,
    flushSearchRepairs: async () => await Promise.resolve(),
    recordAuditEvent: auditRecorderDouble(),
    responseMessage: draftMessageWith(scene, parts),
    safeDb,
    // The ledger already holds the thread's names and the answer shows no
    // new matter, so nothing but the message write orders its locks.
    shown: {
      matters: { newWorkspaceIds: [] },
      names: {
        added: { refBindings: [], toolCallIds: [] },
        read: { ...EMPTY_CHAT_THREAD_NAMES_READ, source: "ledger" as const },
      },
    },
    threadId,
    userId,
    workspaceId,
  });
  return {
    end: async (parts: ChatPart[], outcome: ChatTurnOutcome = COMPLETED) =>
      await finalizeAssistantTurn({
        ...answerWrite(parts),
        acceptedSendMode: null,
        existingIds: new Set([userMessageId, scene.draftMessageId]),
        outcome,
      }),
    /** Stores the answer so far and gives the running turn away. */
    handOver: async (parts: ChatPart[]) => {
      const { responseMessage, ...write } = answerWrite(parts);
      return await releaseAssistantTurn({
        ...write,
        owningAssistantMessage: responseMessage,
        responseMessage,
      });
    },
    status: async () =>
      (
        await scene.setup.db
          .select({ status: chatTurns.status })
          .from(chatTurns)
          .where(eq(chatTurns.id, acceptance.id))
      ).at(0)?.status,
  };
};

const COMPLETED = { type: "completed" } as const satisfies ChatTurnOutcome;

const boundedWaits = async (tx: Transaction) => {
  await tx.execute(sql`SET LOCAL lock_timeout = '500ms'`);
};

const touchDraftMessage = async (scene: Scene, tx: Transaction) =>
  await tx
    .update(chatMessages)
    .set({ role: "assistant" })
    .where(eq(chatMessages.id, scene.draftMessageId))
    .returning({ id: chatMessages.id });

const CHAT_WRITES = [
  {
    name: "stores a message that references the matter",
    write: async (scene: Scene, tx: Transaction) =>
      await tx
        .insert(chatMessages)
        .values({
          id: createSafeId<"chatMessage">(),
          threadId: scene.threadId,
          workspaceId: scene.workspaceId,
          userId: scene.userId,
          role: "user",
          content: toPersistedChatMessageContentV3({
            data: [{ type: "text", content: "Thank you" }],
          }),
        })
        .returning({ id: chatMessages.id }),
  },
  { name: "changes the message that drafted it", write: touchDraftMessage },
];

describe.skipIf(!runPostgresTests)("saving a drafted document", () => {
  test.each(CHAT_WRITES)("waits for a turn that $name", async ({ write }) => {
    await withScene(async (scene, openClient) => {
      const [chat, worker] = [openClient(), openClient()];
      const [chatPid, workerPid] = [await pidOf(chat), await pidOf(worker)];
      const chatHeld = Promise.withResolvers<undefined>();
      const turn = chat.db.transaction(async (tx) => {
        await boundedWaits(tx);
        await lockChatThreadForTurnOnTx({ threadId: scene.threadId, tx });
        chatHeld.resolve(undefined);
        await waitForBlockedPid(scene.observer, {
          waitingPid: workerPid,
          holdingPid: chatPid,
        });
        return await write(scene, tx);
      });
      await Promise.race([chatHeld.promise, turn]);
      const save = saveDraft(scene, worker);

      expect(await turn).toHaveLength(1);
      await expectSavedOnce(scene, await save);
    });
  });

  test("is repeated as the same save when Postgres cancels it for a deadlock", async () => {
    await withScene(async (scene, openClient) => {
      const worker = openClient();
      const { cancelledAttempts, safeDb } = cancelFirstSave(
        memberDb(scene, worker),
      );

      const saved = await saveDraft(scene, worker, safeDb);

      await expectSavedOnce(scene, saved);
      // The cancelled attempt had stored the same document the repeat stores.
      expect(cancelledAttempts).toEqual([saved.unwrap().entityId]);
    });
  });
});

describe.skipIf(!runPostgresTests)("a settling turn", () => {
  test("waits for the chat before it touches the message", async () => {
    await withScene(async (scene, openClient) => {
      const [holder, worker] = [openClient(), openClient()];
      const [holderPid, workerPid] = [await pidOf(holder), await pidOf(worker)];
      const { threadId } = scene;
      const turn = await startTurn(scene, worker);

      const chatHeld = Promise.withResolvers<undefined>();
      const revision = holder.db.transaction(async (tx) => {
        await boundedWaits(tx);
        await lockChatThreadForTurnOnTx({ threadId, tx });
        chatHeld.resolve(undefined);
        await waitForBlockedPid(scene.observer, {
          waitingPid: workerPid,
          holdingPid: holderPid,
        });
        return await touchDraftMessage(scene, tx);
      });
      await Promise.race([chatHeld.promise, revision]);
      const settled = turn.end(DRAFT_PARTS);

      expect(await revision).toHaveLength(1);
      expect((await settled).isOk()).toBe(true);
      expect(await turn.status()).toBe("completed");
    });
  });

  test("keeps a draft saved that was saved while it ran", async () => {
    await withScene(async (scene, openClient) => {
      const [chat, worker] = [openClient(), openClient()];
      const turn = await startTurn(scene, chat);

      const saved = await saveDraft(scene, worker);
      const settled = await turn.end(ANSWER_PARTS);

      expect(settled.unwrap().outcome).toEqual({ type: "completed" });
      expect(await turn.status()).toBe("completed");
      await expectStaysSaved(scene, worker, saved);
      expect(await draftMessageText(scene)).toContain(ANSWER_TEXT);
    });
  });

  test.each([{ first: "save" }, { first: "turn" }] as const)(
    "and a save that meet leave one saved document when the $first is first",
    async ({ first }) => {
      await withScene(async (scene, openClient) => {
        const [holder, chat, worker] = [
          openClient(),
          openClient(),
          openClient(),
        ];
        const pids = {
          holder: await pidOf(holder),
          save: await pidOf(worker),
          turn: await pidOf(chat),
        };
        const turn = await startTurn(scene, chat);

        const chatHeld = Promise.withResolvers<undefined>();
        const bothWait = Promise.withResolvers<undefined>();
        const holding = holder.db.transaction(async (tx) => {
          await lockChatThreadForTurnOnTx({ threadId: scene.threadId, tx });
          chatHeld.resolve(undefined);
          await bothWait.promise;
        });
        await Promise.race([chatHeld.promise, holding]);
        const waitsFor = async (waiting: "save" | "turn", held: number) =>
          await waitForBlockedPid(scene.observer, {
            waitingPid: pids[waiting],
            holdingPid: held,
          });
        const save = async () => await saveDraft(scene, worker);
        const end = async () => await turn.end(ANSWER_PARTS);

        let saving: ReturnType<typeof save>;
        let ending: ReturnType<typeof end>;
        try {
          if (first === "save") {
            saving = save();
            await waitsFor("save", pids.holder);
            ending = end();
            await waitsFor("turn", pids.save);
          } else {
            ending = end();
            await waitsFor("turn", pids.holder);
            saving = save();
            await waitsFor("save", pids.turn);
          }
        } finally {
          bothWait.resolve(undefined);
          await holding;
        }

        expect((await ending).unwrap().outcome).toEqual({ type: "completed" });
        await expectStaysSaved(scene, worker, await saving);
        expect(await draftMessageText(scene)).toContain(ANSWER_TEXT);
      });
    },
  );

  test("keeps a draft saved when it is handed over", async () => {
    await withScene(async (scene, openClient) => {
      const [chat, worker] = [openClient(), openClient()];
      const turn = await startTurn(scene, chat);

      const saved = await saveDraft(scene, worker);
      (await turn.handOver(ANSWER_PARTS)).unwrap();

      expect(await turn.status()).toBe("handed-over");
      await expectStaysSaved(scene, worker, saved);
      expect(await draftMessageText(scene)).toContain(ANSWER_TEXT);
    });
  });

  test("keeps a draft saved when the member answers its question", async () => {
    await withScene(async (scene, openClient) => {
      const [chat, worker] = [openClient(), openClient()];
      const { organizationId, threadId, userId, workspaceId } = scene;
      const turn = await startTurn(scene, chat);
      const interaction = { toolCallId: "ask-1", type: "ask-user" } as const;
      (
        await turn.end([...DRAFT_PARTS, QUESTION], {
          interaction,
          type: "awaiting-user",
        })
      ).unwrap();
      expect(await turn.status()).toBe("awaiting-user");

      const saved = await saveDraft(scene, worker);
      const answered = await persistClaimedReplayMessage({
        answeredInterrupts: { interruptIds: [interaction.toolCallId] },
        claim: {
          acceptedTurnId: null,
          continuationInteraction: interaction,
          incomingMessageId: scene.draftMessageId,
          incomingMessageRole: "assistant",
          organizationId,
          runTarget: CHAT_CLOUD_RUN_TARGET,
          threadId,
          userId,
          workspaceId,
        },
        flushSearchRepairs: async () => await Promise.resolve(),
        // The page that answers may still show the document as a draft.
        persistencePlan: {
          message: draftMessageWith(scene, [
            ...DRAFT_PARTS,
            QUESTION,
            { type: "text", content: ANSWER_TEXT },
          ]),
          messageId: scene.draftMessageId,
          type: "update",
        },
        recordAuditEvent: auditRecorderDouble(),
        safeDb: memberDb(scene, chat),
        threadId,
        threadSettings: {
          adoption: null,
          matters: { type: "created" },
          runTarget: { requested: undefined, resumed: false },
        },
        userId,
        workspaceId,
      });

      expect(answered.unwrap()).toMatchObject({ execution: {} });
      expect(await turn.status()).toBe("running");
      await expectStaysSaved(scene, worker, saved);
      expect(await draftMessageText(scene)).toContain(ANSWER_TEXT);
    });
  });
});

describe.skipIf(!runPostgresTests)("a correction of the answer", () => {
  test("keeps a draft saved that was saved before the correction is undone", async () => {
    await withScene(async (scene, openClient) => {
      const worker = openClient();
      const turn = await startTurn(scene, worker);
      (await turn.end(ANSWER_PARTS)).unwrap();
      const revise = async (change: ChatMessageRevisionChange) =>
        (
          await memberDb(
            scene,
            worker,
          )(
            async (tx) =>
              await writeChatMessageRevisionOnTx({
                tx,
                threadId: scene.threadId,
                messageId: scene.draftMessageId,
                userId: scene.userId,
                organizationId: scene.organizationId,
                change,
                recordAuditEvent: auditRecorderDouble(),
                getWorkspaceAccess: async (id) => ({ id, status: "active" }),
              }),
          )
        ).unwrap();
      const stored = await scene.setup.db.query.chatMessages.findFirst({
        where: { id: { eq: scene.draftMessageId } },
        columns: { content: true },
      });
      const { content } = normalizeRevisionContent(
        stored?.content ?? panic("The answer is missing"),
      );
      const shown = serializeRevisionSnapshot(content);

      expect(
        await revise({
          type: "accept",
          baseRevision: 0,
          selectedTextHash: sha256Hex("The"),
          content: {
            ...shown,
            data: shown.data.map((part) =>
              isNonNullObject(part) && part["type"] === "text"
                ? { ...part, content: "**The** letter is ready." }
                : part,
            ),
          },
          edit: {
            type: CHAT_MESSAGE_EDIT_TYPE.format,
            format: CHAT_MESSAGE_EDIT_FORMAT.bold,
            start: 0,
            end: 3,
          },
        }),
      ).toMatchObject({ type: "ok" });
      const saved = await saveDraft(scene, worker);
      const undone = { at: "2026-12-30T10:00:00.000Z" };
      await scene.setup.db.transaction(
        async (tx) =>
          await changeStoredMessageContentOnTx({
            change: {
              type: "local-files-undone",
              answers: eq(chatMessages.id, scene.draftMessageId),
              undone,
            },
            tx,
          }),
      );
      expect(
        await revise({ type: "revert", baseRevision: 1, toRevision: 0 }),
      ).toMatchObject({ type: "ok" });

      const text = await draftMessageText(scene);
      expect(text).toContain(ANSWER_TEXT);
      expect(text).toContain(
        JSON.stringify({ localFilesUndone: undone }).slice(1, -1),
      );
      await expectStaysSaved(scene, worker, saved);
    });
  });
});
