import { describe, expect, setSystemTime, test } from "bun:test";

import type { Block, ProvisionWording } from "@stll/legal-ast/document-ast";
import { anchorsRead } from "@stll/legal-ast/provision-wording";

import {
  placeInText,
  versionAnchors,
  wordingToday,
} from "@/features/statutes/provision-reading";

const CHANGE = "2027-04-01";

const heading = (anchorId: string, wording?: ProvisionWording): Block => ({
  id: anchorId,
  anchorId,
  inlines: [{ type: "text", text: anchorId }],
  plainText: anchorId,
  type: "heading",
  level: 2,
  ...(wording === undefined ? {} : { wording }),
});
const paragraph = (anchorId: string): Block => ({
  id: anchorId,
  anchorId,
  inlines: [{ type: "text", text: anchorId }],
  plainText: anchorId,
  type: "paragraph",
});

const blocks = [
  heading("par_1"),
  paragraph("par_1-odst_1"),
  heading("par_66", { type: "until", date: CHANGE }),
  paragraph("par_66-odst_1"),
  paragraph("par_66-odst_2"),
  heading("par_66~2", { type: "from", date: CHANGE }),
  paragraph("par_66~2-odst_1"),
];
const version = {
  country: "CZE",
  versionValidFrom: "2026-01-01",
  versionValidTo: null,
  windowDispositionBasis: null,
};
const placeOn = (day: string, anchorId: string, highlightAnchorId?: string) =>
  placeInText({
    anchorId,
    highlightAnchorId,
    blocks,
    version,
    wording: { type: "on_day", day },
  });

describe("where a link into the text opens the wording shown", () => {
  test("an undated provision is named as asked, without a day", () => {
    expect(placeOn(CHANGE, "par_1", "par_1-odst_1")).toEqual({
      anchorId: "par_1-odst_1",
    });
    // Even a part the text does not hold: the page decides, as before.
    expect(placeOn(CHANGE, "par_1", "par_1-odst_9")).toEqual({
      anchorId: "par_1-odst_9",
    });
  });

  test("a dated one carries its day, at a part its wording has", () => {
    expect(placeOn("2027-03-31", "par_66", "par_66-odst_2")).toEqual({
      anchorId: "par_66-odst_2",
      wordingDay: "2027-03-31",
    });
    expect(placeOn(CHANGE, "par_66", "par_66-odst_2")).toEqual({
      anchorId: "par_66",
      wordingDay: CHANGE,
    });
  });

  test("a wording picked off the page is named by a day it covers", () => {
    const place = (anchorId: string) =>
      placeInText({
        anchorId: "par_66",
        highlightAnchorId: undefined,
        blocks,
        version,
        wording: { type: "printed", anchorId },
      });
    expect(place("par_66")).toEqual({
      anchorId: "par_66",
      wordingDay: "2027-03-31",
    });
    expect(place("par_66~2")).toEqual({
      anchorId: "par_66~2",
      wordingDay: CHANGE,
    });
  });
});

test.each([
  { statusDay: "2027-03-31", read: "par_66" },
  { statusDay: CHANGE, read: "par_66~2" },
])(
  "the text is read for the day of its answer, $statusDay, on any clock",
  ({ statusDay, read }) => {
    try {
      for (const clock of ["2027-03-31T12:00:00Z", "2027-04-01T12:00:00Z"]) {
        setSystemTime(new Date(clock));
        const applied = versionAnchors({
          blocks,
          version,
          wording: wordingToday({ statusDay }),
        });
        expect(anchorsRead(applied("par_66")).map(String)).toEqual([read]);
      }
    } finally {
      setSystemTime();
    }
  },
);
