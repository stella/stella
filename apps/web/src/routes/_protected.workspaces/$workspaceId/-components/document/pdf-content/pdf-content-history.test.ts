import { expect, test } from "bun:test";

import {
  type ContentHistory,
  recordEdit,
  stepHistory,
} from "./pdf-content-history";

const revision = (id: number) => ({ bytes: Uint8Array.of(id), page: id + 1 });
test("undo and redo restore the exact PDF and a new edit discards redo", () => {
  const present = revision(0);
  const initial = { past: [], present, future: [] };
  const first = recordEdit(initial, revision(1));
  const second = recordEdit(first, revision(2));
  const back = stepHistory(second, "undo");
  expect(back.present.bytes).toBe(first.present.bytes);
  expect(stepHistory(back, "undo").present.bytes).toBe(present.bytes);
  expect(stepHistory(back, "redo").present.bytes).toBe(second.present.bytes);
  const branch = recordEdit(back, revision(3));
  expect(stepHistory(branch, "redo")).toBe(branch);
});

test("the number of snapshots stays bounded for longer editing sessions", () => {
  let history: ContentHistory = { past: [], present: revision(0), future: [] };
  for (let i = 1; i <= 500; i++) {
    history = recordEdit(history, revision(i));
    if (i === 50 || i === 500) {
      expect(history.past).toHaveLength(50);
    }
  }
  for (let i = 0; i < 50; i++) {
    history = stepHistory(history, "undo");
  }
  expect(history.past).toHaveLength(0);
  expect(history.present.bytes).toEqual(revision(450).bytes);
});
