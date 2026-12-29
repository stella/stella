import { Result } from "better-result";
import { expect, test } from "bun:test";

import { apiOAuthResourceUrl } from "@stll/api-contract/api-oauth-resource";
import { mobileRedirectUri } from "@stll/api-contract/mobile-client";

import { fetchServerAuthCapabilities } from "@/connection/capabilities";
import {
  createAccessTokenSource,
  createSessionStore,
} from "@/connection/session";
import { signIn } from "@/connection/sign-in";
import { webCrypto } from "@/connection/test-support/web-crypto";
import { readChatThread } from "@/state/chat-messages";
import { listActiveChatRuns } from "@/state/chat-runs";
import { listChats } from "@/state/chat-threads";
import { readMyRole } from "@/state/role";

import { startSimulatorServer } from "./simulator-server";

test("the simulator signs in through discovery, then reopens a fresh chat after refreshing", async () => {
  const server = startSimulatorServer(0);
  try {
    const serverUrlInput = server.url.origin;
    const transport = { allowPlainHttp: true };
    const capabilities = await fetchServerAuthCapabilities({
      fetch,
      serverUrlInput,
      transport,
    });
    expect(capabilities).toMatchObject({
      status: "loaded",
      capabilities: { emailOtp: true },
    });
    const signed = await signIn({
      serverUrlInput,
      transport,
      fetch,
      crypto: webCrypto,
      now: () => 0,
      redirectUri: mobileRedirectUri("development"),
      resourceFor: apiOAuthResourceUrl,
      provider: "email",
      openAuthSession: async (url) => {
        const reply = await fetch(url, {
          redirect: "manual",
          signal: AbortSignal.timeout(3000),
        });
        expect(reply.status).toBe(302);
        return { type: "success", url: reply.headers.get("location") ?? "" };
      },
    });
    const { session } = signed.unwrap();
    expect(session.userId).toBe("simulator-user");
    const store = createSessionStore({
      read: async () => session,
      write: async () => {},
      prepareClear: async () => {},
      clear: async () => {},
    });
    const source = createAccessTokenSource({
      session,
      store,
      generation: store.generation(),
      initialAccess: undefined,
      fetch,
      now: () => 1000,
    });
    expect((await readMyRole({ source, fetch })).unwrap().role).toBe("owner");
    expect((await listActiveChatRuns({ source, fetch })).unwrap()).toEqual([]);
    expect((await listChats({ source, fetch })).unwrap()).toEqual({
      cursors: { pinned: null, unpinned: null },
      threads: [],
    });
    const thread = {
      source,
      fetch,
      matterId: undefined,
      threadId: crypto.randomUUID(),
    };
    const page = await readChatThread({ ...thread, allowMissingThread: true });
    expect(page.unwrap().place).toMatchObject({
      type: "read",
      runTarget: { kind: "cloud" },
    });
    expect(Result.isError(await readChatThread(thread))).toBe(true);
  } finally {
    await server.stop(true);
  }
});
