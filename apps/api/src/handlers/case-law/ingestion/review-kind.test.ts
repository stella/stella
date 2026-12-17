import { expect, test } from "bun:test";
import fc from "fast-check";

import { EU_ECLI_COURT_REGISTRY } from "@stll/api-contract/case-law-courts";
import { DECISION_REVIEW_KINDS } from "@stll/api-contract/case-law-reviews";
import { assertProperty } from "@stll/property-testing";

import { DASH } from "./eu-case-number";
import {
  appealReviewLinks,
  isAncillaryByForm,
  marksOwnDocket,
  procedureRoles,
  remedyKindOf,
  reviewKindOf,
  settlesAppealStatus,
  storedDocketKeyOf,
} from "./review-kind";

const COURT_OF_JUSTICE = EU_ECLI_COURT_REGISTRY.C.name;
const GENERAL_COURT = EU_ECLI_COURT_REGISTRY.T.name;

const euReviewer = (
  celex: string,
  codes: readonly string[],
  caseIdentifier: readonly string[] = [],
) => ({
  celex,
  procedureType: codes.map((code) => ({ code })),
  caseIdentifier: [...caseIdentifier],
});

test("a link outside the EU is an appeal whatever its reviewer's record says", () => {
  expect(
    reviewKindOf({
      country: "CZE",
      reviewerMetadata: euReviewer("62016CO0180", ["RECT"]),
      reviewedCourt: COURT_OF_JUSTICE,
    }),
  ).toBe("appeal");
});

test("a link to a Court of Justice ruling is the remedy its reviewer's codes name", () => {
  const kindOf = (codes: readonly string[]) =>
    reviewKindOf({
      country: "EU",
      reviewerMetadata: euReviewer("62016CO0180", codes),
      reviewedCourt: COURT_OF_JUSTICE,
    });
  // 62016CO0180, a rectification order on an appeal docket.
  expect(kindOf(["ANNU", "PVOI", "SANC", "RECT"])).toBe("rectification");
  // 62018CO0577(01), a revision found inadmissible.
  expect(kindOf(["FONC", "PVOI", "RESP", "REVI=RI"])).toBe("revision");
  // 62017CO0233(02): revision beside an application to supplement.
  expect(kindOf(["FONC", "OMST=RF", "PVOI", "RESP", "REVI"])).toBe("revision");
  expect(kindOf(["REVI", "RECT"])).toBe("rectification");
  expect(kindOf(["OMST"])).toBe("unclassified");
  expect(kindOf(["TIER"])).toBe("unclassified");
  expect(kindOf([])).toBe("unclassified");
});

test("a Court of Justice remedy whose record no longer reads is unclassified, never an appeal", () => {
  expect(
    reviewKindOf({
      country: "EU",
      reviewerMetadata: { procedureType: [{ code: "RECT" }] },
      reviewedCourt: COURT_OF_JUSTICE,
    }),
  ).toBe("unclassified");
  expect(
    reviewKindOf({
      country: "EU",
      reviewerMetadata: null,
      reviewedCourt: GENERAL_COURT,
    }),
  ).toBe("appeal");
});

test("a link to a General Court ruling is a review by procedure or own docket form, else an appeal", () => {
  const kindOf = (
    codes: readonly string[],
    caseIdentifier: readonly string[] = [],
  ) =>
    reviewKindOf({
      country: "EU",
      reviewerMetadata: euReviewer("62026CJ0108", codes, caseIdentifier),
      reviewedCourt: GENERAL_COURT,
    });
  expect(kindOf(["PVOI=RF"])).toBe("appeal");
  expect(kindOf(["REEX=OB"])).toBe("review");
  expect(kindOf([], ["C-108/26 RX"])).toBe("review");
  // Another docket's form says nothing of this act.
  expect(kindOf([], ["C-109/26 RX"])).toBe("appeal");
  // The Court's relation proves an appeal; codes no role is known for do
  // not unsettle it.
  expect(kindOf(["PVOI", "TIER"])).toBe("appeal");
  expect(kindOf(["RECT"])).toBe("appeal");
});

test("unknown code families are kept, sorted and deduplicated, never dropped", () => {
  expect(procedureRoles(["TIER=RF", "PVOI", "TIER", "AAAA"]).unknown).toEqual([
    "AAAA",
    "TIER",
  ]);
  expect(remedyKindOf(["TIER"])).toBe("unclassified");
});

test("only appeals and reviews settle a ruling's appeal status", () => {
  expect(DECISION_REVIEW_KINDS.filter(settlesAppealStatus)).toEqual([
    "appeal",
    "review",
  ]);
});

test("a ruling with both appeal and remedy links is a broken owner rule", () => {
  const remedies = [
    { kind: "rectification" },
    { kind: "unclassified" },
  ] as const;
  expect(appealReviewLinks(remedies)).toEqual([]);
  expect(appealReviewLinks([{ kind: "appeal" }, { kind: "review" }])).toEqual([
    { kind: "appeal" },
    { kind: "review" },
  ]);
  expect(() =>
    appealReviewLinks([{ kind: "appeal" }, { kind: "revision" }]),
  ).toThrow("A ruling has both appeal and remedy links");
});

test("a label marks its own docket in either field, any case and from before the letters, never another court's", () => {
  /** The label read as the case identifier alone, then as the title alone. */
  const ancillary = (label: string, own: string) => [
    isAncillaryByForm({ caseIdentifier: [label], noticeTitle: [] }, own),
    isAncillaryByForm({ caseIdentifier: [], noticeTitle: [label] }, own),
  ];
  for (const [label, own] of [
    ["Case c-0042/21 p-dep", "C-42/21"],
    ["Case C-42/2021 P-DEP", "C-42/21"],
    ["Case 214/85 - REV", "C-214/85"],
    ["Case 214/1985 - REV", "C-214/85"],
    ["Case 0214/85-DEP", "C-214/85"],
  ] as const) {
    expect({ label, read: ancillary(label, own) }).toEqual({
      label,
      read: [true, true],
    });
  }
  for (const [label, own] of [
    ["Case T-214/85 - REV", "C-214/85"],
    ["Case T – 214/85 - REV", "C-214/85"],
    ["Case 1214/85 - REV", "C-214/85"],
    ["Case 42/21 P-DEP", "C-42/21"],
    ["Case C-42/21 P", "C-42/21"],
  ] as const) {
    expect({ label, read: ancillary(label, own) }).toEqual({
      label,
      read: [false, false],
    });
  }
});

test("a title's form is read from its closing designation, not from its subject", () => {
  const ancillary = (title: string) =>
    isAncillaryByForm({ caseIdentifier: [], noticeTitle: [title] }, "C-42/21");
  expect(
    ancillary(
      "Order.#Costs after the order in Case C-42/21 P#Case C-42/21 P-DEP.",
    ),
  ).toBe(true);
  // A closing separator with nothing after it ends no designation.
  expect(ancillary("Order.#Costs#Case C-42/21 P-DEP.#")).toBe(true);
  expect(
    ancillary(
      "Judgment.#Appeal after the order in Case C-42/21 P-DEP#Case C-42/21 P.",
    ),
  ).toBe(false);
  // Without parts, only a title that is a designation alone.
  expect(ancillary("Case C-42/21 P-DEP.")).toBe(true);
  expect(ancillary("C-42/21 P-DEP")).toBe(true);
  for (const subject of [
    "Appeal after the costs order in Case C-42/21 P-DEP",
    "C-42/21 P-DEP and the appeal in Case C-42/21 P.",
    "#Costs taxed in C-42/21 P-DEP#",
  ]) {
    expect({ subject, read: ancillary(subject) }).toEqual({
      subject,
      read: false,
    });
  }
});

test("generated: a zero-padded docket keys and marks as its unpadded form, and never as another number", () => {
  const costs = new RegExp(String.raw`\s+P${DASH}DEP`, "u");
  assertProperty(
    "generated: a zero-padded docket keys and marks as its unpadded form, and never as another number",
    fc.property(
      // Every year each court registers cases in.
      fc.oneof(
        fc.tuple(fc.constant("C"), fc.integer({ min: 1953, max: 2052 })),
        fc.tuple(fc.constant("T"), fc.integer({ min: 1989, max: 2052 })),
      ),
      fc.integer({ min: 1, max: 9999 }),
      fc.integer({ min: 1, max: 9999 }),
      fc.integer({ min: 1, max: 3 }),
      fc.constantFrom("-", "‑", "–", "−", "‐"),
      fc.constantFrom("", " P", " P-DEP", " RX"),
      ([court, year], number, other, zeros, dash, suffix) => {
        const yy = String(year).slice(2);
        // The oracle: the docket as the CELEX number gives it, unpadded.
        const plain = `${court}-${String(number)}/${yy}`;
        const padded = `${court}${dash}${"0".repeat(zeros)}${String(number)}/${yy}`;
        expect(storedDocketKeyOf(`${padded}${suffix}`)).toBe(
          storedDocketKeyOf(`${plain}${suffix}`),
        );
        if (court !== "C") {
          return;
        }
        const label = `${padded} P-DEP`;
        expect(marksOwnDocket(label, plain, costs)).toBe(true);
        expect(marksOwnDocket(label, `C-${String(other)}/${yy}`, costs)).toBe(
          other === number,
        );
      },
    ),
  );
});
