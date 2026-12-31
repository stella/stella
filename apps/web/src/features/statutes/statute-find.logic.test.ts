import { describe, expect, test } from "bun:test";

import { STATUTE_COLUMN_IDS } from "@stll/api-contract/public-law-table";

import { findTableRows } from "@/components/workspaces/table/table-find-rows.logic";
import type { StatuteListItem } from "@/features/statutes/queries/statutes";
import {
  isFindableStatuteColumn,
  statuteActLines,
  statuteFindRowText,
} from "@/features/statutes/statute-find.logic";
import { toSafeId } from "@/lib/safe-id";
import { createUuid } from "@/lib/uuid";

const statute = (
  overrides: Partial<Pick<StatuteListItem, "country">> &
    Pick<StatuteListItem, "documentType" | "eli" | "title">,
): StatuteListItem => ({
  amendmentCount: 18,
  citedBy: { status: "counting" },
  country: "CZE",
  documentUrl: null,
  effectiveDate: "2026-01-01",
  firstVersionValidFrom: "2012-03-22",
  id: toSafeId<"legislationDocument">(createUuid()),
  language: "cs",
  lastAmendedOn: "2026-01-01",
  slug: null,
  sourceUrl: null,
  status: "current",
  validity: "in-force",
  versionValidFrom: "2026-01-01",
  versionValidTo: null,
  claimCutoff: null,
  ...overrides,
});

const CIVIL_CODE = statute({
  documentType: "zákon",
  eli: "https://www.e-sbirka.cz/eli/cz/sb/2012/89",
  title: "89/2012 Sb., občanský zákoník",
});
const DECREE = statute({
  documentType: "vyhláška",
  eli: "https://www.e-sbirka.cz/eli/cz/sb/2013/90",
  title: "90/2013 Sb., o evidenci",
});

describe("what a statute row shows a find", () => {
  test("the act column reads both the name and the number the cell draws", () => {
    expect(statuteFindRowText(CIVIL_CODE).get("act")).toBe(
      "občanský zákoník\nZákon č. 89/2012 Sb.",
    );
  });

  test.each([
    [
      "an act of another country keeps its number",
      {
        country: "POL",
        documentType: "ustawa",
        eli: "https://eli.gov.pl/eli/DU/1964/93",
        title: "Kodeks cywilny",
      },
      { title: "Kodeks cywilny", number: "93/1964" },
    ],
    [
      "an act of another country without a name leads with its number",
      {
        country: "POL",
        documentType: "ustawa",
        eli: "https://eli.gov.pl/eli/DU/1964/93",
        title: "",
      },
      { title: "93/1964", number: null },
    ],
    [
      "an act without a name leads with its number, said once",
      {
        documentType: "zákon",
        eli: "https://www.e-sbirka.cz/eli/cz/sb/2012/89",
        title: "",
      },
      { title: "Zákon č. 89/2012 Sb.", number: null },
    ],
    [
      "an act without a number has no badge for its type",
      { documentType: "vyhláška", eli: "unnumbered", title: "o evidenci" },
      { title: "o evidenci", number: null },
    ],
  ])("%s", (_name, act, lines) => {
    expect(statuteActLines(statute(act))).toEqual(lines);
  });

  test("every column the picker offers as searchable has text, and no other does", () => {
    const text = statuteFindRowText(CIVIL_CODE);
    for (const column of STATUTE_COLUMN_IDS) {
      expect(text.has(column)).toBe(isFindableStatuteColumn(column));
    }
  });

  test("a find narrowed to the type keeps only the rows of that type", () => {
    expect(
      findTableRows({
        columnIds: ["type"],
        rows: [CIVIL_CODE, DECREE],
        rowText: statuteFindRowText,
        term: "vyhláška",
      }),
    ).toEqual([DECREE]);
  });
});
