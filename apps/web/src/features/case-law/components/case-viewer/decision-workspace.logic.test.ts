import { describe, expect, test } from "bun:test";

import { resolveVisitorOffer } from "@/features/case-law/components/case-viewer/decision-workspace.logic";

const onRequest = () => undefined;

describe("the visitor's analysis offer", () => {
  test("is withdrawn with the AI notes under the 'mine' filter", () => {
    expect(
      resolveVisitorOffer({
        analysisStatus: "idle",
        notesFilter: "mine",
        onRequest,
      }),
    ).toBeUndefined();
  });

  test.each(["all", "ai"])(
    "stands while %s notes are shown and nothing has run",
    (notesFilter) => {
      expect(
        resolveVisitorOffer({ analysisStatus: "idle", notesFilter, onRequest }),
      ).toBe(onRequest);
    },
  );

  test.each(["generating", "done", "error"])(
    "gives way when analysis status is %s",
    (analysisStatus) => {
      expect(
        resolveVisitorOffer({ analysisStatus, notesFilter: "all", onRequest }),
      ).toBeUndefined();
    },
  );
});
