import { Result } from "better-result";
import { afterAll, describe, expect, test } from "bun:test";
import { eq, inArray } from "drizzle-orm";

import { CHAT_SEND_MODE } from "@stll/anonymize-chat";
import { createTestState } from "@stll/test-state";

import { chatThreads, templates } from "@/api/db/schema";
import { createScopedDb } from "@/api/db/scoped";
import { env } from "@/api/env";
import { ASK_USER_TOOL_NAME } from "@/api/handlers/chat/tools/native-chat-tool-names";
import { toSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import type { anonymizeTextFields } from "@/api/mcp/anonymization";
import {
  createApprovalHarness,
  PLAIN_TOOL_ARGUMENTS,
  PLAIN_TOOL_NAME,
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
const templateId = toSafeId<"template">(Bun.randomUUIDv7());

testState.beforeAll(async () => {
  fixture = await getRlsFixture();
});

afterAll(async () => {
  if (seededThreads.length > 0) {
    await fixture.testDb
      .delete(chatThreads)
      .where(inArray(chatThreads.id, seededThreads));
  }
  await fixture.testDb.delete(templates).where(eq(templates.id, templateId));
  await releaseRlsFixture();
});

const ADDRESS = "tomas.vrbicky@harbourline.example";
const PLACEHOLDER = "[EMAIL_ADDRESS_1]";
/** The placeholder as Markdown may write it. */
const ESCAPED_SPELLINGS = [
  String.raw`\[EMAIL\_ADDRESS\_1\]`,
  String.raw`[EMAIL\_ADDRESS\_1]`,
  String.raw`\[EMAIL_ADDRESS_1\]`,
];
const anonymized = { sendMode: CHAT_SEND_MODE.anonymized };
const answer = (text: string) =>
  ({ finishReason: "stop", text, type: "text" }) as const;

const createThread = (boundaryAnonymizer?: typeof anonymizeTextFields) => {
  const { ids, testDb } = fixture;
  const scopedDb = driverScopedDb(
    createScopedDb(testDb, [ids.wsA1, ids.wsA2], ids.orgA, ids.userA1),
  );
  const model = installScriptedProvider({ testState });
  const harness = createApprovalHarness({
    boundaryAnonymizer,
    ids,
    model,
    safeDb: toSafeDbMock(scopedDb),
    scopedDb,
    testDb,
  });
  const threadId = toSafeId<"chatThread">(Bun.randomUUIDv7());
  seededThreads.push(threadId);
  /** Sends `text` from a page that has just loaded the thread. */
  const send = async (
    text: string,
    ...steps: Parameters<typeof harness.script>[1]
  ) => {
    const page = await harness.openWebClient(threadId);
    harness.script(threadId, steps);
    await page.sendUserMessage(Bun.randomUUIDv7(), text, anonymized);
    page.dispose();
  };
  return { harness, prompts: () => model.promptsOf(threadId), send, threadId };
};

describe("a value named in several turns of an anonymized chat", () => {
  test("has one placeholder in every request, in messages and in tool results", async () => {
    // Recognises the address in the first request only.
    let requestsRecognised = 1;
    const { harness, prompts, send } = createThread(async ({ fields }) => {
      const recognised =
        requestsRecognised > 0 &&
        fields.some((field) => field.includes(ADDRESS));
      requestsRecognised -= recognised ? 1 : 0;
      return await Promise.resolve(
        Result.ok({
          entityCount: recognised ? 1 : 0,
          fields: recognised
            ? fields.map((field) =>
                field.replaceAll(ADDRESS, () => PLACEHOLDER),
              )
            : fields,
          redactionMap: new Map(recognised ? [[PLACEHOLDER, ADDRESS]] : []),
        }),
      );
    });

    await send(`Write to ${ADDRESS}`, answer(`I wrote to ${PLACEHOLDER}.`));
    await fixture.testDb.insert(templates).values({
      id: templateId,
      organizationId: fixture.ids.orgA,
      createdBy: fixture.ids.userA1,
      name: `Letter to ${ADDRESS}`,
      fileName: "letter.docx",
      s3Key: `${fixture.ids.orgA}/templates/${templateId}.docx`,
      sizeBytes: 1,
    });
    await send(
      "Which templates are there?",
      {
        type: "tool-call",
        toolCallId: "call-list",
        toolName: PLAIN_TOOL_NAME,
        arguments: PLAIN_TOOL_ARGUMENTS,
      },
      answer("One letter."),
    );
    await send("Thank you", answer("You are welcome."));

    expect(prompts()).toHaveLength(4);
    for (const prompt of prompts()) {
      const sent = prompt.join("\n");
      expect(sent).not.toContain(ADDRESS);
      expect(sent).toContain(`Write to ${PLACEHOLDER}`);
      expect(sent).not.toContain("[EMAIL_ADDRESS_2]");
    }
    // The step after the call reads its result, and so does the next turn.
    for (const prompt of prompts().slice(-2)) {
      const results = prompt.filter((message) =>
        message.includes('"role":"tool"'),
      );
      expect(results).toHaveLength(1);
      expect(results.at(0)).toContain(`Letter to ${PLACEHOLDER}`);
    }
    await harness.close();
  });

  test("keeps its placeholder after a message that asks about it", async () => {
    const { harness, prompts, send, threadId } = createThread();

    await send(`Write to ${ADDRESS}`, answer(`I wrote to ${PLACEHOLDER}.`));
    await send(
      `What does ${PLACEHOLDER} mean?`,
      answer(`It is a label; I wrote to ${PLACEHOLDER}.`),
    );
    await send("Thank you", answer("You are welcome."));

    for (const prompt of prompts().slice(1)) {
      const sent = prompt.join("\n");
      expect(sent).toContain(`Write to ${PLACEHOLDER}`);
      expect(sent).not.toContain("[EMAIL_ADDRESS_2]");
      expect(sent).not.toContain(ADDRESS);
    }
    const rows = await harness.readThreadMessages(threadId);
    expect(JSON.stringify(rows.at(3)?.parts)).toContain(
      `It is a label; I wrote to ${ADDRESS}.`,
    );
    await harness.close();
  });

  test("is found by a call that names it without brackets after an answer did", async () => {
    const { harness, send, threadId } = createThread();
    const bare = PLACEHOLDER.slice(1, -1);

    await send(`Write to ${ADDRESS}`, answer(`I wrote to ${bare}.`));
    await send("Write again", {
      type: "tool-call",
      toolCallId: "call-ask",
      toolName: ASK_USER_TOOL_NAME,
      arguments: JSON.stringify({
        analysis: "One address.",
        questions: [{ question: `Is it ${bare}?`, reason: "To be sure." }],
      }),
    });

    const rows = await harness.readThreadMessages(threadId);
    expect(JSON.stringify(rows.at(1)?.parts)).toContain(`I wrote to ${bare}.`);
    expect(JSON.stringify(rows.at(3)?.parts)).toContain(`Is it ${ADDRESS}?`);
    await harness.close();
  });

  test.each([
    { sent: "in one piece", piecesOf: (text: string) => [text] },
    { sent: "in small pieces", piecesOf: (text: string) => Array.from(text) },
  ])(
    "is read in an answer that escapes its placeholder, sent $sent",
    async ({ piecesOf }) => {
      const { harness, send, threadId } = createThread();
      await send(`Write to ${ADDRESS}`, answer("Done."));

      for (const spelling of ESCAPED_SPELLINGS) {
        await send("Who was it?", {
          type: "step",
          textChunks: piecesOf(`It went to ${spelling}.`),
          text: `It went to ${spelling}.`,
          toolCalls: [],
        });
      }

      const rows = await harness.readThreadMessages(threadId);
      const answers = rows
        .slice(2)
        .filter(({ role }) => role === "assistant")
        .map(({ parts }) => parts);
      expect(answers).toHaveLength(ESCAPED_SPELLINGS.length);
      for (const parts of answers) {
        expect(parts).toContainEqual(
          expect.objectContaining({ content: `It went to ${ADDRESS}.` }),
        );
      }
      await harness.close();
    },
  );

  test.each(ESCAPED_SPELLINGS)(
    "is found by a call that writes its placeholder as %s",
    async (spelling) => {
      const { harness, send, threadId } = createThread();
      await send(`Write to ${ADDRESS}`, answer("Done."));
      await send("Write again", {
        type: "tool-call",
        toolCallId: "call-ask",
        toolName: ASK_USER_TOOL_NAME,
        arguments: JSON.stringify({
          analysis: "One address.",
          questions: [{ question: `Is it ${spelling}?`, reason: "To know." }],
        }),
      });

      const rows = await harness.readThreadMessages(threadId);
      const asked = JSON.stringify(rows.at(3)?.parts);
      expect(asked).toContain(`Is it ${ADDRESS}?`);
      expect(asked).not.toContain("EMAIL");
      await harness.close();
    },
  );

  test("leaves the field names of an answer to a question as they are", async () => {
    // The thread knows a value spelled like a field of the answer.
    const { harness, prompts, threadId } = createThread(async ({ fields }) => {
      const recognised = fields.includes("answers");
      return await Promise.resolve(
        Result.ok({
          entityCount: recognised ? 1 : 0,
          fields: fields.map((field) =>
            field === "answers" ? "[PERSON_1]" : field,
          ),
          redactionMap: new Map(recognised ? [["[PERSON_1]", "answers"]] : []),
        }),
      );
    });
    const question = "Which list?";
    const page = await harness.openWebClient(threadId);
    harness.script(threadId, [
      {
        type: "tool-call",
        toolCallId: "call-ask",
        toolName: ASK_USER_TOOL_NAME,
        arguments: JSON.stringify({
          analysis: "Two lists.",
          questions: [{ question, reason: "To pick one." }],
        }),
      },
    ]);
    await page.sendUserMessage(Bun.randomUUIDv7(), "answers", anonymized);
    harness.script(threadId, [answer("Thank you.")]);
    await page.answer("call-ask", {
      answers: [{ question, answer: "answers" }],
    });
    page.dispose();

    expect(prompts()).toHaveLength(2);
    const result = prompts()
      .at(1)
      ?.find((message) => message.includes('"role":"tool"'));
    expect(result).toContain("answers");
    // The value itself is prepared, as it is in the member's message.
    const placeholder = /\[PERSON_\d+\]/u.exec(result ?? "")?.at(0);
    expect(placeholder).toBeDefined();
    expect(prompts().at(1)?.at(0)).toContain(String(placeholder));
    expect(result).toContain(question);
    await harness.close();
  });
});
