import { Result } from "better-result";
import { expect, test } from "bun:test";
import { setImmediate as nextLoopTurn } from "node:timers/promises";

import { listStellaTools } from "./stella-tools";

test("a list that keeps arriving in pieces is given up at the deadline", async () => {
  const space = new TextEncoder().encode(" ");
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: () =>
      new Response(
        new ReadableStream<Uint8Array>({
          pull: async (controller) => {
            await nextLoopTurn();
            controller.enqueue(space);
          },
        }),
        { headers: { "Content-Type": "application/json" } },
      ),
  });

  const listed = await listStellaTools(
    { url: server.url.href, token: "run-token" },
    { timeoutMs: 200 },
  ).finally(async () => await server.stop(true));

  expect(Result.isError(listed) ? listed.error.cause : null).toMatchObject({
    name: "TimeoutError",
  });
});
