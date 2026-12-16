import { describe, expect, test } from "bun:test";

import { DEV_QUICK_START_STORAGE } from "@stll/api-contract/browser-storage";

import { parseDevQuickStartAttempt } from "./dev-quick-start-storage";
import { DEV_QUICK_START_PHASE } from "./dev-quick-start.logic";

const STORED_ATTEMPT = {
  completedPhase: DEV_QUICK_START_PHASE.organization,
  identity: {
    email: "dev-quick-start@stella.dev",
    organizationName: "Harvey LAB 018F1F7E",
    organizationSlug: "dev-quick-start-018f1f7e",
    selectionSeed: "018f1f7e-89ab-7def-8123-456789abcdef",
  },
  organizationId: "organization-quick-start",
} as const;

describe("parseDevQuickStartAttempt", () => {
  test("restores the organization-pinned attempt after a tab reload", () => {
    expect(parseDevQuickStartAttempt(JSON.stringify(STORED_ATTEMPT))).toEqual(
      STORED_ATTEMPT,
    );
  });

  test.each([...Object.keys(STORED_ATTEMPT.identity), "organizationId"])(
    "preserves stored field bounds for %s",
    (field) => {
      const max =
        field === "email"
          ? DEV_QUICK_START_STORAGE.emailMaxLength
          : DEV_QUICK_START_STORAGE.fieldMaxLength;
      for (const length of [0, 1, max, max + 1]) {
        const value = "a".repeat(length);
        const attempt =
          field === "organizationId"
            ? { ...STORED_ATTEMPT, organizationId: value }
            : {
                ...STORED_ATTEMPT,
                identity: { ...STORED_ATTEMPT.identity, [field]: value },
              };
        expect(parseDevQuickStartAttempt(JSON.stringify(attempt))).toEqual(
          length === 0 || length > max ? null : attempt,
        );
      }
    },
  );

  test("rejects stale progress without its organization binding", () => {
    const { organizationId: _organizationId, ...staleAttempt } = STORED_ATTEMPT;

    expect(parseDevQuickStartAttempt(JSON.stringify(staleAttempt))).toBeNull();
  });
});
