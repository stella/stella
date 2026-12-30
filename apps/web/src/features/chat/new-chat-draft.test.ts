import { QueryClient } from "@tanstack/react-query";
import { afterEach, expect, test } from "bun:test";

import { INSPECTOR_FOCUS_INTENT } from "@/components/inspector/inspector-store-types";
import { useInspectorTabsStore } from "@/components/inspector/inspector-tabs-store";
import { chatAcceptedByServer } from "@/features/chat/chat-started-here";
import {
  holdNewChatDraft,
  openNewChatDraft,
} from "@/features/chat/new-chat-draft";
import { installUserScopedStorage } from "@/lib/account/install-user-scoped-storage";
import {
  releaseUserStorage,
  storageOwner,
} from "@/lib/account/user-scoped-storage";
import { sessionOptions } from "@/lib/auth-query-options";
import { useChatDraftStore } from "@/lib/chat-draft-store";
import { getChatThreadKey } from "@/lib/chat-thread-ref";
import type { ChatThreadId } from "@/lib/chat-thread-ref";

import { memberSessionFor } from "../../lib/account/auth-session.test-fixtures";

const ORGANIZATION = "org_1";

const stops: (() => void)[] = [];

const signIn = (userId: string) => {
  const client = new QueryClient();
  stops.push(installUserScopedStorage(client));
  client.setQueryData(
    sessionOptions.queryKey,
    memberSessionFor({ userId, locale: "en", sessionId: `session_${userId}` }),
  );
};

const keyOf = (threadId: ChatThreadId) =>
  getChatThreadKey({ scope: "global", threadId });

const openPage = () => {
  const { threadId } = openNewChatDraft(ORGANIZATION);
  holdNewChatDraft(ORGANIZATION, threadId);
  return threadId;
};

const type = (threadId: ChatThreadId) =>
  useChatDraftStore
    .getState()
    .appendParagraph(keyOf(threadId), "Return the signed annex");

afterEach(() => {
  releaseUserStorage();
  for (const stop of stops.splice(0)) {
    stop();
  }
  useChatDraftStore.setState({
    draftsByThreadKey: {},
    draftMattersByThreadKey: {},
  });
});

test("the new chat with typed text opens again until its text is cleared", () => {
  signIn("user_1");
  const threadId = openPage();
  type(threadId);
  expect(openPage()).toBe(threadId);

  useChatDraftStore.getState().clearDraft(keyOf(threadId));
  expect(openPage()).not.toBe(threadId);
});

test("matters picked without text or files do not keep the new chat", () => {
  signIn("user_1");
  const threadId = openPage();
  useChatDraftStore.getState().holdDraftMatters(keyOf(threadId), ["matter_1"]);

  expect(openPage()).not.toBe(threadId);
});

test("a chat the server has is never opened as the new one, whatever is written to it later", () => {
  signIn("user_1");
  const threadId = openPage();
  type(threadId);
  chatAcceptedByServer(threadId, storageOwner());
  type(threadId);

  expect(openPage()).not.toBe(threadId);
});

test("a chat moved to the side panel is not the new chat again once its tab closes", () => {
  signIn("user_1");
  const moved = openPage();
  type(moved);
  useInspectorTabsStore
    .getState()
    .openChat({ id: moved, focus: INSPECTOR_FOCUS_INTENT.reveal });
  openPage();

  useInspectorTabsStore.getState().closeTab(moved);
  expect(openPage()).not.toBe(moved);
});

test("a chat moved to the side panel gives its place to the page's own chat", () => {
  signIn("user_1");
  const moved = openPage();
  type(moved);
  useInspectorTabsStore
    .getState()
    .openChat({ id: moved, focus: INSPECTOR_FOCUS_INTENT.reveal });

  const own = openPage();
  expect(own).not.toBe(moved);
  chatAcceptedByServer(own, storageOwner());
  // A follow-up typed in the sent chat.
  type(own);
  const next = openPage();
  expect([moved, own]).not.toContain(next);
  type(next);

  useInspectorTabsStore.getState().closeTab(moved);
  expect(openPage()).toBe(next);
});

test("each organization has its own new chat", () => {
  signIn("user_1");
  const threadId = openPage();
  type(threadId);

  const { threadId: other } = openNewChatDraft("org_2");
  expect(other).not.toBe(threadId);
  holdNewChatDraft("org_2", other);

  expect(openPage()).toBe(threadId);
});

test("another person never gets the chat, and neither does the first one later", () => {
  signIn("user_1");
  const threadId = openPage();
  type(threadId);

  signIn("user_2");
  expect(openPage()).not.toBe(threadId);

  signIn("user_1");
  expect(openPage()).not.toBe(threadId);
});
