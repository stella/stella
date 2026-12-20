import { expect, test } from "bun:test";

import { CASE_LAW_JURISDICTIONS } from "./case-law-jurisdictions";
import { PROVISION_LINK_CAPABILITIES } from "./provision-link-capability";
import {
  PROVISION_LINK_COUNTRIES,
  provisionLinkTracking,
  shownStatuteCitationCount,
  STATUTE_CITATION_COUNTED_JURISDICTIONS,
  statuteCitationTracking,
  statuteCitedBy,
} from "./statute-citation-tracking";

test("only a wholly read scope is tracked", () => {
  const unread = CASE_LAW_JURISDICTIONS.filter(
    (country) => PROVISION_LINK_CAPABILITIES[country].type !== "supported",
  );
  expect(provisionLinkTracking(PROVISION_LINK_COUNTRIES)).toBe("tracked");
  expect(provisionLinkTracking(CASE_LAW_JURISDICTIONS)).toBe("partly_tracked");
  expect(provisionLinkTracking(unread)).toBe("not_tracked");
  expect(provisionLinkTracking([])).toBe("not_tracked");
});

test("a statute's citation count stands only where decisions that may cite it are read", () => {
  for (const jurisdiction of [...CASE_LAW_JURISDICTIONS, "ZZZ"]) {
    const tracking = statuteCitationTracking(jurisdiction);
    const counted = statuteCitedBy(jurisdiction, 0);
    const building = statuteCitedBy(jurisdiction, null);
    if (tracking === "not_tracked") {
      // A stored count of an unread country is not a count of its decisions.
      expect(counted).toEqual({ status: "not_tracked" });
      expect(statuteCitedBy(jurisdiction, 3)).toEqual({
        status: "not_tracked",
      });
    } else {
      expect(counted).toEqual({ status: "counted", count: 0, tracking });
      expect(building).toEqual({ status: "counting" });
    }
    expect(
      STATUTE_CITATION_COUNTED_JURISDICTIONS.some(
        (counts) => counts === jurisdiction,
      ),
    ).toBe(tracking !== "not_tracked");
  }
  expect(statuteCitationTracking("CZE")).toBe("tracked");
  expect(statuteCitationTracking("POL")).toBe("not_tracked");
  expect(statuteCitationTracking("EU")).toBe("partly_tracked");
});

test("a zero is shown as no citation only where every citing decision is read", () => {
  expect(shownStatuteCitationCount(statuteCitedBy("CZE", 0))).toBe(0);
  expect(shownStatuteCitationCount(statuteCitedBy("CZE", 4))).toBe(4);
  // Some citing countries are not read: a zero says nothing, a count is a floor.
  expect(shownStatuteCitationCount(statuteCitedBy("EU", 0))).toBeNull();
  expect(shownStatuteCitationCount(statuteCitedBy("EU", 4))).toBe(4);
  expect(shownStatuteCitationCount(statuteCitedBy("CZE", null))).toBeNull();
  expect(shownStatuteCitationCount(statuteCitedBy("POL", 4))).toBeNull();
});
