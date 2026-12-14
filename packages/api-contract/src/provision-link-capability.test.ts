import { expect, test } from "bun:test";

import { CASE_LAW_JURISDICTIONS } from "./case-law-jurisdictions";
import {
  PROVISION_LINK_CAPABILITIES,
  PROVISION_LINK_COUNTRIES,
  provisionLinkCapability,
  provisionLinkTracking,
} from "./provision-link-capability";

test("every jurisdiction has an explicit capability", () => {
  expect(Object.keys(PROVISION_LINK_CAPABILITIES).toSorted()).toEqual(
    [...CASE_LAW_JURISDICTIONS].toSorted(),
  );
  for (const country of CASE_LAW_JURISDICTIONS) {
    const capability = PROVISION_LINK_CAPABILITIES[country];
    if (capability.type === "supported") {
      for (const language of capability.languages) {
        expect(provisionLinkCapability(country, language)).toEqual(capability);
      }
      expect(provisionLinkCapability(country, "zz")).toEqual({
        type: "notSupportedYet",
        reason: "language_not_supported",
      });
    } else {
      expect(provisionLinkCapability(country, "en")).toEqual(capability);
    }
  }
});

test("unknown jurisdiction has an explicit refusal", () => {
  expect(provisionLinkCapability("ZZZ", "zz")).toEqual({
    type: "notSupportedYet",
    reason: "unknown_jurisdiction",
  });
});

test("only a wholly read scope is tracked", () => {
  const unread = CASE_LAW_JURISDICTIONS.filter(
    (country) => PROVISION_LINK_CAPABILITIES[country].type !== "supported",
  );
  expect(provisionLinkTracking(PROVISION_LINK_COUNTRIES)).toBe("tracked");
  expect(provisionLinkTracking(CASE_LAW_JURISDICTIONS)).toBe("partly_tracked");
  expect(provisionLinkTracking(unread)).toBe("not_tracked");
  expect(provisionLinkTracking([])).toBe("not_tracked");
});
