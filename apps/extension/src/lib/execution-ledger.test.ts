import { describe, expect, test } from "bun:test";

import {
  BROWSER_CONTROL_CONTENT_TRUST,
  BROWSER_CONTROL_ERROR_CODE,
  BROWSER_CONTROL_LIMITS,
  BROWSER_CONTROL_PROTOCOL_VERSION,
  type BrowserControlResult,
} from "@stll/api-contract/browser-control";
import { rejectionOf } from "@stll/property-testing/rejection";

import {
  executeAtMostOnce,
  type ExecutionReceiptStore,
} from "./execution-ledger";

const success = {
  protocolVersion: BROWSER_CONTROL_PROTOCOL_VERSION,
  snapshot: {
    contentTrust: BROWSER_CONTROL_CONTENT_TRUST.untrustedWebContent,
    elements: [],
    elementsLeftOut: false,
    facts: { meta: [] },
    revision: "revision-1",
    tabId: 7,
    tabs: [
      {
        active: true,
        tabId: 7,
        url: "https://example.com/",
      },
    ],
    text: "Ready",
    title: "Example",
    url: "https://example.com/",
    window: { cursor: "r1.window", fromPercent: 0, toPercent: 100 },
  },
  status: "success",
} satisfies BrowserControlResult;

const createStore = (): ExecutionReceiptStore => {
  let ledger: Awaited<ReturnType<ExecutionReceiptStore["read"]>> = {
    executedKeys: [],
    receipts: [],
  };
  return {
    async read() {
      return ledger;
    },
    async write(nextLedger) {
      ledger = nextLedger;
    },
  };
};

describe("browser action execution ledger", () => {
  test("reuses a completed result after the web and worker runtimes restart", async () => {
    const store = createStore();
    let calls = 0;
    const options = {
      command: { action: "snapshot" } as const,
      controllerId: "controller-1",
      execute: async () => {
        calls += 1;
        return success;
      },
      store,
      toolCallId: "tool-call-1",
    };

    expect(await executeAtMostOnce(options)).toEqual(success);
    expect(await executeAtMostOnce(options)).toEqual(success);
    expect(calls).toBe(1);
  });

  test("does not repeat an action after a crash between execution and completion", async () => {
    const store = createStore();
    let calls = 0;
    const options = {
      command: { action: "open", url: "https://example.com/" } as const,
      controllerId: "controller-1",
      execute: async (): Promise<BrowserControlResult> => {
        calls += 1;
        throw new TypeError("simulated worker crash");
      },
      store,
      toolCallId: "tool-call-1",
    };

    const crashError = await rejectionOf(executeAtMostOnce(options));
    expect(crashError).toBeInstanceOf(TypeError);
    expect(crashError).toHaveProperty("message", "simulated worker crash");
    const retried = await executeAtMostOnce(options);
    expect(retried).toMatchObject({
      code: BROWSER_CONTROL_ERROR_CODE.replayStateUnknown,
      status: "error",
    });
    expect(calls).toBe(1);
  });

  test("rejects a reused tool-call id with different input", async () => {
    const store = createStore();
    await executeAtMostOnce({
      command: { action: "snapshot" },
      controllerId: "controller-1",
      execute: async () => success,
      store,
      toolCallId: "tool-call-1",
    });

    const result = await executeAtMostOnce({
      command: { action: "go-back" },
      controllerId: "controller-1",
      execute: async () => success,
      store,
      toolCallId: "tool-call-1",
    });
    expect(result).toMatchObject({
      code: BROWSER_CONTROL_ERROR_CODE.invalidCommand,
      status: "error",
    });
  });

  test("never re-runs a call whose stored result was evicted by newer calls", async () => {
    const store = createStore();
    let calls = 0;
    const run = async (toolCallId: string) =>
      await executeAtMostOnce({
        command: { action: "go-back" },
        controllerId: "controller-1",
        execute: async () => {
          calls += 1;
          return success;
        },
        store,
        toolCallId,
      });

    await run("tool-call-first");
    for (
      let index = 0;
      index < BROWSER_CONTROL_LIMITS.executionReceipts * 2;
      index += 1
    ) {
      await run(`tool-call-${index}`);
    }
    const callsBeforeReplay = calls;

    expect(await run("tool-call-first")).toMatchObject({
      code: BROWSER_CONTROL_ERROR_CODE.replayStateUnknown,
      status: "error",
    });
    expect(calls).toBe(callsBeforeReplay);
    expect((await store.read()).receipts).toHaveLength(
      BROWSER_CONTROL_LIMITS.executionReceipts,
    );
  });

  test("page reads never push an action's key out of the ledger", async () => {
    const store = createStore();
    await executeAtMostOnce({
      command: { action: "go-back" },
      controllerId: "controller-1",
      execute: async () => success,
      store,
      toolCallId: "tool-call-action",
    });
    for (let index = 0; index < 5000; index += 1) {
      await executeAtMostOnce({
        command: { action: "snapshot" },
        controllerId: "controller-1",
        execute: async () => success,
        store,
        toolCallId: `tool-call-read-${index}`,
      });
    }

    expect((await store.read()).executedKeys).toEqual([
      "controller-1:tool-call-action",
    ]);
  });
});
