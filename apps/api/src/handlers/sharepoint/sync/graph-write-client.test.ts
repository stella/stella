import { panic, Result } from "better-result";
import { describe, expect, setSystemTime, test } from "bun:test";
import * as fc from "fast-check";

import {
  SHAREPOINT_REFUSAL_CODE,
  SHAREPOINT_ROOT_ITEM_ID,
  SHAREPOINT_WRITE_REFUSAL,
} from "@stll/api-contract/sharepoint";
import { assertProperty } from "@stll/property-testing";

import { GraphAccessRefused } from "@/api/handlers/sharepoint/graph-client";
import type { SharepointGraphError } from "@/api/handlers/sharepoint/graph-client";
import {
  ACCESS_REFUSED,
  createDriveItemWithContent,
  createRefusalError,
  recordedRefusal,
  type SharepointCreateRefusal,
  type SharepointWriteRefusal,
  UPLOAD_COMMIT_WINDOW_MS,
  UPLOAD_FAILURE,
  UPLOAD_FRAGMENT_BYTES,
  uploadDriveItemContent,
  type UploadFailure,
  writeRefusalError,
} from "@/api/handlers/sharepoint/sync/graph-write-client";
import {
  HandlerError,
  type HandlerErrorCode,
} from "@/api/lib/errors/tagged-errors";
import {
  createFakeGraph,
  FAKE_GRAPH_REQUEST,
  type FakeFragmentFault,
  type FakeGraph,
} from "@/api/tests/helpers/fake-graph";
import {
  testGraphAccess,
  withOutboundTestFetch,
} from "@/api/tests/helpers/outbound-test-fetch";

const DRIVE_ID = "b!lease-library";
const ITEM_ID = "01LEASE";
const ORIGINAL = { eTag: '"{01LEASE},1"', cTag: '"c:{01LEASE},1"' };
const EDITED_ELSEWHERE = { eTag: '"{01LEASE},2"', cTag: '"c:{01LEASE},2"' };
const graphAccess = testGraphAccess("graph-write-token-a1");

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
  signal: AbortSignal | null = null,
) =>
  await withOutboundTestFetch(fetch, async () =>
    uploadDriveItemContent({
      graphAccess,
      driveId: DRIVE_ID,
      itemId: ITEM_ID,
      bytes,
      ifMatch: ORIGINAL.eTag,
      signal,
    }),
  );

const refusalOf = (
  result: Result<unknown, UploadFailure>,
): SharepointWriteRefusal["kind"] | "written" =>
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
    { status: 401, kind: ACCESS_REFUSED },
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

  /** Stops the write as `fragment` is sent, before or after Graph takes it. */
  const stoppedAt = async (
    graph: FakeGraph,
    { fragment, taken }: { fragment: number; taken: boolean },
  ) => {
    const stop = new AbortController();
    let sent = 0;
    const stopping: typeof globalThis.fetch = Object.assign(
      async (
        input: Parameters<typeof globalThis.fetch>[0],
        init?: RequestInit,
      ) => {
        if (init?.method !== "PUT") {
          return await graph.fetch(input, init);
        }
        sent += 1;
        if (sent !== fragment) {
          return await graph.fetch(input, init);
        }
        if (taken) {
          await graph.fetch(input, init);
        }
        stop.abort();
        stop.signal.throwIfAborted();
        return panic("The aborted upload went on");
      },
      { preconnect: globalThis.fetch.preconnect },
    );
    return await write(
      graph,
      fileOf(2 * UPLOAD_FRAGMENT_BYTES),
      stopping,
      stop.signal,
    );
  };

  test("a write stopped before its last fragment sends no more and leaves the file as it was", async () => {
    const graph = driveWith();

    const result = await stoppedAt(graph, { fragment: 1, taken: true });

    expect(failureOf(result)).toBe(UPLOAD_FAILURE.refused);
    expect(fragmentRanges(graph)).toHaveLength(1);
    expect(cancels(graph)).toHaveLength(1);
    expect(graph.item(DRIVE_ID, ITEM_ID).eTag).toBe(ORIGINAL.eTag);
  });

  test.each([true, false])(
    "a write stopped at its last fragment is unconfirmed (landed: %p)",
    async (taken) => {
      const graph = driveWith();

      const result = await stoppedAt(graph, { fragment: 2, taken });

      expect(failureOf(result)).toBe(UPLOAD_FAILURE.unconfirmed);
      expect(graph.writes()).toBe(taken ? 1 : 0);
    },
  );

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

const FOLDER_ID = "01MATTERS";
const FILE_NAME = "Lease review (2).docx";

const folderWith = () => {
  const graph = createFakeGraph();
  graph.putFolder(DRIVE_ID, FOLDER_ID);
  return graph;
};

const create = async (
  graph: FakeGraph,
  bytes: Uint8Array,
  {
    parentItemId = FOLDER_ID,
    fetch = graph.fetch,
  }: { parentItemId?: string; fetch?: typeof globalThis.fetch } = {},
) =>
  await withOutboundTestFetch(fetch, async () =>
    createDriveItemWithContent({
      graphAccess,
      driveId: DRIVE_ID,
      parentItemId,
      fileName: FILE_NAME,
      bytes,
      signal: null,
    }),
  );

const createRefusalOf = (
  result: Result<unknown, UploadFailure<SharepointCreateRefusal>>,
): SharepointCreateRefusal["kind"] | "created" =>
  Result.isError(result) ? result.error.refusal.kind : "created";

describe("creating a new file in a SharePoint folder", () => {
  test("a free name becomes a file holding the bytes, through a session that fails on a taken name", async () => {
    const graph = folderWith();
    const bytes = fileOf(2 * UPLOAD_FRAGMENT_BYTES + 99);

    const created = (await create(graph, bytes)).unwrap();

    const stored = graph.child(DRIVE_ID, FOLDER_ID, FILE_NAME);
    expect(stored?.itemId).toBe(created.id);
    expect(created.eTag).toBe(stored?.item.eTag ?? "");
    expect(created.webUrl).toStartWith("https://contoso.sharepoint.com/");
    expect(sameBytes(stored?.item.bytes ?? new Uint8Array(), bytes)).toBe(true);
    expect(graph.requests.at(0)).toEqual({
      kind: FAKE_GRAPH_REQUEST.createSession,
      driveId: DRIVE_ID,
      parentId: FOLDER_ID,
      name: FILE_NAME,
      conflictBehavior: "fail",
      authorization: "Bearer graph-write-token-a1",
    });
    expect(
      uploadHostRequests(graph).every(
        ({ authorization }) => authorization === null,
      ),
    ).toBe(true);
  });

  test("the drive's root takes a new file by its own path", async () => {
    const graph = createFakeGraph();

    const created = await create(graph, fileOf(10), {
      parentItemId: SHAREPOINT_ROOT_ITEM_ID,
    });

    expect(createRefusalOf(created)).toBe("created");
    expect(graph.child(DRIVE_ID, SHAREPOINT_ROOT_ITEM_ID, FILE_NAME)).not.toBe(
      null,
    );
  });

  test("a taken name is refused before any byte is sent, and the file there is kept", async () => {
    const graph = folderWith();
    graph.put(DRIVE_ID, "01THEIRS", {
      ...ORIGINAL,
      name: FILE_NAME,
      parentId: FOLDER_ID,
    });

    const created = await create(graph, fileOf(10));

    expect(createRefusalOf(created)).toBe(SHAREPOINT_WRITE_REFUSAL.nameTaken);
    expect(uploadHostRequests(graph)).toEqual([]);
    expect(graph.item(DRIVE_ID, "01THEIRS").eTag).toBe(ORIGINAL.eTag);
  });

  test("a file of the name that appears during the upload refuses the commit", async () => {
    const graph = folderWith();
    let raced = false;
    const racing: typeof globalThis.fetch = Object.assign(
      async (
        input: Parameters<typeof globalThis.fetch>[0],
        init?: RequestInit,
      ) => {
        const answer = await graph.fetch(input, init);
        if (!raced && uploadHostRequests(graph).length > 0) {
          raced = true;
          graph.put(DRIVE_ID, "01THEIRS", {
            ...EDITED_ELSEWHERE,
            name: FILE_NAME,
            parentId: FOLDER_ID,
          });
        }
        return answer;
      },
      { preconnect: globalThis.fetch.preconnect },
    );

    const created = await create(graph, fileOf(UPLOAD_FRAGMENT_BYTES + 5), {
      fetch: racing,
    });

    expect(createRefusalOf(created)).toBe(SHAREPOINT_WRITE_REFUSAL.nameTaken);
    expect(graph.item(DRIVE_ID, "01THEIRS").eTag).toBe(EDITED_ELSEWHERE.eTag);
  });

  test("after the commit's answer is lost, the session started again meets the new file: unconfirmed, not refused", async () => {
    const graph = folderWith();
    graph.failFragments({ type: "lose_answer" });

    const created = await create(graph, fileOf(10));

    expect(createRefusalOf(created)).toBe(SHAREPOINT_WRITE_REFUSAL.nameTaken);
    expect(Result.isError(created) && created.error.type).toBe(
      UPLOAD_FAILURE.unconfirmed,
    );
    const file = graph.child(DRIVE_ID, FOLDER_ID, FILE_NAME);
    expect(file !== null && sameBytes(file.item.bytes, fileOf(10))).toBe(true);
  });

  test.each([
    ["no address", { eTag: '"{NEW},1"' }],
    ["no tag", { id: "01NEW" }],
  ])(
    "a commit answer naming %s fails unconfirmed, because the file landed",
    async (_, answer) => {
      const graph = folderWith();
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

      const created = await create(graph, fileOf(10), {
        fetch: unusableCommitAnswer,
      });

      expect(Result.isError(created) && created.error.type).toBe(
        UPLOAD_FAILURE.unconfirmed,
      );
      const file = graph.child(DRIVE_ID, FOLDER_ID, FILE_NAME);
      expect(file !== null && sameBytes(file.item.bytes, fileOf(10))).toBe(
        true,
      );
    },
  );

  test("a folder the member may not add to, or that is gone, names the folder", async () => {
    const denied = folderWith();
    denied.setState(DRIVE_ID, FOLDER_ID, "denied");
    const gone = folderWith();
    gone.setState(DRIVE_ID, FOLDER_ID, "deleted");

    expect(createRefusalOf(await create(denied, fileOf(10)))).toBe(
      SHAREPOINT_WRITE_REFUSAL.accessDenied,
    );
    expect(createRefusalOf(await create(gone, fileOf(10)))).toBe(
      SHAREPOINT_WRITE_REFUSAL.remoteUnavailable,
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
    [ACCESS_REFUSED]: {
      refusal: {
        kind: ACCESS_REFUSED,
        refused: new GraphAccessRefused(
          new HandlerError({
            status: 409,
            code: SHAREPOINT_REFUSAL_CODE.reconnectRequired,
            message: "SharePoint connection must be reconnected",
          }),
        ),
      },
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
    SharepointWriteRefusal["kind"],
    { refusal: SharepointWriteRefusal; code: HandlerErrorCode }
  >;
  const CREATE_REFUSALS = {
    [SHAREPOINT_WRITE_REFUSAL.nameTaken]: {
      refusal: { kind: SHAREPOINT_WRITE_REFUSAL.nameTaken },
      code: SHAREPOINT_REFUSAL_CODE.nameTaken,
    },
    [SHAREPOINT_WRITE_REFUSAL.accessDenied]: {
      refusal: { kind: SHAREPOINT_WRITE_REFUSAL.accessDenied },
      code: SHAREPOINT_REFUSAL_CODE.destinationDenied,
    },
    [SHAREPOINT_WRITE_REFUSAL.remoteUnavailable]: {
      refusal: { kind: SHAREPOINT_WRITE_REFUSAL.remoteUnavailable },
      code: SHAREPOINT_REFUSAL_CODE.notFound,
    },
    [SHAREPOINT_WRITE_REFUSAL.remoteLocked]: REFUSALS.remote_locked,
    [SHAREPOINT_WRITE_REFUSAL.quotaExceeded]: REFUSALS.quota_exceeded,
    [ACCESS_REFUSED]: REFUSALS.access_refused,
    [SHAREPOINT_WRITE_REFUSAL.throttled]: REFUSALS.throttled,
    [SHAREPOINT_WRITE_REFUSAL.upstream]: REFUSALS.upstream,
  } satisfies Record<
    SharepointCreateRefusal["kind"],
    { refusal: SharepointCreateRefusal; code: HandlerErrorCode }
  >;

  /** The handler error the call's owner answers with. */
  const answerOf = (error: SharepointGraphError) =>
    GraphAccessRefused.is(error) ? error.refusal : error;

  test("a write that lost its access fails with that, for the call's owner to answer", () => {
    const { refusal } = REFUSALS[ACCESS_REFUSED];
    expect(writeRefusalError(refusal)).toBe(refusal.refused);
    expect(createRefusalError(refusal)).toBe(refusal.refused);
  });

  test("every refusal answers with its own code, and a refusal the member can act on names the step", () => {
    for (const { refusal, code } of Object.values(REFUSALS)) {
      const error = answerOf(writeRefusalError(refusal));
      expect(error.code).toBe(code);
      if (
        refusal.kind === SHAREPOINT_WRITE_REFUSAL.remoteChanged ||
        refusal.kind === SHAREPOINT_WRITE_REFUSAL.remoteLocked ||
        refusal.kind === SHAREPOINT_WRITE_REFUSAL.quotaExceeded
      ) {
        expect(error.hint).toBeString();
      }
    }
    for (const { refusal, code } of Object.values(CREATE_REFUSALS)) {
      expect(answerOf(createRefusalError(refusal)).code).toBe(code);
    }
    const recorded = [
      ...Object.values(REFUSALS),
      ...Object.values(CREATE_REFUSALS),
    ].map(({ refusal }) => recordedRefusal(refusal));
    expect(new Set(recorded)).toEqual(
      new Set(Object.values(SHAREPOINT_WRITE_REFUSAL)),
    );
  });
});
