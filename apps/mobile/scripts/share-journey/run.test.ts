import { expect, test } from "bun:test";

import { CHAT_RESPONSE_HEADER } from "@stll/api-contract/chat-response-headers";
import { rejectionOf } from "@stll/property-testing/rejection";

import { startFixture } from "./fixture";
import { drive } from "./run";

const simulate = async (missingShare: boolean) => {
  const fixture = startFixture(0);
  const post = async (path: string, body: string) =>
    await fetch(`${fixture.origin}/${path}`, {
      method: "POST",
      body,
      signal: AbortSignal.timeout(3000),
    });
  const captures: string[] = [];
  const launches: string[] = [];
  let pending: Promise<unknown> | undefined;
  try {
    await drive(fixture, {
      flow: async (name, thread) => {
        switch (name) {
          case "fresh":
            launches.push(thread);
            await post("ready", "");
            break;
          case "send":
            pending = post(
              "v1/chat",
              JSON.stringify({
                runId: "run",
                threadId: thread,
                messages: [{ role: "user", content: fixture.question }],
              }),
            ).then(async (response) => {
              const turn = response.headers.get(CHAT_RESPONSE_HEADER.turnId);
              return turn === null ? null : await post("settled", turn);
            });
            break;
          case "share":
            if (missingShare) {
              throw new Error("Missing shared text");
            }
            expect(fixture.sends()).toBe(1);
            expect(() => fixture.verify()).toThrow("single acknowledged send");
            break;
          case "restored":
            fixture.verify();
            expect(thread).not.toBe(fixture.thread);
            expect(launches).toEqual([fixture.thread, thread]);
            break;
        }
      },
      safari: async () => {
        const page = await fetch(fixture.origin, {
          signal: AbortSignal.timeout(2000),
        });
        expect(page.status).toBe(200);
      },
      screenshot: async (name) => {
        captures.push(name);
      },
    });
    expect(launches).toHaveLength(2);
    return captures;
  } finally {
    await fixture.stop();
    await Promise.allSettled([pending]);
  }
};

test("the driver waits for acceptance and starts another thread before readback", async () => {
  expect(await simulate(false)).toEqual(["shared", "restored"]);
});

test("a missing share stops the journey before release and relaunch", async () => {
  expect(await rejectionOf(simulate(true))).toEqual(
    new Error("Missing shared text"),
  );
});
