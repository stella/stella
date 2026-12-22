import { panic, Result } from "better-result";
import * as v from "valibot";

import { BROWSER_CONTROL_TOOL_NAME } from "@stll/api-contract/browser-control";
import {
  ASK_USER_TOOL_NAME,
  CREATE_DOCUMENT_TOOL_NAME,
  isHarnessChatToolCall,
} from "@stll/api-contract/chat";
import {
  askUserInputSchema,
  type AskUserOutput,
  askUserOutputRefusal,
  type AskUserQuestion,
} from "@stll/api-contract/chat-ask-user";
import {
  type AskUserDraft,
  askUserOutputOfReply,
  initialAskUserDrafts,
  unsentAskUserWords,
} from "@stll/api-contract/chat-ask-user-draft";
import { CONNECT_CONNECTOR_TOOL_NAME } from "@stll/api-contract/chat-connector";
import {
  type CreateDocumentInput,
  createDocumentInputSchema,
} from "@stll/api-contract/chat-create-document";
import {
  asksForSecret,
  type ChatLocalRunQuestionReply,
  localRunAnswersOfReply,
  localRunPickedAnswers,
  type LocalRunPickedOptions,
  type LocalRunQuestionPause,
  localRunQuestionPauseOf,
  localRunQuestionSendWait,
} from "@stll/api-contract/chat-local-run-question";
import {
  type ChatLocalRunRequest,
  type ChatLocalRunRequestAnswer,
  type ChatLocalRunRequestAnswerOutcome,
  openLocalRunRequestForMessage,
} from "@stll/api-contract/chat-local-run-request";
import { memberWaitPartsOf } from "@stll/api-contract/chat-member-wait";
import { createQuestionDrafts } from "@stll/api-contract/chat-question-drafts";
import {
  CHAT_CLOUD_RUN_TARGET,
  type ChatCloudRunTarget,
  chatCloudRunTargetSchema,
} from "@stll/api-contract/chat-run-target";
import {
  REQUEST_SECRET_TOOL_NAME,
  requiresPerCallChatApproval,
} from "@stll/api-contract/chat-secret";
import {
  CHAT_MEMBER_SEND_ACTION,
  CHAT_SEND_INTENT,
  CHAT_SEND_WAIT,
  chatSendIntent,
  type ChatSendWait,
  type ChatTurnSteering,
} from "@stll/api-contract/chat-send-intent";
import {
  isChatToolCoveredByGrantOn,
  isGrantableChatTool,
} from "@stll/api-contract/chat-tool-grants";

import type { SendRefusal } from "@/state/chat-attachments";
import { storedToolInput } from "@/state/chat-tool-input";
import {
  DRAFT_TAKEN,
  type DraftTake,
  type ReturnDraft,
} from "@/state/composer-drafts";

/**
 * A tool call as the thread stores it. A continuation names each call it
 * answers by echoing the stored call, so every field the server keeps is
 * kept here as read, never rebuilt.
 */
const storedToolCallSchema = v.looseObject({
  type: v.literal("tool-call"),
  id: v.pipe(v.string(), v.minLength(1)),
  name: v.string(),
  state: v.string(),
  input: v.optional(v.unknown()),
  arguments: v.optional(v.string()),
  approval: v.optional(
    v.looseObject({
      id: v.pipe(v.string(), v.minLength(1)),
      needsApproval: v.boolean(),
      approved: v.optional(v.boolean()),
    }),
  ),
});

type StoredToolCall = v.InferOutput<typeof storedToolCallSchema>;

/**
 * A thread's local run target, as much of it as an answer names. The server
 * checks the target itself; the phone only passes back what the thread
 * stores, without the contract's runner protocol, which this app does not
 * load.
 */
const localRunTargetSchema = v.object({
  kind: v.literal("local"),
  harness: v.pipe(v.string(), v.minLength(1)),
  model: v.pipe(v.string(), v.minLength(1)),
  approvals: v.optional(v.string()),
  reasoningEffort: v.optional(v.nullable(v.string())),
});

export type LocalRunTarget = v.InferOutput<typeof localRunTargetSchema>;

/** The thread's run target when its turns run on the person's computer. */
export const localRunTargetOf = (
  runTarget: unknown,
): LocalRunTarget | undefined => {
  const target = v.safeParse(localRunTargetSchema, runTarget);
  return target.success ? target.output : undefined;
};

/** One interrupt a paused turn waits on, as its resume snapshot stores it. */
const pendingInterruptSchema = v.looseObject({
  id: v.pipe(v.string(), v.minLength(1)),
  reason: v.string(),
  toolCallId: v.optional(v.string()),
  metadata: v.optional(v.record(v.string(), v.unknown())),
});

/**
 * What a stored assistant message says about a turn that waits for the
 * person: its outcome, and the snapshot the answer resumes (the run that
 * paused and the interrupts it paused on).
 */
const awaitingMetadataSchema = v.looseObject({
  turnOutcome: v.looseObject({ type: v.literal("awaiting-user") }),
  resumeSnapshot: v.optional(
    v.looseObject({
      resumeState: v.looseObject({ runId: v.pipe(v.string(), v.minLength(1)) }),
      pendingInterrupts: v.array(pendingInterruptSchema),
    }),
  ),
});

const turnOutcomeSchema = v.looseObject({
  turnOutcome: v.looseObject({ type: v.string() }),
});

/** A tool call the turn waits for the person to allow or deny. */
export type PendingApproval = {
  readonly interruptId: string;
  readonly toolName: string;
  readonly input: unknown;
  readonly call: StoredToolCall;
};

/**
 * The model's clarifying questions (the `ask-user` tool), which the person
 * answers with an option or their own words. The browser resolves the call,
 * so its interrupt is the call's client-tool interrupt.
 */
type PendingAsk = {
  readonly interruptId: string;
  readonly questions: readonly AskUserQuestion[];
  readonly call: StoredToolCall;
};

/** What the person entered for each ask of a turn, by interrupt id. */
export type AskDrafts = Readonly<
  Record<string, Readonly<Record<number, AskUserDraft>>>
>;

export const draftsOfAsk = (drafts: AskDrafts, interruptId: string) =>
  Object.hasOwn(drafts, interruptId) ? (drafts[interruptId] ?? {}) : {};

/**
 * The person's own words in a turn's steps that closed without sending, with
 * the question each answers (`unsentAskUserWords`), in the order asked.
 */
export const unsentStepWords = (
  asks: readonly Pick<PendingAsk, "interruptId" | "questions">[],
  drafts: AskDrafts,
): string =>
  asks
    .map(({ interruptId, questions }) =>
      unsentAskUserWords(
        questions,
        draftsOfAsk(drafts, interruptId),
        initialAskUserDrafts(questions),
      ),
    )
    .filter((words) => words !== "")
    .join("\n\n");

/**
 * Whose calls a paused turn holds: stella's own models (`cloud`), or a
 * coding agent on the person's computer (`harness`), whose answer the
 * server forwards to that computer and which a continuation must say runs
 * there.
 */
/** Where the turn an answer goes to runs, as the answer names it. */
export type AnswerRunTarget = LocalRunTarget | ChatCloudRunTarget;

type PendingOwner =
  | {
      readonly type: "cloud";
      /** The thread's own, or stella's default once the thread has moved to a
       *  computer: the turn that asked still runs in the cloud. `undefined`
       *  where the thread names no target the phone can read. */
      readonly runTarget: ChatCloudRunTarget | undefined;
    }
  | { readonly type: "harness"; readonly runTarget: LocalRunTarget };

type Resumable = {
  /** The paused assistant message the answer continues. */
  readonly messageId: string;
  /** Older cloud conversations stored the paused calls without a run snapshot. */
  readonly parentRunId: string | null;
  readonly owner: PendingOwner;
};

/**
 * A draft the model wrote with `create-document`, which the client compiles
 * and answers with the compiler's report, as the web does. It asks the
 * person nothing; the phone compiles it when it answers the rest.
 */
export type PendingDocument = {
  readonly interruptId: string;
  readonly input: CreateDocumentInput;
  readonly call: StoredToolCall;
};

/**
 * Why only another place can give what a paused turn waits for: a browser
 * command the person allowed, which runs in the browser on their computer;
 * a key, or an app to connect, which the API takes only from a signed-in
 * browser (`API_OAUTH_ROUTES` keeps keys and connections away from a phone
 * token); or anything else this build cannot read.
 */
export type ElsewhereReason =
  | "browser"
  | "secret"
  /** A question for a secret, beside waits this phone cannot answer with it. */
  | "secret-question"
  | "connector"
  | "review"
  | "other";

/**
 * What a paused turn waits for: the steps of one model turn (approvals of
 * the calls it wants to run, its clarifying questions, the drafts it wrote),
 * a question a coding agent on the person's computer asked, or input this
 * phone cannot give, and why.
 */
export type PendingInput =
  | (Resumable & {
      readonly type: "steps";
      readonly nestedInterrupts: ReadonlySet<string>;
      readonly approvals: readonly PendingApproval[];
      readonly asks: readonly PendingAsk[];
      readonly documents: readonly PendingDocument[];
    })
  | (Resumable & {
      readonly type: "question";
      readonly pause: LocalRunQuestionPause;
      readonly call: StoredToolCall;
    })
  | { readonly type: "elsewhere"; readonly reason: ElsewhereReason };

/** A stored message, as much of it as tells whether its turn waits. */
type StoredMessageView = {
  readonly id: string;
  readonly role: string;
  readonly metadata?: unknown;
  readonly parts: readonly unknown[];
};

const elsewhere = (reason: ElsewhereReason): PendingInput => ({
  type: "elsewhere",
  reason,
});

/** Pair each server wait with exactly one interrupt, independent of order. */
const bindPendingCalls = (
  message: StoredMessageView,
  resumeSnapshot: v.InferOutput<
    typeof awaitingMetadataSchema
  >["resumeSnapshot"],
) => {
  const waits = memberWaitPartsOf(message);
  const ownParts = new Set(message.parts);
  const nestedCalls = new Set<string>();
  const calls = new Map<string, StoredToolCall>();
  for (const { part, wait } of waits) {
    const call = v.safeParse(storedToolCallSchema, part);
    if (!call.success || calls.has(wait.toolCallId)) {
      return undefined;
    }
    calls.set(wait.toolCallId, call.output);
    if (!ownParts.has(part)) {
      nestedCalls.add(wait.toolCallId);
    }
  }
  // Only top-level cloud calls can be answered by their stored message
  // alone. A child or a desktop run needs its original interrupt binding.
  if (
    !resumeSnapshot &&
    (nestedCalls.size > 0 || [...calls.values()].some(isHarnessChatToolCall))
  ) {
    return undefined;
  }
  const pendingInterrupts =
    resumeSnapshot?.pendingInterrupts ??
    [...calls.values()].map((call) => ({
      id:
        call.state === "approval-requested" && call.approval
          ? call.approval.id
          : call.id,
      toolCallId: call.id,
      reason: "tool_call",
    }));
  const nestedInterrupts = new Set<string>();
  const seen = new Set<string>();
  const bound: {
    call: StoredToolCall;
    interruptId: string;
    pause: LocalRunQuestionPause | null;
  }[] = [];
  for (const interrupt of pendingInterrupts) {
    if (seen.has(interrupt.id)) {
      return undefined;
    }
    seen.add(interrupt.id);
    // Approval interrupts are bound by approval id. Older snapshots omit
    // toolCallId, while client calls and local questions name the call.
    const call =
      interrupt.toolCallId === undefined
        ? [...calls.values()].find(
            (candidate) =>
              candidate.state === "approval-requested" &&
              candidate.approval?.id === interrupt.id,
          )
        : calls.get(interrupt.toolCallId);
    if (!call) {
      return undefined;
    }
    calls.delete(call.id);
    if (nestedCalls.has(call.id)) {
      nestedInterrupts.add(interrupt.id);
    }
    const pause = localRunQuestionPauseOf([interrupt]);
    if (
      pause !== null &&
      (call.state !== "input-complete" ||
        !isHarnessChatToolCall(call) ||
        nestedCalls.has(call.id))
    ) {
      return undefined;
    }
    bound.push({ call, interruptId: interrupt.id, pause });
  }
  // The server accepts only a complete answer to the whole turn.
  return calls.size === 0 ? { bound, nestedInterrupts } : undefined;
};

/**
 * What the thread's latest message waits for, or null when its turn waits
 * for nothing. Read from what the server stores, so the same card shows
 * whether the turn paused while this phone streamed it or long before the
 * thread was opened. A turn this phone could only answer partly waits
 * `elsewhere`: the server takes an answer only to everything at once.
 */
export const pendingInputOf = ({
  message,
  runTarget,
}: {
  readonly message: StoredMessageView | undefined;
  /** The thread's run target as the server stores it. */
  readonly runTarget: unknown;
}): PendingInput | null => {
  if (message?.role !== "assistant") {
    return null;
  }
  const outcome = v.safeParse(turnOutcomeSchema, message.metadata);
  if (!outcome.success || outcome.output.turnOutcome.type !== "awaiting-user") {
    return null;
  }
  const awaiting = v.safeParse(awaitingMetadataSchema, message.metadata);
  if (!awaiting.success) {
    return elsewhere("other");
  }
  const { resumeSnapshot } = awaiting.output;
  const bindings = bindPendingCalls(message, resumeSnapshot);
  if (!bindings) {
    return elsewhere("other");
  }
  const { bound, nestedInterrupts } = bindings;
  const asksSecret = bound.some(
    ({ pause }) => pause !== null && asksForSecret(pause.questions),
  );
  const unanswerable = (reason: ElsewhereReason) =>
    elsewhere(asksSecret ? "secret-question" : reason);
  const approvals: PendingApproval[] = [];
  const asks: PendingAsk[] = [];
  const documents: PendingDocument[] = [];
  const questions: { pause: LocalRunQuestionPause; call: StoredToolCall }[] =
    [];
  for (const { call, interruptId, pause } of bound) {
    if (pause !== null) {
      questions.push({ pause, call });
      continue;
    }
    if (call.state === "approval-requested") {
      if (call.approval?.id !== interruptId) {
        return unanswerable("other");
      }
      approvals.push({
        interruptId,
        toolName: call.name,
        input: storedToolInput(call),
        call,
      });
      continue;
    }
    const step = clientStepOf(interruptId, call);
    switch (step.type) {
      case "ask":
        asks.push(step.ask);
        continue;
      case "document":
        documents.push(step.document);
        continue;
      case "elsewhere":
        return unanswerable(step.reason);
    }
  }

  const owner = ownerOf(
    bound.map(({ call }) => call),
    runTarget,
  );
  const [question, ...moreQuestions] = questions;
  if (owner === undefined || moreQuestions.length > 0) {
    return unanswerable("other");
  }
  const resumable = {
    messageId: message.id,
    parentRunId: resumeSnapshot?.resumeState.runId ?? null,
    owner,
  };
  const steps = approvals.length + asks.length + documents.length;
  if (question !== undefined) {
    return steps === 0
      ? { ...resumable, type: "question", ...question }
      : unanswerable("other");
  }
  return steps === 0
    ? elsewhere("other")
    : {
        ...resumable,
        type: "steps",
        approvals,
        asks,
        documents,
        nestedInterrupts,
      };
};

/** What a client-tool interrupt asks of the person, if the phone can give it. */
type ClientStep =
  | { readonly type: "ask"; readonly ask: PendingAsk }
  | { readonly type: "document"; readonly document: PendingDocument }
  | { readonly type: "elsewhere"; readonly reason: ElsewhereReason };

/** The tools whose call only a place other than the phone resolves, and why. */
const ELSEWHERE_TOOLS: Readonly<Record<string, ElsewhereReason>> = {
  [BROWSER_CONTROL_TOOL_NAME]: "browser",
  suggest_changes: "review",
  [REQUEST_SECRET_TOOL_NAME]: "secret",
  [CONNECT_CONNECTOR_TOOL_NAME]: "connector",
};

/**
 * The step a client-tool interrupt waits on: the model's questions or a
 * draft to compile, each a call still waiting for its result whose input
 * parses (one that does not could only be answered with something the
 * server refuses), or a tool only another place resolves.
 */
function clientStepOf(interruptId: string, call: StoredToolCall): ClientStep {
  // memberWaitPartsOf already restricted this to unresolved client calls,
  // including approved calls that still need their client result.
  const reason = Object.hasOwn(ELSEWHERE_TOOLS, call.name)
    ? (ELSEWHERE_TOOLS[call.name] ?? "other")
    : "other";
  if (call.name === ASK_USER_TOOL_NAME) {
    const input = v.safeParse(askUserInputSchema, storedToolInput(call));
    return input.success
      ? {
          type: "ask",
          ask: {
            interruptId,
            questions: input.output.questions,
            call,
          },
        }
      : { type: "elsewhere", reason };
  }
  if (call.name === CREATE_DOCUMENT_TOOL_NAME) {
    const input = v.safeParse(createDocumentInputSchema, storedToolInput(call));
    return input.success
      ? {
          type: "document",
          document: { interruptId, input: input.output, call },
        }
      : { type: "elsewhere", reason };
  }
  return { type: "elsewhere", reason };
}

/**
 * Who answers the calls: all stella's, or all the computer's, never a mix.
 * A computer's calls are answered through the thread's local run target,
 * so a thread without one cannot answer them from here. stella's own calls
 * are answered in the cloud, whatever target the thread takes next.
 */
function ownerOf(
  calls: readonly StoredToolCall[],
  runTarget: unknown,
): PendingOwner | undefined {
  const harness = calls.filter((call) => isHarnessChatToolCall(call));
  if (harness.length === 0) {
    const own = v.safeParse(chatCloudRunTargetSchema, runTarget);
    if (own.success) {
      return { type: "cloud", runTarget: own.output };
    }
    return {
      type: "cloud",
      runTarget:
        localRunTargetOf(runTarget) === undefined
          ? undefined
          : CHAT_CLOUD_RUN_TARGET,
    };
  }
  if (harness.length !== calls.length) {
    return undefined;
  }
  const target = localRunTargetOf(runTarget);
  return target === undefined
    ? undefined
    : { type: "harness", runTarget: target };
}

/**
 * The person's answer: to a turn's steps, each approval allowed or denied
 * and each set of the model's questions given its output, by interrupt id,
 * with each draft's compiled result; or to a coding agent's question, its
 * answers, or `null` to dismiss it, which stops the agent's turn.
 */
export type PendingAnswer =
  | {
      readonly type: "steps";
      readonly allowed: Readonly<Record<string, boolean>>;
      readonly asked: Readonly<Record<string, AskUserOutput>>;
      readonly documents: Readonly<Record<string, unknown>>;
    }
  | {
      readonly type: "question";
      readonly answers: ChatLocalRunQuestionReply["answers"] | null;
    };

/**
 * What a message steered into a turn that waits answers first: every
 * approval the coding agent on the member's computer asks for, declined, so
 * the turn goes on with the message (as the member's own Deny would). `null`
 * for any other wait: a question is never dismissed for a message, and a
 * cloud turn takes none mid-turn.
 */
export const declinedForSteer = (
  pending: Exclude<PendingInput, { type: "elsewhere" }>,
): PendingAnswer | null =>
  pending.type === "steps" &&
  pending.owner.type === "harness" &&
  pending.approvals.length > 0 &&
  pending.asks.length === 0 &&
  pending.documents.length === 0
    ? {
        type: "steps",
        allowed: Object.fromEntries(
          pending.approvals.map(({ interruptId }) => [interruptId, false]),
        ),
        asked: {},
        documents: {},
      }
    : null;

/** What each open card holds, by the interrupt it answers. */
export const askCardDrafts =
  createQuestionDrafts<Readonly<Record<number, AskUserDraft>>>();
/** The options picked on a coding agent's question cards. */
export const questionCardPicks = createQuestionDrafts<LocalRunPickedOptions>();

type AskedQuestion = { readonly options?: readonly unknown[] | undefined };

/** The questions the turn waits on, whichever way they were asked. */
export const askedQuestionsOf = (
  pending: PendingInput,
): readonly AskedQuestion[] => {
  switch (pending.type) {
    case "elsewhere":
      return [];
    case "question":
      return pending.pause.questions;
    case "steps":
      return pending.asks.flatMap(({ questions }) => questions);
    default:
      pending satisfies never;
      return panic("Unhandled pending input");
  }
};

/** What the message box asks for while a message answers `questions`. */
export const replyPlaceholderKey = (
  questions: readonly AskedQuestion[],
): "questionPlaceholder" | "questionReplyPlaceholder" =>
  questions.some(({ options }) => options !== undefined && options.length > 0)
    ? "questionReplyPlaceholder"
    : "questionPlaceholder";

/** What a message typed now finds the turn waiting for. */
export const sendWaitOf = (pending: PendingInput): ChatSendWait => {
  switch (pending.type) {
    case "elsewhere":
      return pending.reason === "secret-question"
        ? CHAT_SEND_WAIT.secretQuestion
        : CHAT_SEND_WAIT.other;
    case "question":
      return localRunQuestionSendWait(pending.pause.questions);
    case "steps":
      if (pending.approvals.length > 0) {
        return CHAT_SEND_WAIT.approval;
      }
      // Two cards leave no telling which one the words answer.
      return pending.asks.length === 1
        ? CHAT_SEND_WAIT.question
        : CHAT_SEND_WAIT.other;
    default:
      pending satisfies never;
      return panic("Unhandled pending input");
  }
};

/**
 * What a message sent now finds the turn waiting for. Only raw words of the
 * person asked answer it, but a card that asks them for a secret keeps every
 * message in the box, anonymized or not: its words may be that secret.
 */
export const messageWaitOf = ({
  anonymized,
  mayAnswer,
  pending,
}: {
  anonymized: boolean;
  /** What the turn waits for is this person's to answer. */
  mayAnswer: boolean;
  pending: PendingInput;
}): ChatSendWait => {
  if (!mayAnswer) {
    return CHAT_SEND_WAIT.other;
  }
  const wait = sendWaitOf(pending);
  return anonymized && wait !== CHAT_SEND_WAIT.secretQuestion
    ? CHAT_SEND_WAIT.other
    : wait;
};

/**
 * The answer a message typed into the composer gives what the turn waits on:
 * its words, with the options picked on the card and the drafts the turn
 * wrote compiled as the card sends them. `null` when they answer nothing.
 */
export const pendingAnswerOfReply = (
  pending: Exclude<PendingInput, { type: "elsewhere" }>,
  words: string,
  documents: Readonly<Record<string, unknown>>,
): PendingAnswer | null => {
  if (sendWaitOf(pending) !== CHAT_SEND_WAIT.question) {
    return null;
  }
  if (pending.type === "question") {
    const { interruptId, questions } = pending.pause;
    const answers = localRunAnswersOfReply(
      questions,
      questionCardPicks.read(interruptId),
      words,
    );
    return answers === null ? null : { type: "question", answers };
  }
  return {
    type: "steps",
    allowed: {},
    asked: Object.fromEntries(
      pending.asks.map(({ interruptId, questions }) => [
        interruptId,
        askUserOutputOfReply(questions, askCardDrafts.read(interruptId), words),
      ]),
    ),
    documents,
  };
};

/**
 * The question a run asks beside its running turn that decides where a
 * message goes: answered with its words (`answer_question`), or with the
 * options picked on the card and the words right after (`answer_then_steer`);
 * or one that asks for a secret, which the box then holds back
 * (`enter_in_card`), whatever else is open. Any other is the oldest open
 * request, the one its card shows; `null` when that asks no question.
 */
export const liveQuestionOf = (
  requests: readonly ChatLocalRunRequest[],
  steering: ChatTurnSteering,
): {
  readonly intent: "answer_question" | "answer_then_steer" | "enter_in_card";
  readonly pause: LocalRunQuestionPause;
} | null => {
  const open = openLocalRunRequestForMessage(requests);
  if (open?.ask.kind !== "question") {
    return null;
  }
  const { questions } = open.ask;
  const intent = chatSendIntent(
    {
      type: "waiting_on_member",
      steering,
      wait: localRunQuestionSendWait(questions),
    },
    CHAT_MEMBER_SEND_ACTION.send,
  );
  return intent === CHAT_SEND_INTENT.answerQuestion ||
    intent === CHAT_SEND_INTENT.answerThenSteer ||
    intent === CHAT_SEND_INTENT.enterInCard
    ? { intent, pause: { interruptId: open.requestId, questions } }
    : null;
};

/**
 * What became of an answer to a run's request: what the server said, or that
 * it said nothing. `not_sent`: it does not have the answer; `unknown`: the
 * request got no answer, so it may.
 */
export type RequestAnswerDelivery =
  | ChatLocalRunRequestAnswerOutcome
  | { readonly type: "not_sent" }
  | { readonly type: "unknown" };

/**
 * Why the run did not take the answer a message gave it, or `null` when it
 * did.
 */
export const liveReplyRefusalOf = (
  outcome: RequestAnswerDelivery,
): SendRefusal | null => {
  switch (outcome.type) {
    case "not_sent":
      return "reply-not-sent";
    case "unknown":
      return "reply-unconfirmed";
    case "answered":
      return null;
    case "refused":
      return outcome.reason === "partial_answer_not_taken"
        ? "reply-partial-not-taken"
        : "reply-not-sent";
    case "already_resolved":
    case "cancelled":
    case "expired":
      return "reply-question-closed";
    default:
      outcome satisfies never;
      return panic("Unhandled request answer outcome");
  }
};

/**
 * Hands a message to a run that asked several questions: the options picked
 * as their answer, then the words as a message to the run. The words follow
 * only an answer the run took; `onNotTaken` hands them back, with why, when
 * either did not go.
 */
export const answerThenSteer = async ({
  answer,
  onNotTaken,
  steer,
}: {
  readonly answer: () => Promise<RequestAnswerDelivery>;
  readonly onNotTaken: ReturnDraft;
  /** Hands the words to the running turn; it reports a later refusal
   *  through `onNotTaken` itself. */
  readonly steer: () => DraftTake;
}): Promise<void> => {
  const refusal = liveReplyRefusalOf(await answer());
  if (refusal !== null) {
    onNotTaken(refusal);
    return;
  }
  const taken = steer();
  if (taken !== DRAFT_TAKEN) {
    onNotTaken(taken);
  }
};

/**
 * Answers the question a run asks beside its running turn with the words of
 * a message; `onRefused` hands them back when the run did not take them.
 */
export const replyToLiveQuestion = ({
  answer,
  onRefused,
  question: {
    intent,
    pause: { interruptId, questions },
  },
  steer,
  words,
}: {
  readonly answer: (
    requestId: string,
    reply: ChatLocalRunRequestAnswer,
  ) => Promise<RequestAnswerDelivery>;
  readonly onRefused: ReturnDraft;
  readonly question: NonNullable<ReturnType<typeof liveQuestionOf>>;
  /** Hands the words to the running turn; see `answerThenSteer`. */
  readonly steer: () => DraftTake;
  readonly words: string;
}): DraftTake => {
  const picks = questionCardPicks.read(interruptId);
  switch (intent) {
    case CHAT_SEND_INTENT.enterInCard:
      return "reply-secret-in-card";
    case CHAT_SEND_INTENT.answerThenSteer: {
      void (async () => {
        // The reader brings an HTML parser, which only this message needs.
        const reader = await Result.tryPromise(
          async () => await import("@stll/chat/html-to-markdown"),
        );
        if (Result.isError(reader)) {
          onRefused("reply-not-sent");
          return;
        }
        const answers = localRunPickedAnswers(questions, picks, {
          sent: words,
          read: reader.value.readMessageHtml(words),
        });
        if (answers === null) {
          onRefused("reply-too-long");
          return;
        }
        await answerThenSteer({
          answer: async () =>
            await answer(interruptId, { type: "question", answers }),
          onNotTaken: onRefused,
          steer,
        });
      })();
      return DRAFT_TAKEN;
    }
    case CHAT_SEND_INTENT.answerQuestion: {
      const answers = localRunAnswersOfReply(questions, picks, words);
      if (answers === null) {
        return "reply-too-long";
      }
      void (async () => {
        const refusal = liveReplyRefusalOf(
          await answer(interruptId, { type: "question", answers }),
        );
        if (refusal !== null) {
          onRefused(refusal);
        }
      })();
      return DRAFT_TAKEN;
    }
    default:
      intent satisfies never;
      return panic("Unhandled live question intent");
  }
};

type ResumeItem =
  | {
      readonly interruptId: string;
      readonly status: "resolved";
      readonly payload: unknown;
    }
  | { readonly interruptId: string; readonly status: "cancelled" };

/** One answered call: the call as sent, its resume item, and any result it adds. */
type Settled = {
  readonly part: unknown;
  readonly resume: ResumeItem;
  readonly result?: unknown;
};

const given = <T>(
  answers: Readonly<Record<string, T>>,
  interruptId: string,
): T | undefined =>
  Object.hasOwn(answers, interruptId) ? answers[interruptId] : undefined;

/** A call the client resolved: complete with `output`, and the result that answers it. */
const resolvedByClient = (
  call: StoredToolCall,
  interruptId: string,
  output: unknown,
): Settled => ({
  part: { ...call, state: "complete", output },
  resume: { interruptId, status: "resolved", payload: output },
  result: {
    type: "tool-result",
    toolCallId: call.id,
    content: JSON.stringify(output),
    state: "complete",
  },
});

/**
 * What a continuation carries for one answer: the paused message's answered
 * calls, each the stored call with only its answer changed, then the
 * results the client adds, and the resume item of each interrupt, as the
 * web sends them. An approval moves its call to `approval-responded`; the
 * model's questions and a draft move their call to `complete` with the
 * answer as its output and add the result that answers it; a coding agent's
 * question's call stays as stored, its answer riding in the resume payload.
 * Undefined when the answer does not answer every interrupt.
 */
export const continuationOf = (
  pending: Exclude<PendingInput, { type: "elsewhere" }>,
  answer: PendingAnswer,
):
  | { readonly parts: readonly unknown[]; readonly resume: ResumeItem[] }
  | undefined => {
  if (pending.type === "question") {
    if (answer.type !== "question") {
      return undefined;
    }
    const { interruptId } = pending.pause;
    return {
      parts: [pending.call],
      resume: [
        answer.answers === null
          ? { interruptId, status: "cancelled" }
          : {
              interruptId,
              status: "resolved",
              payload: { answers: answer.answers },
            },
      ],
    };
  }
  if (answer.type !== "steps") {
    return undefined;
  }
  const settled = [
    ...pending.approvals.map((approval): Settled | undefined => {
      const approved = given(answer.allowed, approval.interruptId);
      const stored = approval.call.approval;
      return approved === undefined || stored === undefined
        ? undefined
        : {
            part: {
              ...approval.call,
              state: "approval-responded",
              approval: { ...stored, approved },
            },
            resume: {
              interruptId: approval.interruptId,
              status: "resolved",
              payload: { approved },
            },
          };
    }),
    ...pending.asks.map((ask): Settled | undefined => {
      const output = given(answer.asked, ask.interruptId);
      return output === undefined ||
        askUserOutputRefusal(ask.questions, output) !== null
        ? undefined
        : resolvedByClient(ask.call, ask.interruptId, output);
    }),
    ...pending.documents.map((document): Settled | undefined => {
      const output = given(answer.documents, document.interruptId);
      return output === undefined
        ? undefined
        : resolvedByClient(document.call, document.interruptId, output);
    }),
  ];
  const complete = settled.flatMap((step) =>
    step === undefined ? [] : [step],
  );
  if (complete.length !== settled.length) {
    return undefined;
  }
  // Child calls are server-owned. Their answers travel only in resume,
  // never as new top-level calls or tool results authored by the phone.
  const own = complete.filter(
    ({ resume }) => !pending.nestedInterrupts.has(resume.interruptId),
  );
  return {
    parts: [
      ...own.map(({ part }) => part),
      ...own.flatMap(({ result }) => (result === undefined ? [] : [result])),
    ],
    resume: complete.map(({ resume }) => resume),
  };
};

/**
 * The approvals once a grant on `toolName` is stored: every other approval
 * of the step the grant covers is allowed too, as the web's cards answer
 * themselves once a grant covers them. A tool asked about on every call is
 * never covered, and an approval already answered keeps its answer.
 */
export const allowedWithGrant = (
  approvals: readonly PendingApproval[],
  allowed: Readonly<Record<string, boolean>>,
  toolName: string,
): Record<string, boolean> => ({
  ...Object.fromEntries(
    approvals.flatMap(({ interruptId, toolName: approvalTool }) =>
      grantableApproval(approvalTool) &&
      isChatToolCoveredByGrantOn(toolName, approvalTool)
        ? [[interruptId, true] as const]
        : [],
    ),
  ),
  // An approval already answered keeps its answer.
  ...allowed,
});

/**
 * Whether the person may allow `toolName` for the conversation or always,
 * as the web's approval card offers it: only a tool the grant policy lets a
 * stored grant cover.
 */
export const grantableApproval = (toolName: string): boolean =>
  isGrantableChatTool(toolName) && !requiresPerCallChatApproval(toolName);

/** Whether two reads name the same pause, so an answer to one still fits the other. */
export const isSamePendingInput = (
  left: PendingInput | null,
  right: PendingInput | null,
): boolean => {
  if (left === null || right === null || left.type !== right.type) {
    return left === right;
  }
  if (left.type === "elsewhere" || right.type === "elsewhere") {
    return true;
  }
  return (
    left.messageId === right.messageId &&
    pendingInputKey(left) === pendingInputKey(right) &&
    left.parentRunId === right.parentRunId
  );
};

/** What the thread's live turn says about the card, when one is on screen. */
type LiveTurnView = {
  /** Whether the turn's answer is still arriving. */
  readonly streaming: boolean;
  /** The paused message the turn continues, when it is the card's answer. */
  readonly continues: string | undefined;
};

/**
 * Whether the card for what the thread waits for is on screen. A turn
 * streaming its answer has nothing to ask yet, so the card waits for it to
 * end; the run an answer from this card started is the exception, and the
 * card stays (held while the answer is on its way), so an answer the
 * server refuses keeps what the person entered.
 */
export const showsPendingInput = (live: LiveTurnView | null): boolean =>
  live === null || !live.streaming || live.continues !== undefined;

/**
 * The identity a card keeps its entries under: the same pause read again
 * (after a refused answer, or a refresh) keeps them; a new pause starts
 * empty.
 */
export const pendingInputKey = (
  pending: Exclude<PendingInput, { type: "elsewhere" }>,
): string =>
  pending.type === "question"
    ? `question:${pending.pause.interruptId}`
    : `steps:${pending.parentRunId ?? pending.messageId}:${[
        ...pending.approvals,
        ...pending.asks,
        ...pending.documents,
      ]
        .map(({ interruptId }) => interruptId)
        .join(",")}`;
