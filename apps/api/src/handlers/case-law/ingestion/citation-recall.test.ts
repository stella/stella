import { describe, expect, test } from "bun:test";

import {
  publisherCitationGap,
  publisherListRecall,
} from "@/api/handlers/case-law/ingestion/citation-recall";

describe("publisherCitationGap", () => {
  test("prefix and dash spellings of the same number are not gaps", () => {
    expect(
      publisherCitationGap({
        caseNumber: "C-12/25",
        extracted: ["sygn. akt II CSK 123/20", "C‑283/81"],
        publisherCited: ["II CSK 123/20", "C-283/81"],
      }),
    ).toEqual({ publisherCitedCount: 2, missed: [] });
  });

  test("a publisher citation the extractor missed is reported verbatim", () => {
    expect(
      publisherCitationGap({
        caseNumber: "C-12/25",
        extracted: ["sp. zn. 21 Cdo 1234/2020"],
        publisherCited: ["II CSK 999/20", "21 Cdo 1234/2020"],
      }),
    ).toEqual({ publisherCitedCount: 2, missed: ["II CSK 999/20"] });
  });

  test("blank publisher entries are ignored", () => {
    expect(
      publisherCitationGap({
        caseNumber: "C-12/25",
        extracted: [],
        publisherCited: ["  ", ""],
      }),
    ).toEqual({ publisherCitedCount: 0, missed: [] });
  });

  test("spelling variants of one publisher citation count once", () => {
    expect(
      publisherCitationGap({
        caseNumber: "C-12/25",
        extracted: [],
        publisherCited: ["U 1/86", "U 1 /86"],
      }),
    ).toEqual({ publisherCitedCount: 1, missed: ["U 1/86"] });
  });

  test("an EU case-law CELEX number is compared as its docket", () => {
    expect(
      publisherCitationGap({
        caseNumber: "C-12/25",
        extracted: ["C‑181/97", "T-181/97"],
        publisherCited: ["61997TO0181", "62002TJ0190", "61997CJ0181"],
      }),
    ).toEqual({ publisherCitedCount: 3, missed: ["T-190/02"] });
  });

  test("one EU case cited through several of its documents counts once", () => {
    expect(
      publisherCitationGap({
        caseNumber: "C-12/25",
        extracted: [],
        publisherCited: ["62019CJ0311", "62019CC0311", "62019CO0311"],
      }),
    ).toEqual({ publisherCitedCount: 1, missed: ["C-311/19"] });
  });

  test("EU legislation and pre-1989 dockets are not counted", () => {
    expect(
      publisherCitationGap({
        caseNumber: "C-12/25",
        extracted: [],
        publisherCited: [
          "12008E263",
          "12008E/PRO/03",
          "32017R1001",
          "32012Q0929(01)",
          "61981CJ0060",
        ],
      }),
    ).toEqual({ publisherCitedCount: 0, missed: [] });
  });
});

describe("publisherListRecall", () => {
  test("is the share of the comparable list extraction found", () => {
    expect(
      publisherListRecall(
        publisherCitationGap({
          caseNumber: "C-12/25",
          extracted: ["sp. zn. 21 Cdo 1234/2020"],
          publisherCited: ["II CSK 999/20", "21 Cdo 1234/2020", "U 1/86"],
        }),
      ),
    ).toBeCloseTo(1 / 3);
  });

  test("is null, not perfect, when nothing on the list is comparable", () => {
    expect(
      publisherListRecall(
        publisherCitationGap({
          caseNumber: "C-12/25",
          extracted: [],
          publisherCited: ["32017R1001"],
        }),
      ),
    ).toBeNull();
  });
});

test("self references do not enter either side of publisher recall", () => {
  for (const own of ["C-12/25", "C‑12/25", "62025CJ0012"]) {
    expect(
      publisherCitationGap({
        caseNumber: "C-12/25",
        extracted: [],
        publisherCited: [own, "C-13/25"],
      }),
    ).toEqual({ publisherCitedCount: 1, missed: ["C-13/25"] });
  }
});
