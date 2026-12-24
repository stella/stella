import { describe, expect, test } from "bun:test";

import type { StoredSession } from "@/connection/session";

import { createChatCommands } from "./chat-commands";

const SESSION: StoredSession = {
  serverUrl: "https://stella.example",
  issuer: "https://stella.example/api/auth",
  clientId: "https://stella.example/client",
  tokenEndpoint: "https://stella.example/token",
  resource: "https://stella.example/v1",
  signInId: "sign-in-1",
  refreshToken: "refresh-1",
  userId: "user-1",
};
const NEXT_SESSION: StoredSession = { ...SESSION, signInId: "sign-in-2" };

const openCommands = () => {
  let ids = 0;
  return createChatCommands(() => {
    ids += 1;
    return `command-${String(ids)}`;
  });
};

describe("a thread's open commands", () => {
  test("are the same each time the thread is opened, and its own", () => {
    const commands = openCommands();
    const first = commands.of(SESSION, "thread-1").say("Hello");
    first.attempted();
    first.unanswered();
    const again = (session: StoredSession, threadId: string) =>
      commands.of(session, threadId).say("Hello").id;
    expect(again(SESSION, "thread-1")).toBe(first.id);
    expect(again(SESSION, "thread-2")).not.toBe(first.id);
    expect(again(NEXT_SESSION, "thread-1")).not.toBe(first.id);
  });

  test("go with the session they were sent in", () => {
    const commands = openCommands();
    const ended = commands.of(SESSION, "thread-1").say("Hello");
    const kept = commands.of(NEXT_SESSION, "thread-1").say("Hello");
    commands.forget("signed-out", SESSION);
    expect(commands.of(SESSION, "thread-1").say("Hello").id).not.toBe(ended.id);
    expect(commands.of(NEXT_SESSION, "thread-1").say("Hello").id).toBe(kept.id);
  });
});
