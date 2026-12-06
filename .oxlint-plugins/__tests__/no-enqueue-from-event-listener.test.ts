import { expect, test } from "bun:test";

import { lintSingleRule } from "./lint-single-rule.ts";

const RULE = "no-enqueue-from-event-listener";

test("rejects an enqueue from every Node listener registration", async () => {
  const source = [
    'encoder.on("data", (chunk) => controller.enqueue(chunk));',
    'encoder.once("data", function (chunk) { controller.enqueue(chunk); });',
    'encoder.addListener("data", (chunk) => {',
    "  if (open) controller.enqueue(chunk);",
    "});",
    'encoder.prependListener("data", (chunk) => controller.enqueue(chunk));',
    'encoder.prependOnceListener("data", (chunk) => controller.enqueue(chunk));',
    'response.on("data", (chunk) => { total += 1; streamController.enqueue(chunk); });',
  ].join("\n");
  expect(await lintSingleRule(RULE, source)).toEqual([1, 2, 4, 6, 7, 8]);
});

test("rejects it inside a source or transformer that registers the listener", async () => {
  const source = [
    "new TransformStream({",
    "  start: (controller) => {",
    '    encoder.on("data", (chunk) => {',
    "      controller.enqueue(chunk);",
    "    });",
    "  },",
    "});",
  ].join("\n");
  expect(await lintSingleRule(RULE, source)).toEqual([4]);
});

test("accepts pull-based sources, adapters and unrelated listeners", async () => {
  const source = [
    "new ReadableStream({ pull: (controller) => controller.enqueue(next()) });",
    "new TransformStream({ transform: (chunk, controller) => controller.enqueue(chunk) });",
    "body.pipeThrough(Duplex.toWeb(encoder));",
    "Readable.toWeb(response);",
    'encoder.on("error", (error) => reject(error));',
    'encoder.on("data", (chunk) => chunks.push(chunk));',
    "queue.enqueue(files);",
    'signal.addEventListener("abort", () => queue.enqueue(job));',
    'emitter.on("job", () => { setTimeout(() => queue.enqueue(job), 0); });',
  ].join("\n");
  expect(await lintSingleRule(RULE, source)).toEqual([]);
});
