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
  const commands = createChatCommands(async (content) => content);
  let ids = 0;
  /** Says the same under `session`, and hears nothing of it. */
  const say = async (session: StoredSession) => {
    ids += 1;
    const said = await commands
      .of(session)
      .say({ content: "Hello", newId: `command-${String(ids)}` });
    said.attempted();
    said.unanswered();
    return said.id;
  };
  return { commands, say };
};

describe("a member's open commands", () => {
  test("are the same whichever screen reads them, and the session's own", async () => {
    const { say } = openCommands();
    const first = await say(SESSION);
    expect(await say(SESSION)).toBe(first);
    expect(await say(NEXT_SESSION)).not.toBe(first);
  });

  test("go with the session they were sent in", async () => {
    const { commands, say } = openCommands();
    const ended = await say(SESSION);
    const kept = await say(NEXT_SESSION);
    commands.forget("signed-out", SESSION);
    expect(await say(SESSION)).not.toBe(ended);
    expect(await say(NEXT_SESSION)).toBe(kept);
  });
});
