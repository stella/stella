import { Result } from "better-result";
import { describe, expect, test } from "bun:test";

import { zstdCompress } from "@/api/lib/compression";
import { formatCorpusLocation } from "@/api/lib/legal-search/corpus-location";
import {
  decodePackFooter,
  packJurisdictionPrefix,
} from "@/api/lib/legal-search/corpus-pack";
import {
  CORPUS_PACK_MAX_BYTES,
  corpusPackMemberWeight,
  planCorpusPacks,
  putCorpusPacks,
} from "@/api/lib/legal-search/corpus-pack-writer";
import type {
  CorpusPackDocument,
  CorpusPackMemberInput,
} from "@/api/lib/legal-search/corpus-pack-writer";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";

const JURISDICTION = "CZE";
const FIRST_DOCUMENT = "0d2f4a5e-9c1b-4c62-8b1a-3f6f2f8f9e10";
const SECOND_DOCUMENT = "3a1c7b92-5d4e-4f08-9c62-1b8e5d2a4c77";

const documents: CorpusPackDocument[] = [
  [
    {
      documentId: FIRST_DOCUMENT,
      kind: "text",
      contentHash: "a".repeat(64),
      bytes: zstdCompress("Rozsudek jménem republiky."),
    },
    {
      documentId: FIRST_DOCUMENT,
      kind: "sections",
      contentHash: "a".repeat(64),
      bytes: zstdCompress('[{"index":0,"type":"ruling"}]'),
    },
  ],
  [
    {
      documentId: SECOND_DOCUMENT,
      kind: "text",
      contentHash: "b".repeat(64),
      bytes: zstdCompress("Usnesení Nejvyššího soudu."),
    },
  ],
];

const members: CorpusPackMemberInput[] = documents.flat();

type RecordedPut = { key: string; bytes: Uint8Array };

/** A store that records what the writer asked of it. */
const fakeStore = (holds: (key: string) => boolean) => {
  const puts: RecordedPut[] = [];
  const headed: string[] = [];
  return {
    puts,
    headed,
    exists: async (key: string) => {
      headed.push(key);
      return await Promise.resolve(holds(key));
    },
    put: async (key: string, bytes: Uint8Array) => {
      puts.push({ key, bytes });
      await Promise.resolve();
    },
  };
};

describe("planning a batch's packs", () => {
  test("every member has an address before anything is transferred", async () => {
    const planned = await planCorpusPacks({
      jurisdiction: JURISDICTION,
      documents,
    });
    if (Result.isError(planned)) {
      throw planned.error;
    }
    const { packs, packKeys, locations } = planned.value;

    expect(packs).toHaveLength(1);
    const pack = packs.at(0);
    if (pack === undefined) {
      throw new Error("the batch planned no pack");
    }
    expect(packKeys).toEqual([pack.packKey]);
    expect(pack.packKey.startsWith(packJurisdictionPrefix(JURISDICTION))).toBe(
      true,
    );
    // Every member is addressable by the document and kind it was handed
    // over as: that pairing is what the caller records its pointers under.
    expect([...locations.keys()].toSorted()).toEqual(
      [FIRST_DOCUMENT, SECOND_DOCUMENT].toSorted(),
    );
    expect(Object.keys(locations.get(FIRST_DOCUMENT) ?? {}).toSorted()).toEqual(
      ["sections", "text"],
    );
    for (const [documentId, byKind] of locations) {
      for (const [kind, location] of Object.entries(byKind)) {
        const member = members.find(
          (candidate) =>
            candidate.documentId === documentId && candidate.kind === kind,
        );
        if (member === undefined) {
          throw new Error(`no member for ${documentId}/${kind}`);
        }
        expect(location.packKey).toBe(pack.packKey);
        expect(location.length).toBe(member.bytes.byteLength);
        expect([
          ...pack.bytes.subarray(
            location.offset,
            location.offset + location.length,
          ),
        ]).toEqual([...member.bytes]);
      }
    }
  });

  test("a batch with no members plans no pack", async () => {
    const planned = await planCorpusPacks({
      jurisdiction: JURISDICTION,
      documents: [],
    });
    if (Result.isError(planned)) {
      throw planned.error;
    }

    expect(planned.value.packs).toEqual([]);
    expect(planned.value.packKeys).toEqual([]);
    expect(planned.value.locations.size).toBe(0);
  });
});

describe("transferring a batch's packs", () => {
  test("a pack the store does not hold is PUT once under its own key", async () => {
    const store = fakeStore(() => false);

    const planned = await planCorpusPacks({
      jurisdiction: JURISDICTION,
      documents,
    });
    if (Result.isError(planned)) {
      throw planned.error;
    }
    const written = await putCorpusPacks({
      packs: planned.value.packs,
      exists: store.exists,
      put: store.put,
    });
    if (Result.isError(written)) {
      throw written.error;
    }

    expect(store.puts).toHaveLength(1);
    const put = store.puts.at(0);
    if (put === undefined) {
      throw new Error("no PUT recorded");
    }
    expect(planned.value.packKeys).toEqual([put.key]);
    expect(store.headed).toEqual([put.key]);
    // What landed is the pack those addresses point into: every member of
    // the transferred object is reachable at the address the caller was
    // handed for it.
    const decoded = await decodePackFooter(put.bytes);
    if (Result.isError(decoded)) {
      throw decoded.error;
    }
    const footer = decoded.value;
    const transferred = footer.members.map(
      ({ documentId, kind, offset, length, sha256 }) => ({
        documentId,
        kind,
        address: formatCorpusLocation({
          type: "packed",
          packKey: put.key,
          offset,
          length,
          sha256,
        }),
      }),
    );
    const reported = members.map(({ documentId, kind }) => {
      const location = planned.value.locations.get(documentId)?.[kind];
      if (location === undefined) {
        throw new Error(`no address for ${documentId}/${kind}`);
      }
      return { documentId, kind, address: formatCorpusLocation(location) };
    });

    expect(transferred).toEqual(reported);
  });

  test("a replayed batch transfers nothing when the store already holds its pack", async () => {
    // The key is derived from the members, so a batch that is retried after
    // an ambiguous failure addresses the object the first attempt landed.
    const first = await planCorpusPacks({
      jurisdiction: JURISDICTION,
      documents,
    });
    if (Result.isError(first)) {
      throw first.error;
    }
    const replay = await planCorpusPacks({
      jurisdiction: JURISDICTION,
      documents,
    });
    if (Result.isError(replay)) {
      throw replay.error;
    }
    expect(replay.value.packKeys).toEqual(first.value.packKeys);

    const store = fakeStore((key) => first.value.packKeys.includes(key));
    const transferred = await putCorpusPacks({
      packs: replay.value.packs,
      exists: store.exists,
      put: store.put,
    });

    expect(Result.isOk(transferred)).toBe(true);
    expect(store.headed).toEqual(replay.value.packKeys);
    expect(store.puts).toEqual([]);
  });

  test("a failed transfer is reported as a pack error, not thrown", async () => {
    const planned = await planCorpusPacks({
      jurisdiction: JURISDICTION,
      documents,
    });
    if (Result.isError(planned)) {
      throw planned.error;
    }
    const denied = await putCorpusPacks({
      packs: planned.value.packs,
      exists: async () => await Promise.resolve(false),
      put: async () => await Promise.reject(new Error("AccessDenied")),
    });

    expect(Result.isError(denied)).toBe(true);
    if (Result.isOk(denied)) {
      throw new Error("the transfer was expected to fail");
    }
    expect(denied.error.message).toContain("Corpus pack write failed");
  });

  test("a canceled existence probe releases its waiter and starts no pack PUT", async () => {
    const planned = await planCorpusPacks({
      jurisdiction: JURISDICTION,
      documents,
    });
    if (planned.isErr()) {
      expect.unreachable();
    }
    const controller = new AbortController();
    let canceled = false;
    let puts = 0;
    const outcome = await putCorpusPacks({
      packs: planned.value.packs,
      signal: controller.signal,
      exists: async (_key, signal) =>
        await new Promise<boolean>((_resolve, reject) => {
          signal.addEventListener(
            "abort",
            () => {
              canceled = true;
              reject(
                signal.reason instanceof Error
                  ? signal.reason
                  : new TypeError("Expected fixture abort error"),
              );
            },
            { once: true },
          );
          controller.abort(
            new DOMException("fixture tick expired", "TimeoutError"),
          );
        }),
      put: async () => {
        puts++;
      },
    });
    expect(outcome.isErr()).toBe(true);
    expect(canceled).toBe(true);
    expect(puts).toBe(0);
  });

  test.each(["HEAD", "PUT"] as const)(
    "strict corpus pack writes cancel an in-flight production %s",
    async (method) => {
      const planned = (
        await planCorpusPacks({ jurisdiction: JURISDICTION, documents })
      ).unwrap("pack plans");
      const pack = planned.packs.at(0) ?? expect.unreachable();
      const store = startFakeS3();
      const controller = new AbortController();
      const held = store.holdNext({ method, keyIncludes: pack.packKey });
      try {
        const pending = putCorpusPacks({
          packs: [pack],
          signal: controller.signal,
          s3Policy: { mode: "maintenance-strict", signal: controller.signal },
        });
        await held.reached;
        controller.abort(new DOMException("fixture stop", "AbortError"));
        expect((await pending).isErr()).toBe(true);
        await held.aborted;
        expect(
          store.requests.map(({ method: requestMethod }) => requestMethod),
        ).toEqual(method === "HEAD" ? ["HEAD"] : ["HEAD", "PUT"]);
      } finally {
        held.release();
        store.stop();
      }
    },
  );

  test("a canceled pack PUT ends the batch without starting a second pack", async () => {
    const planned = await planCorpusPacks({
      jurisdiction: JURISDICTION,
      documents,
    });
    if (planned.isErr()) {
      expect.unreachable();
    }
    const pack = planned.value.packs.at(0) ?? expect.unreachable();
    const controller = new AbortController();
    let puts = 0;
    let canceled = false;
    const outcome = await putCorpusPacks({
      packs: [pack, pack],
      signal: controller.signal,
      exists: async () => false,
      put: async (_key, _bytes, signal) =>
        await new Promise<void>((_resolve, reject) => {
          puts++;
          signal.addEventListener(
            "abort",
            () => {
              canceled = true;
              reject(
                signal.reason instanceof Error
                  ? signal.reason
                  : new TypeError("Expected fixture abort error"),
              );
            },
            { once: true },
          );
          controller.abort(
            new DOMException("fixture tick expired", "TimeoutError"),
          );
        }),
    });
    expect(outcome.isErr()).toBe(true);
    expect(canceled).toBe(true);
    expect(puts).toBe(1);
  });
});

describe("the ceiling counts what the writer will buffer", () => {
  /** A member that only fits once nothing else shares its pack. */
  const large = (documentId: string, bytes: number): CorpusPackMemberInput => ({
    documentId,
    kind: "text",
    contentHash: "c".repeat(64),
    bytes: new Uint8Array(bytes),
  });

  test("a member that fills the ceiling on its own travels alone", async () => {
    const planned = await planCorpusPacks({
      jurisdiction: JURISDICTION,
      documents: [
        [large(FIRST_DOCUMENT, CORPUS_PACK_MAX_BYTES - 1024)],
        [large(SECOND_DOCUMENT, 1024)],
      ],
    });
    if (Result.isError(planned)) {
      throw planned.error;
    }

    // Two packs, not one 64 MiB object with a second member appended: the
    // writer holds a whole pack in memory before it transfers it.
    expect(planned.value.packKeys).toHaveLength(2);
  });

  test("a document heavier than the ceiling stays in one pack", async () => {
    // Every member is under the per-member transfer ceiling, so the document
    // is storable; together they pass the pack ceiling. Splitting them would
    // put payloads in a pack the decision's one upload reservation does not
    // name, and a failed settlement could never reclaim it.
    const half = Math.floor(CORPUS_PACK_MAX_BYTES / 2);
    const oversized = [
      large(FIRST_DOCUMENT, half),
      { ...large(FIRST_DOCUMENT, half), kind: "sections" as const },
      { ...large(FIRST_DOCUMENT, half), kind: "ast" as const },
    ];
    expect(
      oversized.reduce(
        (total, { bytes }) => total + corpusPackMemberWeight(bytes),
        0,
      ),
    ).toBeGreaterThan(CORPUS_PACK_MAX_BYTES);

    const planned = await planCorpusPacks({
      jurisdiction: JURISDICTION,
      documents: [oversized],
    });
    if (Result.isError(planned)) {
      throw planned.error;
    }

    expect(planned.value.packKeys).toHaveLength(1);
    const located = planned.value.locations.get(FIRST_DOCUMENT) ?? {};
    expect(Object.keys(located).toSorted()).toEqual([
      "ast",
      "sections",
      "text",
    ]);
    // One pack key across every kind is what the reservation records.
    expect(
      new Set(Object.values(located).map(({ packKey }) => packKey)).size,
    ).toBe(1);
  });

  test("the footer a member will carry counts against the ceiling", async () => {
    // Payload bytes alone fit; the footer entries are what push the group
    // over, which is exactly the case a payload-only bound would miss.
    const size = Math.floor(CORPUS_PACK_MAX_BYTES / 4);
    const quarters = [
      large(FIRST_DOCUMENT, size),
      large(SECOND_DOCUMENT, size),
      large("11111111-2222-3333-4444-555555555555", size),
      large("66666666-7777-8888-9999-aaaaaaaaaaaa", size),
    ];
    expect(
      quarters.reduce((total, { bytes }) => total + bytes.byteLength, 0),
    ).toBeLessThanOrEqual(CORPUS_PACK_MAX_BYTES);
    expect(
      quarters.reduce(
        (total, { bytes }) => total + corpusPackMemberWeight(bytes),
        0,
      ),
    ).toBeGreaterThan(CORPUS_PACK_MAX_BYTES);

    const planned = await planCorpusPacks({
      jurisdiction: JURISDICTION,
      documents: quarters.map((member) => [member]),
    });
    if (Result.isError(planned)) {
      throw planned.error;
    }

    expect(planned.value.packKeys).toHaveLength(2);
  });
});
