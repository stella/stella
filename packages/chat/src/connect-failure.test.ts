import { EventType } from "@ag-ui/core";
import { ChatClient } from "@tanstack/ai-client";
import { afterEach, beforeEach, expect, test } from "bun:test";

// A send whose stream fails first lets the client apply the chunks it already
// received. The member can stop the send while that happens; the stop is then
// how the send ends, and the failure is never reported over it.

const THREAD_ID = "thread-connect-failure";
const RUN_ID = "run-connect-failure";
const ANSWER_ID = "answer-connect-failure";

const received = [
  { type: EventType.RUN_STARTED, runId: RUN_ID, threadId: THREAD_ID },
  {
    type: EventType.TEXT_MESSAGE_START,
    messageId: ANSWER_ID,
    role: "assistant",
  },
  {
    type: EventType.TEXT_MESSAGE_CONTENT,
    messageId: ANSWER_ID,
    delta: "The lease",
  },
  {
    type: EventType.TEXT_MESSAGE_CONTENT,
    messageId: ANSWER_ID,
    delta: " runs",
  },
] as const;

// Every chunk outlasts the client's processing budget, so the client hands
// the rest of the stream to the next host turn after each one and still holds
// received chunks when the stream fails.
const performanceNow = Object.getOwnPropertyDescriptor(performance, "now");
beforeEach(() => {
  let clock = 0;
  Object.defineProperty(performance, "now", {
    configurable: true,
    value: () => (clock += 10),
  });
});
afterEach(() => {
  if (performanceNow !== undefined) {
    Object.defineProperty(performance, "now", performanceNow);
  }
});

test("a stop while a failed send applies what it received ends the send as a stop", async () => {
  let failed = false;
  let stopped = false;
  const errors: Error[] = [];
  const client: ChatClient = new ChatClient({
    threadId: THREAD_ID,
    connection: {
      async *connect() {
        yield* received;
        failed = true;
        throw new TypeError("Connection dropped");
      },
    },
    onChunk: () => {
      // The member stops once the stream has failed and the client is still
      // applying what it received.
      if (failed && !stopped) {
        stopped = true;
        client.stop();
      }
    },
    onError: (error) => {
      errors.push(error);
    },
  });
  client.attach();
  try {
    await client.sendMessage("Summarise the lease");

    expect(stopped).toBe(true);
    expect(errors).toEqual([]);
    expect(client.getError()).toBeUndefined();
    expect(client.getStatus()).not.toBe("error");
  } finally {
    client.detach();
  }
});
