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

/** Signs in as the app does; `visit` stands for the system browser. */
const signInThrough = async (
  serverUrlInput: string,
  visit: (url: string) => Promise<Response>,
) =>
  await signIn({
    serverUrlInput,
    transport: { allowPlainHttp: true },
    fetch,
    crypto: webCrypto,
    now: () => 0,
    redirectUri: mobileRedirectUri("development"),
    resourceFor: apiOAuthResourceUrl,
    provider: "email",
    openAuthSession: async (url) => {
      const reply = await visit(url);
      expect(reply.status).toBe(302);
      return { type: "success", url: reply.headers.get("location") ?? "" };
    },
  });

const visitOnce = async (url: string) =>
  await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(3000) });

test("a sign-in leaves one line per request, without its code or tokens", async () => {
  const lines: string[] = [];
  const server = startSimulatorServer(0, (line) => {
    lines.push(line);
  });
  const secrets: string[] = [];
  try {
    const signed = await signInThrough(server.url.origin, async (url) => {
      const reply = await visitOnce(url);
      const callback = new URL(reply.headers.get("location") ?? "");
      secrets.push(callback.searchParams.get("code") ?? "");
      return reply;
    });
    const { access, session } = signed.unwrap();
    secrets.push(session.refreshToken, access.token);
  } finally {
    await server.stop(true);
  }
  expect(lines).toEqual([
    "Journey server: GET /.well-known/oauth-authorization-server 200",
    "Journey server: POST /register 201",
    "Journey server: GET /authorize 302",
    "Journey server: POST /token 200",
  ]);
  expect(secrets.map((secret) => secret.length > 0)).toEqual([
    true,
    true,
    true,
  ]);
  for (const secret of secrets) {
    expect(lines.join("\n")).not.toContain(secret);
  }
});

test("a page visited twice is named where its first code is refused", async () => {
  const lines: string[] = [];
  const server = startSimulatorServer(0, (line) => {
    lines.push(line);
  });
  try {
    const signed = await signInThrough(server.url.origin, async (url) => {
      const first = await visitOnce(url);
      await visitOnce(url);
      return first;
    });
    expect(Result.isError(signed)).toBe(true);
  } finally {
    await server.stop(true);
  }
  expect(lines.slice(-2)).toEqual([
    "Journey server: GET /authorize 302: replaced a code before it was used",
    "Journey server: POST /token 400: the code was replaced before it was used",
  ]);
});

test("the simulator signs in through discovery, then reopens a fresh chat after refreshing", async () => {
  const server = startSimulatorServer(0, () => undefined);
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
    const signed = await signInThrough(serverUrlInput, visitOnce);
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
