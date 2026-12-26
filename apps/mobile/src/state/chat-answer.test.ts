import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import { endedApprovedCallOutput } from "@stll/api-contract/chat-approved-call";
import type { ApprovedCallStart } from "@stll/api-contract/chat-approved-call";
import { localRunSubagentGroups } from "@stll/api-contract/chat-local-run-steps";
import fixtures from "@stll/api-contract/chat-local-run-steps.fixtures";
import {
  CHAT_LOCAL_RUN_PARENT_CALL_METADATA_KEY,
  chatLocalRunParentCallId,
} from "@stll/api-contract/chat-local-run-tool";
import { CHAT_STEP_LEDGER_KEY } from "@stll/api-contract/chat-step-ledger";
import { assertProperty } from "@stll/property-testing";

import { answerBlocks } from "./chat-answer";
import type { AnswerBlock, AnswerStep } from "./chat-answer";
import { answerEntry, continuedAnswer } from "./chat-stream";

type CallState = "approval-requested" | "complete" | "error" | "input-complete";

const COMPLETED = { status: "completed" };

/**
 * A stored call; one that ended keeps the result it is given, if any. A
 * call of a subagent names the subagent's step in its metadata, as the API
 * stores it, never in its input.
 */
const call = ({
  id,
  input,
  name,
  parentCallId,
  state = "complete",
  ...result
}: {
  id: string;
  input: unknown;
  name: string;
  output?: unknown;
  parentCallId?: string;
  state?: CallState;
}) => ({
  type: "tool-call",
  id,
  name,
  input,
  ...(parentCallId === undefined
    ? {}
    : {
        metadata: { [CHAT_LOCAL_RUN_PARENT_CALL_METADATA_KEY]: parentCallId },
      }),
  state,
  ...(state === "complete" || state === "error"
    ? { output: "output" in result ? result.output : COMPLETED }
    : {}),
});

const subagent = (
  id: string,
  options: { state?: CallState; output?: unknown; parentCallId?: string } = {},
) =>
  call({
    id,
    name: "harness_native_tool",
    input: {
      tool: "Agent",
      detail: {
        kind: "subagent",
        description: `Task of ${id}`,
        agentType: "Explore",
      },
    },
    ...options,
  });

const command = (
  id: string,
  parentCallId?: string,
  options: { state?: CallState; output?: unknown } = {},
) =>
  call({
    id,
    name: "command_execution",
    input: { command: `run ${id}` },
    ...(parentCallId === undefined ? {} : { parentCallId }),
    ...options,
  });

const commandStep = (
  id: string,
  status: "done" | "failed" | "running" = "done",
): AnswerStep => ({
  type: "local",
  label: "command_execution",
  titleKind: null,
  subtitle: { type: "text", text: `run ${id}` },
  status,
  // A settled command's output opens from it; one still running has none.
  contentCallId: status === "running" ? null : id,
});

describe("a coding agent's steps in an answer on the phone", () => {
  test("a message steered into the turn shows as the person's words where the agent took it, between its steps", () => {
    expect(
      answerBlocks([
        command("before"),
        call({
          id: "steer_1",
          name: "user_message",
          input: { text: "Also check the annex." },
          output: { status: "delivered" },
        }),
        command("after"),
      ]),
    ).toEqual([
      {
        type: "steps",
        key: "0",
        steps: [commandStep("before")],
        summary: [{ phrase: "steps", count: 1 }],
      },
      { type: "steered", key: "steered:1", text: "Also check the annex." },
      {
        type: "steps",
        key: "2",
        steps: [commandStep("after")],
        summary: [{ phrase: "steps", count: 1 }],
      },
    ]);
  });

  test("a subagent is a row of its own holding the steps it took, with a count and one status", () => {
    expect(
      answerBlocks([
        command("before"),
        subagent("agent"),
        command("first", "agent"),
        command("second", "agent"),
        command("after"),
        { type: "text", content: "Done." },
      ]),
    ).toEqual([
      {
        type: "steps",
        key: "0",
        steps: [commandStep("before")],
        summary: [{ phrase: "steps", count: 1 }],
      },
      {
        type: "subagent",
        key: "subagent:agent",
        description: "Task of agent",
        agentType: "Explore",
        status: "done",
        conversationCallId: "agent",
        stepCount: 2,
        steps: [commandStep("first"), commandStep("second")],
      },
      {
        type: "steps",
        key: "4",
        steps: [commandStep("after")],
        summary: [{ phrase: "steps", count: 1 }],
      },
      { type: "text", key: "5", markdown: "Done." },
    ]);
  });

  test("a step that waits on an approval stays in the answer's own steps and marks its subagent", () => {
    const blocks = answerBlocks([
      subagent("agent", { state: "input-complete" }),
      command("ran", "agent"),
      command("asks", "agent", { state: "approval-requested" }),
    ]);
    expect(blocks).toEqual([
      {
        type: "subagent",
        key: "subagent:agent",
        description: "Task of agent",
        agentType: "Explore",
        status: "needs_approval",
        // Its conversation opens once it ended with a result.
        conversationCallId: null,
        // The waiting step is counted, and shown outside the row.
        stepCount: 2,
        steps: [commandStep("ran")],
      },
      {
        type: "steps",
        key: "2",
        steps: [commandStep("asks", "running")],
        summary: [{ phrase: "steps", count: 1 }],
      },
    ]);
  });

  test("a subagent reads as running, failed or stopped by how it and its steps stand", () => {
    const statusOf = (parts: Parameters<typeof answerBlocks>[0]) =>
      answerBlocks(parts).flatMap((block) =>
        block.type === "subagent" ? [block.status] : [],
      );
    // A step still under way keeps a subagent whose own call ended running.
    expect(
      statusOf([
        subagent("agent"),
        command("step", "agent", { state: "input-complete" }),
      ]),
    ).toEqual(["running"]);
    // A step of it that failed is the subagent's to work around.
    expect(
      statusOf([
        subagent("agent"),
        command("step", "agent", { output: { status: "failed" } }),
      ]),
    ).toEqual(["done"]);
    expect(
      statusOf([subagent("agent", { output: { status: "failed" } })]),
    ).toEqual(["failed"]);
    // Cut off by its turn: the run's cancellation result, or none at all.
    expect(
      statusOf([
        subagent("agent", {
          state: "error",
          output: { status: "interrupted" },
        }),
      ]),
    ).toEqual(["interrupted"]);
    expect(
      statusOf([subagent("agent", { state: "error", output: undefined })]),
    ).toEqual(["interrupted"]);
  });

  test("an approved call stored as never run reads as not run, and as stopped inside a subagent", () => {
    const toolStatuses = (parts: Parameters<typeof answerBlocks>[0]) =>
      answerBlocks(parts).flatMap((block) =>
        block.type === "steps"
          ? block.steps.flatMap((step) =>
              step.type === "reasoning" ? [] : [step.status],
            )
          : [],
      );
    const save = (ended: ApprovedCallStart) =>
      call({
        id: "save",
        input: { name: "NDA" },
        name: "save_document",
        output: endedApprovedCallOutput(ended),
        state: "error",
      });
    expect(toolStatuses([save("not-started")])).toEqual(["notStarted"]);
    expect(toolStatuses([save("may-have-started")])).toEqual(["failed"]);
    expect(
      answerBlocks([
        subagent("agent", {
          output: endedApprovedCallOutput("not-started"),
          state: "error",
        }),
      ]).flatMap((block) => (block.type === "subagent" ? [block.status] : [])),
    ).toEqual(["interrupted"]);
  });

  test("a coding agent's step that never ran opens onto no stored content", () => {
    const steps = answerBlocks([
      call({
        id: "image",
        name: "harness_native_tool",
        input: {
          tool: "Read",
          detail: { kind: "image", path: "exhibits/scan-12.png" },
        },
        output: endedApprovedCallOutput("not-started"),
        state: "error",
      }),
    ]).flatMap((block) => (block.type === "steps" ? block.steps : []));
    expect(steps).toEqual([
      {
        type: "local",
        label: "unknown",
        titleKind: "image",
        subtitle: { type: "text", text: "exhibits/scan-12.png" },
        status: "notStarted",
        contentCallId: null,
      },
    ]);
  });

  test("an image step names its file, and a read or a search what it was about", () => {
    const steps = answerBlocks([
      call({
        id: "image",
        name: "harness_native_tool",
        input: {
          tool: "Read",
          detail: { kind: "image", path: "exhibits/scan-12.png" },
        },
      }),
      call({
        id: "search",
        name: "harness_native_tool",
        input: {
          tool: "Grep",
          detail: { kind: "search", pattern: "indemnity", path: "drafts" },
        },
      }),
      call({
        id: "unnamed",
        name: "harness_native_tool",
        input: { tool: "Skill" },
      }),
    ]).flatMap((block) => (block.type === "steps" ? block.steps : []));
    expect(steps).toEqual([
      {
        type: "local",
        label: "unknown",
        titleKind: "image",
        subtitle: { type: "text", text: "exhibits/scan-12.png" },
        status: "done",
        // The image the step viewed opens from it, as stella stored it.
        contentCallId: "image",
      },
      {
        type: "local",
        label: "unknown",
        titleKind: "search",
        subtitle: { type: "search", pattern: "indemnity", path: "drafts" },
        status: "done",
        contentCallId: null,
      },
      {
        type: "local",
        label: "unknown",
        titleKind: null,
        subtitle: { type: "text", text: "Skill" },
        status: "done",
        contentCallId: null,
      },
    ]);
  });

  test("a stored turn groups by the link in a call's metadata, as the web groups it, and never by a step's input", () => {
    const blocks = answerBlocks(fixtures.parts);
    const subagents = blocks.flatMap((block) =>
      block.type === "subagent" ? [block] : [],
    );
    // The one function both clients read says which calls are the
    // subagent's; the phone draws exactly those inside its row.
    const groups = localRunSubagentGroups(
      fixtures.parts.map((part) => ({
        id: part.id,
        name: part.name,
        input: part.input,
        parentCallId: chatLocalRunParentCallId(
          "metadata" in part ? part.metadata : undefined,
        ),
        shownAs: "row",
      })),
    );
    expect(Object.fromEntries(groups.stepsOf)).toEqual({
      [fixtures.subagentCallId]: fixtures.stepsOfSubagent,
    });
    expect(subagents).toMatchObject([
      {
        key: `subagent:${fixtures.subagentCallId}`,
        stepCount: fixtures.stepsOfSubagent.length,
        steps: [
          { type: "local", subtitle: { type: "text", text: "rg arrears" } },
          { type: "tool", label: "unknown" },
        ],
      },
    ]);
    // A link only in a step's input names nothing: the step stays on the
    // answer, outside the row.
    expect(fixtures.onTheTurn).toEqual(["run_call-input-link"]);
    expect(
      blocks.flatMap((block) => (block.type === "steps" ? block.steps : [])),
    ).toMatchObject([
      { type: "local", subtitle: { type: "text", text: "ls drafts" } },
    ]);
  });

  test("a subagent with no steps, or whose own call waits on an approval, hides nothing", () => {
    expect(
      answerBlocks([
        subagent("idle"),
        subagent("asks", { state: "approval-requested" }),
        command("child", "asks"),
      ]),
    ).toMatchObject([
      { type: "subagent", key: "subagent:idle", stepCount: 0, steps: [] },
      {
        type: "steps",
        // The subagent's approval is asked under the thread; its step and
        // the step naming it stay in the answer's own steps.
        steps: [{ type: "local", titleKind: "subagent" }, commandStep("child")],
      },
    ]);
  });

  test("every step shows exactly once, and one waiting on an approval never inside a subagent's row", async () => {
    const ids = ["c0", "c1", "c2", "c3", "c4", "c5", "c6"] as const;
    const parent = fc.option(fc.constantFrom(...ids, "missing"), {
      nil: undefined,
    });
    const callState = fc.constantFrom<CallState>(
      "approval-requested",
      "complete",
      "error",
      "input-complete",
    );
    const part = (id: string) =>
      fc
        .record({
          kind: fc.constantFrom("subagent", "command"),
          parent,
          callState,
        })
        .map(({ kind, parent: parentCallId, callState: state }) => ({
          marker: kind === "subagent" ? `Task of ${id}` : `run ${id}`,
          waits: state === "approval-requested",
          part:
            kind === "subagent"
              ? subagent(id, {
                  state,
                  ...(parentCallId === undefined ? {} : { parentCallId }),
                })
              : command(id, parentCallId, { state }),
        }));
    const markerOf = (step: AnswerStep): string[] =>
      step.type === "local" && step.subtitle?.type === "text"
        ? [step.subtitle.text]
        : [];
    const shown = (blocks: readonly AnswerBlock[]) => ({
      onAnswer: blocks.flatMap((block) => {
        switch (block.type) {
          case "text":
          case "intent":
            return [];
          case "steps":
            return block.steps.flatMap(markerOf);
          case "subagent":
            return block.description === null ? [] : [block.description];
          case "asked":
          case "steered":
            return [];
          default:
            block satisfies never;
            return [];
        }
      }),
      inRows: blocks.flatMap((block) =>
        block.type === "subagent" ? block.steps.flatMap(markerOf) : [],
      ),
    });
    await assertProperty(
      "every step shows exactly once, and one waiting on an approval never inside a subagent's row",
      fc.property(
        fc
          .uniqueArray(fc.constantFrom(...ids), { minLength: 1 })
          .chain((chosen) => fc.tuple(...chosen.map(part))),
        (calls) => {
          const blocks = answerBlocks(calls.map((entry) => entry.part));
          const { onAnswer, inRows } = shown(blocks);
          expect([...onAnswer, ...inRows].toSorted()).toEqual(
            calls.map(({ marker }) => marker).toSorted(),
          );
          const waiting = calls.flatMap(({ marker, waits }) =>
            waits ? [marker] : [],
          );
          expect(inRows.filter((marker) => waiting.includes(marker))).toEqual(
            [],
          );
          for (const block of blocks) {
            if (block.type === "subagent") {
              expect(block.stepCount).toBeGreaterThanOrEqual(
                block.steps.length,
              );
            }
          }
        },
      ),
    );
  });
});

describe("questions the person answered", () => {
  const input = {
    analysis: "The draft depends on it.",
    questions: [
      {
        question: "Which side?",
        reason: "It decides the draft.",
        options: ["Buyer", "Seller"],
      },
      { question: "Which term?", reason: "It sets the end date." },
    ],
  };
  const asked = (output?: unknown) =>
    call({
      id: "ask",
      name: "ask-user",
      input,
      ...(output === undefined ? { state: "input-complete" } : { output }),
    });
  const replied = {
    answers: [{ index: 0, question: "Which side?", selected: ["Buyer"] }],
    reply: "Two years, and keep it short",
  };

  test("stay in the answer with the options picked and the words sent, once", () => {
    const blocks = answerBlocks([
      { type: "text", content: "Two things first." },
      asked(replied),
      { type: "text", content: "Drafted." },
    ]);
    expect(blocks).toEqual([
      { type: "text", key: "0", markdown: "Two things first." },
      {
        type: "asked",
        key: "ask",
        questions: [
          { key: "0", question: "Which side?", answers: ["Buyer"] },
          // The reply may cover it: nothing says it was answered or not.
          { key: "1", question: "Which term?", answers: [] },
        ],
        reply: replied.reply,
      },
      { type: "text", key: "2", markdown: "Drafted." },
    ]);
  });

  test("show each question's own answer when there is no reply", () => {
    expect(
      answerBlocks([
        asked({
          answers: [
            { question: "Which side?", answer: "Buyer" },
            { question: "Which term?", answer: "Two years" },
          ],
        }),
      ]),
    ).toMatchObject([
      {
        questions: [{ answers: ["Buyer"] }, { answers: ["Two years"] }],
        reply: null,
      },
    ]);
  });

  test("open the live answer that continues them as the stored one shows them", () => {
    const stored = asked(replied);
    const live = continuedAnswer([
      stored,
      { type: "tool-result", toolCallId: "ask", content: "{}" },
      call({ id: "draft", name: "create-document", input: {}, output: {} }),
    ]);
    expect(answerEntry(live, "2026-01-01T00:00:00.000Z").blocks).toEqual(
      answerBlocks([stored]),
    );
  });

  test("still open draw nothing: the card under the thread asks them", () => {
    expect(answerBlocks([asked()])).toEqual([]);
  });
});

describe("a code step on the phone", () => {
  test("is titled by the research its ledger records, as on the web", () => {
    const ledgerCall = (tool: string) => ({
      tool,
      queries: [],
      filters: [],
      outcome: "ok",
      found: [],
      foundOmitted: 0,
    });
    const codeStep = (tools: readonly string[]) =>
      call({
        id: `code-${tools.join("-")}`,
        name: "execute_typescript",
        input: { typescriptCode: "return await run();" },
        output: {
          success: true,
          [CHAT_STEP_LEDGER_KEY]: {
            calls: tools.map(ledgerCall),
            callsOmitted: 0,
          },
        },
      });
    const steps = answerBlocks([
      codeStep(["search_case_law"]),
      codeStep(["read_statute_provisions", "search_case_law"]),
      codeStep(["list_matters"]),
    ]).flatMap((block) => (block.type === "steps" ? block.steps : []));
    expect(steps).toEqual([
      {
        type: "tool",
        label: "execute_typescript",
        status: "done",
        research: "caseLaw",
      },
      {
        type: "tool",
        label: "execute_typescript",
        status: "done",
        research: "legislationAndCaseLaw",
      },
      // A read outside the law keeps the tool's own title.
      { type: "tool", label: "execute_typescript", status: "done" },
    ]);
  });
});

describe("the plan an answer narrates before its steps", () => {
  const plan = {
    type: "text",
    content:
      "Dohledám znění § 240 o. s. ř. a judikaturu Nejvyššího soudu k počátku běhu lhůty.",
  };
  const search = call({
    id: "search",
    name: "web_search",
    input: { query: "§ 240 o. s. ř." },
    output: { results: [] },
  });
  const answer = { type: "text", content: "Lhůta běží od doručení." };

  test("shows above the steps as the intent, not as the answer", () => {
    const blocks = answerBlocks([
      { type: "thinking", content: "" },
      plan,
      search,
      answer,
    ]);
    expect(blocks.map((block) => block.type)).toEqual([
      "intent",
      "steps",
      "text",
    ]);
    expect(blocks.at(0)).toEqual({
      type: "intent",
      key: "1",
      text: plan.content,
    });
  });

  test("stays the answer when no step follows it, or when it reads as one", () => {
    expect(answerBlocks([plan]).map((block) => block.type)).toEqual(["text"]);
    expect(
      answerBlocks([
        { type: "text", content: "## Shrnutí\n\n- první bod\n- druhý bod" },
        search,
      ]).map((block) => block.type),
    ).toEqual(["text", "steps"]);
  });
});
