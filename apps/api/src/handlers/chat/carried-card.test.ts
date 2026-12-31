import { chat, EventType, StreamProcessor, toolDefinition } from "@tanstack/ai";
import type { AnyTool, StreamChunk, UIMessage } from "@tanstack/ai";
import { panic, Result } from "better-result";
import { describe, expect, test } from "bun:test";
import * as v from "valibot";

import { SHOW_APP_TOOL_NAME } from "@stll/api-contract/stella-mcp-app";
import { VISUAL_PREVIEW_TOOL_NAME } from "@stll/api-contract/visual-preview";

import {
  ensureAssistantMessageStart,
  remapOutgoingMessageIds,
} from "@/api/handlers/chat/stream-message-identity";
import {
  createShowAppTool,
  createTurnAppLedger,
} from "@/api/handlers/chat/tools/show-app-tool";
import { createShowVisualTools } from "@/api/handlers/chat/tools/show-visual-tools";
import { toTanStackToolSchema } from "@/api/handlers/chat/tools/tanstack-tool-schema";
import { createVisualResourceOrigin } from "@/api/handlers/visual-sandbox/resource-origin";
import { createSafeId, toSafeId } from "@/api/lib/branded-types";
import { createStreamMessageCapture } from "@/api/lib/chat/stream-message-capture";
import { VisualPreviewError } from "@/api/lib/visual-preview";
import { createScriptedTextAdapter } from "@/api/tests/helpers/chat-round-trip";

// A response asks for approval and then for a card. The card's call waits
// with the approval, so it runs in the request that answers it, whose stream
// never opens the call. Its card still belongs to the turn's answer, in the
// copy the server stores and on the page alike.

const ANSWER_ID = toSafeId<"chatMessage">(
  "11111111-1111-4111-8111-111111111111",
);
const APPROVAL_CALL_ID = "call-approval";
const CARD_CALL_ID = "call-card";
const THREAD_ID = "thread-carried-card";

const callOf = (
  toolCallId: string,
  toolName: string,
  input: Record<string, unknown>,
) =>
  ({
    arguments: JSON.stringify(input),
    input,
    toolCallId,
    toolName,
    type: "tool-call",
  }) as const;

const approvalTool = toolDefinition({
  description: "Deletes a document",
  inputSchema: toTanStackToolSchema(v.object({})),
  name: "delete-document",
  needsApproval: true,
}).server(() => ({ deleted: true }));

type CardTool = { input: Record<string, unknown>; name: string; tool: AnyTool };

/** Every way a tool of a cloud turn shows a card. */
const CARD_TOOLS = {
  show_visual: () => ({
    input: {
      data: {},
      html: "<!doctype html><title>Chart</title><p>Chart</p>",
      title: "Chart",
    },
    name: VISUAL_PREVIEW_TOOL_NAME,
    tool: createShowVisualTools({
      origin: createVisualResourceOrigin(),
      preview: async () =>
        await Promise.resolve(
          Result.err(
            new VisualPreviewError({
              code: "not-configured",
              message: "Preview is not configured",
            }),
          ),
        ),
      store: async (visual) =>
        await Promise.resolve(
          Result.ok({
            document: visual.html,
            fileId: createSafeId<"userFile">(),
          }),
        ),
    })[VISUAL_PREVIEW_TOOL_NAME],
  }),
  show_app: () => {
    const ledger = createTurnAppLedger({
      stored: [],
      readAgain: () => panic("This request holds its reads"),
    });
    const appId =
      ledger.record({
        call: {
          input: { query: "unfair dismissal" },
          result: { structuredContent: { results: [] } },
        },
        toolName: "search_case_law",
      }) ?? panic("The turn did not keep its read");
    return {
      input: { app_id: appId },
      name: SHOW_APP_TOOL_NAME,
      tool: createShowAppTool({
        ledger,
        origin: createVisualResourceOrigin(),
      })[SHOW_APP_TOOL_NAME],
    };
  },
  "a connector's app": () => {
    const uri = "ui://connector/card";
    return {
      input: {},
      name: "mcp__connector__card",
      tool: {
        ...toolDefinition({
          description: "Shows a connector's card",
          inputSchema: toTanStackToolSchema(v.object({})),
          name: "mcp__connector__card",
        }).server(() => ({ shown: true })),
        // As the MCP client describes a tool that links an app.
        metadata: {
          mcp: {
            readResource: async () =>
              await Promise.resolve({
                contents: [
                  {
                    mimeType: "text/html;profile=mcp-app",
                    text: "<p>Card</p>",
                    uri,
                  },
                ],
              }),
            serverId: "connector",
            serverToolName: "card",
            uiResourceUri: uri,
          },
        },
      },
    };
  },
} as const satisfies Record<string, () => CardTool>;

/** A run's chunks as the chat route hands them on. */
const servedChunks = async (
  source: AsyncIterable<StreamChunk>,
): Promise<StreamChunk[]> => {
  const chunks: StreamChunk[] = [];
  for await (const chunk of ensureAssistantMessageStart({
    getOrCreateMessageId: () => ANSWER_ID,
    source: remapOutgoingMessageIds({ mapMessageId: () => ANSWER_ID, source }),
  })) {
    chunks.push(chunk);
  }
  return chunks;
};

const cardsOf = (messages: readonly UIMessage[]) =>
  messages.flatMap(({ id, parts }) =>
    parts.flatMap((part) =>
      part.type === "ui-resource" ? [{ messageId: id, part }] : [],
    ),
  );

describe.each(Object.entries(CARD_TOOLS))(
  "the card of %s called beside an approval",
  (_name, createCard) => {
    test.each([{ approved: true }, { approved: false }])(
      "is stored and shown once the approval is answered: %p",
      async ({ approved }) => {
        const card = createCard();
        const tools = [approvalTool, card.tool];
        const question: UIMessage = {
          id: "question",
          parts: [{ content: "Delete it and show me", type: "text" }],
          role: "user",
        };

        const page = new StreamProcessor({ initialMessages: [question] });
        const asked = await servedChunks(
          chat({
            adapter: createScriptedTextAdapter([
              {
                toolCalls: [
                  callOf(APPROVAL_CALL_ID, approvalTool.name, {}),
                  callOf(CARD_CALL_ID, card.name, card.input),
                ],
                type: "step",
              },
            ]),
            messages: [question],
            runId: "run-asked",
            threadId: THREAD_ID,
            // As a chat turn runs its calls.
            toolExecution: "sequential",
            tools,
          }),
        );
        for (const chunk of asked) {
          page.processChunk(chunk);
        }
        page.finalizeStream();
        // The fixture reaches the case: the card's call waits unanswered.
        expect(cardsOf(page.getMessages())).toEqual([]);
        const interrupts = asked.flatMap((chunk) =>
          chunk.type === EventType.RUN_FINISHED &&
          chunk.outcome?.type === "interrupt"
            ? chunk.outcome.interrupts
            : [],
        );
        expect(interrupts).toHaveLength(1);

        const waiting = structuredClone(page.getMessages()).map((message) => ({
          ...message,
          parts: message.parts.map((part) =>
            part.type === "tool-call" && part.approval !== undefined
              ? {
                  ...part,
                  approval: { ...part.approval, approved },
                  state: "approval-responded" as const,
                }
              : part,
          ),
        }));
        const reopened = new StreamProcessor({ initialMessages: waiting });
        const stored = createStreamMessageCapture({
          capture: (message) => message,
          initialMessages: structuredClone(waiting),
        });
        const answered = await servedChunks(
          chat({
            adapter: createScriptedTextAdapter([
              { finishReason: "stop", text: "Done.", type: "text" },
            ]),
            messages: waiting,
            parentRunId: "run-asked",
            resume: interrupts.map(({ id }) => ({
              interruptId: id,
              payload: { approved },
              status: "resolved" as const,
            })),
            runId: "run-answered",
            threadId: THREAD_ID,
            toolExecution: "sequential",
            tools,
          }),
        );
        for (const chunk of answered) {
          reopened.processChunk(chunk);
          stored.processor.processChunk(chunk);
        }
        reopened.finalizeStream();
        stored.processor.finalizeStream();

        const shown = cardsOf(reopened.getMessages());
        expect(shown).toMatchObject([
          { messageId: ANSWER_ID, part: { toolCallId: CARD_CALL_ID } },
        ]);
        const message = stored.message() ?? panic("The answer never ended");
        expect(cardsOf([message])).toEqual(shown);
      },
    );
  },
);
