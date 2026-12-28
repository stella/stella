import { expect, test } from "bun:test";

import { backgroundTasksReach } from "./background-count";

const sessionWith = (backgroundTasks: number) => {
  const listeners: ((count: number) => void)[] = [];
  const session = {
    backgroundTasks,
    watch: (listener: (count: number) => void) => {
      listeners.push(listener);
    },
  };
  return {
    session,
    change: (count: number) => {
      session.backgroundTasks = count;
      for (const listener of listeners) {
        listener(count);
      }
    },
  };
};

test("a count reached already settles without a change", async () => {
  await backgroundTasksReach(sessionWith(0).session, 0);
});

test("a count reached later settles at that change, not at another", async () => {
  const { session, change } = sessionWith(2);
  let reached = false;
  const wait = backgroundTasksReach(session, 0).then(() => {
    reached = true;
    return reached;
  });
  change(1);
  await Promise.resolve();
  expect(reached).toBe(false);
  change(0);
  expect(await wait).toBe(true);
});
