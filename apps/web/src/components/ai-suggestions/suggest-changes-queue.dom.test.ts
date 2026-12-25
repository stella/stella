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
import type { FolioAgentBridge } from "@stll/folio-agents";
import {
  registerDomEnvironment,
  unregisterDomEnvironment,
} from "@stll/property-testing/dom-environment";

registerDomEnvironment({ url: "http://localhost:3000/document" });

const { QueryClient } = await import("@tanstack/react-query");
const { createFolioAIEditSnapshot } = await import("@stll/folio-core/ai-edits");
const { schema } = await import("@stll/folio-core/prosemirror");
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

const editor = (): FolioAgentBridge => ({
  snapshot: () => LIVE,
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
  input?: ReturnType<typeof changeOf>;
  respond: (refs: string[]) => Response;
};

const make = async ({
  caller,
  input = changeOf(LIVE),
  lastSent,
  respond,
}: MakeOptions) => {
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
      editorBridge: editor(),
      input,
      lastSent,
      reviewEntityId: ENTITY_ID,
      store: {
        queryClient,
        workspaceId: "matter",
        entityId: ENTITY_ID,
        chatThreadId: undefined,
      },
    });
    const atOnce = listed().length;
    return { atOnce, output, stored: await stored };
  } finally {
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
    ["the server fails", refuses("internal", 400)],
    [
      "too many wait already",
      refuses(DOCX_SUGGESTIONS_PENDING_LIMIT_ERROR_CODE, 409),
    ],
  ])("leaves the review list again when %s", async (_name, respond) => {
    const { atOnce, stored } = await make({
      caller: SUGGEST_CHANGES_CALLER.run,
      lastSent: null,
      respond,
    });
    expect(atOnce).toBe(1);
    expect(stored).toEqual([]);
    expect(listed()).toEqual([]);
  });
});

test("a cloud chat's change that was not saved stays in the page's review list", async () => {
  const { stored } = await make({
    caller: SUGGEST_CHANGES_CALLER.cloud,
    lastSent: LIVE,
    respond: refuses("internal", 400),
  });
  expect(stored).toEqual([]);
  expect(listed()).toMatchObject([{ status: "pending" }]);
});
