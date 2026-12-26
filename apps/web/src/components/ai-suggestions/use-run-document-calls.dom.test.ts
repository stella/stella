import { afterAll, afterEach, expect, spyOn, test } from "bun:test";

import {
  registerDomEnvironment,
  unregisterDomEnvironment,
} from "@stll/property-testing/dom-environment";

import { announceRunDocumentCall } from "@/features/chat/local-run-document-calls";
import { type ChatThreadId, toChatThreadId } from "@/lib/chat-thread-ref";

registerDomEnvironment({ url: "http://localhost:3000/document" });

const { act, cleanup, renderHook, waitFor } =
  await import("@testing-library/react");
const { useRunDocumentCalls } = await import("./use-run-document-calls");

afterEach(cleanup);
afterAll(async () => {
  await unregisterDomEnvironment();
});

const DOCUMENT = {
  workspaceId: "018f0000-0000-7000-8000-000000000001",
  entityId: "018f0000-0000-7000-8000-000000000002",
  fileFieldId: "018f0000-0000-7000-8000-000000000003",
};
const THREAD = toChatThreadId("018f0000-0000-7000-8000-0000000000c1");
const NEW_THREAD = toChatThreadId("018f0000-0000-7000-8000-0000000000c2");
const CALL = {
  callId: "018f0000-0000-7000-8000-0000000000a1",
  document: DOCUMENT,
};
type EditState = Parameters<typeof useRunDocumentCalls>[0]["editState"];
type PageProps = { editState: EditState; threadId?: ChatThreadId };

/** The page beside the chat, and every request it makes about the call. */
const openPage = (
  initial: EditState,
  claimStatusOf: (callId: string) => number = () => 200,
  /** Holds each claim's answer until it settles. */
  claimHeld: Promise<void> = Promise.resolve(),
) => {
  const requests: {
    callId: string;
    path: string;
    threadId: string | undefined;
    body: unknown;
  }[] = [];
  let edits = 0;
  const fetch = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async (...[input, init]: Parameters<typeof globalThis.fetch>) => {
        const request = new Request(input, init);
        const segments = new URL(request.url).pathname.split("/");
        const [callId = "", path = ""] = segments.slice(-2);
        const threadId = segments.at(-4);
        const body: unknown = await request.json();
        requests.push({ callId, path, threadId, body });
        if (path !== "claim") {
          return Response.json({});
        }
        await claimHeld;
        const claimStatus = claimStatusOf(callId);
        return claimStatus === 200
          ? Response.json({
              outcome: {
                type: "claimed",
                toolName: "suggest_changes",
                input: { operations: [] },
              },
            })
          : Response.json({ message: "Refused" }, { status: claimStatus });
      },
      { preconnect: () => undefined },
    ),
  );
  const initialProps: PageProps = { editState: initial };
  const hook = renderHook(
    ({ editState, threadId = THREAD }: PageProps) =>
      useRunDocumentCalls({
        activeFile: DOCUMENT,
        chatThreadId: threadId,
        editState,
        editorReady: true,
        hasEditor: () => true,
        runSuggestChanges: () => {
          edits += 1;
          return {
            output: { ok: false, error: "x" },
            stored: Promise.resolve([]),
          };
        },
        workspaceId: DOCUMENT.workspaceId,
      }),
    { initialProps },
  );
  return {
    editCount: () => edits,
    hook,
    paths: () => requests.map(({ path }) => path),
    requests,
    restore: () => {
      fetch.mockRestore();
    },
  };
};

test("a page still checking whether the document can be edited says nothing, and makes the change once it can", async () => {
  const { editCount, hook, paths, requests, restore } = openPage("checking");
  try {
    await act(async () => {
      announceRunDocumentCall(THREAD, CALL);
      await Promise.resolve();
    });
    expect(requests).toEqual([]);
    hook.rerender({ editState: "selectable" });
    await waitFor(() => expect(paths()).toEqual(["claim", "answer"]));
    expect(editCount()).toBe(1);
  } finally {
    restore();
  }
});

test("a page where the document can only be read declines, and makes the change if that ends", async () => {
  const { editCount, hook, paths, requests, restore } = openPage("unavailable");
  try {
    await act(async () => {
      announceRunDocumentCall(THREAD, CALL);
      await Promise.resolve();
    });
    await waitFor(() => expect(requests).toHaveLength(1));
    expect(requests.at(0)?.body).toEqual({
      type: "decline",
      reason: "view_only",
    });
    expect(editCount()).toBe(0);
    hook.rerender({ editState: "selectable" });
    await waitFor(() => expect(paths()).toEqual(["claim", "claim", "answer"]));
    expect(editCount()).toBe(1);
  } finally {
    restore();
  }
});

test("a call the server no longer has is asked for once, and one it could not answer for again", async () => {
  const GONE = CALL.callId;
  const UNANSWERED = "018f0000-0000-7000-8000-0000000000a2";
  const { requests, restore } = openPage("selectable", (callId) =>
    callId === GONE ? 404 : 503,
  );
  const asked = (callId: string) =>
    requests.filter((request) => request.callId === callId).length;
  try {
    await act(async () => {
      announceRunDocumentCall(THREAD, CALL);
      announceRunDocumentCall(THREAD, { ...CALL, callId: UNANSWERED });
      await Promise.resolve();
    });
    // Both would pause for the same time, the gone one first.
    await waitFor(() => expect(asked(UNANSWERED)).toBe(2));
    expect(asked(GONE)).toBe(1);
  } finally {
    restore();
  }
});

test.each([
  ["shows a new one", "new_thread"],
  ["closed", "closed"],
] as const)(
  "a call answers the thread that made it, and changes nothing once the page %s",
  async (_name, change) => {
    const held = Promise.withResolvers<undefined>();
    const { editCount, hook, paths, requests, restore } = openPage(
      "selectable",
      () => 200,
      held.promise,
    );
    try {
      await act(async () => {
        announceRunDocumentCall(THREAD, CALL);
        await Promise.resolve();
      });
      await waitFor(() => expect(paths()).toEqual(["claim"]));
      if (change === "closed") {
        hook.unmount();
      } else {
        hook.rerender({ editState: "selectable", threadId: NEW_THREAD });
      }
      held.resolve(undefined);
      await waitFor(() => expect(paths()).toEqual(["claim", "answer"]));
      expect(editCount()).toBe(0);
      expect(requests.map(({ threadId }) => threadId)).toEqual([
        THREAD,
        THREAD,
      ]);
      expect(requests.at(-1)?.body).toMatchObject({
        result: { ok: false },
        suggestionIds: [],
      });
    } finally {
      restore();
    }
  },
);

test("a page that closed hears no further call", async () => {
  const { hook, requests, restore } = openPage("selectable");
  try {
    hook.unmount();
    announceRunDocumentCall(THREAD, CALL);
    await Promise.resolve();
    expect(requests).toEqual([]);
  } finally {
    restore();
  }
});
