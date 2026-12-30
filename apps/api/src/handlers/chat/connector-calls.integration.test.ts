import { toolDefinition } from "@tanstack/ai";
import { panic, Result } from "better-result";
import { afterAll, describe, expect, test } from "bun:test";
import { and, eq, inArray } from "drizzle-orm";
import * as v from "valibot";

import { CHAT_SEND_MODE } from "@stll/anonymize-chat";
import type { ChatSendMode } from "@stll/anonymize-chat";
import { approvedCallEndingOf } from "@stll/api-contract/chat-approved-call";
import { createTestState } from "@stll/test-state";

import {
  chatPlaceholderOrigins,
  chatThreads,
  chatTurns,
  chatWaitingCallInputs,
  mcpConnectors,
  mcpUserConnections,
} from "@/api/db/schema";
import { createScopedDb } from "@/api/db/scoped";
import { env } from "@/api/env";
import { ASK_USER_TOOL_NAME } from "@/api/handlers/chat/tools/native-chat-tool-names";
import { toTanStackToolSchema } from "@/api/handlers/chat/tools/tanstack-tool-schema";
import { createSafeId, toSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { ChatToolError } from "@/api/lib/errors/tagged-errors";
import { LIMITS } from "@/api/lib/limits";
import type { anonymizeTextFields } from "@/api/mcp/anonymization";
import {
  APPROVAL_TOOL_NAME,
  createApprovalHarness,
  HARNESS_CHAT_MODEL_ID,
  HARNESS_SECOND_MODEL_ID,
  pendingApprovalCallOf,
} from "@/api/tests/helpers/chat-approval-harness";
import { installScriptedProvider } from "@/api/tests/helpers/chat-scripted-provider";
import { driverScopedDb } from "@/api/tests/helpers/test-transaction";
import { toSafeDbMock } from "@/api/tests/scoped-db-mock";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";

const testState = createTestState({ file: import.meta.path, config: env });
let fixture: Awaited<ReturnType<typeof getRlsFixture>>;
const seededThreads: SafeId<"chatThread">[] = [];
const seededConnectors: SafeId<"mcpConnector">[] = [];

testState.beforeAll(async () => {
  fixture = await getRlsFixture();
});

afterAll(async () => {
  if (seededThreads.length > 0) {
    await fixture.testDb
      .delete(chatThreads)
      .where(inArray(chatThreads.id, seededThreads));
  }
  if (seededConnectors.length > 0) {
    await fixture.testDb
      .delete(mcpConnectors)
      .where(inArray(mcpConnectors.id, seededConnectors));
  }
  await releaseRlsFixture();
});

// The prompt names `[PERSON_1]` as an example, so the first person of a chat is
// `[PERSON_2]`.
const TYPED = "Tomáš Vrbický";
const RETURNED = "Klára Hollensteiner";
const READ = "mcp__registry__read";
const WRITE = "mcp__registry__write";
const URL_WITH_TOKEN = "https://registry.example.test/mcp?token=secret-token";

/** Finds the names of these tests, as the detector would. */
const detect: typeof anonymizeTextFields = async ({ fields }) => {
  const redactionMap = new Map<string, string>();
  const numbers = new Map<string, number>();
  const named = fields.map((field) =>
    field.replaceAll(
      /Tomáš Vrbický|klára hollensteiner|Osoba \d+/giu,
      (found) => {
        const known = numbers.get(found) ?? numbers.size + 1;
        numbers.set(found, known);
        redactionMap.set(`[PERSON_${String(known)}]`, found);
        return `[PERSON_${String(known)}]`;
      },
    ),
  );
  return await Promise.resolve(
    Result.ok({ entityCount: redactionMap.size, fields: named, redactionMap }),
  );
};

const seedConnection = async () => {
  const { ids, testDb } = fixture;
  const connectorId = createSafeId<"mcpConnector">();
  seededConnectors.push(connectorId);
  await testDb.insert(mcpConnectors).values({
    id: connectorId,
    organizationId: ids.orgA,
    slug: `registry-${connectorId}`,
    displayName: "Registry",
    description: "",
    url: URL_WITH_TOKEN,
    authType: "none",
  });
  const userConnectionId = createSafeId<"mcpUserConnection">();
  await testDb.insert(mcpUserConnections).values({
    id: userConnectionId,
    organizationId: ids.orgA,
    connectorId,
    userId: ids.userA1,
    status: "connected",
  });
  return { account: "1", url: URL_WITH_TOKEN, userConnectionId };
};

type ApprovalCall = Parameters<
  ReturnType<typeof createApprovalHarness>["approveContext"]
>[0]["call"];

type Connection = Awaited<ReturnType<typeof seedConnection>>;

const inputSchema = toTanStackToolSchema(
  v.object({
    count: v.optional(v.number()),
    note: v.optional(v.string()),
    parties: v.optional(v.array(v.object({ name: v.string() }))),
    query: v.string(),
  }),
);

const QUESTION = {
  analysis: "The entry depends on the side the member represents.",
  questions: [{ question: "Which side?", reason: "It decides the entry." }],
};

const done = { finishReason: "stop", text: "Done.", type: "text" } as const;

const createThread = (
  connection: Connection,
  answer: (input: unknown) => unknown,
  threadId = toSafeId<"chatThread">(Bun.randomUUIDv7()),
  {
    offered = true,
  }: {
    /** Whether the service's tools are offered to the model. */
    offered?: boolean;
  } = {},
) => {
  const { ids, testDb } = fixture;
  const scopedDb = driverScopedDb(
    createScopedDb(testDb, [ids.wsA1, ids.wsA2], ids.orgA, ids.userA1),
  );
  const received: unknown[] = [];
  const answers = async (input: unknown) => {
    received.push(input);
    return await Promise.resolve(answer(input));
  };
  const harness = createApprovalHarness({
    boundaryAnonymizer: detect,
    ids,
    model: installScriptedProvider({ testState }),
    safeDb: toSafeDbMock(scopedDb),
    scopedDb,
    sources: {
      connection,
      lazyExternalTools: offered
        ? {
            [READ]: toolDefinition({
              name: READ,
              description: "Read the register",
              inputSchema,
            }).server(answers),
            [WRITE]: toolDefinition({
              name: WRITE,
              description: "Write to the register",
              inputSchema,
              needsApproval: true,
            }).server(answers),
          }
        : {},
    },
    testDb,
  });
  seededThreads.push(threadId);
  const call = (toolName: string, input: unknown) =>
    ({
      type: "tool-call",
      toolCallId: `call-${Bun.randomUUIDv7()}`,
      toolName,
      arguments: JSON.stringify(input),
    }) as const;
  /** Allows a call that waits; the model then goes on with `next`. */
  const allow = async (
    page: Awaited<ReturnType<typeof harness.openWebClient>>,
    { toolCallId }: ReturnType<typeof call>,
    ...next: Parameters<typeof harness.script>[1]
  ) => {
    harness.script(threadId, next);
    await page.approve(toolCallId, true);
  };
  /** Answers the waiting call in `sendMode`, whatever mode it was asked in,
   *  as `answer` says it; allowed as it stands by default. */
  const answerIn = async (
    sendMode: ChatSendMode,
    { toolCallId }: ReturnType<typeof call>,
    {
      approved = true,
      input,
      next = done,
      shows = false,
    }: {
      approved?: boolean;
      /** Other arguments than the message holds. */
      input?: Record<string, unknown>;
      /** What the model does then. */
      next?: Parameters<typeof harness.script>[1][number];
      /** Whether its window showed what was kept for the call. */
      shows?: boolean;
    } = {},
  ) => {
    const asked = await harness.lastAssistant(threadId);
    const [turn] = await testDb
      .select({ runId: chatTurns.runId })
      .from(chatTurns)
      .where(eq(chatTurns.threadId, threadId));
    const waiting = asked.parts.find(
      (part): part is ApprovalCall =>
        part.type === "tool-call" &&
        part.id === toolCallId &&
        "approval" in part,
    );
    const stored = waiting ?? panic("The call waits");
    harness.script(threadId, [next]);
    return await harness.send(
      harness.approveContext({
        approved,
        call:
          input === undefined
            ? stored
            : { ...stored, arguments: JSON.stringify(input), input },
        interruptedRunId: turn?.runId ?? panic("The turn ran"),
        messageId: asked.id,
        parts: asked.parts,
        sendMode,
        ...(shows ? { shownCallInputs: [toolCallId] } : {}),
        threadId,
      }),
      { readAfterSettling: true },
    );
  };
  const allowIn = async (
    ...[sendMode, waiting]: [ChatSendMode, ReturnType<typeof call>]
  ) => {
    expect(await answerIn(sendMode, waiting)).toEqual({ status: "streamed" });
  };
  /** How the stored thread and a page say the call `toolCallId` ended. */
  const endingOf = async ({ toolCallId }: ReturnType<typeof call>) => {
    const reopened = await harness.openWebClient(threadId);
    const outputs = [
      ...(await harness.readThreadMessages(threadId)),
      ...reopened.messages(),
    ].flatMap(({ parts }) =>
      parts.flatMap((part) =>
        part.type === "tool-call" && part.id === toolCallId
          ? [{ ended: approvedCallEndingOf(part.output), state: part.state }]
          : [],
      ),
    );
    reopened.dispose();
    return outputs;
  };
  return {
    allow,
    allowIn,
    answerIn,
    call,
    endingOf,
    harness,
    received,
    threadId,
  };
};

const anonymized = { sendMode: CHAT_SEND_MODE.anonymized };

const waitingInputsOf = async (threadId: SafeId<"chatThread">) =>
  await fixture.testDb
    .select()
    .from(chatWaitingCallInputs)
    .where(eq(chatWaitingCallInputs.threadId, threadId));

describe("a value a connected service returned", () => {
  test("goes back to it as a whole argument, in its own spelling; a typed name does not", async () => {
    const { allow, call, harness, received, threadId } = createThread(
      await seedConnection(),
      () => ({
        person: RETURNED.toUpperCase(),
        note: `Seen by ${RETURNED}.`,
        id: 7,
      }),
    );
    const page = await harness.openWebClient(threadId);
    const first = call(READ, { query: "[PERSON_2]" });
    const second = call(READ, {
      count: 7,
      note: "About [PERSON_3]",
      parties: [{ name: "[PERSON_3]" }, { name: " [PERSON_3]" }],
      query: "[PERSON_3]",
    });
    harness.script(threadId, [first]);
    await page.sendUserMessage(
      Bun.randomUUIDv7(),
      `Look up ${TYPED}`,
      anonymized,
    );
    await allow(page, first, second);
    await allow(page, second, done);

    expect(received).toEqual([
      { query: "[PERSON_2]" },
      {
        count: 7,
        note: "About [PERSON_3]",
        parties: [{ name: RETURNED.toUpperCase() }, { name: " [PERSON_3]" }],
        query: RETURNED.toUpperCase(),
      },
    ]);
    page.dispose();
    await harness.close();
  });

  test("goes back in a later turn, and to no other account, address or connection", async () => {
    const connection = await seedConnection();
    const first = createThread(connection, () => ({ person: RETURNED }));
    const page = await first.harness.openWebClient(first.threadId);
    const read = first.call(READ, { query: "register" });
    first.harness.script(first.threadId, [read]);
    await page.sendUserMessage(Bun.randomUUIDv7(), "Who is it?", anonymized);
    await first.allow(page, read, done);
    page.dispose();
    await first.harness.close();

    const stored = await fixture.testDb
      .select()
      .from(chatPlaceholderOrigins)
      .where(eq(chatPlaceholderOrigins.threadId, first.threadId));
    expect(stored.map(({ value }) => value)).toEqual([RETURNED]);
    expect(JSON.stringify(stored)).not.toContain("secret-token");

    const sentWith = async (later: Connection) => {
      const next = createThread(later, () => ({}), first.threadId);
      const reopened = await next.harness.openWebClient(first.threadId);
      const again = next.call(READ, { query: "[PERSON_2]" });
      next.harness.script(first.threadId, [again]);
      await reopened.sendUserMessage(
        Bun.randomUUIDv7(),
        "Look again",
        anonymized,
      );
      await next.allow(reopened, again, done);
      reopened.dispose();
      await next.harness.close();
      return next.received;
    };
    expect(await sentWith(connection)).toEqual([{ query: RETURNED }]);
    for (const other of [
      { ...connection, account: "2" },
      { ...connection, url: "https://other.example.test/mcp" },
      await seedConnection(),
    ]) {
      expect(await sentWith(other)).toEqual([{ query: "[PERSON_2]" }]);
    }

    await fixture.testDb
      .delete(mcpUserConnections)
      .where(eq(mcpUserConnections.id, connection.userConnectionId));
    expect(
      await fixture.testDb.$count(
        chatPlaceholderOrigins,
        and(
          eq(chatPlaceholderOrigins.threadId, first.threadId),
          eq(chatPlaceholderOrigins.connectionId, connection.userConnectionId),
        ),
      ),
    ).toBe(0);
  });
});

test("a result reaches the model under its names where the connection is removed while the call runs", async () => {
  const connection = await seedConnection();
  const { allow, call, harness, received, threadId } = createThread(
    connection,
    async () => {
      await fixture.testDb
        .delete(mcpUserConnections)
        .where(eq(mcpUserConnections.id, connection.userConnectionId));
      return { person: RETURNED };
    },
  );
  const page = await harness.openWebClient(threadId);
  const write = call(WRITE, { query: "register" });
  harness.script(threadId, [write]);
  await page.sendUserMessage(Bun.randomUUIDv7(), "Enter it", anonymized);
  await allow(page, write, done);

  expect(received).toEqual([{ query: "register" }]);
  const sent = (harness.promptsOf(threadId).at(-1) ?? []).join("\n");
  expect(sent).toContain("[PERSON_2]");
  expect(sent).not.toContain(RETURNED);
  expect(sent).not.toContain("Failed to anonymize");
  const answer = await harness.lastAssistant(threadId);
  expect(answer.metadata?.turnOutcome).toEqual({ type: "completed" });
  expect(
    answer.parts.find(
      (part) => part.type === "tool-call" && part.id === write.toolCallId,
    ),
  ).toMatchObject({ state: "complete" });
  expect(
    await fixture.testDb.$count(
      chatPlaceholderOrigins,
      eq(chatPlaceholderOrigins.threadId, threadId),
    ),
  ).toBe(0);
  page.dispose();
  await harness.close();
});

describe("a text that is no value of a connected service", () => {
  test("a text written like a placeholder is none, also one the chat has", async () => {
    const { allow, call, harness, received, threadId } = createThread(
      await seedConnection(),
      () => ({ id: "[ITEM_1]", owner: "[PERSON_2]", person: RETURNED }),
    );
    const page = await harness.openWebClient(threadId);
    const first = call(READ, { query: "register" });
    const second = call(READ, { note: "[PERSON_2]", query: "[PERSON_3]" });
    harness.script(threadId, [first]);
    await page.sendUserMessage(
      Bun.randomUUIDv7(),
      `Look up ${TYPED}`,
      anonymized,
    );
    await allow(page, first, second);
    const stored = await fixture.testDb
      .select({
        label: chatPlaceholderOrigins.label,
        value: chatPlaceholderOrigins.value,
      })
      .from(chatPlaceholderOrigins)
      .where(eq(chatPlaceholderOrigins.threadId, threadId));
    expect(stored).toEqual([{ label: "PERSON", value: RETURNED }]);
    await allow(page, second, done);

    expect(received).toEqual([
      { query: "register" },
      { note: "[PERSON_2]", query: RETURNED },
    ]);
    page.dispose();
    await harness.close();
  });

  test.each([
    [
      "the message of a failed call",
      () => {
        throw new ChatToolError({
          kind: "invalid-input",
          message: `Nobody is called ${RETURNED}`,
        });
      },
    ],
    ["a placeholder it was sent", (input: unknown) => input],
  ])("%s gives it nothing back", async (_name, answer) => {
    const { allow, call, harness, received, threadId } = createThread(
      await seedConnection(),
      answer,
    );
    const page = await harness.openWebClient(threadId);
    const first = call(READ, { query: "[PERSON_2]" });
    const second = call(READ, { note: "[PERSON_3]", query: "[PERSON_2]" });
    harness.script(threadId, [first]);
    await page.sendUserMessage(
      Bun.randomUUIDv7(),
      `Look up ${TYPED}`,
      anonymized,
    );
    await allow(page, first, second);
    await allow(page, second, done);

    expect(received).toEqual([
      { query: "[PERSON_2]" },
      { note: "[PERSON_3]", query: "[PERSON_2]" },
    ]);
    expect(
      await fixture.testDb.$count(
        chatPlaceholderOrigins,
        eq(chatPlaceholderOrigins.threadId, threadId),
      ),
    ).toBe(0);
    page.dispose();
    await harness.close();
  });

  test("a result keeps no more of its values than the limit", async () => {
    const people = Array.from(
      { length: LIMITS.chatPlaceholderOriginsPerResultMax + 1 },
      (_, index) => `Osoba ${index}`,
    );
    const { allow, call, harness, threadId } = createThread(
      await seedConnection(),
      () => ({ people }),
    );
    const page = await harness.openWebClient(threadId);
    const read = call(READ, { query: "register" });
    harness.script(threadId, [read]);
    await page.sendUserMessage(Bun.randomUUIDv7(), "Who is there?", anonymized);
    await allow(page, read, done);

    expect(
      await fixture.testDb.$count(
        chatPlaceholderOrigins,
        eq(chatPlaceholderOrigins.threadId, threadId),
      ),
    ).toBe(LIMITS.chatPlaceholderOriginsPerResultMax);
    page.dispose();
    await harness.close();
  });
});

describe("a call to a connected service that asks first", () => {
  const askToWrite = async (connection: Connection) => {
    const thread = createThread(connection, () => ({ person: RETURNED }));
    const page = await thread.harness.openWebClient(thread.threadId);
    const write = thread.call(WRITE, {
      note: "[PERSON_2]",
      query: "[PERSON_3]",
    });
    const read = thread.call(READ, { query: "register" });
    thread.harness.script(thread.threadId, [read]);
    await page.sendUserMessage(
      Bun.randomUUIDv7(),
      `Enter what the register says for ${TYPED}`,
      anonymized,
    );
    await thread.allow(page, read, write);
    return { ...thread, page, write };
  };
  const shown = { note: "[PERSON_2]", query: RETURNED };

  test("sends exactly what was kept for its window, once", async () => {
    const { harness, page, received, threadId, write } = await askToWrite(
      await seedConnection(),
    );
    expect(received).toHaveLength(1);
    const waiting = (await waitingInputsOf(threadId)).filter(
      ({ state }) => state === "waiting",
    );
    expect(
      waiting.map(({ inputJson, toolCallId }) => ({
        input: JSON.parse(inputJson ?? "null") as unknown,
        toolCallId,
      })),
    ).toEqual([{ input: shown, toolCallId: write.toolCallId }]);

    harness.script(threadId, [done]);
    await page.approve(write.toolCallId, true);

    expect(received.slice(1)).toEqual([shown]);
    expect(await waitingInputsOf(threadId)).toEqual([]);
    page.dispose();
    await harness.close();
  });

  test("sends what the live card showed, once, when the second model asks", async () => {
    const { allow, call, harness, received, threadId } = createThread(
      await seedConnection(),
      () => ({ person: RETURNED }),
    );
    const page = await harness.openWebClient(threadId);
    const read = call(READ, { query: "register" });
    harness.script(threadId, [read]);
    await page.sendUserMessage(
      Bun.randomUUIDv7(),
      `Who does the register name for ${TYPED}?`,
      anonymized,
    );
    await allow(page, read, done);
    harness.takeModels(threadId);

    const write = call(WRITE, { note: "[PERSON_2]", query: "[PERSON_3]" });
    harness.script(threadId, [
      { finishReason: "stop", text: "", type: "text" },
      write,
    ]);
    await page.sendUserMessage(Bun.randomUUIDv7(), "Enter it", anonymized);
    expect(harness.takeModels(threadId)).toEqual([
      HARNESS_CHAT_MODEL_ID,
      HARNESS_SECOND_MODEL_ID,
    ]);
    expect(page.cards()).toMatchObject([
      { kind: "approval", toolCallId: write.toolCallId },
    ]);
    expect(
      (await waitingInputsOf(threadId)).map(({ inputJson, toolCallId }) => ({
        input: JSON.parse(inputJson ?? "null") as unknown,
        toolCallId,
      })),
    ).toEqual([{ input: shown, toolCallId: write.toolCallId }]);
    expect(received).toHaveLength(1);

    const exchanges = harness.recordThread(threadId);
    await allow(page, write, done);
    expect(page.takeErrors()).toEqual([]);
    expect(exchanges).toMatchObject([
      {
        request: { forwardedProps: { shownCallInputs: [write.toolCallId] } },
      },
    ]);
    expect(received.slice(1)).toEqual([shown]);
    expect(await waitingInputsOf(threadId)).toEqual([]);
    page.dispose();
    await harness.close();
  });

  test.each(["denied", "stopped"] as const)(
    "keeps nothing once it is %s",
    async (end) => {
      const { harness, page, received, threadId, write } = await askToWrite(
        await seedConnection(),
      );
      harness.script(threadId, [done]);
      if (end === "denied") {
        await page.approve(write.toolCallId, false);
      } else {
        const [waiting] = await waitingInputsOf(threadId);
        const stopped = await harness.stopTurn({
          threadId,
          turnId: waiting?.turnId ?? panic("The call waits in a turn"),
        });
        expect(stopped.status).toBe(200);
      }

      expect(received).toHaveLength(1);
      expect(await waitingInputsOf(threadId)).toEqual([]);
      page.dispose();
      await harness.close();
    },
  );

  const MODES = Object.values(CHAT_SEND_MODE);
  /** Asks for a write in `sendMode`, and says which calls keep an input. */
  const askIn = async (sendMode: ChatSendMode) => {
    const connection = await seedConnection();
    const thread = createThread(connection, () => ({}));
    const { call, harness, threadId } = thread;
    const page = await harness.openWebClient(threadId);
    const write = call(WRITE, { query: "register" });
    harness.script(threadId, [write]);
    await page.sendUserMessage(Bun.randomUUIDv7(), "Enter it", { sendMode });
    page.dispose();
    const keptCalls = async () =>
      (await waitingInputsOf(threadId)).flatMap(({ state, toolCallId }) =>
        state === "waiting" ? [toolCallId] : [],
      );
    const asked =
      sendMode === CHAT_SEND_MODE.anonymized ? [write.toolCallId] : [];
    expect(await keptCalls()).toEqual(asked);
    return { ...thread, asked, connection, keptCalls, write };
  };

  const NEXT = ["question", "approval", "connector call", "end"] as const;
  test.each(
    MODES.flatMap((asked) =>
      MODES.flatMap((answered) =>
        [true, false].flatMap((approved) =>
          NEXT.map((next) => ({ answered, approved, asked, next })),
        ),
      ),
    ),
  )(
    "keeps only what waits: asked $asked, answered $answered, allowed $approved, next $next",
    async ({ answered, approved, asked, next }) => {
      const { answerIn, call, harness, keptCalls, threadId, write } =
        await askIn(asked);
      const again = call(WRITE, { query: "second" });
      const steps = {
        question: call(ASK_USER_TOOL_NAME, QUESTION),
        approval: call(APPROVAL_TOOL_NAME, { name: "Harbourline" }),
        "connector call": again,
        end: done,
      } as const satisfies Record<(typeof NEXT)[number], unknown>;
      expect(
        await answerIn(answered, write, { approved, next: steps[next] }),
      ).toEqual({ status: "streamed" });

      const [turn] = await fixture.testDb
        .select({ settledAt: chatTurns.settledAt })
        .from(chatTurns)
        .where(eq(chatTurns.threadId, threadId));
      expect(turn?.settledAt === null).toBe(next !== "end");
      expect(await keptCalls()).toEqual(
        answered === CHAT_SEND_MODE.anonymized && next === "connector call"
          ? [again.toolCallId]
          : [],
      );
      const read = await harness.readWaitingCall(threadId, write.toolCallId);
      expect(await read.json()).toEqual({ type: "none" });
      await harness.close();
    },
  );

  test.each(
    MODES.flatMap((asked) =>
      [true, false].map((approved) => ({ approved, asked })),
    ),
  )(
    "waits unanswered while its service is not offered, and goes with its turn: asked $asked, allowed $approved",
    async ({ approved, asked: sendMode }) => {
      const { asked, connection, harness, keptCalls, threadId, write } =
        await askIn(sendMode);
      const later = createThread(connection, () => ({}), threadId, {
        offered: false,
      });
      expect(await later.answerIn(sendMode, write, { approved })).toMatchObject(
        { status: "rejected", rejection: { code: 400 } },
      );
      expect(await keptCalls()).toEqual(asked);

      const [turn] = await fixture.testDb
        .select({ id: chatTurns.id })
        .from(chatTurns)
        .where(eq(chatTurns.threadId, threadId));
      const stopped = await later.harness.stopTurn({
        threadId,
        turnId: turn?.id ?? panic("The call waits in a turn"),
      });
      expect(stopped.status).toBe(200);
      expect(await keptCalls()).toEqual([]);
      await later.harness.close();
      await harness.close();
    },
  );

  test.each(MODES)(
    "is asked under its own id where the model repeats the one of a denied call, in %s",
    async (sendMode) => {
      const { answerIn, call, harness, keptCalls, threadId, write } =
        await askIn(CHAT_SEND_MODE.anonymized);
      const repeated = {
        ...call(WRITE, { query: "second" }),
        toolCallId: write.toolCallId,
      };
      expect(
        await answerIn(sendMode, write, { approved: false, next: repeated }),
      ).toEqual({ status: "streamed" });

      const asked = await harness.lastAssistant(threadId);
      const { id } = pendingApprovalCallOf(asked.parts, WRITE);
      expect(id).not.toBe(write.toolCallId);
      const anonymizedNow = sendMode === CHAT_SEND_MODE.anonymized;
      expect(await keptCalls()).toEqual(anonymizedNow ? [id] : []);
      const readOf = async (toolCallId: string): Promise<unknown> =>
        await (await harness.readWaitingCall(threadId, toolCallId)).json();
      expect(await readOf(write.toolCallId)).toEqual({ type: "none" });
      expect(await readOf(id)).toMatchObject(
        anonymizedNow
          ? { type: "kept", input: { query: "second" } }
          : { type: "none" },
      );
      await harness.close();
    },
  );

  test("sends what was kept for its window when it is answered without anonymization", async () => {
    const { allowIn, harness, page, received, threadId, write } =
      await askToWrite(await seedConnection());
    page.dispose();
    await allowIn(CHAT_SEND_MODE.rawOverride, write);

    expect(received.slice(1)).toEqual([shown]);
    expect(await waitingInputsOf(threadId)).toEqual([]);
    await harness.close();
  });

  test.each(Object.values(CHAT_SEND_MODE))(
    "is not made again in %s once it went out, and may have been done",
    async (sendMode) => {
      const { allowIn, endingOf, harness, page, received, threadId, write } =
        await askToWrite(await seedConnection());
      page.dispose();
      await fixture.testDb
        .update(chatWaitingCallInputs)
        .set({ inputJson: null, state: "taken" })
        .where(eq(chatWaitingCallInputs.threadId, threadId));
      await allowIn(sendMode, write);

      expect(received).toHaveLength(1);
      const ending = { ended: "may-have-started", state: "error" } as const;
      expect(await endingOf(write)).toEqual([ending, ending]);
      await harness.close();
    },
  );

  describe("asked without anonymization", () => {
    const written = { note: TYPED, query: RETURNED };
    const askPlainly = async () => {
      const thread = createThread(await seedConnection(), () => ({}));
      const page = await thread.harness.openWebClient(thread.threadId);
      const write = thread.call(WRITE, written);
      thread.harness.script(thread.threadId, [write]);
      await page.sendUserMessage(Bun.randomUUIDv7(), `Enter ${TYPED}`);
      return { ...thread, page, write };
    };

    test("sends what the conversation shows", async () => {
      const { allow, harness, page, received, write } = await askPlainly();
      await allow(page, write, done);
      expect(received).toEqual([written]);
      page.dispose();
      await harness.close();
    });

    test("sends what the conversation shows only to a window that showed nothing else", async () => {
      const { answerIn, endingOf, harness, page, received, write } =
        await askPlainly();
      page.dispose();
      expect(
        await answerIn(CHAT_SEND_MODE.rawOverride, write, { shows: true }),
      ).toEqual({ status: "streamed" });
      expect(received).toEqual([]);
      expect(await endingOf(write)).toEqual([
        { ended: "not-started", state: "error" },
        { ended: "not-started", state: "error" },
      ]);
      await harness.close();
    });

    test("is not made once the chat is anonymized", async () => {
      const { allowIn, harness, page, received, threadId, write } =
        await askPlainly();
      page.dispose();
      await allowIn(CHAT_SEND_MODE.anonymized, write);

      expect(received).toEqual([]);
      const messages = await harness.readThreadMessages(threadId);
      expect(JSON.stringify(messages.at(-1)?.parts)).toContain(
        "This call was not made",
      );
      await harness.close();
    });
  });

  test("keeps nothing and shows no error when its turn is stopped while it runs", async () => {
    let stop = async () => await Promise.resolve();
    const { call, harness, received, threadId } = createThread(
      await seedConnection(),
      async () => {
        await stop();
        return { person: RETURNED };
      },
    );
    stop = async () => {
      const [turn] = await fixture.testDb
        .select({ id: chatTurns.id })
        .from(chatTurns)
        .where(eq(chatTurns.threadId, threadId));
      const stopped = await harness.stopTurn({
        threadId,
        turnId: turn?.id ?? panic("The turn runs"),
      });
      expect(stopped.status).toBe(200);
    };
    const page = await harness.openWebClient(threadId);
    const read = call(READ, { query: "register" });
    harness.script(threadId, [read]);
    await page.sendUserMessage(Bun.randomUUIDv7(), "Enter it", anonymized);
    harness.script(threadId, [call(WRITE, { query: "[PERSON_2]" })]);
    await page.approve(read.toolCallId, true);

    expect(received).toHaveLength(1);
    expect(await waitingInputsOf(threadId)).toEqual([]);
    expect(page.takeErrors()).toEqual([]);
    page.dispose();
    await harness.close();
  });

  describe("with nothing kept for it", () => {
    const askWithNothingKept = async () => {
      const thread = await askToWrite(await seedConnection());
      await fixture.testDb
        .delete(chatWaitingCallInputs)
        .where(eq(chatWaitingCallInputs.threadId, thread.threadId));
      return thread;
    };

    test("is not made once allowed, says so live and stored, and can be asked again", async () => {
      const {
        allow,
        call,
        endingOf,
        harness,
        page,
        received,
        threadId,
        write,
      } = await askWithNothingKept();
      const again = call(WRITE, { note: "[PERSON_2]", query: "[PERSON_3]" });
      await allow(page, write, again);

      expect(received).toHaveLength(1);
      const live = page
        .messages()
        .flatMap(({ parts }) => parts)
        .find(
          (part) => part.type === "tool-call" && part.id === write.toolCallId,
        );
      expect(
        live?.type === "tool-call" && approvedCallEndingOf(live.output),
      ).toBe("not-started");
      expect(await endingOf(write)).toEqual([
        { ended: "not-started", state: "error" },
        { ended: "not-started", state: "error" },
      ]);

      harness.script(threadId, [done]);
      await page.approve(again.toolCallId, true);
      expect(received.slice(1)).toEqual([shown]);
      expect(page.takeErrors()).toEqual([]);
      page.dispose();
      await harness.close();
    });

    test("is refused with other arguments and can then be denied", async () => {
      const { answerIn, harness, page, received, threadId, write } =
        await askWithNothingKept();
      page.dispose();
      expect(
        await answerIn(CHAT_SEND_MODE.anonymized, write, {
          input: { query: "Harbourline" },
        }),
      ).toMatchObject({ status: "rejected", rejection: { code: 400 } });
      expect(
        await answerIn(CHAT_SEND_MODE.anonymized, write, { approved: false }),
      ).toEqual({ status: "streamed" });

      expect(received).toHaveLength(1);
      const reopened = await harness.openWebClient(threadId);
      harness.script(threadId, [done]);
      await reopened.sendUserMessage(Bun.randomUUIDv7(), "Go on", anonymized);
      expect(reopened.takeErrors()).toEqual([]);
      reopened.dispose();
      await harness.close();
    });

    test.each(Object.values(CHAT_SEND_MODE))(
      "is not made in %s when its window showed something kept",
      async (sendMode) => {
        const { answerIn, endingOf, harness, page, received, write } =
          await askWithNothingKept();
        page.dispose();
        expect(await answerIn(sendMode, write, { shows: true })).toEqual({
          status: "streamed",
        });

        expect(received).toHaveLength(1);
        expect(await endingOf(write)).toEqual([
          { ended: "not-started", state: "error" },
          { ended: "not-started", state: "error" },
        ]);
        await harness.close();
      },
    );
  });

  test("is not made when what it was shown to send belongs to another account", async () => {
    const { harness, page, received, threadId, write } = await askToWrite(
      await seedConnection(),
    );
    const [row] = await waitingInputsOf(threadId);
    await fixture.testDb
      .update(chatWaitingCallInputs)
      .set({ sourceKey: "another account" })
      .where(
        eq(
          chatWaitingCallInputs.turnId,
          row?.turnId ?? panic("The call waits with its arguments"),
        ),
      );
    harness.script(threadId, [done]);
    await page.approve(write.toolCallId, true);

    expect(received).toHaveLength(1);
    const messages = await harness.readThreadMessages(threadId);
    expect(JSON.stringify(messages.at(-1)?.parts)).toContain(
      "This call was not made",
    );
    page.dispose();
    await harness.close();
  });
});
