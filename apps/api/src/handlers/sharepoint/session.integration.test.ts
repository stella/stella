/**
 * The Microsoft token of work that sends several Graph requests, against a
 * real (PGlite) database, object storage, a fake Graph that accepts only the
 * tokens valid at its own clock, and a fake Microsoft token endpoint.
 */
import { panic, Result } from "better-result";
import {
  afterAll,
  beforeEach,
  describe,
  expect,
  setDefaultTimeout,
  setSystemTime,
  spyOn,
  test,
} from "bun:test";
import { and, eq, inArray, sql } from "drizzle-orm";

import {
  SHAREPOINT_FILE_LINK_MODE,
  SHAREPOINT_FILE_LINK_STATUS,
  SHAREPOINT_REFUSAL_CODE,
} from "@stll/api-contract/sharepoint";
import { readFailureBrand } from "@stll/errors";
import { createTestState } from "@stll/test-state";
import { Temporal } from "@stll/time";

import {
  auditLogs,
  entities,
  organizationSettings,
  sharepointConnections,
  sharepointFileLinks,
} from "@/api/db/schema";
import { createSafeDb, createScopedDb } from "@/api/db/scoped";
import { env } from "@/api/env";
import {
  getSharepointDriveItem,
  type GraphAccess,
  type SharepointGraphError,
} from "@/api/handlers/sharepoint/graph-client";
import importSharepointFiles from "@/api/handlers/sharepoint/imports/create";
import syncSharepointLink from "@/api/handlers/sharepoint/links/sync";
import { withSharepointGraph } from "@/api/handlers/sharepoint/session";
import {
  uploadDriveItemContent,
  writeRefusalError,
} from "@/api/handlers/sharepoint/sync/graph-write-client";
import { HttpStatusResponse } from "@/api/http/status";
import type { AuditEvent, AuditRecorder } from "@/api/lib/audit-log";
import { encryptSharepointSecret } from "@/api/lib/auth/microsoft365/crypto";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { logger } from "@/api/lib/observability/logger";
import {
  outboundRequests,
  SafeOutboundFetchError,
} from "@/api/lib/safe-outbound-fetch";
import { DueSlot } from "@/api/lib/scheduler/due-slot";
import {
  createSharepointSyncPollTask,
  SHAREPOINT_SYNC_POLL,
} from "@/api/lib/scheduler/tasks/sharepoint-sync-poll";
import type { SchedulerTaskContext } from "@/api/lib/scheduler/types";
import {
  createFakeGraph,
  FAKE_GRAPH_REQUEST,
  type FakeGraph,
  fakeGraphBytes,
} from "@/api/tests/helpers/fake-graph";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { withOutboundTestFetch } from "@/api/tests/helpers/outbound-test-fetch";
import {
  executeRowsSafeDb,
  executeRowsScopedDb,
} from "@/api/tests/helpers/pglite-rows-scoped-db";
import {
  connectSharepointMember,
  SHAREPOINT_TEST_ACCESS_TOKEN,
} from "@/api/tests/helpers/sharepoint-documents";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { applicationRoleDatabase } from "@/api/tests/helpers/test-transaction";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import type { TestDatabase } from "@/api/tests/security/test-utils";

// timeout: each test runs against a migrated embedded PostgreSQL with forced row-level security.
setDefaultTimeout(120_000);

const testState = createTestState({ file: import.meta.path, config: env });
let testDb: TestDatabase;
let ids: TestIds;
let fixture: { testDb: TestDatabase; ids: TestIds };
let connectionEnabledBefore: boolean;
const s3 = startFakeS3();

const DRIVE_ID = "b!engagementLetters";
const LETTER_ID = "01LETTER";
const ANNEX_ID = "01ANNEX";
const LETTER_TAGS = { eTag: '"{7A3C},1"', cTag: '"c:{7A3C},1"' } as const;
const ANNEX_TAGS = { eTag: '"{9B1D},1"', cTag: '"c:{9B1D},1"' } as const;
const REFRESH_TOKEN = "graph-refresh-token";
const RENEWED_TOKEN_SECONDS = 3600;
const STARTED_AT = 1_800_000_000_000;

let graph: FakeGraph;
let microsoft: ReturnType<typeof createFakeMicrosoft>;
let events: AuditEvent[];
const documents: SafeId<"entity">[] = [];

const recordAuditEvent: AuditRecorder = async (_tx, event) => {
  events.push(...(Array.isArray(event) ? event : [event]));
  await Promise.resolve();
};

const nowMs = () => Temporal.Now.instant().epochMilliseconds;

const wait = (seconds: number) => {
  setSystemTime(nowMs() + seconds * 1000);
};

type TokenEndpoint = "renews" | "refuses" | "is down";

/** Microsoft's two sides: the token endpoint, and the tokens Graph accepts. */
const createFakeMicrosoft = () => {
  const validUntil = new Map<string, number>();
  const sent: string[] = [];
  let endpoint: TokenEndpoint = "renews";
  let accountRefused = false;
  let graphIsDown = false;
  let renewals = 0;
  let onRequest: (url: URL) => void | Promise<void> = () => undefined;

  const json = (status: number, body: unknown) =>
    Result.ok({
      status,
      ok: status < 400,
      headers: new Headers({ "Content-Type": "application/json" }),
      body: new TextEncoder().encode(JSON.stringify(body)).buffer,
    });

  const token: typeof outboundRequests.bytes = async ({ url }) => {
    await Promise.resolve();
    if (new URL(url).hostname !== "login.microsoftonline.com") {
      return panic("Only the token endpoint is asked for bytes");
    }
    renewals += 1;
    switch (endpoint) {
      case "renews": {
        const accessToken = `renewed-token-${renewals}`;
        validUntil.set(accessToken, nowMs() + RENEWED_TOKEN_SECONDS * 1000);
        return json(200, {
          access_token: accessToken,
          refresh_token: `${REFRESH_TOKEN}-${renewals}`,
          token_type: "Bearer",
          expires_in: RENEWED_TOKEN_SECONDS,
        });
      }
      case "refuses":
        return json(400, { error: "invalid_grant" });
      case "is down":
        return Result.err(
          new SafeOutboundFetchError({ message: "Outbound request failed" }),
        );
      default:
        endpoint satisfies never;
        return panic("Unhandled token endpoint state");
    }
  };

  const fetch: typeof globalThis.fetch = Object.assign(
    async (
      input: Parameters<typeof globalThis.fetch>[0],
      init?: RequestInit,
    ) => {
      if (graphIsDown) {
        return await Promise.reject(new TypeError("The connection dropped"));
      }
      const url = new URL(input instanceof Request ? input.url : input);
      const bearer = new Headers(init?.headers)
        .get("Authorization")
        ?.replace("Bearer ", "");
      if (bearer !== undefined) {
        sent.push(bearer);
        if (accountRefused || nowMs() >= (validUntil.get(bearer) ?? 0)) {
          return Response.json(
            { error: { code: "InvalidAuthenticationToken" } },
            { status: 401 },
          );
        }
      }
      const answer = await graph.fetch(input, init);
      await onRequest(url);
      return answer;
    },
    { preconnect: globalThis.fetch.preconnect },
  );

  return {
    fetch,
    token,
    /** The tokens Graph was sent, in order. */
    sent,
    renewals: () => renewals,
    accept: (accessToken: string, seconds: number) => {
      validUntil.set(accessToken, nowMs() + seconds * 1000);
    },
    revoke: (accessToken: string) => {
      validUntil.delete(accessToken);
    },
    /** From here on Graph takes no token of this account. */
    refuseAccount: () => {
      accountRefused = true;
    },
    /** From here on no request reaches Graph. */
    stopGraph: () => {
      graphIsDown = true;
    },
    setEndpoint: (next: TokenEndpoint) => {
      endpoint = next;
    },
    /** Runs after each request Graph accepted the token of. */
    afterRequest: (action: typeof onRequest) => {
      onRequest = action;
    },
  };
};

const connectionRow = async () =>
  (
    await testDb
      .select({ status: sharepointConnections.status })
      .from(sharepointConnections)
      .where(eq(sharepointConnections.userId, ids.userA1))
  ).at(0);

/** Member A1's connection: its token ends in `seconds`, and it can be renewed. */
const connect = async (seconds: number) => {
  await connectSharepointMember(fixture, ids.userA1);
  const refresh = await encryptSharepointSecret({
    purpose: "sharepoint_refresh_token",
    secret: REFRESH_TOKEN,
    organizationId: ids.orgA,
    userId: ids.userA1,
  });
  await testDb
    .update(sharepointConnections)
    .set({
      refreshTokenEncrypted: refresh.ciphertext,
      refreshTokenIv: refresh.iv,
      expiresAt: new Date(nowMs() + seconds * 1000),
    })
    .where(eq(sharepointConnections.userId, ids.userA1));
  microsoft.accept(SHAREPOINT_TEST_ACCESS_TOKEN, seconds);
};

const safeDbOf = () =>
  executeRowsSafeDb(createSafeDb(testDb, [ids.wsA1], ids.orgA, ids.userA1));

/** Runs with Graph and the token endpoint answered, on a clock tests move. */
const atMicrosoft = async <T>(run: () => Promise<T>): Promise<T> => {
  const tokens = spyOn(outboundRequests, "bytes").mockImplementation(
    microsoft.token,
  );
  try {
    return await withOutboundTestFetch(microsoft.fetch, run);
  } finally {
    tokens.mockRestore();
  }
};

type MemberCall<T> = (
  graphAccess: GraphAccess,
) => Promise<Result<T, SharepointGraphError>>;

const callAsMember = async <T>(call: MemberCall<T>) =>
  await withSharepointGraph({
    capability: "files.read",
    organizationId: ids.orgA,
    userId: ids.userA1,
    safeDb: safeDbOf(),
    recordAuditEvent,
    call,
  });

const asMember = async <T>(call: MemberCall<T>) =>
  await atMicrosoft(async () => await callAsMember(call));

const readLetter = async (graphAccess: GraphAccess) =>
  await getSharepointDriveItem({
    graphAccess,
    driveId: DRIVE_ID,
    itemId: LETTER_ID,
  });

/** Two reads of one call, with `between` in the middle. */
const readTwice = async (between: () => void | Promise<void>) =>
  await asMember(async (graphAccess) => {
    const first = await readLetter(graphAccess);
    if (Result.isError(first)) {
      return first;
    }
    await between();
    return await readLetter(graphAccess);
  });

/** One read, then a write of the letter, with `between` in the middle. */
const readThenWrite = async (between: () => void | Promise<void>) =>
  await asMember(async (graphAccess) => {
    const first = await readLetter(graphAccess);
    if (Result.isError(first)) {
      return first;
    }
    await between();
    const written = await uploadDriveItemContent({
      graphAccess,
      driveId: DRIVE_ID,
      itemId: LETTER_ID,
      bytes: fakeGraphBytes("the next version"),
      ifMatch: LETTER_TAGS.eTag,
      signal: null,
    });
    return written.mapError(({ refusal }) => writeRefusalError(refusal));
  });

const refusalOf = (result: Result<unknown, unknown>) =>
  Result.isError(result) && HandlerError.is(result.error)
    ? { status: result.error.status, code: result.error.code }
    : panic("The call should have been refused", { result });

const disconnect = async () => {
  await testDb
    .delete(sharepointConnections)
    .where(eq(sharepointConnections.userId, ids.userA1));
};

/** `run`, which may call `lose` to make the connections unreadable. */
const withLosableDatabase = async <T>(
  run: (lose: () => Promise<void>) => Promise<T>,
): Promise<T> => {
  const table = { renamed: false };
  try {
    return await run(async () => {
      table.renamed = true;
      await testDb.execute(
        sql`alter table sharepoint_connections rename to connections_away`,
      );
    });
  } finally {
    if (table.renamed) {
      await testDb.execute(
        sql`alter table connections_away rename to sharepoint_connections`,
      );
    }
  }
};

/** Member A1 importing `itemIds` into matter A1, one after the other. */
const importFiles = async (...itemIds: string[]) => {
  const answer = await atMicrosoft(
    async () =>
      await importSharepointFiles.handler(
        createTestHandlerContext<
          Parameters<typeof importSharepointFiles.handler>[0]
        >({
          workspaceId: ids.wsA1,
          session: { activeOrganizationId: ids.orgA },
          user: { id: ids.userA1 },
          safeDb: safeDbOf(),
          scopedDb: executeRowsScopedDb(
            createScopedDb(testDb, [ids.wsA1], ids.orgA, ids.userA1),
          ),
          audit: recordAuditEvent,
          getWorkspaceAccess: async (workspaceId: SafeId<"workspace">) =>
            await Promise.resolve({
              id: workspaceId,
              status: "active" as const,
            }),
          params: { workspaceId: ids.wsA1 },
          body: {
            items: itemIds.map((itemId) => ({ driveId: DRIVE_ID, itemId })),
            mode: SHAREPOINT_FILE_LINK_MODE.snapshot,
          },
        }),
      ),
  );
  const linked = await testDb
    .select({ entityId: sharepointFileLinks.entityId })
    .from(sharepointFileLinks)
    .where(eq(sharepointFileLinks.organizationId, ids.orgA));
  documents.push(...linked.map(({ entityId }) => entityId));
  return { answer, documents: linked.length };
};

testState.beforeAll(async () => {
  fixture = await getRlsFixture();
  testDb = fixture.testDb;
  ids = fixture.ids;
  const settings = await testDb
    .select({
      sharepointConnectionEnabled:
        organizationSettings.sharepointConnectionEnabled,
    })
    .from(organizationSettings)
    .where(eq(organizationSettings.organizationId, ids.orgA));
  connectionEnabledBefore =
    settings.at(0)?.sharepointConnectionEnabled ?? false;
});

const clear = async () => {
  await testDb
    .delete(sharepointFileLinks)
    .where(eq(sharepointFileLinks.organizationId, ids.orgA));
  await testDb
    .delete(sharepointConnections)
    .where(eq(sharepointConnections.organizationId, ids.orgA));
  await testDb
    .delete(entities)
    .where(inArray(entities.id, documents.splice(0)));
};

const setConnectionEnabled = async (enabled: boolean) =>
  await testDb
    .update(organizationSettings)
    .set({ sharepointConnectionEnabled: enabled })
    .where(eq(organizationSettings.organizationId, ids.orgA));

beforeEach(async () => {
  testState.setConfig("FEATURE_SHAREPOINT", true);
  testState.setConfig("MICROSOFT_AUTH_CLIENT_ID", "client");
  testState.setConfig("MICROSOFT_AUTH_CLIENT_SECRET", "secret");
  testState.setConfig("MICROSOFT_AUTH_TENANT_ID", "tenant");
  await clear();
  await setConnectionEnabled(true);
  events = [];
  graph = createFakeGraph();
  graph.put(DRIVE_ID, LETTER_ID, LETTER_TAGS);
  graph.put(DRIVE_ID, ANNEX_ID, ANNEX_TAGS);
  microsoft = createFakeMicrosoft();
});

afterAll(async () => {
  setSystemTime();
  await clear();
  await setConnectionEnabled(connectionEnabledBefore);
  s3.stop();
  await releaseRlsFixture();
});

/** `run` on a clock that starts at `STARTED_AT` and moves only when told. */
const onTestClock = async (run: () => Promise<void>) => {
  setSystemTime(STARTED_AT);
  try {
    await run();
  } finally {
    setSystemTime();
  }
};

describe("work that outlasts its token", () => {
  test("sends its next request with the renewed token", async () => {
    await onTestClock(async () => {
      await connect(300);

      const read = await readTwice(() => {
        wait(301);
      });

      expect(read.unwrap().eTag).toBe(LETTER_TAGS.eTag);
      expect(microsoft.sent).toEqual([
        SHAREPOINT_TEST_ACCESS_TOKEN,
        "renewed-token-1",
      ]);
      expect(await connectionRow()).toEqual({ status: "connected" });
    });
  });

  test("keeps one token as long as it is valid", async () => {
    await onTestClock(async () => {
      await connect(300);

      const read = await readTwice(() => {
        wait(120);
      });

      expect(read.isOk()).toBe(true);
      expect(microsoft.renewals()).toBe(0);
      expect(microsoft.sent).toEqual([
        SHAREPOINT_TEST_ACCESS_TOKEN,
        SHAREPOINT_TEST_ACCESS_TOKEN,
      ]);
    });
  });

  test("imports the files that are left", async () => {
    await onTestClock(async () => {
      await connect(65);
      // Reading the first file and the second one's details takes a minute.
      microsoft.afterRequest((url) => {
        if (url.pathname.endsWith(`${LETTER_ID}/content`)) {
          wait(35);
        } else if (url.pathname.endsWith(ANNEX_ID)) {
          wait(31);
        }
      });

      const { answer } = await importFiles(LETTER_ID, ANNEX_ID);

      if (answer instanceof HttpStatusResponse) {
        panic("The import was refused", { answer });
      }
      expect(answer.results.map(({ status }) => status)).toEqual([
        "created",
        "created",
      ]);
      expect(microsoft.renewals()).toBe(1);
      expect(await connectionRow()).toEqual({ status: "connected" });
    });
  });

  test("starts a forgotten upload session again", async () => {
    await onTestClock(async () => {
      await connect(300);
      graph.failFragments({ type: "expire" });
      microsoft.afterRequest((url) => {
        if (url.hostname !== "graph.microsoft.com") {
          wait(301);
        }
      });
      const bytes = fakeGraphBytes("the next version");

      const written = await asMember(async (graphAccess) =>
        Result.ok(
          await uploadDriveItemContent({
            graphAccess,
            driveId: DRIVE_ID,
            itemId: LETTER_ID,
            bytes,
            ifMatch: LETTER_TAGS.eTag,
            signal: null,
          }),
        ),
      );

      expect(written.unwrap().isOk()).toBe(true);
      expect(graph.item(DRIVE_ID, LETTER_ID).bytes).toEqual(bytes);
      expect(
        graph.requests
          .filter(({ kind }) => kind === FAKE_GRAPH_REQUEST.uploadSession)
          .map(({ authorization }) => authorization),
      ).toEqual([
        `Bearer ${SHAREPOINT_TEST_ACCESS_TOKEN}`,
        "Bearer renewed-token-1",
      ]);
      // The upload's own address opens the file host; it gets no token.
      const toFileHost = graph.requests.filter(
        ({ kind }) =>
          kind !== FAKE_GRAPH_REQUEST.uploadSession &&
          kind !== FAKE_GRAPH_REQUEST.item,
      );
      expect(toFileHost.length).toBeGreaterThan(1);
      expect(
        toFileHost.filter(({ authorization }) => authorization !== null),
      ).toEqual([]);
      expect(await connectionRow()).toEqual({ status: "connected" });
    });
  });

  test("renews once for requests sent together", async () => {
    await onTestClock(async () => {
      await connect(300);

      const read = await asMember(async (graphAccess) => {
        wait(301);
        const answers = await Promise.all([
          readLetter(graphAccess),
          readLetter(graphAccess),
          readLetter(graphAccess),
        ]);
        return Result.ok(answers.every(Result.isOk));
      });

      expect(read.unwrap()).toBe(true);
      expect(microsoft.renewals()).toBe(1);
      expect(new Set(microsoft.sent)).toEqual(new Set(["renewed-token-1"]));
    });
  });

  test("ends once the organization turns the connection off", async () => {
    await onTestClock(async () => {
      await connect(300);

      const read = await readTwice(async () => {
        wait(301);
        await setConnectionEnabled(false);
      });

      expect(refusalOf(read)).toMatchObject({ status: 403 });
      expect(microsoft.renewals()).toBe(0);
      expect(microsoft.sent).toHaveLength(1);
    });
  });

  test("ends once the member disconnects", async () => {
    await onTestClock(async () => {
      await connect(300);

      const read = await readTwice(async () => {
        wait(301);
        await disconnect();
      });

      expect(refusalOf(read)).toEqual({
        status: 404,
        code: SHAREPOINT_REFUSAL_CODE.notConnected,
      });
      expect(microsoft.sent).toHaveLength(1);
    });
  });

  test("fails, and keeps the connection, when that cannot be read", async () => {
    await onTestClock(async () => {
      await connect(300);

      const read = await withLosableDatabase(
        async (lose) =>
          await readTwice(async () => {
            wait(301);
            await lose();
          }),
      );

      expect(refusalOf(read)).toEqual({ status: 500, code: "internal_error" });
      expect(Result.isError(read) && readFailureBrand(read.error)?.reason).toBe(
        "organization_state_unreadable",
      );
      expect(microsoft.sent).toHaveLength(1);
      expect(await connectionRow()).toEqual({ status: "connected" });
    });
  });

  test("an import that loses its access names the files it stored", async () => {
    await onTestClock(async () => {
      await connect(75);
      await setConnectionEnabled(false);
      const refused = await importFiles(LETTER_ID);
      await setConnectionEnabled(true);
      microsoft.afterRequest(async (url) => {
        if (url.pathname.endsWith(`${LETTER_ID}/content`)) {
          await setConnectionEnabled(false);
          // Within the time one import may take, and close enough to expiry.
          wait(20);
        }
      });

      const { answer, documents: kept } = await importFiles(
        LETTER_ID,
        ANNEX_ID,
        "01SCHEDULE",
      );

      expect(answer).toMatchObject({
        results: [
          { itemId: LETTER_ID, status: "created" },
          { itemId: ANNEX_ID, status: "deferred" },
          { itemId: "01SCHEDULE", status: "deferred" },
        ],
      });
      expect(kept).toBe(1);
      expect(refused.answer).toBeInstanceOf(HttpStatusResponse);
      const again = await importFiles(ANNEX_ID, "01SCHEDULE");
      expect(again.answer).toEqual(refused.answer);
      expect(again.documents).toBe(1);
      expect(
        graph.requests.some(
          (request) =>
            request.kind === FAKE_GRAPH_REQUEST.item &&
            request.itemId !== LETTER_ID,
        ),
      ).toBe(false);
    });
  });
});

/** Every way a call can lose its access, and the answer its requests get. */
const LOST_ACCESS = [
  {
    when: "Graph refuses the renewed token too",
    lose: () => {
      microsoft.refuseAccount();
    },
    answer: { status: 403, code: SHAREPOINT_REFUSAL_CODE.accountRefused },
  },
  {
    when: "Microsoft refuses to renew the grant",
    lose: () => {
      microsoft.setEndpoint("refuses");
      wait(301);
    },
    answer: { status: 409, code: SHAREPOINT_REFUSAL_CODE.reconnectRequired },
  },
  {
    when: "the member disconnected",
    lose: async () => {
      await disconnect();
      wait(301);
    },
    answer: { status: 404, code: SHAREPOINT_REFUSAL_CODE.notConnected },
  },
  {
    when: "the organization turned the connection off",
    lose: async () => {
      await setConnectionEnabled(false);
      wait(301);
    },
    answer: { status: 403, code: undefined },
  },
  {
    when: "the connection cannot be read",
    lose: async (loseDatabase: () => Promise<void>) => {
      await loseDatabase();
      wait(301);
    },
    answer: { status: 500, code: "internal_error" },
  },
] as const;

describe("a write that loses its access", () => {
  test.each(LOST_ACCESS)(
    "answers as a read does when $when",
    async ({ lose, answer }) => {
      for (const attempt of [readTwice, readThenWrite]) {
        await clear();
        await setConnectionEnabled(true);
        microsoft = createFakeMicrosoft();
        await onTestClock(async () => {
          await connect(300);

          const result = await withLosableDatabase(
            async (loseDatabase) =>
              await attempt(async () => {
                await lose(loseDatabase);
              }),
          );

          expect(refusalOf(result)).toEqual(answer);
        });
      }
      expect(graph.item(DRIVE_ID, LETTER_ID).eTag).toBe(LETTER_TAGS.eTag);
    },
  );

  test("stays an outage of Microsoft's when Graph cannot be reached", async () => {
    await connect(3600);

    const written = await readThenWrite(() => {
      microsoft.stopGraph();
    });

    expect(refusalOf(written)).toEqual({
      status: 502,
      code: "upstream_unavailable",
    });
    expect(await connectionRow()).toEqual({ status: "connected" });
  });
});

describe("a check that loses its connection", () => {
  const FIRST_DUE = new Date("2026-12-07T09:00:00Z");
  const EDITED_TAGS = { eTag: '"{7A3C},2"', cTag: '"c:{7A3C},2"' } as const;

  /** The documents of `itemIds`, kept up to date by member A1. */
  const keepUpToDate = async (...itemIds: string[]) => {
    testState.setConfig("FEATURE_SHAREPOINT_SYNC", true);
    await connect(3600);
    expect((await importFiles(...itemIds)).documents).toBe(itemIds.length);
    await testDb
      .update(sharepointFileLinks)
      .set({
        mode: SHAREPOINT_FILE_LINK_MODE.synced,
        syncUserId: ids.userA1,
        nextCheckAt: FIRST_DUE,
      })
      .where(eq(sharepointFileLinks.organizationId, ids.orgA));
    events = [];
    graph.requests.length = 0;
    microsoft.sent.length = 0;
    microsoft.setEndpoint("refuses");
  };

  const linkRows = async () =>
    await testDb
      .select({
        status: sharepointFileLinks.status,
        checkFailures: sharepointFileLinks.checkFailures,
      })
      .from(sharepointFileLinks)
      .where(eq(sharepointFileLinks.organizationId, ids.orgA));

  /** The check that runs on its own, `intervals` after the first one. */
  const runPoll = async (intervals: number) => {
    const due = new Date(
      FIRST_DUE.getTime() + intervals * SHAREPOINT_SYNC_POLL.intervalMs,
    );
    const poll = createSharepointSyncPollTask({
      database: applicationRoleDatabase(testDb),
      clock: () => 0,
    });
    const reported: unknown[] = [];
    await atMicrosoft(async () => {
      await poll(
        asTestRaw<SchedulerTaskContext>({
          db: testDb,
          dueAt: DueSlot.of({ nextRunAt: due, lockedAt: due }),
          logger: {
            ...logger,
            info: (
              ...[message, attributes]: Parameters<typeof logger.info>
            ) => {
              if (message === "scheduler.sharepoint_sync_poll") {
                reported.push(attributes);
              }
            },
          },
          runId: createSafeId<"schedulerJobRun">(),
          signal: new AbortController().signal,
        }),
      );
    });
    return reported.at(0);
  };

  const reconnectRequests = async () =>
    await testDb.$count(
      auditLogs,
      and(
        eq(auditLogs.organizationId, ids.orgA),
        sql`${auditLogs.metadata}->>'operation' = 'sharepoint_reconnect_required'`,
      ),
    );

  /** The check member A1 asks for. */
  const checkNow = async () =>
    await atMicrosoft(
      async () =>
        await syncSharepointLink.handler(
          createTestHandlerContext<
            Parameters<typeof syncSharepointLink.handler>[0]
          >({
            workspaceId: ids.wsA1,
            session: { activeOrganizationId: ids.orgA },
            user: { id: ids.userA1 },
            safeDb: safeDbOf(),
            scopedDb: executeRowsScopedDb(
              createScopedDb(testDb, [ids.wsA1], ids.orgA, ids.userA1),
            ),
            audit: recordAuditEvent,
            getWorkspaceAccess: async (workspaceId: SafeId<"workspace">) =>
              await Promise.resolve({
                id: workspaceId,
                status: "active" as const,
              }),
            params: {
              workspaceId: ids.wsA1,
              entityId: documents.at(0) ?? panic("Nothing was imported"),
            },
          }),
        ),
    );

  test("asks for a reconnect once and holds every link off when it runs on its own", async () => {
    await keepUpToDate(LETTER_ID, ANNEX_ID);
    microsoft.afterRequest(() => {
      microsoft.revoke(SHAREPOINT_TEST_ACCESS_TOKEN);
    });
    const askedBefore = await reconnectRequests();

    expect(await runPoll(0)).toMatchObject({
      claimed: 2,
      paused: 2,
      failed: 0,
      written: 0,
    });
    expect(graph.requests).toHaveLength(1);
    expect(microsoft.sent).toHaveLength(2);

    // The next check finds the connection waiting for the member.
    await runPoll(10);
    expect(microsoft.sent).toHaveLength(2);
    expect(microsoft.renewals()).toBe(1);
    expect(await connectionRow()).toEqual({ status: "reconnect_required" });
    expect((await reconnectRequests()) - askedBefore).toBe(1);
    expect(await linkRows()).toEqual([
      { status: SHAREPOINT_FILE_LINK_STATUS.inSync, checkFailures: 2 },
      { status: SHAREPOINT_FILE_LINK_STATUS.inSync, checkFailures: 2 },
    ]);
  });

  test.each([
    {
      moment: "before the file is read",
      arrange: () => {
        microsoft.revoke(SHAREPOINT_TEST_ACCESS_TOKEN);
      },
      served: 0,
      status: SHAREPOINT_FILE_LINK_STATUS.inSync,
    },
    {
      moment: "before a newer file is downloaded",
      arrange: () => {
        graph.put(DRIVE_ID, LETTER_ID, EDITED_TAGS);
        microsoft.afterRequest(() => {
          microsoft.revoke(SHAREPOINT_TEST_ACCESS_TOKEN);
        });
      },
      served: 1,
      status: SHAREPOINT_FILE_LINK_STATUS.remoteAhead,
    },
  ])(
    "asks for a reconnect once when the member asked for it and it is lost $moment",
    async ({ arrange, served, status }) => {
      await keepUpToDate(LETTER_ID);
      arrange();

      for (let time = 0; time < 2; time += 1) {
        // db-await-in-loop: the second check follows the first.
        const answer = await checkNow();
        expect(answer).toBeInstanceOf(HttpStatusResponse);
        expect(answer).toMatchObject({
          code: 409,
          response: { code: SHAREPOINT_REFUSAL_CODE.reconnectRequired },
        });
      }

      expect(graph.requests).toHaveLength(served);
      expect(microsoft.renewals()).toBe(1);
      expect(await connectionRow()).toEqual({ status: "reconnect_required" });
      expect(
        events
          .map(({ metadata }) => metadata?.operation)
          .filter((name) => name === "sharepoint_reconnect_required"),
      ).toHaveLength(1);
      expect(await linkRows()).toEqual([{ status, checkFailures: 1 }]);
    },
  );
});

describe("a token Graph refuses before it ends", () => {
  test("is renewed once for the requests it was refused to", async () => {
    await connect(3600);

    const read = await asMember(async (graphAccess) => {
      microsoft.revoke(SHAREPOINT_TEST_ACCESS_TOKEN);
      const answers = await Promise.all([
        readLetter(graphAccess),
        readLetter(graphAccess),
      ]);
      return Result.ok(answers.every(Result.isOk));
    });

    expect(read.unwrap()).toBe(true);
    expect(microsoft.renewals()).toBe(1);
  });

  test("is renewed once for two calls that hold it", async () => {
    await connect(3600);

    const read = await asMember(async (graphAccess) =>
      Result.ok(
        await callAsMember(async (otherAccess) => {
          microsoft.revoke(SHAREPOINT_TEST_ACCESS_TOKEN);
          const first = await readLetter(graphAccess);
          const second = await readLetter(otherAccess);
          return Result.ok([first, second].every(Result.isOk));
        }),
      ),
    );

    expect(read.unwrap().unwrap()).toBe(true);
    expect(microsoft.renewals()).toBe(1);
    expect(microsoft.sent).toEqual([
      SHAREPOINT_TEST_ACCESS_TOKEN,
      "renewed-token-1",
      SHAREPOINT_TEST_ACCESS_TOKEN,
      "renewed-token-1",
    ]);
  });

  test("is renewed, and its request repeated, once", async () => {
    await connect(3600);

    const read = await readTwice(() => {
      microsoft.revoke(SHAREPOINT_TEST_ACCESS_TOKEN);
    });

    expect(read.isOk()).toBe(true);
    expect(microsoft.sent).toEqual([
      SHAREPOINT_TEST_ACCESS_TOKEN,
      SHAREPOINT_TEST_ACCESS_TOKEN,
      "renewed-token-1",
    ]);
    expect(await connectionRow()).toEqual({ status: "connected" });
  });

  test("asks for a reconnect when Microsoft refuses to renew it", async () => {
    await connect(3600);
    microsoft.setEndpoint("refuses");

    const read = await readTwice(() => {
      microsoft.revoke(SHAREPOINT_TEST_ACCESS_TOKEN);
    });

    expect(refusalOf(read)).toEqual({
      status: 409,
      code: SHAREPOINT_REFUSAL_CODE.reconnectRequired,
    });
    expect(microsoft.renewals()).toBe(1);
    expect(await connectionRow()).toEqual({ status: "reconnect_required" });
    expect(events.map(({ metadata }) => metadata?.operation)).toEqual([
      "sharepoint_reconnect_required",
    ]);
  });

  test("leaves the connection as it is while Microsoft cannot be reached", async () => {
    await connect(3600);
    microsoft.setEndpoint("is down");

    const read = await readTwice(() => {
      microsoft.revoke(SHAREPOINT_TEST_ACCESS_TOKEN);
    });

    expect(refusalOf(read)).toMatchObject({ status: 502 });
    expect(await connectionRow()).toEqual({ status: "connected" });
    expect(events).toEqual([]);
  });

  test("ends the request when Graph refuses the renewed token too", async () => {
    await connect(3600);

    const read = await readTwice(() => {
      microsoft.refuseAccount();
    });

    expect(refusalOf(read)).toEqual({
      status: 403,
      code: SHAREPOINT_REFUSAL_CODE.accountRefused,
    });
    expect(microsoft.sent).toEqual([
      SHAREPOINT_TEST_ACCESS_TOKEN,
      SHAREPOINT_TEST_ACCESS_TOKEN,
      "renewed-token-1",
    ]);
    expect(await connectionRow()).toEqual({ status: "connected" });
  });
});
