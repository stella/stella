import { expect, test } from "bun:test";

import { clearOnce } from "@/state/leftover-recordings";

const folder = (names: readonly string[], locked: string | null = null) => {
  const files = new Set(names);
  return {
    files,
    list: () =>
      [...files].map((name) => ({
        delete: () => {
          if (name === locked) {
            throw new TypeError("locked");
          }
          files.delete(name);
        },
      })),
  };
};

test("the first call clears what is there, later ones nothing", () => {
  const { files, list } = folder(["earlier-1.m4a", "earlier-2.m4a"]);
  const clear = clearOnce(list);
  expect(clear()).toBe(true);
  expect([...files]).toEqual([]);
  files.add("this-run.m4a");
  clear();
  expect([...files]).toEqual(["this-run.m4a"]);
});

test("a file that stays does not keep the others", () => {
  const { files, list } = folder(["a.m4a", "b.m4a", "c.m4a"], "b.m4a");
  expect(clearOnce(list)()).toBe(false);
  expect([...files]).toEqual(["b.m4a"]);
});

test("a folder that cannot be read is not tried again", () => {
  let reads = 0;
  const clear = clearOnce(() => {
    reads += 1;
    throw new TypeError("unreadable");
  });
  expect(clear()).toBe(false);
  expect(clear()).toBe(false);
  expect(reads).toBe(1);
});
