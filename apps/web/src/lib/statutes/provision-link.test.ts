import { expect, test } from "bun:test";

import type { ProvisionWordingOnDay } from "@stll/api-contract/provision-wording-on-day";

import {
  previewWordingDay,
  provisionInText,
} from "@/lib/statutes/provision-link";

const DAY = "2027-04-01";

/** Anchors as the Czech and Slovak publishers print them, never dated. */
const UNDATED_ANCHORS = [
  "par_1",
  "par_1-odst_1",
  "par_5-pism_e-frag_6070235",
  "prilohy-cl_7",
  "paragraf-36.pismeno-a",
  "paragraf-1.odsek-2.pismeno-c",
];

test("a provision printed undated, or not read yet, is linked by its anchor alone", () => {
  for (const anchorId of UNDATED_ANCHORS) {
    for (const preview of [
      null,
      {},
      { wordingOnDay: { status: "undated" } as const },
    ]) {
      expect(
        provisionInText({
          anchorId,
          wordingDay: previewWordingDay(preview, DAY),
        }),
      ).toEqual({ hash: anchorId, search: {} });
    }
  }
});

test("a provision printed in dated wordings is linked with the day read", () => {
  const reads: ProvisionWordingOnDay[] = [
    { status: "dated", type: "from", date: DAY },
    { status: "undetermined", reason: "wording_gap", printed: [] },
  ];
  for (const wordingOnDay of reads) {
    expect(
      provisionInText({
        anchorId: "arti_65-para_1",
        wordingDay: previewWordingDay({ wordingOnDay }, DAY),
      }),
    ).toEqual({ hash: "arti_65-para_1", search: { wordingDay: DAY } });
  }
});
