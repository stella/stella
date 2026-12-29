import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  spyOn,
  test,
} from "bun:test";

import { DOCX_SUGGESTIONS_PENDING_LIMIT_ERROR_CODE } from "@stll/api-contract";
import { CHAT_LOCAL_RUN_DOCUMENT_CALL_LEFT_BEHIND_MS } from "@stll/api-contract/chat-local-run-document-call";
import type { FolioAgentBridge } from "@stll/folio-agents";
import {
  registerDomEnvironment,
  unregisterDomEnvironment,
} from "@stll/property-testing/dom-environment";

registerDomEnvironment({ url: "http://localhost:3000/document" });

const { QueryClient } = await import("@tanstack/react-query");
const { createFolioAIEditSnapshot } = await import("@stll/folio-core/ai-edits");
const { schema } = await import("@stll/folio-core/prosemirror");
const { stellaToast } = await import("@stll/ui/toast");
const { default: englishMessages } = await import("@/i18n/langs/en.json");
const { useReviewStore } =
  await import("@/components/ai-suggestions/review-store");
const { makeSuggestChanges, SUGGEST_CHANGES_CALLER } =
  await import("@/components/ai-suggestions/suggest-changes-queue");

const ENTITY_ID = "document";

const snapshotOf = (text: string) =>
  createFolioAIEditSnapshot(
    schema.node("doc", undefined, [
      schema.node("paragraph", { paraId: "A1" }, [schema.text(text)]),
    ]),
  );
const LIVE = snapshotOf("ten days");

/** Two rows of two cells, their paragraphs C1 to C4. */
const cell = (paraId: string) =>
  schema.node("tableCell", undefined, [
    schema.node("paragraph", { paraId }, [schema.text(`Cell ${paraId}`)]),
  ]);
const TABLE = createFolioAIEditSnapshot(
  schema.node("doc", undefined, [
    schema.node("table", undefined, [
      schema.node("tableRow", undefined, [cell("C1"), cell("C2")]),
      schema.node("tableRow", undefined, [cell("C3"), cell("C4")]),
    ]),
  ]),
);

const editor = (open: ReturnType<typeof snapshotOf>): FolioAgentBridge => ({
  snapshot: () => open,
  applyDocumentOperations: () =>
    expect.unreachable("The document changes only on Accept"),
  getChanges: () => [],
  getComments: () => [],
  replyToComment: () => false,
  resolveComment: () => false,
});

/** The change as the run asks for it: against the paragraph it has read. */
const changeOf = (read: ReturnType<typeof snapshotOf>) => ({
  operations: [
    {
      type: "replaceInBlock",
      blockId: "A1",
      find: "ten",
      replace: "twenty",
      precondition: { blockContentHash: read.anchors["A1"]?.contentHash },
      severity: "low",
      area: "Term",
    },
  ],
});

const listed = () => useReviewStore.getState().sessions[ENTITY_ID] ?? [];

let queryClient: InstanceType<typeof QueryClient>;
beforeEach(() => {
  queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
});
afterEach(() => {
  queryClient.clear();
  useReviewStore.getState().resetSession(ENTITY_ID);
});
afterAll(async () => {
  await unregisterDomEnvironment();
});

type MakeOptions = Pick<
  Parameters<typeof makeSuggestChanges>[0],
  "caller" | "lastSent"
> & {
  input?: { operations: unknown[] };
  nowMs?: () => number;
  open?: ReturnType<typeof snapshotOf>;
  respond: (refs: string[]) => Response;
};

const make = async ({
  caller,
  input = changeOf(LIVE),
  lastSent,
  nowMs = () => 0,
  open = LIVE,
  respond,
}: MakeOptions) => {
  const notice = spyOn(stellaToast, "add").mockReturnValue("notice");
  const fetch = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async (...[request, init]: Parameters<typeof globalThis.fetch>) => {
        const body: unknown = await new Request(request, init).json();
        const refs = JSON.stringify(body).matchAll(/"ref":"(?<ref>[^"]+)"/gu);
        return respond([...refs].map(({ groups }) => groups?.["ref"] ?? ""));
      },
      { preconnect: () => undefined },
    ),
  );
  try {
    const { output, stored } = makeSuggestChanges({
      barEntityId: null,
      caller,
      editorBridge: editor(open),
      input,
      lastSent,
      nowMs,
      reviewEntityId: ENTITY_ID,
      store: {
        queryClient,
        workspaceId: "matter",
        entityId: ENTITY_ID,
        chatThreadId: undefined,
      },
    });
    const atOnce = listed().length;
    return {
      atOnce,
      output,
      stored: await stored,
      requests: fetch.mock.calls.length,
      notices: notice.mock.calls.map(([{ title }]) =>
        typeof title === "string" ? title : null,
      ),
    };
  } finally {
    notice.mockRestore();
    fetch.mockRestore();
  }
};

const saves = (refs: string[]) =>
  Response.json({
    items: refs.map((ref, index) => ({ ref, id: `stored-${String(index)}` })),
    createdAt: "2026-10-17T00:00:00.000Z",
  });

const refuses = (code: string, status: number) => () =>
  Response.json({ code, message: "Refused" }, { status });

describe("a run's change", () => {
  test("is queued by a page that sent no message, against the open document", async () => {
    const { output, stored } = await make({
      caller: SUGGEST_CHANGES_CALLER.run,
      lastSent: null,
      respond: saves,
    });
    expect(output).toMatchObject({
      ok: true,
      result: { queued: [{}], skipped: [] },
    });
    expect(stored).toEqual(["stored-0"]);
    expect(listed()).toMatchObject([
      { id: "stored-0", status: "pending", blockId: "A1", snapshot: LIVE },
    ]);
  });

  test("meets the open document, not the text this page sent earlier", async () => {
    const { output } = await make({
      caller: SUGGEST_CHANGES_CALLER.run,
      lastSent: snapshotOf("five days"),
      respond: saves,
    });
    expect(output).toMatchObject({ ok: true, result: { queued: [{}] } });
  });

  test("is not queued on a paragraph that changed since the run read it", async () => {
    const { output, stored } = await make({
      caller: SUGGEST_CHANGES_CALLER.run,
      input: changeOf(snapshotOf("ten days or more")),
      lastSent: null,
      respond: () => expect.unreachable("Nothing to save"),
    });
    expect(output).not.toMatchObject({ result: { queued: [{}] } });
    expect(stored).toEqual([]);
    expect(listed()).toEqual([]);
  });

  test.each([
    { type: "replaceInBlock", blockId: "C1", find: "Cell", replace: "Box" },
    { type: "insertAfterBlock", blockId: "C1", text: "New" },
    { type: "insertBeforeBlock", blockId: "C1", text: "New" },
    { type: "commentOnBlock", blockId: "C1", comment: "Why?" },
    {
      type: "insertSignatureTable",
      blockId: "C1",
      parties: [{ name: "Buyer", signatories: [{ name: "A. Novak" }] }],
    },
    { type: "insertTableRow", blockId: "C1" },
    { type: "deleteTableRow", blockId: "C1" },
    { type: "insertTableColumn", blockId: "C1" },
    { type: "deleteTableColumn", blockId: "C1" },
    { type: "mergeTableCells", blockId: "C1", endBlockId: "C4" },
    { type: "splitTableCell", blockId: "C1" },
  ])("needs the hash of the paragraph it read: $type", async (operation) => {
    const asked = { ...operation, severity: "low", area: "Term" };
    const without = await make({
      caller: SUGGEST_CHANGES_CALLER.run,
      input: { operations: [asked] },
      lastSent: TABLE,
      open: TABLE,
      respond: () => expect.unreachable("Nothing to save"),
    });
    expect(without.output).toMatchObject({
      ok: true,
      result: {
        queued: [],
        skipped: [
          {
            reason: expect.stringContaining(
              "Read the paragraph again and send the operation with its `blockContentHash`",
            ),
          },
        ],
        issues: [{ code: "preconditionFailed" }],
      },
    });
    expect(listed()).toEqual([]);

    const blockContentHash = TABLE.anchors["C1"]?.contentHash;
    expect(blockContentHash).toBeDefined();
    const pinned = await make({
      caller: SUGGEST_CHANGES_CALLER.run,
      input: { operations: [{ ...asked, precondition: { blockContentHash } }] },
      lastSent: null,
      open: TABLE,
      respond: saves,
    });
    expect(pinned.output).toMatchObject({
      ok: true,
      result: { queued: [{}], skipped: [] },
    });
    expect(pinned.stored).toEqual(["stored-0"]);
  });

  test("is listed, and can be decided on, only once it is saved", async () => {
    const { atOnce, notices } = await make({
      caller: SUGGEST_CHANGES_CALLER.run,
      lastSent: null,
      respond: (refs) => {
        expect(listed()).toEqual([]);
        return saves(refs);
      },
    });
    expect(atOnce).toBe(0);
    expect(notices).toEqual([]);
    expect(listed()).toMatchObject([
      { id: "stored-0", persisted: true, status: "pending" },
    ]);
  });

  test.each([
    {
      name: "the server fails",
      respond: refuses("internal", 400),
      notice: englishMessages.docxReview.persistFailed,
    },
    {
      name: "too many wait already",
      respond: refuses(DOCX_SUGGESTIONS_PENDING_LIMIT_ERROR_CODE, 409),
      notice: englishMessages.docxReview.pendingLimitReached,
    },
  ])(
    "is not listed, and the member is told, when $name",
    async ({ respond, notice }) => {
      const { atOnce, notices, stored } = await make({
        caller: SUGGEST_CHANGES_CALLER.run,
        lastSent: null,
        respond,
      });
      expect(atOnce).toBe(0);
      expect(stored).toEqual([]);
      expect(listed()).toEqual([]);
      expect(notices).toEqual([notice]);
    },
  );

  test("is not saved again by a page that was held back meanwhile", async () => {
    let now = 0;
    const { notices, requests, stored } = await make({
      caller: SUGGEST_CHANGES_CALLER.run,
      lastSent: null,
      nowMs: () => now,
      respond: () => {
        now = CHAT_LOCAL_RUN_DOCUMENT_CALL_LEFT_BEHIND_MS;
        throw new DOMException("Response lost", "TimeoutError");
      },
    });
    expect(requests).toBe(1);
    expect(stored).toEqual([]);
    expect(listed()).toEqual([]);
    expect(notices).toEqual([englishMessages.docxReview.persistFailed]);
  });
});

test("a cloud chat's change is skipped by a page that sent no document", async () => {
  const { output, stored } = await make({
    caller: SUGGEST_CHANGES_CALLER.cloud,
    lastSent: null,
    respond: () => expect.unreachable("Nothing to save"),
  });
  expect(output).toMatchObject({
    ok: true,
    result: { queued: [], issues: [{ code: "missingBlock" }] },
  });
  expect(stored).toEqual([]);
  expect(listed()).toEqual([]);
});

test("a cloud chat's change that was not saved stays in the page's review list", async () => {
  const { atOnce, notices, stored } = await make({
    caller: SUGGEST_CHANGES_CALLER.cloud,
    lastSent: LIVE,
    respond: refuses("internal", 400),
  });
  expect(atOnce).toBe(1);
  expect(notices).toEqual([englishMessages.docxReview.persistFailed]);
  expect(stored).toEqual([]);
  expect(listed()).toMatchObject([{ status: "pending" }]);
});
