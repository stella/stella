import { expect, test } from "bun:test";

import { deferred, rejectionOf, withTestTmpDir } from "@stll/test-kit";

import { beginBrowserTurn } from "../src/sidecar/browser/turn-deadline";
import { mcpCall } from "./fake-browser";

test("a stalled MCP request reports its tool before the turn expires", async () => {
  await withTestTmpDir(async (dir) => {
    const response = deferred<Response>();
    const received = deferred();
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: async () => {
        received.resolve();
        return await response.promise;
      },
    });
    try {
      const file = dir.join("turn.deadline");
      const turn = beginBrowserTurn(file, 1500);
      const error = await rejectionOf(
        mcpCall({
          endpoint: { url: server.url.href, token: "fixture" },
          id: 1,
          method: "tools/call",
          params: { name: "open" },
          deadlineFile: file,
        }),
      );
      expect(received.settled()).toBe(true);
      expect(error).toHaveProperty("name", "AbortError");
      expect(() => turn.check()).toThrow("MCP open");
      expect(turn.remainingMs()).toBeGreaterThan(0);
      const next = beginBrowserTurn(file, 1500);
      expect(next.check).not.toThrow();
    } finally {
      response.resolve(new Response());
      await server.stop(true);
    }
  });
});
