import { expect, test } from "bun:test";

import { autoRunNotices } from "./playbook-run-notice.logic";

test("an auto-run reports a success only for the playbooks that ran", () => {
  const refusal = { playbookName: "Lease review" };
  expect(autoRunNotices({ playbooksRun: 2, refusals: [] })).toEqual([
    { type: "started", count: 2 },
  ]);
  expect(
    autoRunNotices({ playbooksRun: 0, refusals: [refusal, refusal] }),
  ).toEqual([{ type: "refused", count: 2 }]);
  expect(autoRunNotices({ playbooksRun: 1, refusals: [refusal] })).toEqual([
    { type: "started", count: 1 },
    { type: "refused", count: 1 },
  ]);
  expect(autoRunNotices({ playbooksRun: 0, refusals: [] })).toEqual([
    { type: "no-match" },
  ]);
});
