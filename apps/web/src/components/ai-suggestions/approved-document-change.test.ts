import { QueryClient } from "@tanstack/react-query";
import { expect, test } from "bun:test";

import type { ChatAnswerDelivery } from "@/features/chat/chat-question-answers";

import {
  captureApprovedDocument,
  makeApprovedChange,
} from "./approved-document-change";

const approvalOf = (queryClient = new QueryClient()) => {
  const calls: string[] = [];
  return {
    calls,
    give: async ({
      delivery = "sent",
      open = async () => ({ type: "opened", document: "document" }),
    }: {
      delivery?: ChatAnswerDelivery;
      open?: Parameters<typeof makeApprovedChange<string>>[0]["open"];
    } = {}) =>
      await makeApprovedChange({
        approvalKey: "thread:approval",
        queryClient,
        open: async () => {
          calls.push("open");
          return await open();
        },
        approve: async () => {
          calls.push("approve");
          return delivery;
        },
        change: async (document) => {
          calls.push(`change ${document}`);
        },
      }),
  };
};

const ONCE = ["open", "approve", "change document"];

test("a change approved again while it is made is made once", async () => {
  const approval = approvalOf();
  await Promise.all([approval.give(), approval.give()]);
  expect(approval.calls).toEqual(ONCE);
});

test("a change that was made is not made again", async () => {
  const approval = approvalOf();
  await approval.give();
  await approval.give();
  expect(approval.calls).toEqual(ONCE);
});

const NOT_GRANTED = {
  closed: "closed",
  not_sent: "not_sent",
  partial_not_taken: "partial_not_taken",
  unknown: "unknown",
} as const satisfies Record<
  Exclude<ChatAnswerDelivery, "sent">,
  ChatAnswerDelivery
>;

for (const delivery of Object.values(NOT_GRANTED)) {
  test(`no change is made for an approval that ended as ${delivery}`, async () => {
    const approval = approvalOf();
    await approval.give({ delivery });
    expect(approval.calls).toEqual(["open", "approve"]);

    await approval.give();
    expect(approval.calls).toEqual(["open", "approve", ...ONCE]);
  });
}

test("a document that is not ready spends no approval", async () => {
  const approval = approvalOf();
  await approval.give({ open: async () => ({ type: "kept" }) });
  expect(approval.calls).toEqual(["open"]);

  await approval.give();
  expect(approval.calls).toEqual(["open", ...ONCE]);
});

test("a change approved again after coming back is made", async () => {
  const approval = approvalOf();
  const opening = Promise.withResolvers<undefined>();
  const first = approval.give({
    open: async () => {
      await opening.promise;
      return { type: "left" };
    },
  });
  // Back, and approved twice, while the document of the first visit opens.
  const again = [approval.give(), approval.give()];
  opening.resolve(undefined);
  await Promise.all([first, ...again]);
  expect(approval.calls).toEqual(["open", ...ONCE]);
});

test("a change approved again while its document opens is told of once", async () => {
  const approval = approvalOf();
  const open = async () => ({ type: "kept" }) as const;
  await Promise.all([approval.give({ open }), approval.give({ open })]);
  expect(approval.calls).toEqual(["open"]);
});

/** The editor's handle; folio renews it, and `document` is what lasts. */
const handleOf = (document: object | null) => ({ getEditor: () => document });

const approvedIn = (document: object | null) => {
  const editorRef: { current: ReturnType<typeof handleOf> | null } = {
    current: handleOf(document),
  };
  const place = { isCurrent: true };
  const read = captureApprovedDocument({
    editorRef,
    isPlaceCurrent: () => place.isCurrent,
  });
  return { editorRef, place, read };
};

test("the document a change is approved in stays it when its handle is renewed", () => {
  const document = {};
  const { editorRef, read } = approvedIn(document);
  const renewed = handleOf(document);
  editorRef.current = renewed;
  expect(read()).toEqual({ type: "shown", editor: renewed });
});

test("a document loaded anew is told from the one a change is approved in", () => {
  const { editorRef, read } = approvedIn({});
  editorRef.current = handleOf({});
  expect(read()).toEqual({ type: "reloaded" });
  editorRef.current = null;
  expect(read()).toEqual({ type: "reloaded" });
});

test("a change approved while its document loads is made in it", () => {
  const { editorRef, read } = approvedIn(null);
  const loaded = handleOf({});
  editorRef.current = loaded;
  expect(read()).toEqual({ type: "shown", editor: loaded });
});

test("a person who went elsewhere has left the document", () => {
  const { place, read } = approvedIn({});
  place.isCurrent = false;
  expect(read()).toEqual({ type: "left" });
});
