import { EventType } from "@tanstack/ai";
import { Result } from "better-result";
import { describe, expect, test } from "bun:test";
import * as v from "valibot";

import type { DesktopRunnerRequestEvent } from "@stll/api-contract/chat-local-run-request";
import { DESKTOP_RUNNER_DESKTOP_MESSAGE } from "@stll/api-contract/desktop-runner";

import answerChatTurnRequest from "@/api/handlers/chat/turns/answer-request";
import { toSafeId } from "@/api/lib/branded-types";
import type {
  QueueCommandOutcome,
  QueuedRequestAnswer,
} from "@/api/lib/desktop-runner/control";
import { answerRunRequest } from "@/api/lib/desktop-runner/request-answers";
import type { ChatRunForRequest } from "@/api/lib/desktop-runner/store";

const RUN_ID = "0198c0de-0000-7000-8000-0000000000a1";
const REQUEST_ID = "0198c0de-0000-7000-8000-0000000000a2";
const OWNER = {
  userId: toSafeId<"user">("user_answers"),
  organizationId: toSafeId<"organization">("org_answers"),
};
const CHAT = {
  threadId: toSafeId<"chatThread">("thread_answers"),
  turnId: toSafeId<"chatTurn">("turn_answers"),
};

const approvalAsked: ChatRunForRequest = {
  runId: RUN_ID,
  harness: "codex",
  state: "running",
  outcome: null,
  chatReadSeq: 0,
  takesPartialAnswers: false,
  askedBy: DESKTOP_RUNNER_DESKTOP_MESSAGE.runApprovalRequest,
  request: {
    type: DESKTOP_RUNNER_DESKTOP_MESSAGE.runApprovalRequest,
    runId: RUN_ID,
    seq: 3,
    requestId: REQUEST_ID,
    kind: "tool",
    summary: "Click the button",
  },
};

const questionAsked: ChatRunForRequest = {
  ...approvalAsked,
  askedBy: DESKTOP_RUNNER_DESKTOP_MESSAGE.runEvent,
  request: {
    type: DESKTOP_RUNNER_DESKTOP_MESSAGE.runEvent,
    runId: RUN_ID,
    seq: 3,
    chunk: {
      type: EventType.RUN_FINISHED,
      runId: "segment",
      threadId: "thread",
      finishReason: "tool_calls",
      outcome: {
        type: "interrupt",
        interrupts: [
          {
            id: REQUEST_ID,
            reason: "user_input",
            toolCallId: "call-question",
            metadata: {
              kind: "question",
              questions: [
                {
                  id: "scope",
                  header: "Scope",
                  prompt: "Which folder?",
                  options: [{ label: "All", description: "" }],
                  allowsFreeText: false,
                  multiSelect: false,
                  secret: false,
                },
              ],
            },
          },
        ],
      },
    },
  },
};

/** The run's side as an answer reads and commands it. */
const control = ({
  run = approvalAsked,
  closure = null,
  queued = { type: "queued" },
  answered = null,
  ended,
  endedClosure = closure,
}: {
  run?: ChatRunForRequest | null;
  closure?: DesktopRunnerRequestEvent | null;
  queued?: QueueCommandOutcome;
  /** The answer to the request that is queued already. */
  answered?: QueuedRequestAnswer | null;
  /** The run as a read after the command finds it. */
  ended?: ChatRunForRequest;
  /** How a read after the command finds the request closed. */
  endedClosure?: DesktopRunnerRequestEvent | null;
} = {}) => {
  const sent: string[] = [];
  let reads = 0;
  const queue = (kind: string) => {
    sent.push(kind);
    return Result.ok(queued);
  };
  return {
    sent,
    control: {
      readChatRunForRequest: async () => {
        reads += 1;
        return await Promise.resolve(
          Result.ok(reads > 1 && ended !== undefined ? ended : run),
        );
      },
      readRunRequestAnswer: async () =>
        await Promise.resolve(Result.ok(answered)),
      readRunRequestClosure: async () =>
        await Promise.resolve(Result.ok(reads > 1 ? endedClosure : closure)),
      answerApproval: async () => await Promise.resolve(queue("approval")),
      answerQuestion: async () => await Promise.resolve(queue("question")),
      stopTurn: async () => await Promise.resolve(queue("stop")),
    },
  };
};

const APPROVE = { type: "approval", decision: "approve" } as const;

const answer = async (
  fake: ReturnType<typeof control>,
  given: Parameters<typeof answerRunRequest>[1]["answer"] = APPROVE,
) => {
  const outcome = await answerRunRequest(fake.control, {
    owner: OWNER,
    chat: CHAT,
    requestId: REQUEST_ID,
    answer: given,
  });
  return outcome.isOk() ? outcome.value : outcome.error;
};

describe("answering what a run on the member's computer asked", () => {
  test("an answer names its request as the run asked it, however the caller spells it", () => {
    const named = {
      threadId: Bun.randomUUIDv7(),
      turnId: Bun.randomUUIDv7(),
      requestId: REQUEST_ID,
    };
    expect(
      v.parse(answerChatTurnRequest.config.params, {
        ...named,
        requestId: REQUEST_ID.toUpperCase(),
      }).requestId,
    ).toBe(REQUEST_ID);
    expect(v.parse(answerChatTurnRequest.config.params, named).requestId).toBe(
      REQUEST_ID,
    );
  });

  test("a pending approval's answer goes to the run, and the same answer again replays its receipt", async () => {
    const first = control();
    expect(await answer(first)).toEqual({ type: "answered" });
    expect(first.sent).toEqual(["approval"]);
    const repeat = control({
      queued: { type: "duplicate" },
      answered: APPROVE,
    });
    expect(await answer(repeat)).toEqual({ type: "answered" });
  });

  test("an answer that leaves a question open goes only to a harness that takes one", async () => {
    const taken = control({
      run: { ...questionAsked, takesPartialAnswers: true },
    });
    expect(
      await answer(taken, { type: "question", answers: { scope: [] } }),
    ).toEqual({ type: "answered" });
    expect(taken.sent).toEqual(["question"]);
    const refused = control({ run: questionAsked });
    expect(
      await answer(refused, { type: "question", answers: { scope: [] } }),
    ).toEqual({ type: "refused", reason: "partial_answer_not_taken" });
    expect(refused.sent).toEqual([]);
  });

  test("a different answer to a request answered already is told it is resolved", async () => {
    const denied = control({
      queued: { type: "duplicate" },
      answered: { type: "approval", decision: "deny" },
    });
    expect(await answer(denied)).toEqual({ type: "already_resolved" });
    const unreadable = control({
      queued: { type: "duplicate" },
      answered: { type: "unreadable" },
    });
    expect(await answer(unreadable)).toEqual({ type: "already_resolved" });
  });

  test("the answer the run took is told so again once its request closed", async () => {
    const GIVEN = {
      type: "question",
      answers: { scope: ["All"] },
    } satisfies QueuedRequestAnswer;
    const takenThen = (
      closure: DesktopRunnerRequestEvent,
      answered: QueuedRequestAnswer = GIVEN,
    ) => control({ run: questionAsked, closure, answered });
    const resolved = { requestId: REQUEST_ID, status: "resolved" } as const;

    const repeat = takenThen(resolved);
    expect(await answer(repeat, GIVEN)).toEqual({ type: "answered" });
    expect(repeat.sent).toEqual([]);
    expect(
      await answer(control({ closure: resolved, answered: APPROVE }), APPROVE),
    ).toEqual({ type: "answered" });

    // Another answer, or one that cannot be read, is not the one taken.
    expect(await answer(takenThen(resolved), { type: "dismiss" })).toEqual({
      type: "already_resolved",
    });
    expect(
      await answer(takenThen(resolved, { type: "unreadable" }), GIVEN),
    ).toEqual({ type: "already_resolved" });
    // A request that ended otherwise took no answer.
    expect(
      await answer(
        takenThen({ requestId: REQUEST_ID, status: "cancelled" }),
        GIVEN,
      ),
    ).toEqual({ type: "cancelled" });
    expect(
      await answer(
        takenThen({
          requestId: REQUEST_ID,
          status: "expired",
          expiry: "withdrawn",
        }),
        GIVEN,
      ),
    ).toEqual({ type: "expired", expiry: "withdrawn" });
  });

  test("an answer to a request the run already resolved is told so and sends nothing", async () => {
    const fake = control({
      closure: { requestId: REQUEST_ID, status: "resolved" },
    });
    expect(await answer(fake)).toEqual({ type: "already_resolved" });
    expect(fake.sent).toEqual([]);
  });

  test("an answer after the run finished without the step is told it expired, never that the computer stopped", async () => {
    const closed = control({
      closure: {
        requestId: REQUEST_ID,
        status: "expired",
        expiry: "run_finished",
      },
      run: { ...approvalAsked, state: "finished", outcome: "completed" },
    });
    expect(await answer(closed)).toEqual({
      type: "expired",
      expiry: "run_finished",
    });
    expect(closed.sent).toEqual([]);
    // A run that ended without reporting the request read by its end.
    const ends = [
      ["completed", { type: "expired", expiry: "run_finished" }],
      ["failed", { type: "expired", expiry: "run_failed" }],
      ["interrupted", { type: "cancelled" }],
      [null, { type: "expired", expiry: "run_lost" }],
    ] as const;
    for (const [outcome, told] of ends) {
      const ended = control({
        run: {
          ...approvalAsked,
          state: outcome === null ? "lost" : "finished",
          outcome,
        },
      });
      expect(await answer(ended)).toEqual(told);
      expect(ended.sent).toEqual([]);
    }
  });

  test("a run that ends between the read and the command reads by its end, read again", async () => {
    expect(
      await answer(
        control({
          queued: { type: "run_ended", state: "finished" },
          ended: { ...approvalAsked, state: "finished", outcome: "completed" },
        }),
      ),
    ).toEqual({ type: "expired", expiry: "run_finished" });
    // A run that ended with no outcome of its own was lost.
    expect(
      await answer(
        control({
          queued: { type: "run_ended", state: "lost" },
          ended: { ...approvalAsked, state: "lost", outcome: null },
        }),
      ),
    ).toEqual({ type: "expired", expiry: "run_lost" });
  });

  test("the answer a run took as it ended, between the read and the command, is told so again", async () => {
    const taken = {
      type: "question",
      answers: { scope: ["All"] },
    } satisfies QueuedRequestAnswer;
    const endedMeanwhile = (answered: QueuedRequestAnswer) =>
      control({
        run: questionAsked,
        queued: { type: "run_ended", state: "finished" },
        answered,
        ended: { ...questionAsked, state: "finished", outcome: "completed" },
        endedClosure: { requestId: REQUEST_ID, status: "resolved" },
      });
    expect(await answer(endedMeanwhile(taken), taken)).toEqual({
      type: "answered",
    });
    const other = endedMeanwhile({
      type: "question",
      answers: { scope: ["None"] },
    });
    expect(await answer(other, taken)).toEqual({ type: "already_resolved" });
  });

  test("dismissing a question already answered keeps the answer and stops nothing", async () => {
    const fake = control({
      run: questionAsked,
      answered: { type: "question", answers: { scope: ["All"] } },
    });
    expect(await answer(fake, { type: "dismiss" })).toEqual({
      type: "already_resolved",
    });
    expect(fake.sent).toEqual([]);
  });

  test("a withdrawn or stopped request is told so", async () => {
    expect(
      await answer(
        control({
          closure: {
            requestId: REQUEST_ID,
            status: "expired",
            expiry: "withdrawn",
          },
        }),
      ),
    ).toEqual({ type: "expired", expiry: "withdrawn" });
    expect(
      await answer(
        control({ closure: { requestId: REQUEST_ID, status: "cancelled" } }),
      ),
    ).toEqual({ type: "cancelled" });
  });

  test("a run holding as many commands as it may refuses the answer as full", async () => {
    expect(
      await answer(control({ queued: { type: "command_limit" } })),
    ).toEqual({ type: "refused", reason: "run_full" });
  });

  test("an answer of the wrong kind, or answers the question does not take, are refused unsent", async () => {
    const approval = control();
    expect(
      await answer(approval, { type: "question", answers: { scope: ["All"] } }),
    ).toEqual({ type: "refused", reason: "invalid_answer" });
    expect(await answer(approval, { type: "dismiss" })).toEqual({
      type: "refused",
      reason: "invalid_answer",
    });
    const question = control({ run: questionAsked });
    expect(await answer(question)).toEqual({
      type: "refused",
      reason: "invalid_answer",
    });
    expect(
      await answer(question, {
        type: "question",
        answers: { scope: ["Elsewhere"] },
      }),
    ).toEqual({ type: "refused", reason: "invalid_answer" });
    expect(approval.sent).toEqual([]);
    expect(question.sent).toEqual([]);
  });

  test("a question takes its answers, and dismissing it stops the run's turn", async () => {
    const answered = control({ run: questionAsked });
    expect(
      await answer(answered, { type: "question", answers: { scope: ["All"] } }),
    ).toEqual({ type: "answered" });
    const dismissed = control({ run: questionAsked });
    expect(await answer(dismissed, { type: "dismiss" })).toEqual({
      type: "answered",
    });
    expect([...answered.sent, ...dismissed.sent]).toEqual(["question", "stop"]);
  });

  test("a request no run of the member's turn asked is not found", async () => {
    expect(await answer(control({ run: null }))).toBeNull();
  });
});
