import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import * as v from "valibot";

import {
  CHAT_LOCAL_RUN_QUESTION_TOOL,
  chatLocalRunAnswersRefusal,
  type ChatLocalRunQuestion,
  chatLocalRunQuestionReplySchema,
  type LocalRunQuestionPause,
} from "@stll/api-contract/chat-local-run-question";
import type { ChatLocalRunRequest } from "@stll/api-contract/chat-local-run-request";
import {
  CHAT_CLOUD_RUN_TARGET,
  type ChatLocalRunTarget,
} from "@stll/api-contract/chat-run-target";
import {
  CHAT_SEND_WAIT,
  CHAT_TURN_STEERING,
} from "@stll/api-contract/chat-send-intent";
import { DESKTOP_RUNNER_MAX_INPUT_TEXT_LENGTH } from "@stll/api-contract/desktop-runner-answers";

import type { Fetch } from "@/connection/http";
import {
  createAccessTokenSource,
  createSessionStore,
  type StoredSession,
} from "@/connection/session";

import { ApiRequestError, mayHaveArrived } from "./api-request";
import { compileDraftDocument } from "./chat-documents";
import { readChatThread } from "./chat-messages";
import {
  allowedWithGrant,
  answerThenSteer,
  askCardDrafts,
  continuationOf,
  declinedForSteer,
  grantableApproval,
  isSamePendingInput,
  liveQuestionOf,
  messageWaitOf,
  pendingAnswerOfReply,
  pendingInputKey,
  pendingInputOf,
  replyToLiveQuestion,
  sendWaitOf,
  showsPendingInput,
  unsentStepWords,
} from "./chat-pending-input";
import type { PendingInput, RequestAnswerDelivery } from "./chat-pending-input";
import { chatContinueBody } from "./chat-stream";
import { DRAFT_TAKEN, type DraftTake } from "./composer-drafts";

/**
 * Conversations the API recorded against the web client: each step's
 * request as the web sent it, and the thread page the server stored after
 * it. The phone reads the same pages and must answer with the same
 * continuation.
 */
const recorded = (scenario: string) =>
  v.parse(
    v.looseObject({
      steps: v.array(
        v.looseObject({
          exchanges: v.array(
            v.looseObject({
              request: v.looseObject({
                runId: v.string(),
                parentRunId: v.optional(v.string()),
                resume: v.optional(v.unknown()),
                forwardedProps: v.looseObject({
                  message: v.looseObject({
                    id: v.string(),
                    parts: v.array(v.unknown()),
                  }),
                }),
              }),
              page: v.optional(
                v.looseObject({
                  activeTurnId: v.nullable(v.string()),
                  messages: v.array(
                    v.looseObject({
                      id: v.string(),
                      role: v.string(),
                      metadata: v.optional(v.unknown()),
                      parts: v.array(v.unknown()),
                    }),
                  ),
                }),
              ),
            }),
          ),
        }),
      ),
    }),
    JSON.parse(
      readFileSync(
        path.join(
          import.meta.dir,
          `../../../web/src/components/chat/__fixtures__/recorded-conversations/${scenario}.gen.json`,
        ),
        "utf-8",
      ),
    ),
  );

type Recorded = ReturnType<typeof recorded>;
type RecordedExchange = Recorded["steps"][number]["exchanges"][number];

const exchange = (
  conversation: Recorded,
  step: number,
  index = 0,
): RecordedExchange => {
  const found = conversation.steps[step]?.exchanges[index];
  if (found === undefined) {
    throw new Error(`The recording has no step ${String(step)}`);
  }
  return found;
};

const storedPage = (recordedExchange: RecordedExchange) => {
  const { page } = recordedExchange;
  if (page === undefined) {
    throw new Error("The exchange stored no page");
  }
  return page;
};

/** What the latest stored message of a recorded page waits for. */
const pendingOfPage = (
  recordedExchange: RecordedExchange,
  runTarget?: unknown,
): PendingInput | null =>
  pendingInputOf({
    message: storedPage(recordedExchange).messages.at(-1),
    runTarget,
  });

const answerable = (pending: PendingInput | null) => {
  if (pending === null || pending.type === "elsewhere") {
    throw new Error("The turn waits for nothing the phone can answer");
  }
  return pending;
};

/** The continuation the phone sends for an answer, as it goes on the wire. */
const wireBody = ({
  answer,
  pending,
  runId,
}: {
  answer: Parameters<typeof continuationOf>[1];
  pending: ReturnType<typeof answerable>;
  runId: string;
}) => {
  const settles = continuationOf(pending, answer);
  if (settles === undefined) {
    throw new Error("The answer does not answer the pause");
  }
  // The text the request carries, read back as the server reads it.
  const sent = JSON.stringify(
    chatContinueBody({
      anonymized: false,
      continuation: {
        messageId: pending.messageId,
        parentRunId: pending.parentRunId,
        ...settles,
      },
      matterId: undefined,
      runId,
      runTarget: pending.owner.runTarget,
      threadId: THREAD_ID,
    }),
  );
  return v.parse(sentBodySchema, JSON.parse(sent));
};

/** The fields of a sent continuation these tests read. */
const sentBodySchema = v.looseObject({
  parentRunId: v.unknown(),
  resume: v.unknown(),
  forwardedProps: v.looseObject({
    message: v.looseObject({
      id: v.unknown(),
      role: v.unknown(),
      parts: v.unknown(),
    }),
  }),
  data: v.unknown(),
});

const THREAD_ID = "00000000-0000-7000-8000-000000000002";

describe("a turn waiting for an approval", () => {
  const deny = recorded("deny");

  test("is read from the stored thread with the call it asks to run", () => {
    const pending = answerable(pendingOfPage(exchange(deny, 0)));
    expect(pending.type).toBe("steps");
    expect(pending.owner).toEqual({
      type: "cloud",
      runTarget: CHAT_CLOUD_RUN_TARGET,
    });
    expect(pending.parentRunId).toBe("run-recorded-1");
    expect(
      pending.type === "steps"
        ? pending.approvals.map(({ interruptId, toolName, input }) => ({
            interruptId,
            toolName,
            input,
          }))
        : [],
    ).toEqual([
      {
        interruptId: "approval_call-1",
        toolName: "mcp__external__delete",
        input: { name: "call-1" },
      },
    ]);
  });

  test("is denied with the continuation the web sends", () => {
    const pending = answerable(pendingOfPage(exchange(deny, 0)));
    const { request } = exchange(deny, 1);
    const body = wireBody({
      answer: {
        type: "steps",
        allowed: { "approval_call-1": false },
        asked: {},
        documents: {},
      },
      pending,
      runId: request.runId,
    });
    expect(body.parentRunId).toBe(request.parentRunId);
    expect(body.resume).toEqual(request.resume);
    expect(body.forwardedProps.message.id).toBe(
      request.forwardedProps.message.id,
    );
    expect(body.forwardedProps.message.role).toBe("assistant");
    expect(body.forwardedProps.message.parts).toEqual(
      request.forwardedProps.message.parts,
    );
    // The envelope's copies agree, or the server refuses it.
    expect(body.data).toEqual(body.forwardedProps);
    expect(body.forwardedProps["resume"]).toEqual(body.resume);
  });

  test("is declined, every approval of it, for a message steered into a turn on the computer", () => {
    const cloud = answerable(pendingOfPage(exchange(deny, 0)));
    expect(cloud.type).toBe("steps");
    // A cloud turn takes no message mid-turn, so nothing is declined for one.
    expect(declinedForSteer(cloud)).toBeNull();
    const onComputer = {
      ...cloud,
      owner: { type: "harness", runTarget: LOCAL_TARGET },
    } satisfies PendingInput;
    expect(declinedForSteer(onComputer)).toEqual({
      type: "steps",
      allowed: { "approval_call-1": false },
      asked: {},
      documents: {},
    });
  });

  test("is allowed with the continuation the web sends", () => {
    const allowed = recorded("single-approval");
    const pending = answerable(pendingOfPage(exchange(allowed, 0)));
    const { request } = exchange(allowed, 1);
    const body = wireBody({
      answer: {
        type: "steps",
        allowed: { "approval_call-1": true },
        asked: {},
        documents: {},
      },
      pending,
      runId: request.runId,
    });
    expect(body.resume).toEqual(request.resume);
    expect(body.forwardedProps.message.parts).toEqual(
      request.forwardedProps.message.parts,
    );
  });

  test("waits for every call of one step to be decided, and sends them together", () => {
    const both = recorded("approvals-in-one-step");
    const pending = answerable(pendingOfPage(exchange(both, 0)));
    expect(
      continuationOf(pending, {
        type: "steps",
        allowed: { "approval_call-1": true },
        asked: {},
        documents: {},
      }),
    ).toBeUndefined();
    // The web sends both answers in the step that decides the last one.
    const { request } = exchange(both, 2);
    const body = wireBody({
      answer: {
        type: "steps",
        allowed: { "approval_call-1": true, "approval_call-2": true },
        asked: {},
        documents: {},
      },
      pending,
      runId: request.runId,
    });
    expect(body.resume).toEqual(request.resume);
    expect(body.forwardedProps.message.parts).toEqual(
      request.forwardedProps.message.parts,
    );
  });

  test("is gone once the answer settles it, wherever it was given", () => {
    const pending = answerable(pendingOfPage(exchange(deny, 0)));
    const settled = pendingOfPage(exchange(deny, 1));
    expect(settled).toBeNull();
    expect(isSamePendingInput(pending, settled)).toBe(false);
    expect(isSamePendingInput(pending, pendingOfPage(exchange(deny, 0)))).toBe(
      true,
    );
  });

  test("reads the same from the thread as the server serves it", async () => {
    // The recording predates shared chats; the server now says on every
    // page that the chat is the reader's own.
    const page = {
      access: { type: "owner", sharing: "private" },
      authorship: { type: "private" },
      ...storedPage(exchange(deny, 0)),
    };
    const fetch: Fetch = async () => Response.json(page);
    const read = await readChatThread({
      fetch,
      matterId: undefined,
      source: sourceFor(fetch),
      threadId: THREAD_ID,
    });
    expect(read.isOk() ? read.value.pendingInput : read.error._tag).toEqual(
      pendingOfPage(exchange(deny, 0)),
    );
    expect(read.isOk() ? read.value.activeTurnId : null).toBe(
      page.activeTurnId,
    );
  });
});

describe("an answer the server refuses", () => {
  const deny = recorded("deny");

  test("leaves the card on screen, held, from the send to the refusal", () => {
    const pending = answerable(pendingOfPage(exchange(deny, 0)));
    // Waiting; the answer's run starting, which continues the paused
    // message; then the refusal, which takes that run off the screen.
    const answering = [
      null,
      { streaming: true, continues: pending.messageId },
      null,
    ];
    expect(answering.map((live) => showsPendingInput(live))).toEqual([
      true,
      true,
      true,
    ]);
    // Any other answer still arriving has nothing to ask yet.
    expect(showsPendingInput({ streaming: true, continues: undefined })).toBe(
      false,
    );
    expect(showsPendingInput({ streaming: false, continues: undefined })).toBe(
      true,
    );
  });

  test("keeps what was entered when the thread, read again, still waits on the same pause", () => {
    const asked = answerable(pendingOfPage(exchange(deny, 0)));
    // The thread is read again after the refusal: the same stored pause.
    const reread = answerable(pendingOfPage(exchange(deny, 0)));
    expect(reread).not.toBe(asked);
    expect(pendingInputKey(reread)).toBe(pendingInputKey(asked));
    // A different pause starts with nothing entered.
    const other = answerable(
      pendingOfPage(exchange(recorded("approvals-in-one-step"), 0)),
    );
    expect(pendingInputKey(other)).not.toBe(pendingInputKey(asked));
    const question = answerable(
      pendingInputOf({ message: pausedOnQuestion, runTarget: LOCAL_TARGET }),
    );
    expect(
      pendingInputKey(
        answerable(
          pendingInputOf({
            message: structuredClone(pausedOnQuestion),
            runTarget: LOCAL_TARGET,
          }),
        ),
      ),
    ).toBe(pendingInputKey(question));
  });
});

describe("a turn waiting for the model's questions", () => {
  const askUser = recorded("ask-user");
  const question = "Which side?";

  test("is read from the stored thread with the questions it asks", () => {
    const pending = answerable(pendingOfPage(exchange(askUser, 0)));
    expect(pending.owner).toEqual({
      type: "cloud",
      runTarget: CHAT_CLOUD_RUN_TARGET,
    });
    expect(pending.parentRunId).toBe("run-recorded-1");
    expect(
      pending.type === "steps"
        ? pending.asks.map(({ interruptId, questions }) => ({
            interruptId,
            questions,
          }))
        : pending.type,
    ).toEqual([
      {
        interruptId: "client_tool_call-1",
        questions: [{ question, reason: "It decides the draft." }],
      },
    ]);
  });

  test("is answered with the continuation the web sends", () => {
    const pending = answerable(pendingOfPage(exchange(askUser, 0)));
    const { request } = exchange(askUser, 1);
    const body = wireBody({
      answer: {
        type: "steps",
        allowed: {},
        asked: {
          "client_tool_call-1": { answers: [{ question, answer: "Buyer" }] },
        },
        documents: {},
      },
      pending,
      runId: request.runId,
    });
    expect(body.parentRunId).toBe(request.parentRunId);
    expect(body.resume).toEqual(request.resume);
    expect(body.data).toEqual(body.forwardedProps);
    expect(body.forwardedProps["resume"]).toEqual(body.resume);
    // The call moves to its answer and its result follows, as the web
    // sends them; the call's own fields stay the server's stored copy.
    const answerOf = (part: unknown) =>
      v.parse(
        v.looseObject({
          type: v.string(),
          id: v.optional(v.string()),
          toolCallId: v.optional(v.string()),
          state: v.optional(v.string()),
          output: v.optional(v.unknown()),
          content: v.optional(v.string()),
        }),
        part,
      );
    const pick = ({
      content,
      id,
      output,
      state,
      toolCallId,
      type,
    }: ReturnType<typeof answerOf>) => ({
      // The result carries the answers as JSON; its key order is the
      // serializer's, not part of the answer.
      content:
        content === undefined ? undefined : (JSON.parse(content) as unknown),
      id,
      output,
      state,
      toolCallId,
      type,
    });
    expect(
      v
        .parse(v.array(v.unknown()), body.forwardedProps.message.parts)
        .map((part) => pick(answerOf(part))),
    ).toEqual(
      request.forwardedProps.message.parts.map((part) => pick(answerOf(part))),
    );
  });

  test("is sent only once every question has an answer the server takes", () => {
    const pending = answerable(pendingOfPage(exchange(askUser, 0)));
    for (const answers of [
      {},
      { "client_tool_call-1": { answers: [] } },
      {
        "client_tool_call-1": {
          answers: [{ question: "Another?", answer: "Buyer" }],
        },
      },
      {
        "client_tool_call-1": {
          answers: [{ question, selected: ["Buyer"] }],
        },
      },
    ]) {
      expect(
        continuationOf(pending, {
          type: "steps",
          allowed: {},
          asked: answers,
          documents: {},
        }),
      ).toBe(undefined);
    }
    expect(
      continuationOf(pending, {
        type: "steps",
        allowed: { "client_tool_call-1": true },
        asked: {},
        documents: {},
      }),
    ).toBe(undefined);
  });

  test("keeps what was entered while the same pause is read again", () => {
    const first = answerable(pendingOfPage(exchange(askUser, 0)));
    const again = answerable(pendingOfPage(exchange(askUser, 0)));
    expect(pendingInputKey(first)).toBe(pendingInputKey(again));
    expect(isSamePendingInput(first, again)).toBe(true);
  });

  test("names nothing once the turn has settled", () => {
    expect(pendingOfPage(exchange(askUser, 1))).toBeNull();
  });
});

describe("a message sent while the turn waits", () => {
  const { approval, other, question, questionSet, secretQuestion } =
    CHAT_SEND_WAIT;
  const localQuestion = (questions: LocalRunQuestionPause["questions"]) => {
    const pending = answerable(
      pendingInputOf({ message: pausedOnQuestion, runTarget: LOCAL_TARGET }),
    );
    if (pending.type !== "question") {
      throw new Error("The turn waits on no local question");
    }
    return {
      ...pending,
      pause: { interruptId: QUESTION_REQUEST_ID, questions },
    };
  };
  const openQuestion = () => ({
    ...governingLaw,
    options: [...governingLaw.options],
    allowsFreeText: true,
  });

  test("goes to the cloud turn that asked, though the thread's next turn runs on the computer", () => {
    const asked = exchange(recorded("ask-user"), 0);
    const plan = { kind: "cloud", approvals: "plan" } as const;
    // A level above Ask may be above the organization's ceiling, which the
    // phone does not read; the server would refuse the answer.
    for (const [threadTarget, answered] of [
      [LOCAL_TARGET, CHAT_CLOUD_RUN_TARGET],
      [{ kind: "cloud", approvals: "full_auto" }, CHAT_CLOUD_RUN_TARGET],
      [plan, plan],
      [undefined, CHAT_CLOUD_RUN_TARGET],
    ] as const) {
      expect(answerable(pendingOfPage(asked, threadTarget)).owner).toEqual({
        type: "cloud",
        runTarget: answered,
      });
    }
  });

  test("answers a question only: never an approval, a secret or one of several", () => {
    for (const [pending, wait] of [
      [answerable(pendingOfPage(exchange(recorded("ask-user"), 0))), question],
      [localQuestion([openQuestion()]), question],
      [localQuestion([openQuestion(), openQuestion()]), questionSet],
      [localQuestion([openQuestion(), passphrase]), secretQuestion],
      [
        answerable(pendingOfPage(exchange(recorded("single-approval"), 0))),
        approval,
      ],
    ] as const) {
      expect(sendWaitOf(pending)).toBe(wait);
      expect(pendingAnswerOfReply(pending, "Buyer", {}) !== null).toBe(
        wait === question,
      );
    }
    expect(sendWaitOf({ type: "elsewhere", reason: "other" })).toBe(other);
  });

  test("replies to several questions with the continuation the web sends, picks included", () => {
    const replied = recorded("ask-user-reply");
    const pending = answerable(pendingOfPage(exchange(replied, 0)));
    const { request } = exchange(replied, 1);
    const interruptId =
      pending.type === "steps" ? (pending.asks[0]?.interruptId ?? "") : "";
    const unshare = askCardDrafts.share(interruptId, {
      0: { ownWords: false, picked: ["Buyer"], pickedBy: "user", text: "" },
    });
    const answer = pendingAnswerOfReply(
      pending,
      "Two years, and keep it short",
      {},
    );
    unshare();
    if (answer === null) {
      throw new Error("The message answers nothing");
    }
    expect(wireBody({ answer, pending, runId: request.runId }).resume).toEqual(
      request.resume,
    );
  });

  test("answers the question a running turn asks, once it is the open one", () => {
    const request = {
      requestId: QUESTION_REQUEST_ID,
      toolCallId: QUESTION_CALL_ID,
      status: "pending",
      ask: { kind: "question", questions: [openQuestion()] },
    } satisfies ChatLocalRunRequest;
    const { notSteerable, steerable } = CHAT_TURN_STEERING;
    expect(liveQuestionOf([request], notSteerable)).toEqual({
      intent: "answer_question",
      pause: { interruptId: QUESTION_REQUEST_ID, questions: [openQuestion()] },
    });
    expect(
      liveQuestionOf([{ ...request, status: "cancelled" }], steerable),
    ).toBeNull();
    const asking = (
      questions: Extract<
        ChatLocalRunRequest["ask"],
        { kind: "question" }
      >["questions"],
    ) =>
      ({
        ...request,
        ask: { kind: "question", questions },
      }) satisfies ChatLocalRunRequest;
    // A secret asked for keeps the message in the box, however the turn runs.
    for (const steering of [steerable, notSteerable]) {
      const secret = liveQuestionOf(
        [asking([{ ...passphrase, options: [] }])],
        steering,
      );
      expect(secret?.intent).toBe("enter_in_card");
    }
    // Whatever the run asked before it.
    const command = {
      requestId: "0198f3a4-6b1c-7d2e-8f3a-4b5c6d7e8f91",
      toolCallId: "call-command",
      status: "pending",
      ask: {
        kind: "approval",
        message: "Run the tests",
        reason: null,
        toolName: null,
        toolNamedBy: "agent",
        input: {},
        scope: { type: "unknown" },
        approvalKind: null,
        decisions: ["approve", "deny"],
      },
    } satisfies ChatLocalRunRequest;
    const secretRequest = asking([{ ...passphrase, options: [] }]);
    for (const earlier of [command, asking([openQuestion()])]) {
      expect(liveQuestionOf([earlier, secretRequest], steerable)?.intent).toBe(
        "enter_in_card",
      );
    }
    // A call that asked again: the request its card shows.
    const askedAgain = {
      ...asking([{ ...openQuestion(), id: "again" }]),
      requestId: "0198f3a4-6b1c-7d2e-8f3a-4b5c6d7e8f92",
    };
    expect(
      liveQuestionOf([asking([openQuestion()]), askedAgain], steerable)?.pause
        .interruptId,
    ).toBe(askedAgain.requestId);
    // Several at once: only a turn that then takes the words.
    const several = asking([openQuestion(), { ...openQuestion(), id: "term" }]);
    expect(liveQuestionOf([several], steerable)?.intent).toBe(
      "answer_then_steer",
    );
    expect(liveQuestionOf([several], notSteerable)).toBeNull();
  });

  test("stays in the box while a secret is asked for beside another wait", () => {
    const { metadata, parts } = pausedOnQuestion;
    const { pendingInterrupts, resumeState } = metadata.resumeSnapshot;
    const pending = pendingInputOf({
      message: {
        ...pausedOnQuestion,
        metadata: {
          ...metadata,
          resumeSnapshot: {
            resumeState,
            pendingInterrupts: [
              approvalInterrupt("call-1"),
              ...pendingInterrupts,
            ],
          },
        },
        parts: [...parts, serverCall("call-1", "delete_document")],
      },
      runTarget: LOCAL_TARGET,
    });
    if (pending === null) {
      throw new Error("The turn waits for nothing");
    }
    expect(messageWaitOf({ anonymized: false, mayAnswer: true, pending })).toBe(
      secretQuestion,
    );
  });

  test("stays in the box while a card asks its reader for a secret, anonymized or not", () => {
    for (const anonymized of [false, true]) {
      const waitOf = (
        questions: LocalRunQuestionPause["questions"],
        mayAnswer = true,
      ) =>
        messageWaitOf({
          anonymized,
          mayAnswer,
          pending: localQuestion(questions),
        });
      expect(waitOf([openQuestion(), passphrase])).toBe(secretQuestion);
      expect(waitOf([passphrase], false)).toBe(other);
      expect(waitOf([openQuestion()])).toBe(anonymized ? other : question);
    }
  });

  test("answers a running turn's question only when the run takes all of it", async () => {
    const reply = (
      intent: "answer_question" | "answer_then_steer" | "enter_in_card",
      words: string,
    ) => {
      const calls: string[] = [];
      const done = Promise.withResolvers<undefined>();
      const taken = replyToLiveQuestion({
        answer: async () => {
          calls.push("answer");
          return await Promise.resolve({ type: "answered" });
        },
        onRefused: (reason) => {
          calls.push(`kept: ${typeof reason === "string" ? reason : "steer"}`);
          done.resolve(undefined);
        },
        question: {
          intent,
          pause: {
            interruptId: QUESTION_REQUEST_ID,
            questions: [openQuestion()],
          },
        },
        steer: () => {
          calls.push("steer");
          done.resolve(undefined);
          return DRAFT_TAKEN;
        },
        words,
      });
      return { calls, done: done.promise, taken };
    };
    const max = DESKTOP_RUNNER_MAX_INPUT_TEXT_LENGTH;
    expect(reply("answer_question", "a".repeat(max + 1))).toMatchObject({
      calls: [],
      taken: "reply-too-long",
    });
    expect(reply("enter_in_card", "open sesame")).toMatchObject({
      calls: [],
      taken: "reply-secret-in-card",
    });
    // Each `*` reads as an escaped one, which the turn's limit counts.
    for (const [words, expected] of [
      ["Two years", ["answer", "steer"]],
      ["a".repeat(max + 1), ["kept: reply-too-long"]],
      ["*".repeat(max / 2 + 1), ["kept: reply-too-long"]],
    ] as const) {
      const { calls, done, taken } = reply("answer_then_steer", words);
      expect(taken).toBe(DRAFT_TAKEN);
      await done;
      expect(calls).toEqual([...expected]);
    }
  });

  test("hands several questions' words over only once the run took the options", async () => {
    const handOver = async (
      outcome: RequestAnswerDelivery,
      taken: DraftTake = DRAFT_TAKEN,
    ) => {
      const calls: string[] = [];
      await answerThenSteer({
        answer: async () => {
          calls.push("answer");
          return await Promise.resolve(outcome);
        },
        onNotTaken: (reason) => {
          calls.push(`kept: ${typeof reason === "string" ? reason : "steer"}`);
        },
        steer: () => {
          calls.push("steer");
          return taken;
        },
      });
      return calls;
    };
    expect(await handOver({ type: "answered" })).toEqual(["answer", "steer"]);
    expect(await handOver({ type: "answered" }, "failed")).toEqual([
      "answer",
      "steer",
      "kept: failed",
    ]);
    for (const [outcome, reason] of [
      [{ type: "not_sent" }, "reply-not-sent"],
      [{ type: "unknown" }, "reply-unconfirmed"],
      [{ type: "already_resolved" }, "reply-question-closed"],
      [{ type: "refused", reason: "run_full" }, "reply-not-sent"],
      [
        { type: "refused", reason: "partial_answer_not_taken" },
        "reply-partial-not-taken",
      ],
    ] as const) {
      expect(await handOver(outcome)).toEqual(["answer", `kept: ${reason}`]);
    }
  });
});

test("an answer whose request timed out on the way may have arrived", () => {
  for (const [status, mayHave] of [
    [undefined, true],
    [408, true],
    [409, false],
    [500, true],
  ] as const) {
    expect(
      mayHaveArrived(new ApiRequestError({ message: "failed", status })),
    ).toBe(mayHave);
  }
});

describe("a turn waiting for a draft the model wrote", () => {
  const clientTool = recorded("client-tool");

  test("is answered with the compiled draft, as the web sends it", () => {
    const pending = answerable(pendingOfPage(exchange(clientTool, 0)));
    if (pending.type !== "steps") {
      throw new Error("The draft is not a step");
    }
    expect(pending.approvals).toEqual([]);
    expect(pending.asks).toEqual([]);
    const [document] = pending.documents;
    if (document === undefined) {
      throw new Error("The turn waits for no draft");
    }
    const { request } = exchange(clientTool, 1);
    const body = wireBody({
      answer: {
        type: "steps",
        allowed: {},
        asked: {},
        documents: {
          [document.interruptId]: compileDraftDocument(
            document.input,
            "Could not create document",
          ),
        },
      },
      pending,
      runId: request.runId,
    });
    expect(body.parentRunId).toBe(request.parentRunId);
    expect(body.resume).toEqual(request.resume);
    expect(stepFields(body.forwardedProps.message.parts)).toEqual(
      stepFields(request.forwardedProps.message.parts),
    );
  });
});

/** A paused message of one model step, for steps the recordings lack. */
const pausedStep = ({
  interrupts,
  parts,
}: {
  interrupts: readonly unknown[];
  parts: readonly unknown[];
}) => ({
  id: "00000000-0000-7000-8000-0000000000m1",
  role: "assistant",
  metadata: {
    turnOutcome: { type: "awaiting-user" },
    resumeSnapshot: {
      resumeState: { threadId: THREAD_ID, runId: "run-step" },
      pendingInterrupts: interrupts,
    },
  },
  parts,
});

const serverCall = (id: string, name: string) => ({
  type: "tool-call",
  id,
  name,
  arguments: "{}",
  input: { name: id },
  state: "approval-requested",
  approval: { id: `approval_${id}`, needsApproval: true },
  metadata: { stellaStepId: id, stellaToolExecutor: "server" },
});

const askCall = (id: string) => ({
  type: "tool-call",
  id,
  name: "ask-user",
  arguments: "{}",
  input: {
    analysis: "The draft depends on the side.",
    questions: [{ question: "Which side?", reason: "It decides the draft." }],
  },
  state: "input-complete",
  metadata: { stellaStepId: id, stellaToolExecutor: "client" },
});

const approvalInterrupt = (id: string) => ({
  id: `approval_${id}`,
  reason: "tool_call",
  toolCallId: id,
  metadata: { kind: "approval" },
});

const clientInterrupt = (id: string) => ({
  id: `client_tool_${id}`,
  reason: "tanstack:client_tool_execution",
  toolCallId: id,
  metadata: { kind: "client_tool" },
});

describe("a step with an approval and the model's questions", () => {
  const step = pausedStep({
    interrupts: [approvalInterrupt("call-1"), clientInterrupt("call-2")],
    parts: [serverCall("call-1", "mcp__external__delete"), askCall("call-2")],
  });

  test("waits for both, and sends them together", () => {
    const pending = answerable(
      pendingInputOf({ message: step, runTarget: null }),
    );
    expect(pending.type).toBe("steps");
    const answer = {
      type: "steps" as const,
      allowed: { "approval_call-1": true },
      asked: {
        "client_tool_call-2": {
          answers: [{ question: "Which side?", answer: "Buyer" }],
        },
      },
      documents: {},
    };
    expect(continuationOf(pending, { ...answer, allowed: {} })).toBeUndefined();
    expect(continuationOf(pending, { ...answer, asked: {} })).toBeUndefined();
    const settles = continuationOf(pending, answer);
    expect(settles?.resume).toEqual([
      {
        interruptId: "approval_call-1",
        status: "resolved",
        payload: { approved: true },
      },
      {
        interruptId: "client_tool_call-2",
        status: "resolved",
        payload: { answers: [{ question: "Which side?", answer: "Buyer" }] },
      },
    ]);
    // The answered calls first, then the result the questions' answer adds.
    expect(stepFields(settles?.parts ?? [])).toEqual([
      {
        type: "tool-call",
        id: "call-1",
        state: "approval-responded",
        output: undefined,
        toolCallId: undefined,
        content: undefined,
      },
      {
        type: "tool-call",
        id: "call-2",
        state: "complete",
        output: { answers: [{ question: "Which side?", answer: "Buyer" }] },
        toolCallId: undefined,
        content: undefined,
      },
      {
        type: "tool-result",
        id: undefined,
        state: "complete",
        output: undefined,
        toolCallId: "call-2",
        content: {
          answers: [{ question: "Which side?", answer: "Buyer" }],
        },
      },
    ]);
  });
});

describe("a standing grant given from an approval", () => {
  const step = pausedStep({
    interrupts: [
      approvalInterrupt("call-1"),
      approvalInterrupt("call-2"),
      approvalInterrupt("call-3"),
      approvalInterrupt("call-4"),
    ],
    parts: [
      serverCall("call-1", "mcp__acme__send"),
      serverCall("call-2", "mcp__acme__archive"),
      serverCall("call-3", "mcp__other__send"),
      serverCall("call-4", "use_connector_secret"),
    ],
  });

  test("allows the step's other approvals it covers, and no others", () => {
    const pending = answerable(
      pendingInputOf({ message: step, runTarget: null }),
    );
    if (pending.type !== "steps") {
      throw new Error("Not a step");
    }
    expect(
      allowedWithGrant(
        pending.approvals,
        { "approval_call-1": true, "approval_call-4": false },
        "mcp__acme__send",
      ),
    ).toEqual({
      "approval_call-1": true,
      "approval_call-2": true,
      "approval_call-4": false,
    });
  });

  test("is offered only for a tool a stored grant may cover", () => {
    expect(grantableApproval("mcp__acme__send")).toBe(true);
    expect(grantableApproval("web_search")).toBe(true);
    expect(grantableApproval("use_connector_secret")).toBe(false);
    expect(grantableApproval("suggest_changes")).toBe(false);
    expect(grantableApproval("use-browser")).toBe(false);
  });
});

describe("a step only another place takes", () => {
  const clientStep = (name: string, state: string, approved?: boolean) =>
    pendingInputOf({
      message: pausedStep({
        interrupts: [clientInterrupt("call-1")],
        parts: [
          {
            type: "tool-call",
            id: "call-1",
            name,
            arguments: "{}",
            input: {},
            state,
            ...(approved === undefined
              ? {}
              : {
                  approval: {
                    id: "approval_call-1",
                    needsApproval: true,
                    approved,
                  },
                }),
            metadata: { stellaToolExecutor: "client" },
          },
        ],
      }),
      runTarget: null,
    });

  test("names the computer for a browser command allowed from here", () => {
    expect(clientStep("use-browser", "approval-responded", true)).toEqual({
      type: "elsewhere",
      reason: "browser",
    });
  });

  test("says why a key or a connection is not added from the phone", () => {
    expect(clientStep("request_secret", "input-complete")).toEqual({
      type: "elsewhere",
      reason: "secret",
    });
    expect(clientStep("connect_connector", "input-complete")).toEqual({
      type: "elsewhere",
      reason: "connector",
    });
  });

  test("asks about a browser command like any other call", () => {
    const pending = answerable(
      pendingInputOf({
        message: pausedStep({
          interrupts: [approvalInterrupt("call-1")],
          parts: [serverCall("call-1", "use-browser")],
        }),
        runTarget: null,
      }),
    );
    expect(pending.type === "steps" ? pending.approvals.length : 0).toBe(1);
  });
});

/** The fields of sent parts a continuation sets: which call or result, and its answer. */
function stepFields(parts: unknown) {
  return v.parse(v.array(v.unknown()), parts).map((part) => {
    const read = v.parse(
      v.looseObject({
        type: v.string(),
        id: v.optional(v.string()),
        toolCallId: v.optional(v.string()),
        state: v.optional(v.string()),
        output: v.optional(v.unknown()),
        content: v.optional(v.string()),
      }),
      part,
    );
    return {
      type: read.type,
      id: read.id,
      toolCallId: read.toolCallId,
      state: read.state,
      output: read.output,
      // A result's answer as JSON; its key order is the serializer's.
      content:
        read.content === undefined
          ? undefined
          : (JSON.parse(read.content) as unknown),
    };
  });
}

const governingLaw = {
  id: "law",
  header: "Governing law",
  prompt: "Which law governs the lease?",
  options: [
    { label: "Czech", description: "Czech Civil Code" },
    { label: "Slovak", description: "Slovak Civil Code" },
  ],
  allowsFreeText: false,
  multiSelect: false,
  secret: false,
} as const satisfies ChatLocalRunQuestion;
const passphrase = {
  id: "passphrase",
  header: "Passphrase",
  prompt: "The archive passphrase?",
  options: [],
  allowsFreeText: true,
  multiSelect: false,
  secret: true,
} as const satisfies ChatLocalRunQuestion;

const LOCAL_TARGET = {
  kind: "local",
  harness: "codex",
  model: "gpt-5-codex",
  approvals: "ask",
  reasoningEffort: null,
} as const satisfies ChatLocalRunTarget;

const QUESTION_REQUEST_ID = "0198f3a4-6b1c-7d2e-8f3a-4b5c6d7e8f90";
const QUESTION_CALL_ID = "0198f3a46b1c7d2e8f3a4b5c6d7e8f90_call-q";
const PAUSED_MESSAGE_ID = "00000000-0000-7000-8000-000000000003";

/** A local run's question call, as the thread stores the harness's call. */
const questionCall = {
  type: "tool-call",
  id: QUESTION_CALL_ID,
  name: CHAT_LOCAL_RUN_QUESTION_TOOL,
  arguments: JSON.stringify({ questions: [governingLaw, passphrase] }),
  input: { questions: [governingLaw, passphrase] },
  metadata: { stellaToolExecutor: "harness" },
  state: "input-complete",
};

/**
 * A turn a coding agent paused on its blocking question, as the thread
 * stores it: the question's call, the turn awaiting the person, and the
 * interrupt the agent paused with in the resume snapshot.
 */
const pausedOnQuestion = {
  id: PAUSED_MESSAGE_ID,
  role: "assistant",
  metadata: {
    turnOutcome: {
      type: "awaiting-user",
      interaction: { type: "harness-question", toolCallId: QUESTION_CALL_ID },
    },
    resumeSnapshot: {
      resumeState: { threadId: THREAD_ID, runId: "run-local-1" },
      pendingInterrupts: [
        {
          id: QUESTION_REQUEST_ID,
          reason: "user_input",
          message: governingLaw.prompt,
          toolCallId: QUESTION_CALL_ID,
          metadata: {
            kind: "question",
            toolName: CHAT_LOCAL_RUN_QUESTION_TOOL,
            questions: [governingLaw, passphrase],
          },
        },
      ],
    },
  },
  parts: [{ type: "text", content: "Let me check one thing." }, questionCall],
};

describe("a turn a coding agent paused on its question", () => {
  test("is answered from a thread that runs on the person's computer", () => {
    const pending = answerable(
      pendingInputOf({ message: pausedOnQuestion, runTarget: LOCAL_TARGET }),
    );
    expect(pending.type).toBe("question");
    expect(pending.owner).toEqual({
      type: "harness",
      runTarget: LOCAL_TARGET,
    });
    expect(pending.type === "question" ? pending.pause : null).toEqual({
      interruptId: QUESTION_REQUEST_ID,
      questions: [governingLaw, passphrase],
    });
  });

  test("is never dismissed for a message sent while it waits", () => {
    const pending = answerable(
      pendingInputOf({ message: pausedOnQuestion, runTarget: LOCAL_TARGET }),
    );
    expect(declinedForSteer(pending)).toBeNull();
  });

  test("is left to the web app where the thread names no computer to answer through", () => {
    expect(
      pendingInputOf({
        message: pausedOnQuestion,
        runTarget: { kind: "cloud" },
      }),
    ).toEqual({ type: "elsewhere", reason: "secret-question" });
    expect(
      pendingInputOf({ message: pausedOnQuestion, runTarget: undefined }),
    ).toEqual({ type: "elsewhere", reason: "secret-question" });
  });

  test("sends answers the server accepts, keeping the call as stored", () => {
    const pending = answerable(
      pendingInputOf({ message: pausedOnQuestion, runTarget: LOCAL_TARGET }),
    );
    const answers = { law: ["Czech"], passphrase: [" open sesame "] };
    const body = wireBody({
      answer: { type: "question", answers },
      pending,
      runId: "run-local-2",
    });
    expect(body.forwardedProps["runTarget"]).toEqual(LOCAL_TARGET);
    expect(body.parentRunId).toBe("run-local-1");
    expect(body.forwardedProps.message).toEqual({
      id: PAUSED_MESSAGE_ID,
      role: "assistant",
      parts: [questionCall],
    });
    expect(body.resume).toEqual([
      {
        interruptId: QUESTION_REQUEST_ID,
        status: "resolved",
        payload: { answers },
      },
    ]);
    const [resumed] = v.parse(
      v.tuple([v.looseObject({ payload: v.unknown() })]),
      body.resume,
    );
    const reply = v.parse(chatLocalRunQuestionReplySchema, resumed.payload);
    expect(
      chatLocalRunAnswersRefusal([governingLaw, passphrase], reply.answers),
    ).toBeNull();
  });

  test("is dismissed by cancelling its interrupt, which stops the agent's turn", () => {
    const pending = answerable(
      pendingInputOf({ message: pausedOnQuestion, runTarget: LOCAL_TARGET }),
    );
    const body = wireBody({
      answer: { type: "question", answers: null },
      pending,
      runId: "run-local-2",
    });
    expect(body.resume).toEqual([
      { interruptId: QUESTION_REQUEST_ID, status: "cancelled" },
    ]);
  });

  test("reads as nothing once the agent's turn went on", () => {
    expect(
      pendingInputOf({
        message: {
          ...pausedOnQuestion,
          metadata: { turnOutcome: { type: "completed" } },
          parts: [
            pausedOnQuestion.parts[0],
            { ...questionCall, state: "complete" },
          ],
        },
        runTarget: LOCAL_TARGET,
      }),
    ).toBeNull();
  });
});

describe("a computer's approval", () => {
  const APPROVAL_REQUEST_ID = "0198f3a4-6b1c-7d2e-8f3a-4b5c6d7e8f91";
  const commandCall = {
    type: "tool-call",
    id: "0198f3a46b1c7d2e8f3a4b5c6d7e8f91_call-c",
    name: "command_execution",
    arguments: JSON.stringify({ command: "ls -la" }),
    input: { command: "ls -la" },
    metadata: { stellaToolExecutor: "harness" },
    state: "approval-requested",
    approval: { id: APPROVAL_REQUEST_ID, needsApproval: true },
  };
  const pausedOnApproval = {
    id: PAUSED_MESSAGE_ID,
    role: "assistant",
    metadata: {
      turnOutcome: { type: "awaiting-user" },
      resumeSnapshot: {
        resumeState: { threadId: THREAD_ID, runId: "run-local-1" },
        pendingInterrupts: [
          {
            id: APPROVAL_REQUEST_ID,
            reason: "tool_call",
            message: "ls -la",
            toolCallId: commandCall.id,
            metadata: {
              kind: "approval",
              toolName: "command_execution",
              input: { command: "ls -la" },
              approvalKind: "command",
              decisions: ["approve", "approve_for_session", "deny"],
            },
          },
        ],
      },
    },
    parts: [commandCall],
  };

  test("is answered through the thread's computer, its call echoed with the answer", () => {
    const pending = answerable(
      pendingInputOf({ message: pausedOnApproval, runTarget: LOCAL_TARGET }),
    );
    const body = wireBody({
      answer: {
        type: "steps",
        allowed: { [APPROVAL_REQUEST_ID]: true },
        asked: {},
        documents: {},
      },
      pending,
      runId: "run-local-2",
    });
    expect(body.forwardedProps["runTarget"]).toEqual(LOCAL_TARGET);
    expect(body.forwardedProps.message.parts).toEqual([
      {
        ...commandCall,
        state: "approval-responded",
        approval: { ...commandCall.approval, approved: true },
      },
    ]);
    expect(body.resume).toEqual([
      {
        interruptId: APPROVAL_REQUEST_ID,
        status: "resolved",
        payload: { approved: true },
      },
    ]);
  });

  test("never mixes with stella's own calls in one answer", () => {
    const cloudCall = {
      ...commandCall,
      id: "call-cloud",
      metadata: { stellaToolExecutor: "server" },
      approval: { id: "approval_call-cloud", needsApproval: true },
    };
    expect(
      pendingInputOf({
        message: {
          ...pausedOnApproval,
          metadata: {
            ...pausedOnApproval.metadata,
            resumeSnapshot: {
              ...pausedOnApproval.metadata.resumeSnapshot,
              pendingInterrupts: [
                ...pausedOnApproval.metadata.resumeSnapshot.pendingInterrupts,
                {
                  id: "approval_call-cloud",
                  reason: "tool_call",
                  toolCallId: "call-cloud",
                  metadata: { kind: "approval" },
                },
              ],
            },
          },
          parts: [commandCall, cloudCall],
        },
        runTarget: LOCAL_TARGET,
      }),
    ).toEqual({ type: "elsewhere", reason: "other" });
  });
});

const SESSION: StoredSession = {
  serverUrl: "https://stella.example.com",
  issuer: "https://stella.example.com/api/auth",
  clientId:
    "https://stella.example.com/v1/mcp/oauth/mobile-client-metadata.json",
  tokenEndpoint: "https://stella.example.com/api/auth/oauth2/token",
  resource: "https://stella.example.com/v1",
  signInId: "sign-in-1",
  refreshToken: "refresh-1",
  userId: "user-1",
};

const sourceFor = (fetch: Fetch) => {
  const store = createSessionStore({
    read: async () => SESSION,
    write: async () => {},
    prepareClear: async () => {},
    clear: async () => {},
  });
  return createAccessTokenSource({
    fetch,
    initialAccess: { token: "access-0", expiresAt: Number.MAX_SAFE_INTEGER },
    now: () => 0,
    session: SESSION,
    store,
    generation: store.generation(),
  });
};

describe("resuming a document conversation", () => {
  const draft = { name: "Agreement", source: "@h1 Agreement" };
  const draftCall = {
    ...askCall("draft"),
    name: "create-document",
    input: draft,
    arguments: JSON.stringify(draft),
  };
  const approved = {
    state: "approval-responded",
    approval: { id: "approved", needsApproval: true, approved: true },
  };
  const pendingFor = (call: typeof draftCall) =>
    pendingInputOf({
      message: pausedStep({
        parts: [call],
        interrupts: [clientInterrupt(call.id)],
      }),
      runTarget: null,
    });

  test("an already approved draft compiles once and retains the approval", () => {
    const call = { ...draftCall, ...approved };
    const pending = answerable(pendingFor(call));
    if (pending.type !== "steps") {
      throw new TypeError("Expected a draft");
    }
    expect(pending.approvals).toEqual([]);
    expect(pending.documents.map(({ input }) => input)).toEqual([draft]);
    const output = compileDraftDocument(draft, "Failed");
    const result = continuationOf(pending, {
      type: "steps",
      allowed: {},
      asked: {},
      documents: { client_tool_draft: output },
    });
    expect(result?.parts.at(0)).toEqual({ ...call, state: "complete", output });
    expect(result?.resume).toEqual([
      { interruptId: "client_tool_draft", status: "resolved", payload: output },
    ]);
    for (const resolved of [
      { ...call, output },
      { ...call, approval: { ...call.approval, approved: false } },
      { ...call, metadata: { ...call.metadata, stellaToolExecutor: "server" } },
    ]) {
      expect(pendingFor(resolved)?.type).toBe("elsewhere");
    }
  });

  test("raw-only questions and drafts use their JSON without rewriting the stored call", () => {
    const { input, ...call } = askCall("question");
    const { input: draftInput, ...rawDraft } = draftCall;
    const pending = answerable(
      pendingInputOf({
        message: pausedStep({
          parts: [{ ...call, arguments: JSON.stringify(input) }, rawDraft],
          interrupts: [clientInterrupt(call.id), clientInterrupt(rawDraft.id)],
        }),
        runTarget: null,
      }),
    );
    if (pending.type !== "steps") {
      throw new TypeError("Expected a question and draft");
    }
    expect(pending.asks.at(0)?.questions).toEqual(input.questions);
    expect(pending.documents.at(0)?.input).toEqual(draftInput);
    expect(pending.documents.at(0)?.call).not.toHaveProperty("input");
    expect(
      pendingFor({ ...draftCall, input: { name: "", source: "" } })?.type,
    ).toBe("elsewhere");
  });

  test("manual document review names the editor without claiming to apply changes", () => {
    expect(pendingFor({ ...draftCall, name: "suggest_changes" })).toEqual({
      type: "elsewhere",
      reason: "review",
    });
  });
});

test("nested approvals send only their interrupt, alongside any top-level answers", () => {
  const child = serverCall("child", "use-browser");
  const suspended = (part: unknown) => ({
    type: "subagent",
    subagent: { status: "suspended", messages: [{ parts: [part] }] },
  });
  for (const own of [false, true]) {
    const pending = answerable(
      pendingInputOf({
        message: pausedStep({
          parts: [
            suspended(suspended(child)),
            ...(own ? [serverCall("own", "web_search")] : []),
          ],
          interrupts: [
            approvalInterrupt("child"),
            ...(own ? [approvalInterrupt("own")] : []),
          ],
        }),
        runTarget: null,
      }),
    );
    const answer = continuationOf(pending, {
      type: "steps",
      allowed: { approval_child: false, approval_own: true },
      asked: {},
      documents: {},
    });
    expect(answer?.parts).toEqual(
      own
        ? [
            {
              ...serverCall("own", "web_search"),
              state: "approval-responded",
              approval: {
                id: "approval_own",
                needsApproval: true,
                approved: true,
              },
            },
          ]
        : [],
    );
    expect(answer?.resume.at(0)).toEqual({
      interruptId: "approval_child",
      status: "resolved",
      payload: { approved: false },
    });
    expect(answer?.resume).toHaveLength(own ? 2 : 1);
  }
});

test("a cloud conversation saved without a snapshot answers through the original message alone", () => {
  const call = askCall("question");
  const message = {
    ...pausedStep({
      interrupts: [],
      parts: [call, serverCall("change", "suggest_changes")],
    }),
    metadata: { turnOutcome: { type: "awaiting-user" } },
  };
  const pending = answerable(pendingInputOf({ message, runTarget: null }));
  const answer = {
    type: "steps" as const,
    allowed: { approval_change: false },
    asked: {
      question: { answers: [{ question: "Which side?", answer: "Both" }] },
    },
    documents: {},
  };
  const settled = continuationOf(pending, answer);
  if (!settled) {
    throw new TypeError("Expected complete answers");
  }
  const body = chatContinueBody({
    anonymized: false,
    continuation: {
      ...settled,
      messageId: pending.messageId,
      parentRunId: pending.parentRunId,
    },
    matterId: undefined,
    runId: "new",
    runTarget: undefined,
    threadId: THREAD_ID,
  });
  for (const envelope of [body, body.forwardedProps, body.data]) {
    expect(envelope).not.toHaveProperty("resume");
    expect(envelope).not.toHaveProperty("parentRunId");
  }
  expect(body.forwardedProps.message.id).toBe(message.id);
  expect(body.forwardedProps.message.parts).toMatchObject([
    { id: "change", approval: { approved: false } },
    { id: "question", output: answer.asked.question },
    { toolCallId: "question" },
  ]);
  for (const resumeSnapshot of [
    {},
    null,
    { resumeState: { runId: "broken" }, pendingInterrupts: [] },
  ]) {
    expect(
      pendingInputOf({
        message: {
          ...message,
          metadata: { ...message.metadata, resumeSnapshot },
        },
        runTarget: null,
      })?.type,
    ).toBe("elsewhere");
  }
});

describe("words typed into a turn's steps that closed unsent", () => {
  const side = {
    question: "Which side are you on?",
    reason: "Sets the terms.",
  };
  const deadline = {
    question: "When is the deadline?",
    reason: "Sets the schedule.",
    default: "End of May",
  };
  const asks = [
    { interruptId: "ask-1", questions: [side, deadline] },
    { interruptId: "ask-2", questions: [side] },
  ];
  const typed = (text: string) => ({
    picked: [],
    pickedBy: "card" as const,
    text,
    ownWords: false,
  });

  test("keep every question they answer, in the order asked", () => {
    expect(
      unsentStepWords(asks, {
        "ask-2": { 0: typed("The guarantor") },
        "ask-1": { 0: typed("Both, jointly"), 1: typed("End of May") },
      }),
    ).toBe(
      `${side.question}\nBoth, jointly\n\n${side.question}\nThe guarantor`,
    );
  });

  test("are none while the person typed nothing", () => {
    expect(unsentStepWords(asks, {})).toBe("");
    expect(unsentStepWords([], {})).toBe("");
  });
});
