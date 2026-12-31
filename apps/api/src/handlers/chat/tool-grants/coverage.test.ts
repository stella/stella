import { expect, test } from "bun:test";
import { deepStrictEqual } from "node:assert";

import { rejectionOf } from "@stll/property-testing/rejection";

import readChatToolGrantCoverage from "@/api/handlers/chat/tool-grants/coverage";
import { HTTP_FAILURE } from "@/api/http/errors";
import { decodeRequestInput, encodeResponseOutput } from "@/api/http/input";

const threadId = "00000000-0000-4000-8000-000000000010";
const connectorId = "00000000-0000-4000-8000-000000000001";

test("coverage requires a thread and a tool name of 1 to 128 characters", async () => {
  const { query } = readChatToolGrantCoverage.config;
  for (const toolName of ["a", "a".repeat(128)]) {
    const input = { threadId, toolName };
    deepStrictEqual(await decodeRequestInput(query, input), input);
  }
  for (const input of [
    { toolName: "web_search" },
    { threadId, toolName: "" },
    { threadId, toolName: "a".repeat(129) },
  ]) {
    expect(await rejectionOf(decodeRequestInput(query, input))).toMatchObject({
      kind: HTTP_FAILURE.invalidRequest,
    });
  }
});

test("coverage returns only the decision and refuses non-boolean answers", async () => {
  const schema = readChatToolGrantCoverage.config.response[200];
  for (const covered of [true, false]) {
    expect(
      await encodeResponseOutput(schema, { covered, connectorId }),
    ).toEqual({
      covered,
    });
  }
  expect(
    await rejectionOf(encodeResponseOutput(schema, { covered: "false" })),
  ).toMatchObject({
    kind: HTTP_FAILURE.invalidResponse,
  });
});
