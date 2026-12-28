import {
  afterEach,
  beforeEach,
  expect,
  type Mock,
  mock,
  setDefaultTimeout,
  spyOn,
  test,
} from "bun:test";

import {
  ChatTurnRun,
  chatTurnRunBoundOf,
  processChatTurnOwnership,
} from "@/api/handlers/chat/chat-turn-run";
import { toSafeId } from "@/api/lib/branded-types";
import { createScopedDbMock } from "@/api/tests/scoped-db-mock";
import { getTestDb, releaseTestDb } from "@/api/tests/security/test-utils";

// timeout: each file played here opens the shared test database anew.
setDefaultTimeout(60_000);

let reported: Mock<typeof reportError>;
const runs: ChatTurnRun[] = [];

beforeEach(() => {
  reported = spyOn(globalThis, "reportError");
  reported.mockImplementation(() => {});
});

afterEach(() => {
  mock.restore();
  for (const run of runs.splice(0)) {
    processChatTurnOwnership.release(run);
  }
});

/** A run the process owns and that nothing ends. */
const openRun = () => {
  const threadId = toSafeId<"chatThread">(Bun.randomUUIDv7());
  const run = new ChatTurnRun({
    bound: chatTurnRunBoundOf("local"),
    connectors: undefined,
    mode: "raw",
    owner: {
      flushSearchRepairs: async () => {},
      execution: {
        id: toSafeId<"chatTurn">(Bun.randomUUIDv7()),
        executionId: Bun.randomUUIDv7(),
      },
      owningAssistantMessage: undefined,
      recordAuditEvent: async () => {},
      safeDb: createScopedDbMock({}).safeDb,
      threadId,
      userId: toSafeId<"user">("user_open_run"),
      workspaceId: null,
    },
  });
  runs.push(run);
  return run;
};

/** What a file does with the shared database, and what is reported at its end. */
const playFile = async (body: () => void) => {
  reported.mockClear();
  await getTestDb();
  body();
  await releaseTestDb();
  return reported.mock.calls.map(([error]) => String(error));
};

test("a run left open is reported by the file that started it and by no later one", async () => {
  let threadId = "";
  const own = await playFile(() => {
    ({ threadId } = openRun());
  });
  expect(own).toHaveLength(1);
  expect(own.at(0)).toContain(threadId);

  expect(await playFile(() => {})).toEqual([]);
});

test("a run open before the file began is not reported by it", async () => {
  openRun();

  expect(await playFile(() => {})).toEqual([]);
});

test("a run that ends while its file is being released is not reported", async () => {
  let ending: Promise<void> | undefined;
  const reports = await playFile(() => {
    const run = openRun();
    const { settled } = run;
    // It starts to end only once something waits for it.
    Object.defineProperty(run, "settled", {
      get: async () => {
        ending ??= run.fail("persistence", true);
        return await settled;
      },
    });
  });

  expect(ending).toBeDefined();
  expect(reports).toEqual([]);
});
