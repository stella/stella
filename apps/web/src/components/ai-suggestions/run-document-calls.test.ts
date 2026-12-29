import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import type {
  ChatLocalRunDocumentCallAnswerRequest,
  ChatLocalRunDocumentCallClaimRequest,
} from "@stll/api-contract/chat-local-run-document-call";
import {
  CHAT_LOCAL_RUN_DOCUMENT_CALL_DECLINES,
  CHAT_LOCAL_RUN_DOCUMENT_CALL_PLACE_MS,
} from "@stll/api-contract/chat-local-run-document-call";
import { assertProperty } from "@stll/property-testing";

import { toChatThreadId } from "@/lib/chat-thread-ref";

import {
  createRunDocumentCalls,
  type ShownRunDocument,
} from "./run-document-calls";

const DOCUMENT = {
  workspaceId: "018f0000-0000-7000-8000-000000000001",
  entityId: "018f0000-0000-7000-8000-000000000002",
  fileFieldId: "018f0000-0000-7000-8000-000000000003",
};
const CALLS = [
  "018f0000-0000-7000-8000-0000000000a1",
  "018f0000-0000-7000-8000-0000000000a2",
  "018f0000-0000-7000-8000-0000000000a3",
];
const THREAD = toChatThreadId("018f0000-0000-7000-8000-0000000000c1");
const eventOf = (callId: string) => ({ callId, document: DOCUMENT });
const EDITABLE: ShownRunDocument = { type: "editable" };
const INPUT = { operations: [{ type: "deleteBlock" }] };

/** The server's side of claims and answers, and pages that share it. */
const createServer = ({ lostReplies = 0 } = {}) => {
  const holders = new Map<string, string>();
  const claims: ChatLocalRunDocumentCallClaimRequest[] = [];
  const answers = new Map<string, ChatLocalRunDocumentCallAnswerRequest>();
  const edits: string[] = [];
  let toLose = lostReplies;
  let ids = 0;
  const loses = () => {
    toLose -= 1;
    return toLose >= 0;
  };
  let time = 0;
  const openPage = (
    initial: ShownRunDocument = EDITABLE,
    /** What happens while the claim is on its way. */
    onClaim: (page: { show: (next: ShownRunDocument) => void }) => void = () =>
      undefined,
  ) => {
    let shown = initial;
    const show = (next: ShownRunDocument) => {
      shown = next;
    };
    const page = createRunDocumentCalls({
      createId: () => {
        ids += 1;
        return `claim-${String(ids)}`;
      },
      shown: () => shown,
      nowMs: () => time,
      wait: async (ms) => {
        time += ms;
        await Promise.resolve();
      },
      claim: async ({ callId }, request) => {
        await Promise.resolve();
        claims.push(request);
        if (request.type === "decline") {
          return { type: "not_claimed" };
        }
        const holder = holders.get(callId) ?? request.claimId;
        holders.set(callId, holder);
        onClaim({ show });
        if (loses()) {
          return null;
        }
        return holder === request.claimId
          ? { type: "claimed", toolName: "suggest_changes", input: INPUT }
          : { type: "not_claimed" };
      },
      answer: async ({ callId }, request) => {
        await Promise.resolve();
        answers.set(callId, request);
        return !loses();
      },
      run: () => {
        edits.push("edit");
        return { output: { ok: true }, stored: Promise.resolve(["stored-1"]) };
      },
    });
    return { ...page, show };
  };
  return {
    answers,
    claims,
    edits,
    openPage,
    hold: (ms: number) => {
      time += ms;
    },
  };
};

describe("a change a run asks this page for", () => {
  test("is made and answered with the suggestions the server stored", async () => {
    const server = createServer();
    const page = server.openPage();
    await page.onEvent(THREAD, eventOf(CALLS[0] ?? ""));
    // The event comes again when the page rejoins the turn: not asked twice.
    await page.onEvent(THREAD, eventOf(CALLS[0] ?? ""));
    expect(server.claims).toHaveLength(1);
    expect(server.edits).toHaveLength(1);
    expect(server.answers.get(CALLS[0] ?? "")).toMatchObject({
      result: { ok: true },
      suggestionIds: ["stored-1"],
    });
  });

  test("is made once per call, however often its event comes, on however many pages, with replies lost", async () => {
    await assertProperty(
      "is made once per call, however often its event comes, on however many pages, with replies lost",
      fc.asyncProperty(
        fc.array(
          fc.record({
            page: fc.integer({ min: 0, max: 2 }),
            call: fc.constantFrom(...CALLS),
          }),
          { minLength: 1, maxLength: 12 },
        ),
        fc.integer({ min: 0, max: 5 }),
        async (events, lostReplies) => {
          const server = createServer({ lostReplies });
          const pages = [
            server.openPage(),
            server.openPage(),
            server.openPage(),
          ];
          await Promise.all(
            events.map(
              async ({ call, page }) =>
                await pages.at(page)?.onEvent(THREAD, eventOf(call)),
            ),
          );
          const asked = new Set(events.map(({ call }) => call));
          expect(server.edits).toHaveLength(asked.size);
          expect(new Set(server.answers.keys())).toEqual(asked);
        },
      ),
    );
  });

  test("waits for the editor to open, then is made", async () => {
    const server = createServer();
    const page = server.openPage({ type: "opening" });
    await page.onEvent(THREAD, eventOf(CALLS[0] ?? ""));
    expect(server.claims).toEqual([]);
    page.show({ type: "editable" });
    await page.onShownChange();
    expect(server.edits).toHaveLength(1);
  });

  test.each(CHAT_LOCAL_RUN_DOCUMENT_CALL_DECLINES)(
    "is declined as %s, and nothing is edited",
    async (reason) => {
      const server = createServer();
      const page = server.openPage({ type: "refused", reason });
      await page.onEvent(THREAD, eventOf(CALLS[0] ?? ""));
      expect(server.claims).toEqual([{ type: "decline", reason }]);
      expect(server.edits).toEqual([]);
    },
  );

  test("is made after all once a page that had to decline can make it", async () => {
    const server = createServer();
    const page = server.openPage({ type: "refused", reason: "view_only" });
    await page.onEvent(THREAD, eventOf(CALLS[0] ?? ""));
    page.show(EDITABLE);
    await page.onShownChange();
    await page.onEvent(THREAD, eventOf(CALLS[0] ?? ""));
    expect(server.edits).toHaveLength(1);
  });

  test("is not made when the document was left while the claim was on its way", async () => {
    const server = createServer();
    const page = server.openPage(EDITABLE, ({ show }) => {
      show({ type: "none" });
    });
    await page.onEvent(THREAD, eventOf(CALLS[0] ?? ""));
    expect(server.edits).toEqual([]);
    expect(server.answers.get(CALLS[0] ?? "")).toMatchObject({
      result: { ok: false },
      suggestionIds: [],
    });
  });

  test("is not made by a page that was held back after its claim", async () => {
    const server = createServer();
    const page = server.openPage(EDITABLE, () => {
      server.hold(CHAT_LOCAL_RUN_DOCUMENT_CALL_PLACE_MS);
    });
    await page.onEvent(THREAD, eventOf(CALLS[0] ?? ""));
    expect(server.edits).toEqual([]);
    expect(server.answers.get(CALLS[0] ?? "")).toMatchObject({
      result: { ok: false },
    });
  });

  test("is asked for with pauses while the server is out of reach, and again when its event comes anew", async () => {
    const claims: number[] = [];
    let time = 0;
    let isReachable = false;
    let edits = 0;
    const page = createRunDocumentCalls({
      createId: () => "claim",
      shown: () => EDITABLE,
      nowMs: () => time,
      wait: async (ms) => {
        time += ms;
        await Promise.resolve();
      },
      claim: async () => {
        await Promise.resolve();
        claims.push(time);
        return isReachable
          ? { type: "claimed", toolName: "suggest_changes", input: INPUT }
          : null;
      },
      answer: async () => await Promise.resolve(true),
      run: () => {
        edits += 1;
        return { output: { ok: true }, stored: Promise.resolve([]) };
      },
    });
    await page.onEvent(THREAD, eventOf(CALLS[0] ?? ""));
    expect(claims.slice(0, 4)).toEqual([0, 250, 750, 1750]);
    expect(claims.at(-1)).toBeLessThan(CHAT_LOCAL_RUN_DOCUMENT_CALL_PLACE_MS);
    expect(edits).toBe(0);
    isReachable = true;
    await page.onEvent(THREAD, eventOf(CALLS[0] ?? ""));
    expect(edits).toBe(1);
  });

  test("is asked for once when the server says it is gone", async () => {
    const server = createServer();
    const first = server.openPage();
    const second = server.openPage();
    await first.onEvent(THREAD, eventOf(CALLS[0] ?? ""));
    await second.onEvent(THREAD, eventOf(CALLS[0] ?? ""));
    await second.onEvent(THREAD, eventOf(CALLS[0] ?? ""));
    expect(server.claims).toHaveLength(2);
    expect(server.edits).toHaveLength(1);
  });

  test("is left to another page when this one shows no document", async () => {
    const server = createServer();
    await server
      .openPage({ type: "none" })
      .onEvent(THREAD, eventOf(CALLS[0] ?? ""));
    await server.openPage().onEvent(THREAD, { callId: "not a call" });
    expect(server.claims).toEqual([]);
  });
});
