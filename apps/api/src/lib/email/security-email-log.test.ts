import { describe, expect, test } from "bun:test";

import {
  securityEmailKindForAlert,
  securityEmailOutcomeFromSend,
} from "./security-email-log";

describe("securityEmailKindForAlert", () => {
  test("maps every security alert event to its persisted log kind", () => {
    expect(securityEmailKindForAlert({ type: "two-factor-enabled" })).toBe(
      "two_factor_enabled",
    );
    expect(securityEmailKindForAlert({ type: "two-factor-disabled" })).toBe(
      "two_factor_disabled",
    );
    expect(
      securityEmailKindForAlert({
        type: "two-factor-backup-codes-regenerated",
      }),
    ).toBe("two_factor_backup_codes_regenerated");
    expect(securityEmailKindForAlert({ type: "sign-in-method-unlinked" })).toBe(
      "sign_in_method_unlinked",
    );
    expect(
      securityEmailKindForAlert({
        type: "organization-role-elevated",
        organizationName: "Northbridge Legal LLP",
        role: "owner",
      }),
    ).toBe("organization_role_elevated");
  });
});

describe("securityEmailOutcomeFromSend", () => {
  test("maps transport outcomes truthfully and retains providerMessageId only for accepted sends", () => {
    expect(
      securityEmailOutcomeFromSend({
        type: "accepted",
        providerMessageId: "ses-msg-123",
      }),
    ).toEqual({
      outcome: "accepted",
      providerMessageId: "ses-msg-123",
    });

    expect(
      securityEmailOutcomeFromSend({ type: "accepted_untracked" }),
    ).toEqual({
      outcome: "accepted_untracked",
      providerMessageId: null,
    });

    expect(securityEmailOutcomeFromSend({ type: "skipped" })).toEqual({
      outcome: "skipped",
      providerMessageId: null,
    });
  });
});
