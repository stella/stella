import { EventType } from "@tanstack/ai";
import type {
  AdapterYieldChunk,
  AnyTextAdapter,
  ContentPart,
  ModelMessage,
  TextPart,
  TokenUsage,
} from "@tanstack/ai";
import { panic } from "better-result";
import * as v from "valibot";

import {
  MOCK_CHAT_PROMPT,
  MOCK_CHAT_REPLY,
} from "@stll/api-contract/chat-mock-prompts";
import {
  REQUEST_SECRET_TOOL_NAME,
  requestSecretInputSchema,
} from "@stll/api-contract/chat-secret";
import type { RequestSecretInput } from "@stll/api-contract/chat-secret";
import { FOLIO_AGENT_TOOL_NAMES } from "@stll/folio-agents";
import { Temporal } from "@stll/time";

import { isMockAI } from "@/api/consts";
import {
  mockAiCancellationChunks,
  mockAiCancellationSignal,
  mockAiContinuousChunks,
} from "@/api/dev/mock-ai-cancellation";
import { answerMockTranslation } from "@/api/dev/mock-ai-document-translation";
import {
  mockClaimGrades,
  mockExtractedClaims,
} from "@/api/dev/mock-ai-list-verification";
import {
  mockBlindTestCauses,
  mockBlindTestMatching,
  mockBlindTestPoints,
  mockBlindTestTurn,
} from "@/api/dev/mock-ai-skill-blind-tests";
import { mockSkillFileMove } from "@/api/dev/mock-ai-skill-files";
import {
  mockAiStreamKindChunks,
  mockAiStreamKindOf,
} from "@/api/dev/mock-ai-stream-kinds";
import { env } from "@/api/env";
import {
  ASK_USER_TOOL_NAME,
  COUNTERPARTY_CHECK_TOOL_NAME,
} from "@/api/handlers/chat/tools/native-chat-tool-names";
import { logger } from "@/api/lib/observability/logger";
import { registerTanStackMockTextAdapterFactory } from "@/api/lib/tanstack-ai-models";
import { generateBatchMock } from "@/api/lib/workflow/generate-batch-mock";
import { registerBatchGenerator } from "@/api/lib/workflow/generate-batch-provider";

// Dev/test-only preload: wired via the api `dev` script's `--preload`, never
// imported from `src/server.ts`. Registering the mock generator here
// (rather than referencing it from the production handlers) keeps
// `generate-batch-mock` out of the production build, including
// the compiled binary and the knip `--production` graph.
//
// Who the mock answers (`mockAnswersRequest` in lib/tanstack-ai-models.ts):
// with `USE_MOCK_AI="true"` it answers every request that would run on the
// deployment's own provider, and an organization that configured its own AI
// key gets its real provider instead, so a key the user entered is never
// silently answered by canned text. `USE_MOCK_AI="force"` mocks every request,
// keys included, for runs that must stay deterministic whatever the database
// holds (the scripted chat tests; a capture run against a database whose
// seeded organization has a key). The e2e stack seeds no organization key, so
// "true" keeps it on the mock. The web marks the composer while the mock
// answers the active organization (`mockAnswers` on
// `GET /organization-settings/ai-availability`), outside the reply text.

// The reply every mocked chat turn streams. It carries no "mock"/"stub"
// scaffolding prefix on purpose: the marketing captures film this text
// verbatim whenever a scene sends a live message, so it has to read like a
// plausible answer. Nothing asserts on the string — the chat specs key on the
// assistant message's rendered affordances (its Copy/Retry actions) instead,
// which is what actually proves a reply painted. The "Mock AI" composer badge
// is the visible signal that the model is stubbed; captures hide it as dev
// chrome (`data-dev-chrome`).

const CONSULT_WORKER_SYSTEM_MARKER =
  "You are one independent reviewer in a multi-model consultation.";
const CONSULT_SYNTHESIS_SYSTEM_MARKER =
  "You are synthesizing independent answers from multiple models for the user's latest question.";
const CONSULT_LIVE_PREVIEW_DELAY_MS = 500;
const CONSULT_FAILING_WORKER_DELAY_MS = 150;
const CONSULT_SEEN_RUNS_LIMIT = 64;
const consultSucceedingWorkerByPrompt = new Map<string, string>();

const isFirstConsultWorkerForPrompt = (
  promptKey: string,
  modelId: string,
): boolean => {
  const existing = consultSucceedingWorkerByPrompt.get(promptKey);
  if (existing !== undefined) {
    return existing === modelId;
  }
  if (consultSucceedingWorkerByPrompt.size >= CONSULT_SEEN_RUNS_LIMIT) {
    const oldestKey = consultSucceedingWorkerByPrompt.keys().next().value;
    if (oldestKey !== undefined) {
      consultSucceedingWorkerByPrompt.delete(oldestKey);
    }
  }
  consultSucceedingWorkerByPrompt.set(promptKey, modelId);
  return true;
};

const extractSystemText = (
  systemPrompts: readonly (string | { readonly content: string })[] | undefined,
): string => {
  if (systemPrompts === undefined) {
    return "";
  }
  return systemPrompts
    .map((entry) => (typeof entry === "string" ? entry : entry.content))
    .join("\n");
};

async function* consultPartialFailureChunks({
  latestUserText,
  systemText,
  messageId,
  model,
  runId,
  threadId,
  timestamp,
}: {
  latestUserText: string;
  systemText: string;
  messageId: string;
  model: string;
  runId: string;
  threadId: string;
  timestamp: number;
}): AsyncGenerator<AdapterYieldChunk, boolean> {
  if (systemText.includes(CONSULT_WORKER_SYSTEM_MARKER)) {
    if (isFirstConsultWorkerForPrompt(latestUserText, model)) {
      yield {
        type: EventType.TEXT_MESSAGE_START,
        messageId,
        role: "assistant",
        model,
        timestamp,
      } satisfies AdapterYieldChunk;
      yield {
        type: EventType.TEXT_MESSAGE_CONTENT,
        messageId,
        delta: "Live preview from consulted model. ",
        model,
        timestamp,
      } satisfies AdapterYieldChunk;
      await Bun.sleep(CONSULT_LIVE_PREVIEW_DELAY_MS);
      yield {
        type: EventType.TEXT_MESSAGE_CONTENT,
        messageId,
        delta: "Final consulted analysis.",
        model,
        timestamp,
      } satisfies AdapterYieldChunk;
      yield {
        type: EventType.TEXT_MESSAGE_END,
        messageId,
        model,
        timestamp,
      } satisfies AdapterYieldChunk;
    } else {
      await Bun.sleep(CONSULT_FAILING_WORKER_DELAY_MS);
    }
    yield {
      type: EventType.RUN_FINISHED,
      runId,
      threadId,
      model,
      timestamp,
      finishReason: "stop",
      usage: mockUsage,
    } satisfies AdapterYieldChunk;
    return true;
  }

  if (systemText.includes(CONSULT_SYNTHESIS_SYSTEM_MARKER)) {
    yield {
      type: EventType.TEXT_MESSAGE_START,
      messageId,
      role: "assistant",
      model,
      timestamp,
    } satisfies AdapterYieldChunk;
    yield {
      type: EventType.TEXT_MESSAGE_CONTENT,
      messageId,
      delta: "Synthesized multi-model answer.",
      model,
      timestamp,
    } satisfies AdapterYieldChunk;
    yield {
      type: EventType.TEXT_MESSAGE_END,
      messageId,
      model,
      timestamp,
    } satisfies AdapterYieldChunk;
    yield {
      type: EventType.RUN_FINISHED,
      runId,
      threadId,
      model,
      timestamp,
      finishReason: "stop",
      usage: mockUsage,
    } satisfies AdapterYieldChunk;
    return true;
  }

  return false;
}

const EMPTY_COMPLETION_DELAY_MS = 1500;
const MODEL_UNAVAILABLE = "Selected model is temporarily unavailable.";
const CITE_PASSAGE_FLUSH_CHUNKS = 30;
const SIMPLE_DOCX_PASSAGE = "Stella E2E test document.";
const INVENTED_PASSAGE = "The lessee pays a penalty of two monthly rents.";

type JourneyChunksOptions = {
  latestUserText: string;
  systemText: string;
  signal: AbortSignal | undefined;
  messageId: string;
  model: string;
  runId: string;
  threadId: string;
  timestamp: number;
};

async function* journeyReplyChunks({
  latestUserText,
  systemText,
  signal,
  messageId,
  model,
  runId,
  threadId,
  timestamp,
}: JourneyChunksOptions): AsyncGenerator<AdapterYieldChunk, boolean> {
  if (latestUserText.includes(MOCK_CHAT_PROMPT.emptyCompletion)) {
    // Real providers return an empty completion only after a round-trip;
    // holding the run open briefly lets the destination surface mount and
    // render the streaming state before the terminal event arrives, which
    // is the window the incident's render loop lived in.
    await Bun.sleep(EMPTY_COMPLETION_DELAY_MS);
    yield {
      type: EventType.RUN_FINISHED,
      runId,
      threadId,
      model,
      timestamp,
      finishReason: "stop",
      usage: mockUsage,
    } satisfies AdapterYieldChunk;
    return true;
  }

  if (latestUserText.includes(MOCK_CHAT_PROMPT.modelUnavailable)) {
    yield {
      type: EventType.RUN_ERROR,
      runId,
      threadId,
      model,
      timestamp,
      message: MODEL_UNAVAILABLE,
      error: { message: MODEL_UNAVAILABLE },
    } satisfies AdapterYieldChunk;
    return true;
  }

  if (latestUserText.includes(MOCK_CHAT_PROMPT.citeDocumentPassage)) {
    const entityRef =
      /(?:#stella-entity-ref=|SERVER-VERIFIED MENTIONS[^:]*:\s*)(ent_\d+)/u.exec(
        latestUserText,
      )?.[1];
    yield {
      type: EventType.TEXT_MESSAGE_START,
      messageId,
      role: "assistant",
      model,
      timestamp,
    } satisfies AdapterYieldChunk;
    if (entityRef === undefined) {
      yield {
        type: EventType.TEXT_MESSAGE_CONTENT,
        messageId,
        delta: "Missing document reference in request.",
        model,
        timestamp,
      } satisfies AdapterYieldChunk;
      yield {
        type: EventType.TEXT_MESSAGE_END,
        messageId,
        model,
        timestamp,
      } satisfies AdapterYieldChunk;
      yield {
        type: EventType.RUN_FINISHED,
        runId,
        threadId,
        model,
        timestamp,
        finishReason: "stop",
        usage: mockUsage,
      } satisfies AdapterYieldChunk;
      return true;
    }
    const citedAnswer = `The attached agreement states the key provision in [the governing passage](#stella-entity-ref=${entityRef} "${SIMPLE_DOCX_PASSAGE}") and a penalty in [a passage it does not hold](#stella-entity-ref=${entityRef} "${INVENTED_PASSAGE}").`;
    // Flush the full cited answer in one SDK batch, then park on the run's
    // abort signal so a reload always rejoins a live turn until Stop settles it.
    for (let index = 0; index < CITE_PASSAGE_FLUSH_CHUNKS; index += 1) {
      signal?.throwIfAborted();
      yield {
        type: EventType.TEXT_MESSAGE_CONTENT,
        messageId,
        delta: citedAnswer.slice(
          Math.floor((index * citedAnswer.length) / CITE_PASSAGE_FLUSH_CHUNKS),
          Math.floor(
            ((index + 1) * citedAnswer.length) / CITE_PASSAGE_FLUSH_CHUNKS,
          ),
        ),
        model,
        timestamp,
      } satisfies AdapterYieldChunk;
    }
    if (signal !== undefined) {
      await new Promise<void>((resolve) => {
        if (signal.aborted) {
          resolve();
          return;
        }
        signal.addEventListener("abort", () => resolve(), { once: true });
      });
      signal.throwIfAborted();
    }
    yield {
      type: EventType.TEXT_MESSAGE_END,
      messageId,
      model,
      timestamp,
    } satisfies AdapterYieldChunk;
    yield {
      type: EventType.RUN_FINISHED,
      runId,
      threadId,
      model,
      timestamp,
      finishReason: "stop",
      usage: mockUsage,
    } satisfies AdapterYieldChunk;
    return true;
  }

  let fixedReply: string | null;
  if (latestUserText.includes(MOCK_CHAT_PROMPT.checkMemory)) {
    fixedReply = systemText.includes("MEMORY-PREF-OSCOLA-STYLE")
      ? "Memory active: MEMORY-PREF-OSCOLA-STYLE."
      : "No matching memory active.";
  } else if (latestUserText.includes(MOCK_CHAT_PROMPT.checkAnonymizedRequest)) {
    fixedReply = latestUserText.includes("Kestrel Holdings")
      ? "LEAKED_PROTECTED_NAME"
      : "Anonymized request verified with no protected name.";
  } else if (latestUserText.includes(MOCK_CHAT_PROMPT.verifySkillVersion)) {
    fixedReply = systemText.includes("VERIFY-PROPOSED-RULE-V2")
      ? "Applied the published rule: VERIFY-PROPOSED-RULE-V2."
      : "Published rule was not found in the active skill instructions.";
  } else {
    fixedReply = mockSkillFileMove(latestUserText);
  }

  if (fixedReply === null) {
    return false;
  }

  yield {
    type: EventType.TEXT_MESSAGE_START,
    messageId,
    role: "assistant",
    model,
    timestamp,
  } satisfies AdapterYieldChunk;
  yield {
    type: EventType.TEXT_MESSAGE_CONTENT,
    messageId,
    delta: fixedReply,
    model,
    timestamp,
  } satisfies AdapterYieldChunk;
  yield {
    type: EventType.TEXT_MESSAGE_END,
    messageId,
    model,
    timestamp,
  } satisfies AdapterYieldChunk;
  yield {
    type: EventType.RUN_FINISHED,
    runId,
    threadId,
    model,
    timestamp,
    finishReason: "stop",
    usage: mockUsage,
  } satisfies AdapterYieldChunk;
  return true;
}

// The mock pauses on the same private request card used in a normal turn.
const E2E_REQUEST_SECRET_MARKER =
  "Request a private connector credential please";
const E2E_PRIVATE_INPUT_REQUEST = v.parse(requestSecretInputSchema, {
  purpose: "Authenticate the sample connector",
  kind: "token",
  target: {
    type: "mcp-connector",
    connectorSlug: "fixture-private-connector",
  },
}) satisfies RequestSecretInput;

const E2E_ASK_USER_ARGUMENTS = {
  analysis: "The answer depends on the side the user represents.",
  questions: [{ question: "Which side?", reason: "It decides the draft." }],
};

const E2E_CREATE_DOCUMENT_TOOL_NAME = "create-document";
const E2E_CREATE_DOCUMENT_NAME = "Mutual NDA";
const E2E_CREATE_DOCUMENT_SOURCE =
  "@doc kind=agreement locale=en page=A4\n" +
  "@title MUTUAL NON-DISCLOSURE AGREEMENT\n" +
  "@clause Definition of Confidential Information\n" +
  "Confidential Information means any information disclosed by " +
  "[[Disclosing Party]] to [[Receiving Party]].\n" +
  "@signatures\nparty: [[Party A]]\nparty: [[Party B]]\n";
const E2E_CREATE_DOCUMENT_REPLY =
  "The draft is open in the panel. Placeholders left to fill: the parties " +
  "and the effective date.";

// Added to the create-document marker, this makes the mock stream the call's
// arguments as about five hundred small deltas over two to three seconds: the
// shape of a real provider writing a large tool input, and the densest update
// rate the chat client sees. A page that commits once per delta trips the web
// app's render-storm canary.
const STREAMED_TOOL_ARGS_CLAUSE_COUNT = 40;
const STREAMED_TOOL_ARGS_DELTA_LENGTH = 12;
const STREAMED_TOOL_ARGS_DELTA_DELAY_MS = 5;
const E2E_STREAMED_CREATE_DOCUMENT_SOURCE =
  `@doc kind=agreement locale=en page=A4\n` +
  `@title MUTUAL NON-DISCLOSURE AGREEMENT\n${Array.from(
    { length: STREAMED_TOOL_ARGS_CLAUSE_COUNT },
    (_, index) =>
      `@clause Confidentiality undertaking ${String(index + 1)}\n` +
      "[[Receiving Party]] keeps the Confidential Information of " +
      "[[Disclosing Party]] secret and uses it only for the Purpose.\n",
  ).join("")}@signatures\nparty: [[Party A]]\nparty: [[Party B]]\n`;

const mockUsage: TokenUsage = {
  promptTokens: 1,
  completionTokens: 1,
  totalTokens: 2,
};

const isTextPart = (part: ContentPart): part is TextPart =>
  part.type === "text";

// Adapter-facing messages carry either a plain string or a content-part array
// (see ModelMessage in @tanstack/ai); flatten either shape down to the text
// the marker check cares about.
const getLatestUserText = (messages: ModelMessage[]): string => {
  const latestUserMessage = messages.findLast(
    (message) => message.role === "user",
  );

  if (!latestUserMessage) {
    return "";
  }

  const { content } = latestUserMessage;
  if (typeof content === "string") {
    return content;
  }

  if (content === null) {
    return "";
  }

  const textParts: string[] = [];
  for (const part of content) {
    if (isTextPart(part)) {
      textParts.push(part.content);
    }
  }
  return textParts.join("");
};

type MockCreateDocumentPhase = "call" | "reply" | null;

const resolveCreateDocumentPhase = ({
  latestUserText,
  messages,
}: {
  latestUserText: string;
  messages: ModelMessage[];
}): MockCreateDocumentPhase => {
  if (!latestUserText.includes(MOCK_CHAT_PROMPT.createDocument)) {
    return null;
  }
  return messages.at(-1)?.role === "tool" ? "reply" : "call";
};

type QuestionChunksOptions = {
  phase: "ask" | "askWithMatter" | "followUp" | "empty" | "done";
  messageId: string;
  model: string;
  runId: string;
  threadId: string;
  timestamp: number;
};

// Counts the answers in the prompt rather than reading the calls' ids: the
// thread may rename a call, so its id does not say which question it asked.
const questionPhase = (
  prompt: string,
  messages: ModelMessage[],
): QuestionChunksOptions["phase"] | null => {
  const answers = messages
    .slice(messages.findLastIndex(({ role }) => role === "user") + 1)
    .filter(({ role }) => role === "tool").length;
  if (prompt.includes(MOCK_CHAT_PROMPT.twoQuestions)) {
    if (answers === 0) {
      return "askWithMatter";
    }
    return answers === 1 ? "followUp" : "done";
  }
  if (prompt.includes(MOCK_CHAT_PROMPT.emptyContinuation)) {
    return answers === 0 ? "ask" : "empty";
  }
  return null;
};

function* questionChunks({
  phase,
  messageId,
  model,
  runId,
  threadId,
  timestamp,
}: QuestionChunksOptions): Generator<AdapterYieldChunk> {
  yield {
    type: EventType.TEXT_MESSAGE_START,
    messageId,
    role: "assistant",
    model,
    timestamp,
  };
  if (phase === "empty" || phase === "done") {
    yield {
      type: EventType.TEXT_MESSAGE_CONTENT,
      messageId,
      delta: phase === "done" ? "Done." : "",
      model,
      timestamp,
    };
    yield { type: EventType.TEXT_MESSAGE_END, messageId, model, timestamp };
    yield {
      type: EventType.RUN_FINISHED,
      runId,
      threadId,
      model,
      timestamp,
      finishReason: "stop",
      usage: mockUsage,
    };
    return;
  }
  if (phase === "askWithMatter") {
    // The stored answer resolves this turn-local reference to the matter ID.
    // Replaying the stored prefix over a continuation would hide its next card.
    yield {
      type: EventType.TEXT_MESSAGE_CONTENT,
      messageId,
      delta: "I’ll look in [Nordwind](#stella-workspace-ref=mat_1).",
      model,
      timestamp,
    };
    yield { type: EventType.TEXT_MESSAGE_END, messageId, model, timestamp };
  }
  const toolCallId = `mock-${phase === "followUp" ? "follow-up" : "ask-user"}-call-${runId}`;
  yield {
    type: EventType.TOOL_CALL_START,
    toolCallId,
    toolCallName: ASK_USER_TOOL_NAME,
    parentMessageId: messageId,
    timestamp,
  };
  yield {
    type: EventType.TOOL_CALL_ARGS,
    toolCallId,
    delta: JSON.stringify(
      phase === "followUp"
        ? {
            analysis: "The draft needs a governing law.",
            questions: [
              { question: "Which law?", reason: "It governs the agreement." },
            ],
          }
        : E2E_ASK_USER_ARGUMENTS,
    ),
    model,
    timestamp,
  };
  yield { type: EventType.TOOL_CALL_END, toolCallId, timestamp };
  yield {
    type: EventType.RUN_FINISHED,
    runId,
    threadId,
    model,
    timestamp,
    finishReason: "tool_calls",
    usage: mockUsage,
  };
}

type RequestSecretPhase = "call" | "reply" | null;

const resolveRequestSecretPhase = ({
  latestUserText,
  messages,
}: {
  latestUserText: string;
  messages: ModelMessage[];
}): RequestSecretPhase => {
  if (!latestUserText.includes(E2E_REQUEST_SECRET_MARKER)) {
    return null;
  }
  return messages.at(-1)?.role === "tool" ? "reply" : "call";
};

type RequestSecretCallChunksOptions = {
  messageId: string;
  model: string;
  runId: string;
  threadId: string;
  timestamp: number;
};

function* requestSecretCallChunks({
  messageId,
  model,
  runId,
  threadId,
  timestamp,
}: RequestSecretCallChunksOptions): Generator<AdapterYieldChunk> {
  const toolCallId = "mock-request-secret-call";
  yield {
    type: EventType.TEXT_MESSAGE_START,
    messageId,
    role: "assistant",
    model,
    timestamp,
  };
  yield {
    type: EventType.TOOL_CALL_START,
    toolCallId,
    toolCallName: REQUEST_SECRET_TOOL_NAME,
    parentMessageId: messageId,
    timestamp,
  };
  yield {
    type: EventType.TOOL_CALL_ARGS,
    toolCallId,
    delta: JSON.stringify(E2E_PRIVATE_INPUT_REQUEST),
    model,
    timestamp,
  };
  yield { type: EventType.TOOL_CALL_END, toolCallId, timestamp };
  yield {
    type: EventType.RUN_FINISHED,
    runId,
    threadId,
    model,
    timestamp,
    finishReason: "tool_calls",
    usage: mockUsage,
  };
}

const mockDocxEdits = [
  {
    prompt: MOCK_CHAT_PROMPT.reviewDocument,
    find: "test document",
    replace: "revised agreement",
  },
  {
    prompt: MOCK_CHAT_PROMPT.editTemplate,
    find: "test document",
    replace: "revised agreement",
  },
  {
    prompt: MOCK_CHAT_PROMPT.editDocument,
    find: "test document",
    replace: "revised agreement",
  },
  {
    prompt: MOCK_CHAT_PROMPT.editDocumentAgain,
    find: "revised agreement",
    replace: "final contract",
  },
] as const;

type MockDocxEdit = (typeof mockDocxEdits)[number];

// Both manual surfaces queue suggestions for review. Only the server's
// automatic tool can pin and write a version of a file.
const mockDocxVersion = (inputSchema: unknown, edit: MockDocxEdit) => {
  if (
    edit.prompt === MOCK_CHAT_PROMPT.editTemplate ||
    edit.prompt === MOCK_CHAT_PROMPT.reviewDocument
  ) {
    const review = v.safeParse(
      v.object({
        properties: v.strictObject({
          operations: v.object({ type: v.literal("array") }),
        }),
      }),
      inputSchema,
    );
    if (!review.success) {
      return panic("The mock manual edit needs a review-only suggest_changes");
    }
    return undefined;
  }
  const schema = v.safeParse(
    v.object({
      properties: v.object({
        documentVersion: v.object({ enum: v.tuple([v.string()]) }),
      }),
    }),
    inputSchema,
  );
  if (!schema.success) {
    return panic("The mock DOCX edit needs a version-pinned suggest_changes");
  }

  return schema.output.properties.documentVersion.enum[0];
};

const mockDocxEdit = (
  options: Parameters<AnyTextAdapter["chatStream"]>[0],
  edit: MockDocxEdit,
) => {
  const tool = options.tools?.find(
    ({ name }) => name === FOLIO_AGENT_TOOL_NAMES.suggestChanges,
  );
  const documentVersion = mockDocxVersion(tool?.inputSchema, edit);
  const template = edit.prompt === MOCK_CHAT_PROMPT.editTemplate;
  const heading = template
    ? "Editable template blocks:"
    : "Editable DOCX blocks:";
  const prompt = extractSystemText(options.systemPrompts);
  const blocks = v.safeParse(
    v.pipe(
      v.string(),
      v.parseJson(),
      v.array(
        v.object({
          blockId: v.string(),
          blockContentHash: v.optional(v.string()),
          text: v.string(),
        }),
      ),
    ),
    prompt.split(`${heading}\n\`\`\`json\n`).at(1)?.split("\n").at(0),
  );
  if (!blocks.success) {
    return panic("The mock DOCX edit needs the editable blocks prompt");
  }
  const block = blocks.output.find(
    ({ text }) => text === `Stella E2E ${edit.find}.`,
  );
  if (!block?.blockContentHash) {
    return panic("The mock DOCX edit needs the fixture paragraph and its hash");
  }

  const operation = {
    type: "replaceInBlock",
    blockId: block.blockId,
    precondition: { blockContentHash: block.blockContentHash },
    find: edit.find,
    replace: edit.replace,
  };
  if (documentVersion !== undefined) {
    return { documentVersion, operations: [operation] };
  }
  const proposal = { ...operation, severity: "low", area: "Wording" };
  if (template) {
    return { operations: [proposal] };
  }
  // Both spans exist and do not overlap. Only the first precondition
  // distinguishes the obsolete proposal from an actionable edit.
  const hash = block.blockContentHash;
  const previous = {
    ...proposal,
    find: "Stella",
    replace: "Customer",
    precondition: {
      blockContentHash: `${hash.slice(0, -1)}${hash.endsWith("0") ? "1" : "0"}`,
    },
  };
  return { operations: [previous, proposal] };
};

type DocumentCallChunksOptions = {
  toolCallId: string;
  toolCallName: string;
  serialized: string;
  messageId: string;
  model: string;
  runId: string;
  /** Whether the arguments arrive as many small deltas or as one. */
  streamedArguments: boolean;
  /** Whether an answer of several views comes before the call. */
  afterLongAnswer: boolean;
  threadId: string;
  timestamp: number;
};

/** Sections of the answer that comes before a question: some arrive one by one,
 *  the rest all at once, right before the question. */
const LONG_ANSWER_SECTIONS = { paced: 60, atOnce: 12 } as const;
const LONG_ANSWER_SECTION_DELAY_MS = 100;

const longAnswerSection = (index: number) =>
  `Section ${String(index + 1)}. The supplier keeps the records of the contract for the whole notice period.\n\n`;

/**
 * @yields Each delta of the long answer.
 */
async function* longAnswerChunks({
  messageId,
  model,
  timestamp,
}: Pick<
  DocumentCallChunksOptions,
  "messageId" | "model" | "timestamp"
>): AsyncGenerator<AdapterYieldChunk> {
  const { atOnce, paced } = LONG_ANSWER_SECTIONS;
  const content = (delta: string) =>
    ({
      type: EventType.TEXT_MESSAGE_CONTENT,
      messageId,
      delta,
      model,
      timestamp,
    }) satisfies AdapterYieldChunk;
  for (let index = 0; index < paced; index++) {
    yield content(longAnswerSection(index));
    await Bun.sleep(LONG_ANSWER_SECTION_DELAY_MS);
  }
  yield content(
    Array.from({ length: atOnce }, (_, index) =>
      longAnswerSection(paced + index),
    ).join(""),
  );
}

/**
 * @yields Each provider event of the run, after its `RUN_STARTED`.
 */
async function* documentCallChunks({
  toolCallId,
  toolCallName,
  serialized,
  messageId,
  model,
  runId,
  streamedArguments,
  threadId,
  timestamp,
  afterLongAnswer,
}: DocumentCallChunksOptions): AsyncGenerator<AdapterYieldChunk> {
  yield {
    type: EventType.TEXT_MESSAGE_START,
    messageId,
    role: "assistant",
    model,
    timestamp,
  };
  if (afterLongAnswer) {
    yield* longAnswerChunks({ messageId, model, timestamp });
  }
  yield {
    type: EventType.TOOL_CALL_START,
    toolCallId,
    toolCallName,
    parentMessageId: messageId,
    timestamp,
  };
  if (streamedArguments) {
    for (
      let offset = 0;
      offset < serialized.length;
      offset += STREAMED_TOOL_ARGS_DELTA_LENGTH
    ) {
      yield {
        type: EventType.TOOL_CALL_ARGS,
        toolCallId,
        delta: serialized.slice(
          offset,
          offset + STREAMED_TOOL_ARGS_DELTA_LENGTH,
        ),
        model,
        timestamp,
      };
      await Bun.sleep(STREAMED_TOOL_ARGS_DELTA_DELAY_MS);
    }
  } else {
    yield {
      type: EventType.TOOL_CALL_ARGS,
      toolCallId,
      delta: serialized,
      model,
      timestamp,
    };
  }
  yield { type: EventType.TOOL_CALL_END, toolCallId, timestamp };
  yield {
    type: EventType.RUN_FINISHED,
    runId,
    threadId,
    model,
    timestamp,
    finishReason: "tool_calls",
    usage: mockUsage,
  };
}

const asksForApproval = (text: string) =>
  text.includes(MOCK_CHAT_PROMPT.askApproval) ||
  text.includes(MOCK_CHAT_PROMPT.askApprovalAfterAnswer);

const documentToolCall = (
  options: Parameters<AnyTextAdapter["chatStream"]>[0],
  latestUserText: string,
  edit: MockDocxEdit | undefined,
) => {
  if (edit) {
    const input = mockDocxEdit(options, edit);
    return {
      streamedArguments: false,
      toolCallId: `mock-docx-edit-${options.runId ?? input.documentVersion ?? "template"}`,
      toolCallName: FOLIO_AGENT_TOOL_NAMES.suggestChanges,
      serialized: JSON.stringify(input),
    };
  }
  if (asksForApproval(latestUserText)) {
    // Offered whatever the organization has set up, and a person may allow it
    // once, for the chat or for good.
    if (
      !options.tools?.some(({ name }) => name === COUNTERPARTY_CHECK_TOOL_NAME)
    ) {
      return panic(
        `The mock approval needs ${COUNTERPARTY_CHECK_TOOL_NAME}, which this chat does not offer`,
      );
    }
    return {
      streamedArguments: false,
      toolCallId: `mock-ask-approval-${options.runId ?? "call"}`,
      toolCallName: COUNTERPARTY_CHECK_TOOL_NAME,
      serialized: JSON.stringify({
        check: "sanctions",
        subject: { type: "organization", name: "Example s.r.o." },
      }),
    };
  }
  const streamedArguments = latestUserText.includes(
    MOCK_CHAT_PROMPT.streamToolArguments,
  );
  return {
    streamedArguments,
    toolCallId: "mock-create-document-call",
    toolCallName: E2E_CREATE_DOCUMENT_TOOL_NAME,
    serialized: JSON.stringify({
      name: E2E_CREATE_DOCUMENT_NAME,
      source: streamedArguments
        ? E2E_STREAMED_CREATE_DOCUMENT_SOURCE
        : E2E_CREATE_DOCUMENT_SOURCE,
    }),
  };
};

function* requestSecretReplyChunks({
  messageId,
  model,
  runId,
  threadId,
  timestamp,
}: RequestSecretCallChunksOptions): Generator<AdapterYieldChunk> {
  yield {
    type: EventType.TEXT_MESSAGE_START,
    messageId,
    role: "assistant",
    model,
    timestamp,
  } satisfies AdapterYieldChunk;
  yield {
    type: EventType.TEXT_MESSAGE_CONTENT,
    messageId,
    delta: "Done.",
    model,
    timestamp,
  } satisfies AdapterYieldChunk;
  yield {
    type: EventType.TEXT_MESSAGE_END,
    messageId,
    model,
    timestamp,
  } satisfies AdapterYieldChunk;
  yield {
    type: EventType.RUN_FINISHED,
    runId,
    threadId,
    model,
    timestamp,
    finishReason: "stop",
    usage: mockUsage,
  } satisfies AdapterYieldChunk;
}

async function* mockTextChatStream(
  options: Parameters<AnyTextAdapter["chatStream"]>[0],
): AsyncGenerator<AdapterYieldChunk> {
  const { model, runId, threadId, messages } = options;
  logger.debug("mock_ai.turn_answered", { "ai.model": model });
  const resolvedRunId = runId ?? "mock-run";
  const resolvedThreadId = threadId;
  const messageId = "mock-message";
  const timestamp = Temporal.Now.instant().epochMilliseconds;
  const latestUserText = getLatestUserText(messages);
  // The continuation after the client posted the draft result ends with a
  // tool message; only the first turn of the marker prompt calls the tool.
  const createDocumentPhase = resolveCreateDocumentPhase({
    latestUserText,
    messages,
  });
  const requestSecretPhase = resolveRequestSecretPhase({
    latestUserText,
    messages,
  });

  yield {
    type: EventType.RUN_STARTED,
    runId: resolvedRunId,
    threadId: resolvedThreadId,
    model,
    timestamp,
  } satisfies AdapterYieldChunk;

  // A marker of `MOCK_AI_STREAM_KIND_MARKERS`: stream that kind of chunk as
  // tiny deltas (`mock-ai-stream-kinds.ts`).
  const streamKind = mockAiStreamKindOf(latestUserText);
  if (streamKind !== undefined) {
    yield* mockAiStreamKindChunks(streamKind, {
      messageId,
      messages,
      model,
      runId: resolvedRunId,
      threadId: resolvedThreadId,
      timestamp,
      usage: mockUsage,
    });
    return;
  }

  const blindTurn = mockBlindTestTurn({
    messages,
    request: latestUserText,
    system: extractSystemText(options.systemPrompts),
  });
  if (blindTurn?.type === "tool") {
    yield* documentCallChunks({
      toolCallId: `mock-${blindTurn.name}`,
      toolCallName: blindTurn.name,
      serialized: JSON.stringify(blindTurn.input),
      streamedArguments: false,
      afterLongAnswer: false,
      messageId,
      model,
      runId: resolvedRunId,
      threadId: resolvedThreadId,
      timestamp,
    });
    return;
  }

  const editDocument =
    messages.at(-1)?.role === "tool"
      ? undefined
      : mockDocxEdits.find(({ prompt }) => latestUserText.includes(prompt));
  const asksApproval =
    messages.at(-1)?.role !== "tool" && asksForApproval(latestUserText);
  if (editDocument || asksApproval || createDocumentPhase === "call") {
    yield* documentCallChunks({
      ...documentToolCall(options, latestUserText, editDocument),
      afterLongAnswer: latestUserText.includes(
        MOCK_CHAT_PROMPT.askApprovalAfterAnswer,
      ),
      messageId,
      model,
      runId: resolvedRunId,
      threadId: resolvedThreadId,
      timestamp,
    });
    return;
  }

  if (requestSecretPhase === "call") {
    yield* requestSecretCallChunks({
      messageId,
      model,
      runId: resolvedRunId,
      threadId: resolvedThreadId,
      timestamp,
    });
    return;
  }

  if (requestSecretPhase === "reply") {
    yield* requestSecretReplyChunks({
      messageId,
      model,
      runId: resolvedRunId,
      threadId: resolvedThreadId,
      timestamp,
    });
    return;
  }

  if (latestUserText.includes(MOCK_CHAT_PROMPT.consultPartialFailure)) {
    const handled = yield* consultPartialFailureChunks({
      latestUserText,
      systemText: extractSystemText(options.systemPrompts),
      messageId,
      model,
      runId: resolvedRunId,
      threadId: resolvedThreadId,
      timestamp,
    });
    if (handled) {
      return;
    }
  }

  const phase = questionPhase(latestUserText, messages);
  if (phase !== null) {
    yield* questionChunks({
      phase,
      messageId,
      model,
      runId: resolvedRunId,
      threadId: resolvedThreadId,
      timestamp,
    });
    return;
  }

  if (
    yield* journeyReplyChunks({
      latestUserText,
      systemText: extractSystemText(options.systemPrompts),
      signal: mockAiCancellationSignal(options),
      messageId,
      model,
      runId: resolvedRunId,
      threadId: resolvedThreadId,
      timestamp,
    })
  ) {
    return;
  }

  yield {
    type: EventType.TEXT_MESSAGE_START,
    messageId,
    role: "assistant",
    model,
    timestamp,
  } satisfies AdapterYieldChunk;

  if (latestUserText.includes(MOCK_CHAT_PROMPT.cancel)) {
    for await (const delta of mockAiCancellationChunks(
      mockAiCancellationSignal(options),
    )) {
      yield {
        type: EventType.TEXT_MESSAGE_CONTENT,
        messageId,
        delta,
        model,
        timestamp,
      } satisfies AdapterYieldChunk;
    }
  } else if (latestUserText.includes(MOCK_CHAT_PROMPT.continuous)) {
    for await (const delta of mockAiContinuousChunks(
      mockAiCancellationSignal(options),
    )) {
      yield {
        type: EventType.TEXT_MESSAGE_CONTENT,
        messageId,
        delta,
        model,
        timestamp,
      } satisfies AdapterYieldChunk;
    }
  } else {
    const reply =
      createDocumentPhase === "reply"
        ? E2E_CREATE_DOCUMENT_REPLY
        : MOCK_CHAT_REPLY;
    yield {
      type: EventType.TEXT_MESSAGE_CONTENT,
      messageId,
      delta: blindTurn?.text ?? reply,
      model,
      timestamp,
    } satisfies AdapterYieldChunk;
  }

  yield {
    type: EventType.TEXT_MESSAGE_END,
    messageId,
    model,
    timestamp,
  } satisfies AdapterYieldChunk;
  yield {
    type: EventType.RUN_FINISHED,
    runId: resolvedRunId,
    threadId: resolvedThreadId,
    model,
    timestamp,
    finishReason: "stop",
    usage: mockUsage,
  } satisfies AdapterYieldChunk;
}

export const createMockTextAdapter = (modelId: string): AnyTextAdapter => ({
  kind: "text",
  name: "mock",
  model: modelId,
  "~types": {
    providerOptions: {},
    inputModalities: ["text"],
    messageMetadataByModality: {},
    toolCapabilities: [],
    toolCallMetadata: {},
    systemPromptMetadata: undefined,
  },
  chatStream: mockTextChatStream,
  structuredOutput: async ({ outputSchema, chatOptions }) => {
    const data =
      (await answerMockTranslation(
        getLatestUserText([...chatOptions.messages]),
      )) ?? mockStructuredData(outputSchema, chatOptions.messages);
    return {
      data,
      rawText: JSON.stringify(data),
      usage: mockUsage,
    };
  },
});

// Two playbook structured-output features have curated fixtures below because
// their semantic *values* matter (a grade, a derived question) beyond mere
// schema validity. Every other structured-output caller falls through to
// `synthesizeJsonSchemaObject`, which walks the JSON schema TanStack hands the
// adapter (already converted from the caller's Valibot schema, see
// `generateTanStackObjectForTask` in tanstack-ai-generate.ts) and builds the
// minimal value that satisfies it. Returning `{}` here previously passed
// schema validation to the caller's `v.parse`, which throws on any missing
// required field — every new structured-output feature was born broken
// under the documented `USE_MOCK_AI=true` dev default.
// templates.prefill (apps/api/src/handlers/templates/prefill.ts), tmpl-supply
// only: the mapped-id answers the "Prefill from documents" panel expects.
// `buildPrefillTargets` (apps/api/src/handlers/templates/prefill-fields.ts)
// allocates f1..f16 over the merged manifest fields sorted ALPHABETICALLY BY
// PATH, not the manifest's own declaration order — verified by loading the
// seeded template's manifest and calling buildPrefillTargets against it
// directly (capacityHeadroomPercent, customerAddress, customerJurisdiction,
// customerName, date, deliveryLocation, deliveryTerms,
// includeLiquidatedDamages, includeStepInRights, liabilityCapPercent,
// startDate, supplierAddress, supplierJurisdiction, supplierName, termYears,
// terminationNoticeDays -> f1..f16 in that order). Every value and
// sourceSnippet below is frozen from a real extraction, hand-verified against
// the seeded Supplier_Agreement.docx body (the "Meridian supply agreement"
// matter, apps/api/scripts/seed-dev.ts) — never edit a value here without
// re-checking it against that document (and the id order above against
// buildPrefillTargets, if the manifest's field set ever changes), or the
// fixture drifts into fiction. deliveryLocation and includeStepInRights are
// null because the source document does not state either.
const TMPL_SUPPLY_PREFILL_FIXTURE: {
  id: string;
  value: string | null;
  sourceSnippet: string | null;
}[] = [
  {
    id: "f1", // capacityHeadroomPercent
    value: "120",
    sourceSnippet:
      "up to one hundred and twenty per cent (120%) of the most recent quarterly forecast volume",
  },
  {
    id: "f2", // customerAddress
    value: "548 Market Street, San Francisco, California 94104, United States",
    sourceSnippet:
      "offices at 548 Market Street, San Francisco, California 94104, United States",
  },
  {
    id: "f3", // customerJurisdiction
    value: "Delaware",
    sourceSnippet: "Northstar Robotics, Inc., a Delaware corporation",
  },
  {
    id: "f4", // customerName
    value: "Northstar Robotics, Inc.",
    sourceSnippet:
      "Northstar Robotics, Inc., a Delaware corporation with offices at 548 Market Street, San Francisco, California 94104, United States",
  },
  {
    id: "f5", // date
    value: "2026-07-01",
    sourceSnippet: "is entered into as of 1 July 2026 (the “Effective Date”)",
  },
  { id: "f6", value: null, sourceSnippet: null }, // deliveryLocation
  {
    id: "f7", // deliveryTerms
    value: "DAP (Incoterms 2020)",
    sourceSnippet:
      "The Supplier shall deliver the Products DAP (Incoterms 2020) to the Customer's facility identified in the Order.",
  },
  {
    id: "f8", // includeLiquidatedDamages
    value: "true",
    sourceSnippet:
      "the Customer is entitled to a delay credit of 0.5% of the Order value per commenced week of delay, up to 5% of the Order value",
  },
  { id: "f9", value: null, sourceSnippet: null }, // includeStepInRights
  {
    id: "f10", // liabilityCapPercent
    value: "100",
    sourceSnippet:
      "The Supplier's aggregate liability shall not exceed 100% of the annual fees paid under this Agreement.",
  },
  {
    id: "f11", // startDate
    value: "2026-07-01",
    sourceSnippet:
      "This Agreement starts on the Effective Date and continues for an initial term of three (3) years",
  },
  {
    id: "f12", // supplierAddress
    value: "Werkstrasse 12, 80339 Munich, Germany",
    sourceSnippet:
      "registered offices at Werkstrasse 12, 80339 Munich, Germany",
  },
  {
    id: "f13", // supplierJurisdiction
    value: "Germany",
    sourceSnippet: "organised under the laws of Germany",
  },
  {
    id: "f14", // supplierName
    value: "Meridian Precision Components GmbH",
    sourceSnippet:
      "Meridian Precision Components GmbH, a company organised under the laws of Germany with registered offices at Werkstrasse 12, 80339 Munich, Germany",
  },
  {
    id: "f15", // termYears
    value: "3",
    sourceSnippet:
      "continues for an initial term of three (3) years, renewing automatically for successive one (1) year periods",
  },
  {
    id: "f16", // terminationNoticeDays
    value: "30",
    sourceSnippet:
      "Either Party may terminate this Agreement for convenience by giving the other Party thirty (30) days' prior written notice.",
  },
];

// lists.generation.extract-facts (apps/api/src/lib/lists/generation/
// fact-extract.ts). The worker keeps only facts whose quote it can find in
// the block the fact names, so a fixed answer would ground nothing in a real
// document. This one quotes the opening sentence of the prose blocks it is
// asked about and states the fact that sentence supports, in a reviewer's
// words, with the date the sentence gives. A sentence no rule recognises
// proposes nothing, so a fact never cites a passage about something else.
// A person's account is held as contested, so a run shows included and held
// facts with sources.
const MOCK_FACTS_PER_WINDOW = 3;
const MOCK_QUOTE_MAX = 200;
// A heading or a label is not a passage a fact can rest on.
const MOCK_QUOTE_MIN = 40;

const MONTHS = [
  "january",
  "february",
  "march",
  "april",
  "may",
  "june",
  "july",
  "august",
  "september",
  "october",
  "november",
  "december",
];

/** The first date a sentence states, as YYYY-MM-DD or YYYY, else null. */
const mockDateIn = (sentence: string) => {
  const day =
    /\b(?<day>\d{1,2}) (?<month>[A-Z][a-z]+) (?<year>(?:19|20)\d{2})\b/u.exec(
      sentence,
    )?.groups;
  const month = MONTHS.indexOf(day?.["month"]?.toLowerCase() ?? "");
  if (day?.["day"] !== undefined && day["year"] !== undefined && month !== -1) {
    return `${day["year"]}-${String(month + 1).padStart(2, "0")}-${day["day"].padStart(2, "0")}`;
  }
  return /\b(?:19|20)\d{2}\b/u.exec(sentence)?.[0] ?? null;
};

type MockFactRule = {
  matches: RegExp;
  fact: string;
  kind: "document" | "testimony";
  medium: string;
};

// Checked in order; the first rule a sentence matches states its fact.
const MOCK_FACT_RULES: readonly MockFactRule[] = [
  {
    matches: /\b(?:said|says|told|recalls?|stated)\b/iu,
    fact: "A witness describes the decision as settled.",
    kind: "testimony",
    medium: "Witness statement",
  },
  {
    matches: /\bboard\b.*\bapprov/iu,
    fact: "The board approved the decision.",
    kind: "document",
    medium: "Board minutes",
  },
  {
    matches: /\bentered into\b/iu,
    fact: "The parties concluded the agreement.",
    kind: "document",
    medium: "Contract",
  },
  {
    matches: /\bterminat/iu,
    fact: "Either party may end the agreement on written notice.",
    kind: "document",
    medium: "Contract",
  },
  {
    matches: /\binsurance\b/iu,
    fact: "The supplier must keep product liability insurance in place.",
    kind: "document",
    medium: "Contract",
  },
  {
    matches: /\bliabilit.*\b(?:exceed|cap)/iu,
    fact: "The supplier's total liability is capped at the annual fees.",
    kind: "document",
    medium: "Contract",
  },
  {
    matches: /\b(?:excludes or limits|death or personal injury)\b/iu,
    fact: "Liability for death, personal injury and fraud is not limited.",
    kind: "document",
    medium: "Contract",
  },
  {
    matches: /\b(?:payment|invoices?|shall pay)\b/iu,
    fact: "The agreement sets when and how payment falls due.",
    kind: "document",
    medium: "Contract",
  },
  {
    matches: /\bdeliver/iu,
    fact: "The supplier delivers on the agreed schedule.",
    kind: "document",
    medium: "Contract",
  },
  {
    matches: /\bconfidential/iu,
    fact: "The parties must keep the terms confidential.",
    kind: "document",
    medium: "Contract",
  },
  {
    matches: /\bgoverned by\b/iu,
    fact: "The agreement names the law that governs it.",
    kind: "document",
    medium: "Contract",
  },
];

// A heading ("NEGOTIATION DRAFT v4") is mostly capitals; prose is not.
const isMostlyLowercase = (text: string) => {
  const letters = text.match(/\p{L}/gu)?.length ?? 0;
  const lower = text.match(/\p{Ll}/gu)?.length ?? 0;
  return letters > 0 && lower / letters > 0.5;
};

const mockExtractedFacts = (messages: readonly ModelMessage[]) => {
  const request = getLatestUserText([...messages]);
  const askedList = /List the facts in these blocks only: (?<ids>.+)$/mu.exec(
    request,
  )?.groups?.["ids"];
  const asked = askedList === undefined ? [] : askedList.split(", ");
  const blockText = new Map<string, string>();
  for (const line of request.split("\n")) {
    const block = /^\[(?<id>[^\]]+)\] (?<text>.+)$/u.exec(line)?.groups;
    if (block?.["id"] !== undefined && block["text"] !== undefined) {
      blockText.set(block["id"], block["text"]);
    }
  }
  return asked
    .flatMap((blockId) => {
      const sentence = (blockText.get(blockId) ?? "")
        .split(/(?<=[.!?])\s/u)
        .at(0)
        ?.trim()
        .slice(0, MOCK_QUOTE_MAX);
      if (
        sentence === undefined ||
        sentence.length < MOCK_QUOTE_MIN ||
        !isMostlyLowercase(sentence)
      ) {
        return [];
      }
      const rule = MOCK_FACT_RULES.find(({ matches }) =>
        matches.test(sentence),
      );
      return rule === undefined ? [] : [{ blockId, sentence, rule }];
    })
    .slice(0, MOCK_FACTS_PER_WINDOW)
    .map(({ blockId, sentence, rule }) => ({
      blockId,
      quote: sentence,
      fact: rule.fact,
      occurredOn: mockDateIn(sentence),
      evidenceKind: rule.kind,
      medium: rule.medium,
      confidence: rule.kind === "testimony" ? "medium" : "high",
      contestedMeaning:
        rule.kind === "testimony"
          ? "An account of what was said, not a record of the decision."
          : null,
    }));
};

export const mockStructuredData = (
  outputSchema: unknown,
  messages: readonly ModelMessage[] = [],
): Record<string, unknown> => {
  const properties = jsonSchemaProperties(outputSchema);

  // lists.generation.extract-facts — answered from the request (see above).
  if (
    "facts" in properties &&
    JSON.stringify(properties["facts"]).includes("contestedMeaning")
  ) {
    return { facts: mockExtractedFacts(messages) };
  }

  // lists.verification.extract and lists.verification.grade — answered from
  // the request (apps/api/src/dev/mock-ai-list-verification.ts).
  if (
    "claims" in properties &&
    JSON.stringify(properties["claims"]).includes("framing")
  ) {
    return { claims: mockExtractedClaims(getLatestUserText([...messages])) };
  }
  if (
    "grades" in properties &&
    JSON.stringify(properties["grades"]).includes("qualifiers")
  ) {
    return { grades: mockClaimGrades(getLatestUserText([...messages])) };
  }

  // The three structured steps of a blind test of a skill — answered from the
  // request (apps/api/src/dev/mock-ai-skill-blind-tests.ts).
  if ("points" in properties) {
    const request = getLatestUserText([...messages]);
    const points = JSON.stringify(properties["points"]);
    if ("extras" in properties) {
      return mockBlindTestMatching(request);
    }
    if (points.includes('"needed"')) {
      return { points: mockBlindTestCauses(request) };
    }
    if (points.includes('"deadline"')) {
      return { points: mockBlindTestPoints(request) };
    }
  }

  // playbook.verdict — tier-match. Return a plain "deviation" with no `matched`
  // so the object is valid regardless of whether the prompt listed fallbacks.
  if ("tier" in properties) {
    return { tier: "deviation", rationale: "Mock verdict." };
  }

  // playbook.derive-ask — question + content type.
  if ("question" in properties && "contentType" in properties) {
    return {
      question: "What does the contract say about this issue?",
      contentType: "text",
    };
  }

  // templates.prefill — tmpl-supply fixture (see comment above). Its values
  // are semantic source-document evidence, so generic schema synthesis cannot
  // produce a useful recording response.
  if ("fields" in properties) {
    return { fields: TMPL_SUPPLY_PREFILL_FIXTURE };
  }

  // contacts.extractProcuracao — outorgante candidates from an uploaded
  // procuração. Two fake rows so the review grid exercises multi-outorgante
  // rendering without needing a real provider key.
  if ("outorgantes" in properties) {
    return {
      outorgantes: [
        {
          nome: "Maria da Silva Souza",
          taxId: "123.456.789-09",
          rg: "12.345.678-9",
          nacionalidade: "brasileira",
          estadoCivil: "casada",
          uniaoEstavel: null,
          profissao: "empresária",
          email: null,
          endereco: "Rua das Flores, 123, São Paulo/SP",
          contactType: "person",
        },
        {
          nome: "João Pedro Souza",
          taxId: "987.654.321-00",
          rg: null,
          nacionalidade: "brasileiro",
          estadoCivil: "casado",
          uniaoEstavel: null,
          profissao: "engenheiro",
          email: null,
          endereco: "Rua das Flores, 123, São Paulo/SP",
          contactType: "person",
        },
      ],
    };
  }

  // library.readTitlePage: names are kept only where the pages state them, so
  // a recording needs a book whose title page names these.
  if ("placeOfPublication" in properties) {
    return {
      people: [
        {
          kind: "person",
          role: "author",
          surnameOrName: "Vzorová",
          givenName: "Jana",
        },
      ],
      placeOfPublication: "Praha",
    };
  }

  // case-law.research-answers: keyed by columnId, each entry has
  // { answer, rationale, anchorIds }. Return a grounded answer from the first
  // bracketed passage so mock AI exercises the "answered" cell state rather
  // than synthesizing null ("not_stated").
  const researchColumnEntries = Object.entries(properties).filter(
    ([, schema]) =>
      isJsonSchemaNode(schema) &&
      isJsonSchemaNode(schema["properties"]) &&
      "answer" in schema["properties"] &&
      "rationale" in schema["properties"] &&
      "anchorIds" in schema["properties"],
  );
  if (
    researchColumnEntries.length > 0 &&
    researchColumnEntries.length === Object.keys(properties).length
  ) {
    const requestText = getLatestUserText([...messages]);
    const firstPassage = /^\[(?<anchor>[^\]]+)\]\s*(?<excerpt>[^\n]+)/mu.exec(
      requestText,
    );
    const anchorId = firstPassage?.groups?.["anchor"];
    const excerpt = firstPassage?.groups?.["excerpt"]?.trim();
    const answerText =
      excerpt && excerpt.length > 0
        ? excerpt.slice(0, 140)
        : "Grounded mock research answer.";
    return Object.fromEntries(
      researchColumnEntries.map(([columnId, schema]) => {
        const answerSchema =
          isJsonSchemaNode(schema) && isJsonSchemaNode(schema["properties"])
            ? schema["properties"]["answer"]
            : undefined;
        const branches = isJsonSchemaNode(answerSchema)
          ? (answerSchema["anyOf"] ?? answerSchema["oneOf"])
          : undefined;
        const acceptsString =
          isJsonSchemaNode(answerSchema) &&
          (answerSchema["type"] === "string" ||
            (isUnknownArray(answerSchema["type"]) &&
              answerSchema["type"].includes("string")) ||
            (isUnknownArray(branches) &&
              branches.some(
                (branch) =>
                  isJsonSchemaNode(branch) && branch["type"] === "string",
              )));
        return [
          columnId,
          {
            answer: acceptsString
              ? answerText
              : synthesizeJsonSchemaValue(answerSchema),
            rationale: "Mock answer grounded in the decision text.",
            anchorIds: anchorId ? [anchorId] : [],
          },
        ];
      }),
    );
  }

  return synthesizeJsonSchemaObject(outputSchema);
};

const jsonSchemaProperties = (outputSchema: unknown): JsonSchemaNode => {
  if (
    !isJsonSchemaNode(outputSchema) ||
    !isJsonSchemaNode(outputSchema["properties"])
  ) {
    return {};
  }
  return outputSchema["properties"];
};

type JsonSchemaNode = Record<string, unknown>;

const isJsonSchemaNode = (value: unknown): value is JsonSchemaNode =>
  typeof value === "object" && value !== null;

// `Array.isArray` narrows an `unknown` argument to `any[]`, not `unknown[]`
// (a long-standing TypeScript lib.d.ts gap), which would otherwise leak `any`
// into every caller below.
const isUnknownArray = (value: unknown): value is unknown[] =>
  Array.isArray(value);

// A branch list (`anyOf`/`oneOf`) that contains an explicit `{ type: "null" }`
// member is how Valibot's `v.nullable()` reaches the mock: a genuinely
// nullable, still-required field. Synthesizing `null` is always valid for it.
const hasExplicitNullBranch = (node: JsonSchemaNode): boolean => {
  const branches = node["anyOf"] ?? node["oneOf"];
  if (!isUnknownArray(branches)) {
    return false;
  }
  return branches.some(
    (branch) => isJsonSchemaNode(branch) && isNullOnlyType(branch["type"]),
  );
};

const isNullOnlyType = (type: unknown): boolean =>
  type === "null" || (isUnknownArray(type) && type.every((t) => t === "null"));

// A field is nullable to the mock through either of two encodings, depending
// on which provider the pipeline projected the schema for before handing it
// over (the mock runs under whatever provider `resolveProvider` picks, which
// defaults to Google when `AI_PROVIDER` is unset): an OpenAI-style `anyOf`
// null branch, or a Google-style `nullable: true` flag
// (provider-safe-json-schema.ts lowers null unions to `nullable`). Real
// structured-output schemas make nullable members `required` rather than
// optional (OpenAI strict output rejects optional properties), so `null` is
// the correct minimal value — and, unlike the `"string"` primitive, it also
// satisfies a nullable field that carries a format constraint (e.g. an ISO
// date), which a mock string would fail.
const isNullable = (node: JsonSchemaNode): boolean =>
  hasExplicitNullBranch(node) || node["nullable"] === true;

// TanStack's `forStructuredOutput` conversion (`convertSchemaForStructuredOutput`,
// applied to every schema before an adapter's `structuredOutput` sees it)
// widens originally-optional properties into `required` entries whose `type`
// gains a `"null"` member (e.g. `"string"` -> `["string", "null"]`), tracked in
// a `nullWideningMap` the caller uses to undo the widening once the real
// provider replies. The mock never receives that map, so this is the only
// signal left that a property was optional in the original Valibot schema:
// unlike `v.nullable()` (an `anyOf`/`oneOf` null branch, see above), the
// widening mutates `type` in place. Detecting it lets the synthesized object
// omit the key, matching what the original schema actually requires.
const isWidenedOptional = (node: JsonSchemaNode): boolean => {
  const type = node["type"];
  if (!isUnknownArray(type) || !type.includes("null")) {
    return false;
  }
  return (
    type.some((t) => t !== "null") &&
    node["anyOf"] === undefined &&
    node["oneOf"] === undefined
  );
};

const primaryType = (type: unknown): string | undefined => {
  if (typeof type === "string") {
    return type;
  }
  if (isUnknownArray(type)) {
    return type.find((t): t is string => typeof t === "string" && t !== "null");
  }
  return undefined;
};

const synthesisFailure = (node: unknown): never =>
  panic(
    "mock AI adapter cannot synthesise structured output for this schema; " +
      `add a fixture in register-mock-ai.ts (schema node: ${JSON.stringify(node)})`,
  );

// Generic JSON-schema-shaped value synthesis: walks `outputSchema` and builds
// the minimal value that satisfies it, so any structured-output caller — not
// just the two curated playbook fixtures above — gets a schema-valid mock
// response instead of `{}`.
const synthesizeJsonSchemaValue = (node: unknown): unknown => {
  if (!isJsonSchemaNode(node)) {
    return synthesisFailure(node);
  }

  if ("const" in node) {
    return node["const"];
  }

  if (isUnknownArray(node["enum"]) && node["enum"].length > 0) {
    return node["enum"][0];
  }

  if (isNullable(node)) {
    return null;
  }

  switch (primaryType(node["type"])) {
    case "object":
      return synthesizeJsonSchemaObject(node);
    case "array":
      return synthesizeJsonSchemaArray(node);
    case "string":
      return synthesizeJsonSchemaString(node);
    case "number":
    case "integer":
      return synthesizeJsonSchemaNumber(node);
    case "boolean":
      return false;
    case "null":
      return null;
    case undefined:
      return synthesisFailure(node);
    default:
      return synthesisFailure(node);
  }
};

const synthesizeJsonSchemaObject = (node: unknown): Record<string, unknown> => {
  if (!isJsonSchemaNode(node)) {
    return synthesisFailure(node);
  }

  const properties = isJsonSchemaNode(node["properties"])
    ? node["properties"]
    : {};
  const required = isUnknownArray(node["required"]) ? node["required"] : [];

  const entries = new Map<string, unknown>();
  for (const [key, propertySchema] of Object.entries(properties)) {
    if (!isJsonSchemaNode(propertySchema)) {
      continue;
    }
    if (isWidenedOptional(propertySchema)) {
      continue;
    }
    if (isNullable(propertySchema)) {
      entries.set(key, null);
      continue;
    }
    if (!required.includes(key)) {
      continue;
    }
    entries.set(key, synthesizeJsonSchemaValue(propertySchema));
  }
  return Object.fromEntries(entries);
};

const numberKeyword = (
  node: JsonSchemaNode,
  key: string,
): number | undefined =>
  typeof node[key] === "number" ? node[key] : undefined;

// The synthesized value has to satisfy the bounds the caller's own schema
// enforces, not just the declared type: a `v.minValue(1)` field that comes
// back as 0 fails the final `v.parse` exactly like a missing one would. A
// fractional bound on an integer field has to be pulled inwards to a whole
// number, or satisfying the bound would break the type instead.
const synthesizeJsonSchemaNumber = (node: JsonSchemaNode): number => {
  const isInteger = primaryType(node["type"]) === "integer";

  const minimum = numberKeyword(node, "minimum");
  if (minimum !== undefined) {
    return isInteger ? Math.ceil(minimum) : minimum;
  }

  const maximum = numberKeyword(node, "maximum");
  if (maximum === undefined || maximum >= 0) {
    return 0;
  }
  return isInteger ? Math.floor(maximum) : maximum;
};

const MOCK_STRING = "mock";

const synthesizeJsonSchemaString = (node: JsonSchemaNode): string => {
  const minLength = numberKeyword(node, "minLength") ?? 0;
  const maxLength = numberKeyword(node, "maxLength");
  if (maxLength !== undefined && maxLength < MOCK_STRING.length) {
    return MOCK_STRING.slice(0, Math.max(maxLength, minLength));
  }

  return minLength <= MOCK_STRING.length
    ? MOCK_STRING
    : MOCK_STRING.padEnd(minLength, "-");
};

const synthesizeJsonSchemaArray = (node: JsonSchemaNode): unknown[] => {
  const minItems = typeof node["minItems"] === "number" ? node["minItems"] : 0;
  if (minItems <= 0) {
    return [];
  }

  const itemsSchema = isUnknownArray(node["items"])
    ? node["items"].at(0)
    : node["items"];
  return Array.from({ length: minItems }, () =>
    synthesizeJsonSchemaValue(itemsSchema),
  );
};

export const registerMockAI = () => {
  registerBatchGenerator(generateBatchMock);
  registerTanStackMockTextAdapterFactory(createMockTextAdapter);
  logger.warn("mock_ai.enabled", {
    "mock_ai.mode": env.USE_MOCK_AI === "force" ? "force" : "true",
    "mock_ai.rule":
      env.USE_MOCK_AI === "force"
        ? "every AI request gets a canned reply, organization keys included"
        : "AI requests get canned replies unless the organization configured its own key",
  });
};

if (isMockAI()) {
  registerMockAI();
}
