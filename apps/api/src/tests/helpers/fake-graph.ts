/**
 * An in-memory Microsoft Graph that answers one request: a drive item read,
 * conditional on `If-None-Match`. Install its `fetch` with `withTestFetch`.
 * Anything else it is sent fails the test.
 */
import { panic } from "better-result";

type FakeItem = {
  eTag: string;
  cTag: string | null;
  /** `deleted` answers 404, `denied` answers 403. */
  state: "present" | "deleted" | "denied";
};

/** An answer that replaces the item's, such as a throttling refusal. */
export type FakeGraphRefusal = { status: number; retryAfter?: string };

type FakeGraphRequest = {
  driveId: string;
  itemId: string;
  ifNoneMatch: string | null;
  authorization: string | null;
};

const GRAPH_ITEM_PATH = /^\/v1\.0\/drives\/([^/]+)\/items\/([^/]+)$/u;

const keyOf = (driveId: string, itemId: string) => `${driveId}\n${itemId}`;

export const createFakeGraph = () => {
  const items = new Map<string, FakeItem>();
  const itemRefusals = new Map<string, FakeGraphRefusal>();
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
    const ifNoneMatch = headers.get("if-none-match");
    requests.push({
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
    if (ifNoneMatch === item.eTag) {
      return new Response(null, { status: 304 });
    }
    return Response.json({
      id: itemId,
      name: `${itemId}.docx`,
      size: 2048,
      webUrl: `https://contoso.sharepoint.com/${itemId}.docx`,
      eTag: item.eTag,
      ...(item.cTag === null ? {} : { cTag: item.cTag }),
      file: { mimeType: "application/msword" },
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
    /** Puts the item in the drive, or changes its tags. */
    put: (
      driveId: string,
      itemId: string,
      tags: { eTag: string; cTag: string | null },
    ) => {
      items.set(keyOf(driveId, itemId), { ...tags, state: "present" });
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
    /** Answers every request with `next` until cleared. */
    refuseAll: (next: FakeGraphRefusal | null) => {
      refusal = next;
    },
  };
};

export type FakeGraph = ReturnType<typeof createFakeGraph>;
