import { memoryStream } from "@tanstack/ai";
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
  relinquishChatTurnRuns,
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
      sender: {
        organizationId: toSafeId<"organization">("org_open_run"),
        role: "member",
      },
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

/** Starts `run` on a source that never answers. */
const produceForever = async (run: ChatTurnRun) => {
  const never = Promise.withResolvers<never>();
  await run.pump(
    {
      [Symbol.asyncIterator]: () => ({ next: async () => await never.promise }),
    },
    memoryStream({ runId: Bun.randomUUIDv7() }),
  );
};

/** What a file does with the shared database, and what is reported at its end. */
const playFile = async (body: () => Promise<void> | void) => {
  reported.mockClear();
  await getTestDb();
  await body();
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

test.each([{ state: "ready" }, { state: "producing" }] as const)(
  "a $state run a file could not give up does not cut the runs of a later one",
  async ({ state }) => {
    const relinquish = spyOn(ChatTurnRun.prototype, "relinquish");
    let givenUp: Promise<unknown> | undefined;
    const own = await playFile(async () => {
      const run = openRun();
      if (state === "producing") {
        await produceForever(run);
      }
      givenUp = relinquishChatTurnRuns({ type: "end" });
    });
    expect(own).toHaveLength(1);

    const later = openRun();

    expect(relinquish.mock.contexts).toHaveLength(1);
    expect(relinquish.mock.contexts).not.toContain(later);
    processChatTurnOwnership.release(later);
    await givenUp;
  },
);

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
