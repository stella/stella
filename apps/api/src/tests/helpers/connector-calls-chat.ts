import { toolDefinition } from "@tanstack/ai";
import { panic, Result } from "better-result";
import { afterAll, expect } from "bun:test";
import { eq, inArray } from "drizzle-orm";
import * as v from "valibot";

import { CHAT_SEND_MODE } from "@stll/anonymize-chat";
import type { ChatSendMode } from "@stll/anonymize-chat";
import { approvedCallEndingOf } from "@stll/api-contract/chat-approved-call";
import { createTestState } from "@stll/test-state";

import {
  chatThreads,
  chatTurns,
  chatWaitingCallInputs,
  mcpConnectors,
  mcpUserConnections,
} from "@/api/db/schema";
import { createScopedDb } from "@/api/db/scoped";
import { env } from "@/api/env";
import { toTanStackToolSchema } from "@/api/handlers/chat/tools/tanstack-tool-schema";
import { createSafeId, toSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import type { anonymizeTextFields } from "@/api/mcp/anonymization";
import { createApprovalHarness } from "@/api/tests/helpers/chat-approval-harness";
import { installScriptedProvider } from "@/api/tests/helpers/chat-scripted-provider";
import { driverScopedDb } from "@/api/tests/helpers/test-transaction";
import { toSafeDbMock } from "@/api/tests/scoped-db-mock";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";

// The prompt names `[PERSON_1]` as an example, so the first person of a chat is
// `[PERSON_2]`.
export const TYPED = "Tomáš Vrbický";
export const RETURNED = "Klára Hollensteiner";
export const READ = "mcp__registry__read";
export const WRITE = "mcp__registry__write";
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

type ApprovalCall = Parameters<
  ReturnType<typeof createApprovalHarness>["approveContext"]
>[0]["call"];

export type Connection = {
  account: string;
  url: string;
  userConnectionId: SafeId<"mcpUserConnection">;
};

const inputSchema = toTanStackToolSchema(
  v.object({
    count: v.optional(v.number()),
    note: v.optional(v.string()),
    parties: v.optional(v.array(v.object({ name: v.string() }))),
    query: v.string(),
  }),
);

export const done = {
  finishReason: "stop",
  text: "Done.",
  type: "text",
} as const;
/** What the tests of a call that waits are about. */
export const TITLE = "a call to a connected service that asks first";
/** What the window of the write `askToWrite` leaves waiting shows. */
export const SHOWN = { note: "[PERSON_2]", query: RETURNED };
export const anonymized = { sendMode: CHAT_SEND_MODE.anonymized };

/** The chats whose turns call a connected service, for the test file `file`,
 *  which calls this once at module scope. */
export const registerConnectorCalls = (file: string) => {
  const testState = createTestState({ file, config: env });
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

  const seedConnection = async (): Promise<Connection> => {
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

  const waitingInputsOf = async (threadId: SafeId<"chatThread">) =>
    await fixture.testDb
      .select()
      .from(chatWaitingCallInputs)
      .where(eq(chatWaitingCallInputs.threadId, threadId));

  /** A read answered with a name, then a write that names it and waits. */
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

  return {
    askToWrite,
    createThread,
    database: () => fixture.testDb,
    seedConnection,
    waitingInputsOf,
  };
};
