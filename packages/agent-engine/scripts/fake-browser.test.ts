import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";

import { deferred, rejectionOf, withTestTmpDir } from "@stll/test-kit";

import {
  beginBrowserTurn,
  browserOperation,
} from "../src/sidecar/browser/turn-deadline";
import { mcpCall } from "./fake-browser";
import { waitForBrowserTurn } from "./wait-for-browser-turn";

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

test("the turn starts once and keeps the original expiry across probes", async () => {
  await withTestTmpDir(async (dir) => {
    const file = dir.join("turn.deadline");
    let starts = 0;
    const expiries: string[] = [];
    const result = await waitForBrowserTurn({
      file,
      timeoutMs: 2000,
      description: "the second probe",
      start: () => {
        starts += 1;
      },
      probe: () => {
        expiries.push(readFileSync(file, "utf-8"));
        return expiries.length === 2 ? "done" : undefined;
      },
    });
    expect(result).toBe("done");
    expect(starts).toBe(1);
    expect(expiries).toHaveLength(2);
    expect(expiries[0]).toMatch(/^[1-9]\d*$/u);
    expect(Number.isSafeInteger(Number(expiries[0]))).toBe(true);
    expect(expiries[1]).toBe(expiries[0]);
  });
});

test.each(["before", "after"])(
  "a child timeout recorded %s the final probe wins over completion",
  async (when) => {
    await withTestTmpDir(async (dir) => {
      const file = dir.join("turn.deadline");
      const error = await rejectionOf(
        waitForBrowserTurn({
          file,
          timeoutMs: 500,
          description: "the browser reply",
          start: () => {
            // The entire remaining budget is reserved for the parent.
            const report = () => browserOperation(file, "MCP open").dispose();
            if (when === "before") {
              report();
            } else {
              queueMicrotask(report);
            }
          },
          probe: () => "finished",
        }),
      );
      expect(String(error)).toContain("MCP open");
    });
  },
);
