import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import fc from "fast-check";

import type { DocumentAst } from "@stll/legal-ast/document-ast";
import { assertProperty } from "@stll/property-testing";
import { rejectionOf } from "@stll/property-testing/rejection";

import { runWithQueryCounter } from "@/api/lib/db-query-counter";
import { CorpusMemberTombstonedError } from "@/api/lib/errors/tagged-errors";
import { createCorpusAstCache } from "@/api/lib/legal-search/corpus-ast-cache";
import { formatCorpusLocation } from "@/api/lib/legal-search/corpus-location";
import type { SizedCorpusAst } from "@/api/lib/legal-search/corpus-storage";
import {
  findRequestBudgetExpiry,
  requestBudgetExpiry,
  runWithinRequestLatencyBudget,
} from "@/api/lib/load/request-latency-budget";
import { currentReadWork } from "@/api/lib/observability/request-work";

const astFor = (storedKey: string): DocumentAst => ({
  version: 1,
  source: { system: "test", documentId: storedKey, webUrl: "", printUrl: "" },
  metadata: {
    caseNumber: null,
    ecli: null,
    court: null,
    decisionDate: null,
    decisionType: null,
    keywords: [],
    statutes: [],
  },
  blocks: [
    {
      id: "p1",
      anchorId: "par_1",
      type: "paragraph",
      inlines: [{ type: "text", text: "§ 1" }],
      plainText: "§ 1",
    },
  ],
});

type FakeStoreOptions = {
  /** Decoded length each key reports; defaults to 1000 characters. */
  lengths?: Record<string, number>;
  failing?: Set<string>;
};

/** A payload store that counts how often each key is read. */
const fakeStore = ({ lengths = {}, failing = new Set() }: FakeStoreOptions) => {
  const reads = new Map<string, number>();
  const read = async (storedKey: string): Promise<SizedCorpusAst> => {
    reads.set(storedKey, (reads.get(storedKey) ?? 0) + 1);
    await Promise.resolve();
    if (failing.has(storedKey)) {
      throw new Error(`object store unavailable: ${storedKey}`);
    }
    return {
      ast: astFor(storedKey),
      decodedLength: lengths[storedKey] ?? 1000,
      outcome: { type: "read" },
    };
  };
  return { read, readsOf: (storedKey: string) => reads.get(storedKey) ?? 0 };
};

/** A failure that is the current request's own budget running out. */
const ownBudgetExpiry = () =>
  requestBudgetExpiry(new Error("the starter ran out of time"), {
    clampedTimeout: true,
  }) ?? panic("A budget expiry needs a request scope");

/** One request's call, with a minute to spare. */
const inScope = async <T>(fn: () => Promise<T>) =>
  await runWithinRequestLatencyBudget(
    { label: "read_case_law_decision", budgetMs: 60_000 },
    fn,
  );

const OBJECT_KEY =
  "legal-corpus/documents/jurisdiction=CZE/doc/0000000000000000000000000000000000000000000000000000000000000001/ast.json.zst";

describe("a consolidation read through the AST cache", () => {
  test("is fetched and parsed once however often its provisions are read", async () => {
    const store = fakeStore({});
    const cache = createCorpusAstCache({
      maxHeapBytes: 1024 * 1024,
      read: store.read,
    });

    const first = await cache.read(OBJECT_KEY);
    await cache.read(OBJECT_KEY);
    await cache.read(OBJECT_KEY);

    expect(first).toEqual(astFor(OBJECT_KEY));
    expect(store.readsOf(OBJECT_KEY)).toBe(1);
  });

  test("is fetched once for concurrent readers", async () => {
    const store = fakeStore({});
    const cache = createCorpusAstCache({
      maxHeapBytes: 1024 * 1024,
      read: store.read,
    });

    await Promise.all(
      Array.from({ length: 6 }, async () => await cache.read(OBJECT_KEY)),
    );

    expect(store.readsOf(OBJECT_KEY)).toBe(1);
  });

  test("is left by a concurrent reader at its own deadline while the read goes on", async () => {
    const gate = Promise.withResolvers<undefined>();
    const store = fakeStore({});
    const cache = createCorpusAstCache({
      maxHeapBytes: 1024 * 1024,
      read: async (storedKey: string) => {
        await gate.promise;
        return await store.read(storedKey);
      },
    });

    const starter = cache.read(OBJECT_KEY);
    const waiter = runWithinRequestLatencyBudget(
      { label: "read_case_law_decision", budgetMs: 5 },
      async () => await cache.read(OBJECT_KEY),
    );
    expect(findRequestBudgetExpiry(await rejectionOf(waiter))).toBeDefined();
    gate.resolve(undefined);

    expect(await starter).toEqual(astFor(OBJECT_KEY));
    expect(store.readsOf(OBJECT_KEY)).toBe(1);
  });

  test("is read again by a waiter with time left when the shared read ended on its starter's deadline", async () => {
    const gate = Promise.withResolvers<undefined>();
    const store = fakeStore({});
    let reads = 0;
    const cache = createCorpusAstCache({
      maxHeapBytes: 1024 * 1024,
      read: async (storedKey: string) => {
        reads += 1;
        if (reads === 1) {
          await gate.promise;
          return await Promise.reject(ownBudgetExpiry());
        }
        return await store.read(storedKey);
      },
    });

    const starter = inScope(async () => await cache.read(OBJECT_KEY));
    const waiter = inScope(async () => await cache.read(OBJECT_KEY));
    gate.resolve(undefined);

    expect(findRequestBudgetExpiry(await rejectionOf(starter))).toBeDefined();
    expect(await waiter).toEqual(astFor(OBJECT_KEY));
    expect(reads).toBe(2);
  });

  test("hands every waiter a read that failed on its own", async () => {
    const gate = Promise.withResolvers<undefined>();
    let reads = 0;
    const cache = createCorpusAstCache({
      maxHeapBytes: 1024 * 1024,
      read: async () => {
        reads += 1;
        await gate.promise;
        return await Promise.reject(new Error("object store unavailable"));
      },
    });

    const starter = inScope(async () => await cache.read(OBJECT_KEY));
    const waiter = inScope(async () => await cache.read(OBJECT_KEY));
    gate.resolve(undefined);

    expect(await rejectionOf(starter)).toMatchObject({
      message: "object store unavailable",
    });
    expect(await rejectionOf(waiter)).toMatchObject({
      message: "object store unavailable",
    });
    expect(reads).toBe(1);
  });

  test("is frozen, so no request can change what the next one reads", async () => {
    const cache = createCorpusAstCache({
      maxHeapBytes: 1024 * 1024,
      read: fakeStore({}).read,
    });

    const ast = await cache.read(OBJECT_KEY);
    const block = ast !== null && "blocks" in ast ? ast.blocks.at(0) : null;

    expect(block?.plainText).toBe("§ 1");
    expect(() => {
      Object.assign(block ?? {}, { plainText: "changed" });
    }).toThrow(TypeError);
  });

  test("is read again after a failed read rather than remembering the failure", async () => {
    const failing = new Set([OBJECT_KEY]);
    const store = fakeStore({ failing });
    const cache = createCorpusAstCache({
      maxHeapBytes: 1024 * 1024,
      read: store.read,
    });

    const rejection = await rejectionOf(cache.read(OBJECT_KEY));
    expect(rejection).toBeInstanceOf(Error);
    expect(String(rejection)).toContain("object store unavailable");
    failing.clear();

    expect(await cache.read(OBJECT_KEY)).toEqual(astFor(OBJECT_KEY));
    expect(store.readsOf(OBJECT_KEY)).toBe(2);
  });

  test("is always read through when it is a packed member, whose erasure each read must consult", async () => {
    const packed = formatCorpusLocation({
      type: "packed",
      packKey: "legal-corpus/packs/p1.zst",
      offset: 0,
      length: 10,
      sha256: "a".repeat(64),
    });
    const store = fakeStore({});
    const cache = createCorpusAstCache({
      maxHeapBytes: 1024 * 1024,
      read: store.read,
    });

    await cache.read(packed);
    await cache.read(packed);

    expect(store.readsOf(packed)).toBe(2);
    expect(cache.heapBytes()).toBe(0);
  });

  test("is not kept when it alone would exceed the budget", async () => {
    const store = fakeStore({ lengths: { [OBJECT_KEY]: 1_000_000 } });
    const cache = createCorpusAstCache({
      maxHeapBytes: 1_000_000,
      read: store.read,
    });

    await cache.read(OBJECT_KEY);
    await cache.read(OBJECT_KEY);

    expect(store.readsOf(OBJECT_KEY)).toBe(2);
    expect(cache.heapBytes()).toBe(0);
  });

  test("evicts the least recently read consolidation first", async () => {
    const store = fakeStore({});
    // Room for two 1000-character payloads (3000 estimated bytes each).
    const cache = createCorpusAstCache({
      maxHeapBytes: 6000,
      read: store.read,
    });

    await cache.read("a");
    await cache.read("b");
    await cache.read("a");
    await cache.read("c");
    await cache.read("a");
    await cache.read("b");

    expect(store.readsOf("a")).toBe(1);
    expect(store.readsOf("b")).toBe(2);
    expect(store.readsOf("c")).toBe(1);
  });
});

test("the cache never holds more than its budget, whatever the read sequence", async () => {
  await assertProperty(
    "the cache never holds more than its budget, whatever the read sequence",
    fc.asyncProperty(
      fc.integer({ min: 1, max: 50_000 }),
      fc.array(
        fc.record({
          key: fc.constantFrom("a", "b", "c", "d", "e", "f"),
          decodedLength: fc.integer({ min: 0, max: 20_000 }),
        }),
        { maxLength: 60 },
      ),
      async (maxHeapBytes, reads) => {
        // A key's payload is immutable, so its length is fixed per key.
        const lengths: Record<string, number> = {};
        for (const { key, decodedLength } of reads) {
          lengths[key] ??= decodedLength;
        }
        const cache = createCorpusAstCache({
          maxHeapBytes,
          read: fakeStore({ lengths }).read,
        });
        for (const { key } of reads) {
          await cache.read(key);
          expect(cache.heapBytes()).toBeLessThanOrEqual(maxHeapBytes);
          expect(cache.heapBytes()).toBeGreaterThanOrEqual(0);
        }
      },
    ),
    {},
  );
});

test("packed cache reuses bytes only after each read revalidates erasure", async () => {
  const address = formatCorpusLocation({
    type: "packed",
    packKey: "test-pack",
    offset: 0,
    length: 1000,
    sha256: "a".repeat(64),
  });
  const store = fakeStore({});
  const cache = createCorpusAstCache({
    maxHeapBytes: 1024 * 1024,
    read: store.read,
  });
  let checks = 0;
  let erased = false;
  const readTombstones = async () => {
    checks++;
    return new Set(erased ? [address] : []);
  };
  await cache.read(address, { readTombstones });
  await runWithQueryCounter(async () => {
    await cache.read(address, { readTombstones });
    expect(currentReadWork()?.cacheHits).toBe(1);
  });
  expect(store.readsOf(address)).toBe(1);
  expect(checks).toBe(2);
  erased = true;
  const rejection = await rejectionOf(cache.read(address, { readTombstones }));
  expect(rejection).toBeInstanceOf(CorpusMemberTombstonedError);
  expect(checks).toBe(3);
  expect(store.readsOf(address)).toBe(1);
});
