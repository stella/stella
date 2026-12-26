import { panic } from "better-result";
import * as v from "valibot";

import { CHAT_RESPONSE_HEADER } from "@stll/api-contract/chat-response-headers";

const envelope = v.object({
  threadId: v.string(),
  runId: v.string(),
  messages: v.tuple([
    v.object({ role: v.literal("user"), content: v.string() }),
  ]),
});

/** Only the first send may wait for the share. A retry invalidates the run. */
export const startFixture = (port: number) => {
  const thread = crypto.randomUUID();
  const turn = crypto.randomUUID();
  const question = `Question ${thread}`;
  const share = `Shared ${thread}`;
  const release = Promise.withResolvers<boolean>();
  const events: { event: string; at: string }[] = [];
  const record = (event: string) =>
    events.push({ event, at: new Date().toISOString() });
  let sends = 0;
  let phase: "boot" | "ready" | "held" | "released" | "accepted" = "boot";
  const ready = Promise.withResolvers<boolean>();
  const held = Promise.withResolvers<boolean>();
  const accepted = Promise.withResolvers<boolean>();
  const relaunched = Promise.withResolvers<boolean>();
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port,
    idleTimeout: 60,
    async fetch(request) {
      const { pathname } = new URL(request.url);
      if (request.method === "GET" && pathname === "/") {
        return new Response(
          `<!doctype html><meta name="viewport" content="width=device-width"><button onclick="navigator.share({text:'${share}'})">Share draft</button>`,
          {
            headers: {
              "Content-Type": "text/html",
              "Cache-Control": "no-store",
            },
          },
        );
      }
      if (request.method !== "POST") {
        return new Response(null, { status: 405 });
      }
      if (pathname === "/ready") {
        if (phase === "boot") {
          phase = "ready";
        }
        if (phase === "accepted") {
          relaunched.resolve(true);
        }
        ready.resolve(true);
        record("bundle loaded");
        return new Response(null, { status: 204 });
      }
      if (
        pathname === "/settled" &&
        phase === "released" &&
        (await request.text()) === turn
      ) {
        phase = "accepted";
        accepted.resolve(true);
        record("turn accepted and draft writes settled");
        return new Response(null, { status: 204 });
      }
      if (pathname !== "/v1/chat") {
        return new Response(null, { status: 404 });
      }
      sends++;
      const parsed = v.safeParse(envelope, await request.json());
      if (
        phase !== "ready" ||
        sends !== 1 ||
        !parsed.success ||
        parsed.output.threadId !== thread ||
        parsed.output.messages[0].content !== question ||
        request.headers.has("authorization")
      ) {
        record("unexpected send");
        return new Response(null, { status: 400 });
      }
      const { runId, threadId } = parsed.output;
      phase = "held";
      held.resolve(true);
      record("send held");
      await release.promise;
      const body = ["RUN_STARTED", "RUN_FINISHED"]
        .map((type) => `data: ${JSON.stringify({ type, runId, threadId })}\n\n`)
        .join("");
      return new Response(body, {
        headers: {
          "Content-Type": "text/event-stream",
          [CHAT_RESPONSE_HEADER.turnId]: turn,
        },
      });
    },
  });
  return {
    question,
    share,
    events,
    thread,
    origin: server.url.origin,
    ready: ready.promise,
    held: held.promise,
    accepted: accepted.promise,
    relaunched: relaunched.promise,
    sends: () => sends,
    release() {
      if (phase !== "held" || sends !== 1) {
        panic("Expected one pending send before sharing");
      }
      phase = "released";
      record("shared composer verified, releasing turn");
      release.resolve(true);
    },
    verify() {
      if (phase !== "accepted" || sends !== 1) {
        panic("Expected a single acknowledged send");
      }
    },
    async stop() {
      release.resolve(true);
      await server.stop(true);
    },
  };
};
