/**
 * An in-memory Microsoft Graph that answers two requests: a drive item read,
 * conditional on `If-None-Match`, and the item's content. Install its
 * `fetch` with `withTestFetch`. Anything else it is sent fails the test.
 */
import { panic } from "better-result";

type FakeItem = {
  eTag: string;
  cTag: string | null;
  bytes: Uint8Array;
  /** The size the item reports; its bytes' length unless set. */
  size: number;
  /** `deleted` answers 404, `denied` answers 403. */
  state: "present" | "deleted" | "denied";
};

/** An answer that replaces the item's, such as a throttling refusal. */
export type FakeGraphRefusal = { status: number; retryAfter?: string };

export const FAKE_GRAPH_REQUEST = {
  item: "item",
  content: "content",
} as const;

type FakeGraphRequest = {
  kind: (typeof FAKE_GRAPH_REQUEST)[keyof typeof FAKE_GRAPH_REQUEST];
  driveId: string;
  itemId: string;
  ifNoneMatch: string | null;
  authorization: string | null;
};

const GRAPH_ITEM_PATH =
  /^\/v1\.0\/drives\/([^/]+)\/items\/([^/]+?)(\/content)?$/u;

const keyOf = (driveId: string, itemId: string) => `${driveId}\n${itemId}`;

/**
 * The bytes of a file whose content Graph tags `cTag`: the cTag changes only
 * with the content, so a rename keeps its bytes.
 */
export const fakeGraphBytes = (cTag: string | null) =>
  new TextEncoder().encode(`SharePoint file content ${cTag ?? "untagged"}`);

export const createFakeGraph = () => {
  const items = new Map<string, FakeItem>();
  const itemRefusals = new Map<string, FakeGraphRefusal>();
  const contentRefusals = new Map<string, FakeGraphRefusal>();
  let refusal: FakeGraphRefusal | null = null;
  const requests: FakeGraphRequest[] = [];

  const refuse = ({ status, retryAfter }: FakeGraphRefusal) =>
    new Response(null, {
      status,
      headers: retryAfter === undefined ? {} : { "Retry-After": retryAfter },
    });

  const answer = (url: URL, headers: Headers): Response => {
    const match = GRAPH_ITEM_PATH.exec(url.pathname);
    if (url.hostname !== "graph.microsoft.com" || match === null) {
      return panic(`The fake Graph does not serve ${url.toString()}`);
    }
    const driveId = decodeURIComponent(match[1] ?? "");
    const itemId = decodeURIComponent(match[2] ?? "");
    const kind =
      match[3] === undefined
        ? FAKE_GRAPH_REQUEST.item
        : FAKE_GRAPH_REQUEST.content;
    const ifNoneMatch = headers.get("if-none-match");
    requests.push({
      kind,
      driveId,
      itemId,
      ifNoneMatch,
      authorization: headers.get("authorization"),
    });
    if (refusal !== null) {
      return refuse(refusal);
    }
    const key = keyOf(driveId, itemId);
    const itemRefusal = itemRefusals.get(key);
    if (itemRefusal !== undefined) {
      return refuse(itemRefusal);
    }
    const item = items.get(key);
    if (item === undefined || item.state === "deleted") {
      return new Response(null, { status: 404 });
    }
    if (item.state === "denied") {
      return new Response(null, { status: 403 });
    }
    if (kind === FAKE_GRAPH_REQUEST.content) {
      const contentRefusal = contentRefusals.get(key);
      return contentRefusal === undefined
        ? new Response(item.bytes)
        : refuse(contentRefusal);
    }
    if (ifNoneMatch === item.eTag) {
      return new Response(null, { status: 304 });
    }
    return Response.json({
      id: itemId,
      name: `${itemId}.txt`,
      size: item.size,
      webUrl: `https://contoso.sharepoint.com/${itemId}.txt`,
      eTag: item.eTag,
      ...(item.cTag === null ? {} : { cTag: item.cTag }),
      file: { mimeType: "text/plain" },
      parentReference: { driveId },
    });
  };

  const fetch: typeof globalThis.fetch = Object.assign(
    async (input: Parameters<typeof globalThis.fetch>[0], init?: RequestInit) =>
      await Promise.resolve(
        answer(
          new URL(input instanceof Request ? input.url : input),
          new Headers(init?.headers),
        ),
      ),
    { preconnect: globalThis.fetch.preconnect },
  );

  return {
    fetch,
    requests,
    /**
     * Puts the item in the drive, or changes it. Its bytes follow its cTag
     * unless given.
     */
    put: (
      driveId: string,
      itemId: string,
      {
        eTag,
        cTag,
        bytes = fakeGraphBytes(cTag),
        size = bytes.byteLength,
      }: {
        eTag: string;
        cTag: string | null;
        bytes?: Uint8Array;
        size?: number;
      },
    ) => {
      items.set(keyOf(driveId, itemId), {
        eTag,
        cTag,
        bytes,
        size,
        state: "present",
      });
    },
    setState: (driveId: string, itemId: string, state: FakeItem["state"]) => {
      const item =
        items.get(keyOf(driveId, itemId)) ?? panic("Put the item first");
      items.set(keyOf(driveId, itemId), { ...item, state });
    },
    /** Answers every request for one item with `next` until cleared. */
    refuseItem: (
      driveId: string,
      itemId: string,
      next: FakeGraphRefusal | null,
    ) => {
      if (next === null) {
        itemRefusals.delete(keyOf(driveId, itemId));
      } else {
        itemRefusals.set(keyOf(driveId, itemId), next);
      }
    },
    /** Answers every download of one item with `next` until cleared. */
    refuseContent: (
      driveId: string,
      itemId: string,
      next: FakeGraphRefusal | null,
    ) => {
      if (next === null) {
        contentRefusals.delete(keyOf(driveId, itemId));
      } else {
        contentRefusals.set(keyOf(driveId, itemId), next);
      }
    },
    /** Answers every request with `next` until cleared. */
    refuseAll: (next: FakeGraphRefusal | null) => {
      refusal = next;
    },
  };
};

export type FakeGraph = ReturnType<typeof createFakeGraph>;
