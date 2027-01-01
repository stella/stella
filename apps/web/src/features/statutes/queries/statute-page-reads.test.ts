import { QueryClient } from "@tanstack/react-query";
import { afterAll, afterEach, expect, setSystemTime, test } from "bun:test";

import {
  LEGISLATION_PUBLISHER_WINDOW_INCONSISTENT_CODE,
  LEGISLATION_WINDOW_DISPOSITION_BASES,
} from "@stll/api-contract/legislation-expression";

import { publicStatuteFixture } from "@/__fixtures__/route-shell/route-shell-public-fixtures";
import {
  publicStatuteOptions,
  statuteBySlugOptions,
  statuteOptions,
  statutePageOptions,
  statuteVersionsOptions,
} from "@/features/statutes/queries/statutes";

const notFound = () => Response.json({ message: "Not found" }, { status: 404 });
let reply = notFound;
const originalFetch = globalThis.fetch;
const requested: URL[] = [];
globalThis.fetch = Object.assign(
  async (input: RequestInfo | URL, init?: RequestInit) => {
    requested.push(new URL(new Request(input, init).url));
    return reply();
  },
  { preconnect: originalFetch.preconnect },
);

afterAll(() => {
  globalThis.fetch = originalFetch;
});

afterEach(() => {
  reply = notFound;
  requested.length = 0;
});

const DOCUMENT_ID = publicStatuteFixture.id;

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
      async (client) => await client.query(publicStatuteOptions(DOCUMENT_ID)),
    ),
  ).toBe("head");
  requested.length = 0;
  expect(
    await windowOfOnlyRead(
      async (client) =>
        await client.query(
          statuteBySlugOptions({ country: "cze", slug: "act" }),
        ),
    ),
  ).toBe("head");
  requested.length = 0;
  expect(
    await windowOfOnlyRead(
      async (client) =>
        await client.query(
          statutePageOptions({ kind: "id", documentId: DOCUMENT_ID }),
        ),
    ),
  ).toBe("head");
});

test("the browser's read of the rest asks for the whole act", async () => {
  expect(
    await windowOfOnlyRead(
      async (client) => await client.query(statuteOptions(DOCUMENT_ID)),
    ),
  ).toBeNull();
});

/** A query's key without its data tag, so keys of different reads compare. */
const keyOf = (options: { queryKey: readonly unknown[] }): readonly unknown[] =>
  options.queryKey;

test("a page read and its page entry share one cache entry", () => {
  expect(keyOf(publicStatuteOptions(DOCUMENT_ID))).toEqual(
    keyOf(statutePageOptions({ kind: "id", documentId: DOCUMENT_ID })),
  );
  const key = { country: "cze", slug: "act" };
  expect(keyOf(statuteBySlugOptions(key))).toEqual(
    keyOf(statutePageOptions({ kind: "slug", key })),
  );
  expect(keyOf(statuteOptions(DOCUMENT_ID))).not.toEqual(
    keyOf(publicStatuteOptions(DOCUMENT_ID)),
  );
});

test.each([undefined, "2027-01-01"])(
  "page and gap reads normalize the wire cutoff %s",
  async (claimCutoff) => {
    const versions = [
      null,
      ...Object.values(LEGISLATION_WINDOW_DISPOSITION_BASES).flat(),
    ].map((basis) => ({
      id: DOCUMENT_ID,
      language: "cs",
      versionValidFrom: "2020-01-01",
      versionValidTo: null,
      basis,
      ...(claimCutoff === undefined ? {} : { claimCutoff }),
    }));
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    reply = () =>
      Response.json(
        {
          code: LEGISLATION_PUBLISHER_WINDOW_INCONSISTENT_CODE,
          versions,
        },
        { status: 404 },
      );
    expect(
      await client.query(statuteBySlugOptions({ country: "cze", slug: "act" })),
    ).toEqual({
      windowGap: versions.map((version) => ({
        ...version,
        claimCutoff: claimCutoff ?? null,
      })),
    });
    const { claimCutoff: _cutoff, ...version } = publicStatuteFixture;
    reply = () => Response.json({ ...version, claimCutoff });
    const expected = { ...version, claimCutoff: claimCutoff ?? null };
    expect(await client.query(publicStatuteOptions(DOCUMENT_ID))).toEqual(
      expected,
    );
    expect(await client.query(statuteOptions(DOCUMENT_ID))).toEqual(expected);
    client.clear();
  },
);

test.each([
  ["current", "unknown"],
  ["historical", "unknown"],
  ["repealed", "repealed"],
] as const)(
  "an answer without its day proves no window: %s reads as %s",
  async (status, shown) => {
    const { statusDay: _day, ...answer } = publicStatuteFixture;
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    reply = () => Response.json({ ...answer, status });
    setSystemTime(new Date("2026-12-31T23:30:00Z"));
    try {
      const expected = { status: shown, statusDay: "2027-01-01" };
      expect(
        await client.query(publicStatuteOptions(DOCUMENT_ID)),
      ).toMatchObject(expected);
      expect(await client.query(statuteOptions(DOCUMENT_ID))).toMatchObject(
        expected,
      );
      reply = () =>
        Response.json({
          items: [{ ...answer, status, isDefault: true }],
          nextCursor: null,
        });
      const versions = await client.query(statuteVersionsOptions(DOCUMENT_ID));
      expect(versions).toHaveLength(1);
      expect(versions[0]).toMatchObject(expected);
    } finally {
      setSystemTime();
      client.clear();
    }
  },
);
