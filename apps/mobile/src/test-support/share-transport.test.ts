import { Result } from "better-result";
import { expect, test } from "bun:test";

import { createChatCommandLedger } from "@stll/api-contract/chat-command-ledger";
import { CHAT_THREAD_EXPECTATION } from "@stll/api-contract/chat-thread-state";

import { createChatDrafts } from "@/state/chat-drafts";
import { DRAFT_TAKEN } from "@/state/composer-drafts";
import type { DraftContent } from "@/state/draft-content";

import { startFixture } from "../../scripts/share-journey/fixture";
import { NO_ANNOUNCED_FIELDS } from "./request-fields";
import { sendToFixture } from "./share-transport";

test("the pending HTTP response accepts A after B shares, then a fresh store reads B", async () => {
  const fixture = startFixture(0);
  const session = {
    serverUrl: "http://localhost:3001",
    signInId: "local",
    userId: "person",
    issuer: "http://localhost:3001",
    clientId: "mobile",
    resource: "http://localhost:3001/v1",
    tokenEndpoint: "http://localhost:3001/token",
    refreshToken: "unused",
  };
  const saved = new Map<string, DraftContent>();
  const store = () =>
    createChatDrafts({
      read: async ({ slot }) => saved.get(slot) ?? "",
      write: async ({ slot }, text) => {
        saved.set(slot, text);
      },
      forget: async () => {},
    });
  const open = async (drafts: ReturnType<typeof store>, threadId: string) => {
    const editor = drafts.open({
      session,
      threadId,
      matterId: undefined,
      fresh: true,
    });
    editor.subscribe(() => {});
    await drafts.settled();
    return editor.snapshot();
  };
  try {
    await fetch(`${fixture.origin}/ready`, {
      method: "POST",
      signal: AbortSignal.timeout(2000),
    });
    const drafts = store();
    const a = await open(drafts, fixture.thread);
    if (!a) {
      throw new Error("Missing first draft");
    }
    a.drafts.setText(fixture.question);
    expect(
      a.drafts.submit(a.drafts.read().active, () => DRAFT_TAKEN, "as-thread"),
    ).toBe(true);
    const turns: string[] = [];
    const send = sendToFixture(fixture.origin, drafts.settled);
    const pending = send({
      expectedThread: CHAT_THREAD_EXPECTATION.new,
      source: {
        session: () => session,
        accessToken: async () => Result.ok("fixture"),
        invalidate: () => {},
        requestFields: NO_ANNOUNCED_FIELDS,
      },
      threadId: fixture.thread,
      text: fixture.question,
      matterId: undefined,
      commands: createChatCommandLedger({ digest: async (content) => content }),
      anonymized: false,
      newMessageId: crypto.randomUUID(),
      runId: crypto.randomUUID(),
      onTurn: (turn) => {
        turns.push(turn);
        a.accepted();
      },
      onMessageId: () => {},
      onEvent: () => {},
      fetch: async (url, init) => await fetch(url, init),
      signal: AbortSignal.timeout(4000),
    });
    await fixture.held;
    const b = await open(drafts, "B");
    b?.drafts.receiveShare({ text: fixture.share, attachments: [] });
    expect(b?.drafts.read().active.text).toBe(fixture.share);
    expect(turns).toEqual([]);
    fixture.release();
    expect(Result.isOk(await pending)).toBe(true);
    fixture.verify();
    expect(turns).toHaveLength(1);
    expect((await open(store(), "C"))?.drafts.read().active.text).toBe(
      fixture.share,
    );
  } finally {
    await fixture.stop();
  }
});
