import { QueryClient } from "@tanstack/react-query";
import { afterAll, afterEach, expect, test } from "bun:test";

import {
  publicStatuteOptions,
  statuteBySlugOptions,
  statuteOptions,
  statutePageOptions,
} from "@/features/statutes/queries/statutes";

// A page read asks for the act's head; the browser's read of the rest asks
// for the whole act. Each read answers as a miss: only what it asked for is
// under test.
const originalFetch = globalThis.fetch;
const requested: URL[] = [];
globalThis.fetch = Object.assign(
  async (input: RequestInfo | URL, init?: RequestInit) => {
    requested.push(new URL(new Request(input, init).url));
    return Response.json({ message: "Not found" }, { status: 404 });
  },
  { preconnect: originalFetch.preconnect },
);

afterAll(() => {
  globalThis.fetch = originalFetch;
});

afterEach(() => {
  requested.length = 0;
});

const DOCUMENT_ID = "00000000-0000-4000-8000-000000000001";

const windowOfOnlyRead = async (
  read: (client: QueryClient) => Promise<unknown>,
) => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  // swallow-ok: every read answers a miss; only the address it asked for is under test
  await read(client).catch(() => null);
  client.clear();
  expect(requested).toHaveLength(1);
  return requested[0]?.searchParams.get("window") ?? null;
};

test("page reads ask for the act's head", async () => {
  expect(
    await windowOfOnlyRead(
      async (client) =>
        await client.fetchQuery(publicStatuteOptions(DOCUMENT_ID)),
    ),
  ).toBe("head");
  requested.length = 0;
  expect(
    await windowOfOnlyRead(
      async (client) =>
        await client.fetchQuery(
          statuteBySlugOptions({ country: "cze", slug: "act" }),
        ),
    ),
  ).toBe("head");
  requested.length = 0;
  expect(
    await windowOfOnlyRead(
      async (client) =>
        await client.fetchQuery(
          statutePageOptions({ kind: "id", documentId: DOCUMENT_ID }),
        ),
    ),
  ).toBe("head");
});

test("the browser's read of the rest asks for the whole act", async () => {
  expect(
    await windowOfOnlyRead(
      async (client) => await client.fetchQuery(statuteOptions(DOCUMENT_ID)),
    ),
  ).toBeNull();
});

test("a page read and its page entry share one cache entry", () => {
  expect(publicStatuteOptions(DOCUMENT_ID).queryKey).toEqual(
    statutePageOptions({ kind: "id", documentId: DOCUMENT_ID }).queryKey,
  );
  const key = { country: "cze", slug: "act" };
  expect(statuteBySlugOptions(key).queryKey).toEqual(
    statutePageOptions({ kind: "slug", key }).queryKey,
  );
  expect(statuteOptions(DOCUMENT_ID).queryKey).not.toEqual(
    publicStatuteOptions(DOCUMENT_ID).queryKey,
  );
});
