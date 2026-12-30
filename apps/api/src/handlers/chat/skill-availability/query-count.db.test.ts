import {
  afterAll,
  beforeAll,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { eq } from "drizzle-orm";

import { session } from "@/api/db/auth-schema";
import { rootDb } from "@/api/db/root";
import { chatRoute } from "@/api/handlers/chat/routes";
import { createHttpApp } from "@/api/http/app";
import { setResponseHeaders } from "@/api/http/headers";
import type { Middleware } from "@/api/http/route";
import {
  queryCountLogger,
  runWithQueryCounter,
} from "@/api/lib/db-query-counter";
import { errorBoundary } from "@/api/lib/observability/request-lifecycle";
import { createHumanSession } from "@/api/tests/helpers/human-session";
import {
  initAgentAuthTestDb,
  releaseAgentAuthTestDb,
} from "@/api/tests/helpers/mock-agent-auth-db";
import { serveForTest } from "@/api/tests/helpers/test-server";

/**
 * The composer menus ask for skill availability on every chat page, and the
 * route-smoke network baseline budgets its statements. The count is the
 * request's own fixed plan: the same on the first call and every later one,
 * and the same for each of several calls in flight at once.
 *
 * Sign-in leaves the signed session snapshot cookie, so auth reads no session
 * row: member role (1). Which skills a chat may use never depends on the
 * organization's AI settings, so none are read. The handler reads the caller's
 * skills and the org-scoped tool inputs (combined org settings row for tool
 * overrides and web-search keys, plus registry credentials) inside one scoped
 * transaction (1 + 3), and reads accessible matters in parallel (1 + 1).
 * Neither the widest request nor a global composer reads a binding scope.
 * A matter composer additionally reads its thread scope and the matter clients
 * in that same transaction, once each regardless of how many skills are bound.
 */
const WITH_SESSION_SNAPSHOT = 7;
/**
 * Without the snapshot cookie auth checks the live session row and reads its
 * user (2). The first such call also records the session's activity; later
 * calls inside the write interval skip that write.
 */
const WITHOUT_SESSION_SNAPSHOT = WITH_SESSION_SNAPSHOT + 2;
const SESSION_ACTIVITY_WRITE = 1;
const CONCURRENT_CALLS = 4;

setDefaultTimeout(120_000);

beforeAll(async () => {
  await initAgentAuthTestDb({ logger: queryCountLogger });
});

const QUERY_COUNT_HEADER = "x-test-request-queries";

/**
 * Counts the statements one request issues, from its first stage to its
 * answer, the way the API's request scope opens one counter per request. The
 * count leaves on the answer, so concurrent calls never share a counter.
 */
const countRequestQueries: Middleware = async (_ctx, inner) =>
  await runWithQueryCounter(async (counter) => {
    const response = await inner();
    return setResponseHeaders(
      response,
      { [QUERY_COUNT_HEADER]: String(counter.count) },
      { overwrite: true },
    );
  });

const server = serveForTest(
  createHttpApp({
    routes: chatRoute,
    middleware: [countRequestQueries, errorBoundary],
  }),
);

afterAll(async () => {
  await server.stop();
  await releaseAgentAuthTestDb();
});

const countQueries = async (headers: Record<string, string>, body = {}) => {
  const response = await server.fetch(
    new Request("http://localhost/chat/skill-availability", {
      method: "POST",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  );
  expect(response.status).toBe(200);
  return Number(response.headers.get(QUERY_COUNT_HEADER));
};

const requireNextRequestToRecordActivity = async (userId: string) => {
  await rootDb
    .update(session)
    .set({ lastSeenAt: null })
    .where(eq(session.userId, userId));
};

describe("skill availability runs a fixed query plan", () => {
  test("the first call and every later one issue the same statements", async () => {
    const { cookieHeader } = await createHumanSession({
      email: `skill-queries-${Bun.randomUUIDv7()}@stella.dev`,
      orgName: "Skill queries",
      orgSlugPrefix: "skill-queries",
    });
    expect(cookieHeader).toContain("session_data=");

    const sequential = [];
    for (const _call of [1, 2, 3]) {
      sequential.push(await countQueries({ cookie: cookieHeader }));
    }
    expect(sequential).toEqual([
      WITH_SESSION_SNAPSHOT,
      WITH_SESSION_SNAPSHOT,
      WITH_SESSION_SNAPSHOT,
    ]);

    expect(
      await countQueries(
        { cookie: cookieHeader },
        { anonymized: false, browserExtension: false, webSearch: false },
      ),
    ).toBe(WITH_SESSION_SNAPSHOT);

    const concurrent = await Promise.all(
      Array.from(
        { length: CONCURRENT_CALLS },
        async () => await countQueries({ cookie: cookieHeader }),
      ),
    );
    expect(concurrent).toEqual(
      Array.from({ length: CONCURRENT_CALLS }, () => WITH_SESSION_SNAPSHOT),
    );
  });

  test("a call without the session snapshot adds only the session reads and one activity write", async () => {
    const { cookieHeader, userId } = await createHumanSession({
      email: `skill-queries-${Bun.randomUUIDv7()}@stella.dev`,
      orgName: "Skill queries",
      orgSlugPrefix: "skill-queries",
    });
    // Session setup can record activity before the measured request.
    await rootDb
      .update(session)
      .set({ lastSeenAt: null })
      .where(eq(session.userId, userId));
    const withoutSnapshot = cookieHeader
      .split("; ")
      .filter((pair) => !pair.includes("session_data="))
      .join("; ");
    expect(withoutSnapshot).not.toBe(cookieHeader);
    await requireNextRequestToRecordActivity(userId);

    expect(await countQueries({ cookie: withoutSnapshot })).toBe(
      WITHOUT_SESSION_SNAPSHOT + SESSION_ACTIVITY_WRITE,
    );
    expect(await countQueries({ cookie: withoutSnapshot })).toBe(
      WITHOUT_SESSION_SNAPSHOT,
    );
    expect(await countQueries({ cookie: withoutSnapshot })).toBe(
      WITHOUT_SESSION_SNAPSHOT,
    );
  });
});
