import { Result } from "better-result";
import { afterEach, expect, test } from "bun:test";

import {
  SHAREPOINT_WRITE_RUN_LIMIT_MS,
  SHAREPOINT_WRITE_RUN_STATUS,
} from "@stll/api-contract/sharepoint";

import { toSafeId } from "@/lib/safe-id";

import {
  SHAREPOINT_WRITE_WAIT,
  waitForSharepointWriteRun,
} from "./sharepoint-write-run";

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});

/** Waits for a run whose every read `answer` gives, without real pauses. */
const waitFor = async (answer: () => Response) => {
  let waited = 0;
  globalThis.fetch = Object.assign(
    async () => await Promise.resolve(answer()),
    { preconnect: () => undefined },
  );
  const write = await waitForSharepointWriteRun({
    workspaceId: toSafeId<"workspace">("matter-fixture"),
    started: {
      run: {
        id: toSafeId<"sharepointWriteRun">(
          "019a0000-0000-7000-8000-0000000000aa",
        ),
      },
    },
    stillWaiting: () => true,
    pause: async (milliseconds) => {
      waited += milliseconds;
      await Promise.resolve();
    },
  });
  return { waited, write };
};

const run = (status: string) => () =>
  Response.json({ run: { status, outcome: null, error: null }, link: null });

test("a write is waited for as long as the server may still carry it out", async () => {
  const { queued, running } = SHAREPOINT_WRITE_RUN_LIMIT_MS;

  const { waited, write } = await waitFor(
    run(SHAREPOINT_WRITE_RUN_STATUS.running),
  );

  expect(waited).toBeGreaterThan(queued + running);
  expect(write).toEqual(Result.ok({ type: SHAREPOINT_WRITE_WAIT.unconfirmed }));
});

test.each([
  ["an unknown ending", run(SHAREPOINT_WRITE_RUN_STATUS.unknown)],
  ["a status this release does not know", run("archived")],
  ["an outcome that is missing", run(SHAREPOINT_WRITE_RUN_STATUS.completed)],
  [
    "a run that can no longer be read",
    () => Response.json({ message: "Not found" }, { status: 404 }),
  ],
])("%s is neither a save nor a failure", async (_, answer) => {
  const { waited, write } = await waitFor(answer);

  expect(waited).toBe(0);
  expect(write).toEqual(Result.ok({ type: SHAREPOINT_WRITE_WAIT.unconfirmed }));
});
