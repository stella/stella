import { EventType, toolDefinition } from "@tanstack/ai";
import { expect, test } from "bun:test";
import * as v from "valibot";

import { engineApprovalId } from "@stll/api-contract/tests/engine-approval-id";

import { toTanStackToolSchema } from "@/api/handlers/chat/tools/tanstack-tool-schema";
import { buildEngineChunks } from "@/api/tests/helpers/chat-fixtures";

// The converter that names an answered approval and the run that asks for one
// are separate code in the engine; fixtures read only the first.

test("a run that stops for an approval names it as the converter does", async () => {
  const tool = toolDefinition({
    description: "Delete a draft",
    inputSchema: toTanStackToolSchema(v.object({ name: v.string() })),
    name: "delete_draft",
    needsApproval: true,
  }).server(async ({ name }) => await Promise.resolve({ deleted: name }));
  const chunks = await buildEngineChunks({
    messages: [
      {
        id: "user",
        parts: [{ content: "Delete the old draft", type: "text" }],
        role: "user",
      },
    ],
    tools: [tool],
    turns: [
      {
        arguments: JSON.stringify({ name: "Lease, first draft" }),
        toolCallId: "call-delete",
        toolName: "delete_draft",
        type: "tool-call",
      },
    ],
  });
  const asked = chunks.flatMap((chunk) =>
    chunk.type === EventType.RUN_FINISHED && chunk.outcome?.type === "interrupt"
      ? chunk.outcome.interrupts.map(({ id }) => id)
      : [],
  );
  expect(asked).toEqual([engineApprovalId("call-delete")]);
});
