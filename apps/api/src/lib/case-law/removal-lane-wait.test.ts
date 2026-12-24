import { expect, test } from "bun:test";

import {
  REMOVAL_LANE_WAIT_MS,
  removalLaneRefusal,
} from "@/api/lib/case-law/removal-lane-wait";

const DECISION_ID = "01a2a2be-e3c7-71f4-80c2-8572b61314fb";

test("a removal waits ten minutes, then says what happened, who held the lane and what to do", () => {
  expect(REMOVAL_LANE_WAIT_MS).toBe(600_000);
  expect(
    removalLaneRefusal({
      decisionId: DECISION_ID,
      holder: {
        pid: 41,
        applicationName: "bulk-load",
        backendStart: "2026-12-23 10:00:00+00",
        clientAddr: "10.0.0.7",
      },
    }),
  ).toBe(
    `Decision ${DECISION_ID} was not redacted: nothing was hidden or erased. The case-law maintenance lane was held for 10 minutes, last by pid 41 (bulk-load), connected 2026-12-23 10:00:00+00 from 10.0.0.7. Stop that pass, then run this command again.`,
  );
});

test("a lane that came free as the wait ran out only asks for another run", () => {
  expect(removalLaneRefusal({ decisionId: DECISION_ID, holder: null })).toBe(
    `Decision ${DECISION_ID} was not redacted: nothing was hidden or erased. The case-law maintenance lane was held for 10 minutes and is free again. Run this command again.`,
  );
});

test("a holder that could not be read is never reported as a free lane", () => {
  expect(
    removalLaneRefusal({ decisionId: DECISION_ID, holder: "unknown" }),
  ).toBe(
    `Decision ${DECISION_ID} was not redacted: nothing was hidden or erased. The case-law maintenance lane was held for 10 minutes; the holder could not be read. Run this command again, or look at the lane.`,
  );
});
