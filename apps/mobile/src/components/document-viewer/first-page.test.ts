import { expect, test } from "bun:test";

import { watchFirstPage } from "./first-page";

const viewer = () => {
  let failures = 0;
  let deadlines = 0;
  const pending = new Set<() => void>();
  const watch = watchFirstPage(
    () => {
      failures += 1;
    },
    (expire) => {
      deadlines += 1;
      pending.add(expire);
      return () => {
        pending.delete(expire);
      };
    },
  );
  return {
    watch,
    expire: () => {
      for (const expireDeadline of pending) {
        expireDeadline();
      }
    },
    pending,
    failures: () => failures,
    deadlines: () => deadlines,
  };
};

test("a silent viewer falls back once and late ready cannot revive it", () => {
  const { watch, expire, failures, pending } = viewer();
  expire();
  expect(failures()).toBe(1);
  watch.failed();
  expect(watch.ready()).toBe(false);
  expect(failures()).toBe(1);
  expect(pending.size).toBe(0);
});

test("transfers keep one deadline until first paint, later editor failures still propagate", () => {
  const { watch, expire, failures, pending, deadlines } = viewer();
  watch.progress(0);
  watch.progress(25);
  watch.progress(0);
  expect(deadlines()).toBe(3);
  expect(pending.size).toBe(1);
  expect(watch.ready()).toBe(true);
  watch.progress(50);
  expect(pending.size).toBe(0);
  expire();
  expect(failures()).toBe(0);
  watch.failed();
  expect(failures()).toBe(1);
});

test("leaving or replacing the viewer cancels pending callbacks", () => {
  const { watch, expire, failures, pending } = viewer();
  watch.close();
  watch.progress(50);
  expire();
  watch.failed();
  expect(watch.ready()).toBe(false);
  expect(failures()).toBe(0);
  expect(pending.size).toBe(0);
});
