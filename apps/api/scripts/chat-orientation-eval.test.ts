import { expect, test } from "bun:test";
import { ok } from "node:assert";

import {
  CHAT_STEP_LEDGER_KEY,
  type ChatStepLedger,
} from "@stll/api-contract/chat-step-ledger";

import { BENCH_TASKS, runBenchTask } from "./chat-orientation-eval";

const docAlphaId = "00000000-0000-4000-8000-000000000001";
const docBetaId = "00000000-0000-4000-8000-000000000002";
const taskOneId = "00000000-0000-4000-8000-000000000005";
const taskTwoId = "00000000-0000-4000-8000-000000000006";
const fixture = {
  docAlphaId,
  propertyId: "00000000-0000-4000-8000-000000000003",
  runId: "run",
  matterId: "00000000-0000-4000-8000-000000000004",
  matterName: "Diligence",
  docAlphaName: "EvalDoc Alpha run",
  docBetaName: "EvalDoc Beta run",
  taskOneName: "EvalTask One run",
  taskTwoName: "EvalTask Two run",
  changeOfControlPropertyName: "Change of control run",
  entityIds: [docAlphaId, docBetaId, taskOneId, taskTwoId],
} satisfies Parameters<typeof runBenchTask>[0]["fixture"];

const text = (content: string) => ({ type: "text", content });
const cell = `[${fixture.docAlphaName} · ${fixture.changeOfControlPropertyName}](#stella-cell=${fixture.matterId}:${docAlphaId}:${fixture.propertyId})`;
const match = text(cell);
const documentLink = text(
  `[${fixture.docAlphaName}](#stella-entity=${fixture.matterId}:${docAlphaId})`,
);
const completed = { turnOutcome: { type: "completed" } };
const call = {
  type: "tool-call",
  id: "read",
  state: "complete",
  name: "list_documents",
  arguments: "{}",
  output: { documents: [fixture.docAlphaName, fixture.docBetaName] },
};

const evaluate = async (
  parts: unknown[],
  options: { metadata?: unknown; label?: string } = {},
) => {
  const task = BENCH_TASKS.find(
    ({ label }) => label === (options.label ?? "extracted-data-first"),
  );
  ok(task);
  const result = await runBenchTask({
    client: {
      request: async () => new Response(""),
      requestJson: async () => ({
        messages: [
          { role: "assistant", metadata: options.metadata ?? completed, parts },
        ],
      }),
    },
    fixture,
    task,
    model: null,
    run: 1,
  });
  return result.outcome;
};

test("an extracted answer contains exactly the matching documents", async () => {
  expect(await evaluate([call, match])).toBe("pass");
  expect(await evaluate([match])).toBe("fail");
  for (const answer of [
    `No clause in ${cell}`,
    `${cell}\n${fixture.docBetaName}`,
    cell.replace(docAlphaId, () => docBetaId),
    cell.replace(fixture.matterId, () => docBetaId),
    cell.replace(fixture.propertyId, () => docBetaId),
    cell.replace(fixture.docAlphaName, () => fixture.docBetaName),
    fixture.docAlphaName,
  ]) {
    expect(await evaluate([call, text(answer)])).toBe("fail");
  }
});

test("finding a document requires a settled read and the matching document", async () => {
  const options = { label: "find-document" };
  expect(await evaluate([call, documentLink], options)).toBe("pass");
  expect(
    await evaluate([{ ...call, name: "list_tasks" }, documentLink], options),
  ).toBe("fail");
  expect(await evaluate([documentLink], options)).toBe("fail");
  expect(
    await evaluate(
      [call, text(`No document called ${fixture.docAlphaName}`)],
      options,
    ),
  ).toBe("fail");
  expect(
    await evaluate(
      [{ ...call, state: "approval-requested" }, documentLink],
      options,
    ),
  ).toBe("fail");
});

test("a persisted answer has to complete and survive the final tool step", async () => {
  for (const metadata of [
    {},
    { turnOutcome: { type: "failed", error: "unknown" } },
    { turnOutcome: { type: "awaiting-user" } },
  ]) {
    expect(await evaluate([call, match], { metadata })).toBe("fail");
  }
  expect(await evaluate([match, call])).toBe("fail");
  expect(
    await evaluate([
      call,
      {
        type: "tool-result",
        toolCallId: call.id,
        state: "error",
        error: "Read failed",
      },
      match,
    ]),
  ).toBe("fail");
});

const code = (tool: string, callsOmitted = 0) => ({
  ...call,
  name: "execute_typescript",
  arguments: JSON.stringify({ typescriptCode: "return await lookup()" }),
  output: {
    [CHAT_STEP_LEDGER_KEY]: {
      calls: [
        {
          tool,
          queries: [],
          filters: [],
          found: [],
          foundOmitted: 0,
          outcome: "ok",
        },
      ],
      callsOmitted,
    } satisfies ChatStepLedger,
  },
});

test("the extracted answer is supported by complete tool evidence, including executed code reads", async () => {
  expect(await evaluate([code(call.name), match])).toBe("pass");
  expect(
    await evaluate([{ ...call, arguments: "search_across_matters" }, match]),
  ).toBe("pass");
  expect(await evaluate([call, { ...call, name: undefined }, match])).toBe(
    "fail",
  );
  expect(
    await evaluate([call, { ...call, name: "execute_typescript" }, match]),
  ).toBe("fail");
  expect(await evaluate([code(call.name, 1), match])).toBe("fail");
  for (const name of ["search_across_matters", "read_content_across_matters"]) {
    expect(await evaluate([{ ...call, name }, match])).toBe("fail");
    expect(await evaluate([code(name), match])).toBe("fail");
  }
});

const linked = (name: string, id: string) =>
  `[${name}](#stella-entity=${fixture.matterId}:${id})`;
const documents = [
  linked(fixture.docAlphaName, docAlphaId),
  linked(fixture.docBetaName, docBetaId),
];
const tasks = [
  linked(fixture.taskOneName, taskOneId),
  linked(fixture.taskTwoName, taskTwoId),
];
for (const [label, items] of Object.entries({
  "open-tasks": tasks,
  "discover-matter": documents,
  "list-everything": [...documents, ...tasks],
})) {
  test(`${label} requires the exact linked set in any order`, async () => {
    const first = items.at(0);
    ok(first);
    const answer = items.toReversed().join("\n");
    const reads = [
      { ...call, name: "list_tasks", id: "tasks", output: { tasks } },
      call,
    ];
    const grade = async (content: string) =>
      evaluate([...reads, text(content)], { label });
    expect(await grade(answer)).toBe("pass");
    expect(await evaluate([text(answer)], { label })).toBe("fail");
    for (const wrong of [
      items.map(() => first).join("\n"),
      `Not found:\n${answer}`,
      answer.replace(fixture.matterId, () => docBetaId),
      answer.replace(/:[\da-f-]+\)/u, () => `:${fixture.matterId})`),
      `${answer}\n${first}`,
      `${answer}\n${linked("Other", fixture.matterId)}`,
      items.slice(1).join("\n"),
    ]) {
      expect(await grade(wrong)).toBe("fail");
    }
  });
}
