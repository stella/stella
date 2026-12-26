import { expect, test } from "bun:test";

import { CHAT_RESPONSE_HEADER } from "@stll/api-contract/chat-response-headers";

import { startFixture } from "./fixture";

const post = async (url: string, body: string) =>
  await fetch(url, { method: "POST", body, signal: AbortSignal.timeout(3000) });

test("only the held turn can confirm settled draft writes, and a duplicate invalidates the run", async () => {
  const fixture = startFixture(0);
  try {
    const { origin, thread, question } = fixture;
    expect(() => fixture.release()).toThrow("one pending send");
    await post(`${origin}/ready`, "");
    const body = JSON.stringify({
      threadId: thread,
      runId: "run",
      messages: [{ role: "user", content: question }],
    });
    const pending = post(`${origin}/v1/chat`, body);
    await fixture.held;
    expect(() => fixture.verify()).toThrow("single acknowledged send");
    fixture.release();
    const response = await pending;
    const turn = response.headers.get(CHAT_RESPONSE_HEADER.turnId);
    expect(await response.text()).toContain("RUN_FINISHED");
    expect((await post(`${origin}/settled`, "other")).ok).toBe(false);
    expect(() => fixture.verify()).toThrow("single acknowledged send");
    expect((await post(`${origin}/settled`, turn ?? "")).ok).toBe(true);
    fixture.verify();
    expect((await post(`${origin}/v1/chat`, body)).ok).toBe(false);
    expect(() => fixture.verify()).toThrow("single acknowledged send");
  } finally {
    await fixture.stop();
  }
});

test("a stale draft cannot satisfy the send barrier", async () => {
  const fixture = startFixture(0);
  try {
    await post(`${fixture.origin}/ready`, "");
    const response = await post(
      `${fixture.origin}/v1/chat`,
      JSON.stringify({
        threadId: fixture.thread,
        runId: "run",
        messages: [{ role: "user", content: "previous" }],
      }),
    );
    expect(response.status).toBe(400);
    expect(() => fixture.release()).toThrow("one pending send");
  } finally {
    await fixture.stop();
  }
});
