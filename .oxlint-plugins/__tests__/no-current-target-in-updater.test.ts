import { expect, test } from "bun:test";

import { lintSingleRule } from "./lint-single-rule.ts";

const RULE = "no-current-target-in-updater";

test("rejects an outer event's current target in a function handed to a setter", async () => {
  expect(
    await lintSingleRule(
      RULE,
      [
        "const a = (event) => setForm((prev) => ({ ...prev, name: event.currentTarget.value }));",
        "const b = (e) => { setForm(function (prev) { return [...prev, e.currentTarget.value]; }); };",
        "const c = (event) => setTimeout(() => save(event.currentTarget), 0);",
        "const d = (event) => setRows((rows) => rows.map((row) => row + event['currentTarget'].value));",
      ].join("\n"),
    ),
  ).toEqual([1, 2, 3, 4]);
});

test("allows a value read in the handler and the inner function's own event", async () => {
  expect(
    await lintSingleRule(
      RULE,
      [
        "const a = (event) => { const name = event.currentTarget.value; setForm((prev) => ({ ...prev, name })); };",
        "const b = (event) => setName(event.currentTarget.value);",
        "const c = (event) => names.map((name) => event.currentTarget.value + name);",
        "const d = () => setHandler(() => (event) => save(event.currentTarget));",
        "const e = (event) => setForm((prev) => ({ ...prev, name: event.target.value }));",
      ].join("\n"),
    ),
  ).toEqual([]);
});
