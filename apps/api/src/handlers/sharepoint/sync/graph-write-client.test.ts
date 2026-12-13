import { Result } from "better-result";
import { describe, expect, setSystemTime, test } from "bun:test";
import fc from "fast-check";
import * as v from "valibot";

import {
  SHAREPOINT_REFUSAL_CODE,
  SHAREPOINT_WRITE_REFUSAL,
  type SharepointWriteRefusalKind,
} from "@stll/api-contract/sharepoint";
import { assertProperty } from "@stll/property-testing";

import {
  type SharepointWriteRefusal,
  UPLOAD_COMMIT_WINDOW_MS,
  UPLOAD_FAILURE,
  UPLOAD_FRAGMENT_BYTES,
  uploadDriveItemContent,
  type UploadFailure,
  writeRefusalError,
} from "@/api/handlers/sharepoint/sync/graph-write-client";
import type { HandlerErrorCode } from "@/api/lib/errors/tagged-errors";
import { secretSchema } from "@/api/lib/secret-brands";
import {
  createFakeGraph,
  FAKE_GRAPH_REQUEST,
  type FakeFragmentFault,
  type FakeGraph,
} from "@/api/tests/helpers/fake-graph";
import { withTestFetch } from "@/api/tests/helpers/test-fetch";

const DRIVE_ID = "b!lease-library";
const ITEM_ID = "01LEASE";
const ORIGINAL = { eTag: '"{01LEASE},1"', cTag: '"c:{01LEASE},1"' };
const EDITED_ELSEWHERE = { eTag: '"{01LEASE},2"', cTag: '"c:{01LEASE},2"' };
const accessToken = v.parse(secretSchema, "graph-write-token-a1");

/** A file of `length` bytes whose every fragment differs from the others. */
const fileOf = (length: number) =>
  Uint8Array.from({ length }, (_, index) => (index * 31 + 7) % 251);

const sameBytes = (left: Uint8Array, right: Uint8Array) =>
  Buffer.compare(left, right) === 0;

const driveWith = () => {
  const graph = createFakeGraph();
  graph.put(DRIVE_ID, ITEM_ID, ORIGINAL);
  return graph;
};

const write = async (
  graph: FakeGraph,
  bytes: Uint8Array,
  fetch: typeof globalThis.fetch = graph.fetch,
) =>
  await withTestFetch(fetch, async () =>
    uploadDriveItemContent({
      accessToken,
      driveId: DRIVE_ID,
      itemId: ITEM_ID,
      bytes,
      ifMatch: ORIGINAL.eTag,
    }),
  );

const refusalOf = (
  result: Result<unknown, UploadFailure>,
): SharepointWriteRefusalKind | "written" =>
  Result.isError(result) ? result.error.refusal.kind : "written";

const failureOf = (result: Result<unknown, UploadFailure>) =>
  Result.isError(result) ? result.error.type : "written";

const uploadHostRequests = (graph: FakeGraph) =>
  graph.requests.filter(
    (request) =>
      request.kind === FAKE_GRAPH_REQUEST.fragment ||
      request.kind === FAKE_GRAPH_REQUEST.uploadStatus,
  );

const cancels = (graph: FakeGraph) =>
  graph.requests.filter(({ kind }) => kind === FAKE_GRAPH_REQUEST.uploadCancel);

const fragmentRanges = (graph: FakeGraph) =>
  graph.requests.flatMap((request) =>
    request.kind === FAKE_GRAPH_REQUEST.fragment ? [request.contentRange] : [],
  );

describe("writing a linked file to SharePoint", () => {
  test("a write based on the current tag replaces the content and returns the new tags", async () => {
    const graph = driveWith();
    const bytes = fileOf(1019);

    const written = (await write(graph, bytes)).unwrap();

    const stored = graph.item(DRIVE_ID, ITEM_ID);
    expect(written).toEqual({ eTag: stored.eTag, cTag: stored.cTag });
    expect(written.eTag).not.toBe(ORIGINAL.eTag);
    expect(sameBytes(stored.bytes, bytes)).toBe(true);
    expect(graph.requests).toEqual([
      {
        kind: FAKE_GRAPH_REQUEST.uploadSession,
        driveId: DRIVE_ID,
        itemId: ITEM_ID,
        ifMatch: ORIGINAL.eTag,
        authorization: "Bearer graph-write-token-a1",
      },
      {
        kind: FAKE_GRAPH_REQUEST.fragment,
        sessionId: "session-1",
        contentRange: "bytes 0-1018/1019",
        authorization: null,
      },
    ]);
  });

  test("a large file goes in fragments of whole 320 KiB blocks, none carrying the token", async () => {
    const graph = driveWith();
    const length = 2 * UPLOAD_FRAGMENT_BYTES + 12_345;
    const bytes = fileOf(length);

    expect(Result.isOk(await write(graph, bytes))).toBe(true);

    expect(UPLOAD_FRAGMENT_BYTES % (320 * 1024)).toBe(0);
    expect(fragmentRanges(graph)).toEqual([
      `bytes 0-${UPLOAD_FRAGMENT_BYTES - 1}/${length}`,
      `bytes ${UPLOAD_FRAGMENT_BYTES}-${2 * UPLOAD_FRAGMENT_BYTES - 1}/${length}`,
      `bytes ${2 * UPLOAD_FRAGMENT_BYTES}-${length - 1}/${length}`,
    ]);
    expect(
      uploadHostRequests(graph).every(
        ({ authorization }) => authorization === null,
      ),
    ).toBe(true);
    expect(sameBytes(graph.item(DRIVE_ID, ITEM_ID).bytes, bytes)).toBe(true);
  });

  test("a stale tag is refused before any byte is sent", async () => {
    const graph = createFakeGraph();
    graph.put(DRIVE_ID, ITEM_ID, EDITED_ELSEWHERE);
    const before = graph.item(DRIVE_ID, ITEM_ID);

    const result = await write(graph, fileOf(1019));

    expect(refusalOf(result)).toBe(SHAREPOINT_WRITE_REFUSAL.remoteChanged);
    expect(failureOf(result)).toBe(UPLOAD_FAILURE.refused);
    expect(uploadHostRequests(graph)).toEqual([]);
    expect(graph.item(DRIVE_ID, ITEM_ID)).toEqual(before);
  });

  test("a change made while the fragments travel is refused at commit and kept", async () => {
    const graph = driveWith();
    let changed = false;
    const changeAfterFirstFragment: typeof globalThis.fetch = Object.assign(
      async (
        input: Parameters<typeof globalThis.fetch>[0],
        init?: RequestInit,
      ) => {
        const response = await graph.fetch(input, init);
        if (init?.method === "PUT" && !changed) {
          changed = true;
          graph.put(DRIVE_ID, ITEM_ID, EDITED_ELSEWHERE);
        }
        return response;
      },
      { preconnect: globalThis.fetch.preconnect },
    );

    const result = await write(
      graph,
      fileOf(UPLOAD_FRAGMENT_BYTES + 1),
      changeAfterFirstFragment,
    );

    expect(refusalOf(result)).toBe(SHAREPOINT_WRITE_REFUSAL.remoteChanged);
    expect(graph.item(DRIVE_ID, ITEM_ID).eTag).toBe(EDITED_ELSEWHERE.eTag);
  });

  const SESSION_REFUSALS = [
    { status: 401, kind: SHAREPOINT_WRITE_REFUSAL.reconnectRequired },
    { status: 403, kind: SHAREPOINT_WRITE_REFUSAL.accessDenied },
    { status: 404, kind: SHAREPOINT_WRITE_REFUSAL.remoteUnavailable },
    { status: 423, kind: SHAREPOINT_WRITE_REFUSAL.remoteLocked },
    { status: 429, kind: SHAREPOINT_WRITE_REFUSAL.throttled },
    { status: 507, kind: SHAREPOINT_WRITE_REFUSAL.quotaExceeded },
    { status: 500, kind: SHAREPOINT_WRITE_REFUSAL.upstream },
  ] as const;

  for (const { status, kind } of SESSION_REFUSALS) {
    test(`Graph refusing the session with HTTP ${status} reads as ${kind}`, async () => {
      const graph = driveWith();
      graph.refuseItem(DRIVE_ID, ITEM_ID, { status, retryAfter: "30" });

      const result = await write(graph, fileOf(1019));

      expect(refusalOf(result)).toBe(kind);
      expect(uploadHostRequests(graph)).toEqual([]);
      expect(graph.item(DRIVE_ID, ITEM_ID).eTag).toBe(ORIGINAL.eTag);
    });
  }

  test("a throttled write keeps Graph's wait", async () => {
    const graph = driveWith();
    graph.refuseItem(DRIVE_ID, ITEM_ID, { status: 429, retryAfter: "90" });

    const result = await write(graph, fileOf(1019));

    expect(Result.isError(result) && result.error).toEqual({
      type: UPLOAD_FAILURE.refused,
      refusal: {
        kind: SHAREPOINT_WRITE_REFUSAL.throttled,
        retryAfterMs: 90_000,
      },
    });
  });

  const COMMIT_REFUSALS = [
    { status: 409, kind: SHAREPOINT_WRITE_REFUSAL.remoteChanged },
    { status: 412, kind: SHAREPOINT_WRITE_REFUSAL.remoteChanged },
    { status: 423, kind: SHAREPOINT_WRITE_REFUSAL.remoteLocked },
    { status: 507, kind: SHAREPOINT_WRITE_REFUSAL.quotaExceeded },
    { status: 503, kind: SHAREPOINT_WRITE_REFUSAL.throttled },
    { status: 401, kind: SHAREPOINT_WRITE_REFUSAL.upstream },
    { status: 403, kind: SHAREPOINT_WRITE_REFUSAL.upstream },
  ] as const;

  for (const { status, kind } of COMMIT_REFUSALS) {
    test(`the upload host refusing the last fragment with HTTP ${status} reads as ${kind}`, async () => {
      const graph = driveWith();
      graph.failFragments({ type: "refuse", status });

      const result = await write(graph, fileOf(1019));

      expect(refusalOf(result)).toBe(kind);
      // Graph answered the commit: the refusal is definite.
      expect(failureOf(result)).toBe(UPLOAD_FAILURE.refused);
      expect(graph.item(DRIVE_ID, ITEM_ID).eTag).toBe(ORIGINAL.eTag);
      expect(graph.openSessions()).toBe(0);
    });
  }

  test("a file open in an editor is refused as locked on every write, not only the first", async () => {
    const graph = driveWith();
    graph.lock(DRIVE_ID, ITEM_ID, true);

    // Graph opens the session and refuses its fragment. A session left open
    // would make Graph refuse the next one with 409 while the lock is held.
    const first = await write(graph, fileOf(1019));
    const second = await write(graph, fileOf(1019));

    expect(refusalOf(first)).toBe(SHAREPOINT_WRITE_REFUSAL.remoteLocked);
    expect(refusalOf(second)).toBe(SHAREPOINT_WRITE_REFUSAL.remoteLocked);
    expect(graph.openSessions()).toBe(0);
    expect(cancels(graph).map(({ authorization }) => authorization)).toEqual([
      null,
      null,
    ]);

    graph.lock(DRIVE_ID, ITEM_ID, false);
    expect(refusalOf(await write(graph, fileOf(1019)))).toBe("written");
  });

  test("a cancel that fails leaves the write's refusal as it was", async () => {
    const graph = driveWith();
    graph.lock(DRIVE_ID, ITEM_ID, true);
    const dropCancel: typeof globalThis.fetch = Object.assign(
      async (
        input: Parameters<typeof globalThis.fetch>[0],
        init?: RequestInit,
      ) =>
        init?.method === "DELETE"
          ? await Promise.reject(new TypeError("The connection dropped"))
          : await graph.fetch(input, init),
      { preconnect: globalThis.fetch.preconnect },
    );

    const result = await write(graph, fileOf(1019), dropCancel);

    expect(refusalOf(result)).toBe(SHAREPOINT_WRITE_REFUSAL.remoteLocked);
  });

  test("a lost answer resumes from the range the session still expects", async () => {
    const graph = driveWith();
    const length = UPLOAD_FRAGMENT_BYTES + 99;
    const bytes = fileOf(length);
    graph.failFragments({ type: "lose_answer" });

    expect(Result.isOk(await write(graph, bytes))).toBe(true);

    expect(
      graph.requests.map((request) =>
        request.kind === FAKE_GRAPH_REQUEST.fragment
          ? request.contentRange
          : request.kind,
      ),
    ).toEqual([
      FAKE_GRAPH_REQUEST.uploadSession,
      `bytes 0-${UPLOAD_FRAGMENT_BYTES - 1}/${length}`,
      FAKE_GRAPH_REQUEST.uploadStatus,
      `bytes ${UPLOAD_FRAGMENT_BYTES}-${length - 1}/${length}`,
    ]);
    expect(
      uploadHostRequests(graph).every(
        ({ authorization }) => authorization === null,
      ),
    ).toBe(true);
    expect(sameBytes(graph.item(DRIVE_ID, ITEM_ID).bytes, bytes)).toBe(true);
  });

  test("an expired session is started again on the same tag", async () => {
    const graph = driveWith();
    const bytes = fileOf(1019);
    graph.failFragments({ type: "expire" });

    expect(Result.isOk(await write(graph, bytes))).toBe(true);

    expect(
      graph.requests.flatMap((request) =>
        request.kind === FAKE_GRAPH_REQUEST.uploadSession
          ? [request.ifMatch]
          : [],
      ),
    ).toEqual([ORIGINAL.eTag, ORIGINAL.eTag]);
    expect(sameBytes(graph.item(DRIVE_ID, ITEM_ID).bytes, bytes)).toBe(true);
    // Graph no longer knew the first session: nothing was there to cancel.
    expect(cancels(graph)).toEqual([]);
  });

  test("a lost answer to the committing fragment fails unconfirmed, because the write landed", async () => {
    const graph = driveWith();
    const bytes = fileOf(1019);
    graph.failFragments({ type: "lose_answer" });

    const result = await write(graph, bytes);

    // The session started again meets the write's own tag.
    expect(Result.isError(result) && result.error).toEqual({
      type: UPLOAD_FAILURE.unconfirmed,
      refusal: { kind: SHAREPOINT_WRITE_REFUSAL.remoteChanged },
    });
    expect(sameBytes(graph.item(DRIVE_ID, ITEM_ID).bytes, bytes)).toBe(true);
  });

  test.each([
    ["no tag", { id: ITEM_ID }],
    ["another item", { id: "01OTHER", eTag: EDITED_ELSEWHERE.eTag }],
  ])(
    "a commit answer naming %s fails unconfirmed, because the write landed",
    async (_, answer) => {
      const graph = driveWith();
      const bytes = fileOf(1019);
      const unusableCommitAnswer: typeof globalThis.fetch = Object.assign(
        async (
          input: Parameters<typeof globalThis.fetch>[0],
          init?: RequestInit,
        ) => {
          const response = await graph.fetch(input, init);
          return init?.method === "PUT" && response.status === 201
            ? Response.json(answer, { status: 201 })
            : response;
        },
        { preconnect: globalThis.fetch.preconnect },
      );

      const result = await write(graph, bytes, unusableCommitAnswer);

      expect(failureOf(result)).toBe(UPLOAD_FAILURE.unconfirmed);
      expect(sameBytes(graph.item(DRIVE_ID, ITEM_ID).bytes, bytes)).toBe(true);
    },
  );

  test("a lost answer to a fragment that cannot commit leaves the refusal definite", async () => {
    const graph = driveWith();
    graph.failFragments({ type: "lose_answer" });
    let changed = false;
    const changeAfterFirstFragment: typeof globalThis.fetch = Object.assign(
      async (
        input: Parameters<typeof globalThis.fetch>[0],
        init?: RequestInit,
      ) => {
        try {
          return await graph.fetch(input, init);
        } finally {
          if (init?.method === "PUT" && !changed) {
            changed = true;
            graph.put(DRIVE_ID, ITEM_ID, EDITED_ELSEWHERE);
          }
        }
      },
      { preconnect: globalThis.fetch.preconnect },
    );

    const result = await write(
      graph,
      fileOf(UPLOAD_FRAGMENT_BYTES + 1),
      changeAfterFirstFragment,
    );

    expect(Result.isError(result) && result.error).toEqual({
      type: UPLOAD_FAILURE.refused,
      refusal: { kind: SHAREPOINT_WRITE_REFUSAL.remoteChanged },
    });
    expect(graph.item(DRIVE_ID, ITEM_ID).eTag).toBe(EDITED_ELSEWHERE.eTag);
  });

  test("an upload URL off Microsoft's file hosts is refused, and nothing is sent to it", async () => {
    const graph = driveWith();
    graph.setUploadOrigin("https://uploads.lease-archive.example");

    const result = await write(graph, fileOf(1019));

    expect(refusalOf(result)).toBe(SHAREPOINT_WRITE_REFUSAL.upstream);
    expect(graph.requests.map(({ kind }) => kind)).toEqual([
      FAKE_GRAPH_REQUEST.uploadSession,
    ]);
  });

  test("an upload that makes no progress gives up and leaves the file as it was", async () => {
    const graph = driveWith();
    graph.failFragments(
      { type: "refuse", status: 500 },
      { type: "refuse", status: 502 },
      { type: "refuse", status: 504 },
    );

    const result = await write(graph, fileOf(1019));

    expect(refusalOf(result)).toBe(SHAREPOINT_WRITE_REFUSAL.upstream);
    expect(graph.item(DRIVE_ID, ITEM_ID).eTag).toBe(ORIGINAL.eTag);
  });

  test("a session that asks for bytes it already took does not keep the upload going", async () => {
    const graph = driveWith();
    let fragments = 0;
    // The upload host asks for the second fragment, then for the first again.
    const rewinding: typeof globalThis.fetch = Object.assign(
      async (
        input: Parameters<typeof globalThis.fetch>[0],
        init?: RequestInit,
      ) => {
        if (init?.method !== "PUT") {
          return await graph.fetch(input, init);
        }
        fragments += 1;
        return Response.json(
          {
            nextExpectedRanges: [
              fragments % 2 === 1 ? `${UPLOAD_FRAGMENT_BYTES}-` : "0-",
            ],
          },
          { status: 202 },
        );
      },
      { preconnect: globalThis.fetch.preconnect },
    );

    const result = await write(
      graph,
      fileOf(UPLOAD_FRAGMENT_BYTES + 1),
      rewinding,
    );

    expect(refusalOf(result)).toBe(SHAREPOINT_WRITE_REFUSAL.upstream);
    expect(fragments).toBe(4);
    expect(graph.item(DRIVE_ID, ITEM_ID).eTag).toBe(ORIGINAL.eTag);
  });

  test("a write sends no fragment once its commit window could not hold it", async () => {
    const graph = driveWith();
    const startedAt = 1_800_000_000_000;
    setSystemTime(startedAt);
    // Each fragment takes the whole window to answer.
    const slow: typeof globalThis.fetch = Object.assign(
      async (
        input: Parameters<typeof globalThis.fetch>[0],
        init?: RequestInit,
      ) => {
        const response = await graph.fetch(input, init);
        if (init?.method === "PUT") {
          setSystemTime(
            new Date(
              startedAt +
                fragmentRanges(graph).length * UPLOAD_COMMIT_WINDOW_MS,
            ),
          );
        }
        return response;
      },
      { preconnect: globalThis.fetch.preconnect },
    );

    const result = await (async () => {
      try {
        return await write(graph, fileOf(2 * UPLOAD_FRAGMENT_BYTES + 7), slow);
      } finally {
        setSystemTime();
      }
    })();

    expect(refusalOf(result)).toBe(SHAREPOINT_WRITE_REFUSAL.upstream);
    expect(fragmentRanges(graph)).toHaveLength(1);
    expect(graph.item(DRIVE_ID, ITEM_ID).eTag).toBe(ORIGINAL.eTag);
  });

  const LENGTHS = [
    1,
    1019,
    UPLOAD_FRAGMENT_BYTES,
    UPLOAD_FRAGMENT_BYTES + 1,
    2 * UPLOAD_FRAGMENT_BYTES + 7,
  ];
  const FILES = new Map(LENGTHS.map((length) => [length, fileOf(length)]));
  const faultArbitrary: fc.Arbitrary<FakeFragmentFault> = fc.oneof(
    fc.constant({ type: "lose_answer" as const }),
    fc.constant({ type: "expire" as const }),
    fc.constantFrom(500, 502, 504, 416).map((status) => ({
      type: "refuse" as const,
      status,
    })),
  );

  test("a write lands whole or not at all, and never sends the token off Graph", async () => {
    await assertProperty(
      "a write lands whole or not at all, and never sends the token off Graph",
      fc.asyncProperty(
        fc.constantFrom(...LENGTHS),
        fc.array(faultArbitrary, { maxLength: 4 }),
        async (length, faults) => {
          const graph = driveWith();
          const before = graph.item(DRIVE_ID, ITEM_ID).bytes;
          const bytes = FILES.get(length) ?? fileOf(length);
          graph.failFragments(...faults);

          const result = await write(graph, bytes);

          const stored = graph.item(DRIVE_ID, ITEM_ID);
          if (Result.isOk(result)) {
            expect(sameBytes(stored.bytes, bytes)).toBe(true);
            expect(result.value.eTag).toBe(stored.eTag);
          } else if (graph.writes() > 0) {
            // A commit whose answer was lost leaves the write behind, whole,
            // and the failure does not claim nothing was written.
            expect(result.error.type).toBe(UPLOAD_FAILURE.unconfirmed);
            expect(sameBytes(stored.bytes, bytes)).toBe(true);
          } else {
            expect(sameBytes(stored.bytes, before)).toBe(true);
            expect(stored.eTag).toBe(ORIGINAL.eTag);
          }
          // No write, however it ends, leaves a session open behind it.
          expect(graph.openSessions()).toBe(0);
          expect(
            [...uploadHostRequests(graph), ...cancels(graph)].every(
              ({ authorization }) => authorization === null,
            ),
          ).toBe(true);
          expect(
            fragmentRanges(graph).every((range) => {
              const start = Number(/^bytes (\d+)-/u.exec(range ?? "")?.[1]);
              return start % (320 * 1024) === 0;
            }),
          ).toBe(true);
        },
      ),
    );
  });
});

describe("answering a refused write", () => {
  const REFUSALS = {
    [SHAREPOINT_WRITE_REFUSAL.remoteChanged]: {
      refusal: { kind: SHAREPOINT_WRITE_REFUSAL.remoteChanged },
      code: SHAREPOINT_REFUSAL_CODE.remoteChanged,
    },
    [SHAREPOINT_WRITE_REFUSAL.remoteLocked]: {
      refusal: { kind: SHAREPOINT_WRITE_REFUSAL.remoteLocked },
      code: SHAREPOINT_REFUSAL_CODE.remoteLocked,
    },
    [SHAREPOINT_WRITE_REFUSAL.remoteUnavailable]: {
      refusal: { kind: SHAREPOINT_WRITE_REFUSAL.remoteUnavailable },
      code: SHAREPOINT_REFUSAL_CODE.remoteDeleted,
    },
    [SHAREPOINT_WRITE_REFUSAL.accessDenied]: {
      refusal: { kind: SHAREPOINT_WRITE_REFUSAL.accessDenied },
      code: SHAREPOINT_REFUSAL_CODE.accessDenied,
    },
    [SHAREPOINT_WRITE_REFUSAL.quotaExceeded]: {
      refusal: { kind: SHAREPOINT_WRITE_REFUSAL.quotaExceeded },
      code: SHAREPOINT_REFUSAL_CODE.quotaExceeded,
    },
    [SHAREPOINT_WRITE_REFUSAL.reconnectRequired]: {
      refusal: { kind: SHAREPOINT_WRITE_REFUSAL.reconnectRequired },
      code: SHAREPOINT_REFUSAL_CODE.reconnectRequired,
    },
    [SHAREPOINT_WRITE_REFUSAL.throttled]: {
      refusal: { kind: SHAREPOINT_WRITE_REFUSAL.throttled, retryAfterMs: 5000 },
      code: SHAREPOINT_REFUSAL_CODE.throttled,
    },
    [SHAREPOINT_WRITE_REFUSAL.upstream]: {
      refusal: {
        kind: SHAREPOINT_WRITE_REFUSAL.upstream,
        message: "Microsoft Graph refused the upload session (HTTP 500)",
      },
      code: "upstream_unavailable",
    },
  } satisfies Record<
    SharepointWriteRefusalKind,
    { refusal: SharepointWriteRefusal; code: HandlerErrorCode }
  >;

  test("every refusal answers with its own code, and a refusal the member can act on names the step", () => {
    for (const { refusal, code } of Object.values(REFUSALS)) {
      const error = writeRefusalError(refusal);
      expect(error.code).toBe(code);
      if (
        refusal.kind === SHAREPOINT_WRITE_REFUSAL.remoteChanged ||
        refusal.kind === SHAREPOINT_WRITE_REFUSAL.remoteLocked ||
        refusal.kind === SHAREPOINT_WRITE_REFUSAL.quotaExceeded
      ) {
        expect(error.hint).toBeString();
      }
    }
    expect(Object.keys(REFUSALS).toSorted()).toEqual(
      Object.values(SHAREPOINT_WRITE_REFUSAL).toSorted(),
    );
  });
});
