import { describe, expect, test } from "bun:test";

import type { SecurityAlertEvent } from "@stll/transactional/emails/account-security-alert";

import {
  dispatchAccountSecurityAlert,
  organizationRoleElevationAlertEvent,
  twoFactorCompletionAlertEvent,
} from "./account-security-alert";

describe("twoFactorCompletionAlertEvent", () => {
  test("maps two-factor mutation paths to their completion alert events", () => {
    expect(twoFactorCompletionAlertEvent("/two-factor/enable")).toEqual({
      type: "two-factor-enabled",
    });
    expect(twoFactorCompletionAlertEvent("/two-factor/disable")).toEqual({
      type: "two-factor-disabled",
    });
    expect(
      twoFactorCompletionAlertEvent("/two-factor/generate-backup-codes"),
    ).toEqual({
      type: "two-factor-backup-codes-regenerated",
    });
    expect(
      twoFactorCompletionAlertEvent("/two-factor/get-totp-uri"),
    ).toBeNull();
    expect(twoFactorCompletionAlertEvent("/two-factor/verify-totp")).toBeNull();
    expect(twoFactorCompletionAlertEvent(undefined)).toBeNull();
  });
});

describe("organizationRoleElevationAlertEvent", () => {
  test("emits an alert when elevated to owner or admin", () => {
    expect(
      organizationRoleElevationAlertEvent({
        organizationName: "Northbridge Legal LLP",
        previousRole: "member",
        newRole: "admin",
      }),
    ).toEqual({
      type: "organization-role-elevated",
      organizationName: "Northbridge Legal LLP",
      role: "admin",
    });

    expect(
      organizationRoleElevationAlertEvent({
        organizationName: "Northbridge Legal LLP",
        previousRole: "admin",
        newRole: "owner",
      }),
    ).toEqual({
      type: "organization-role-elevated",
      organizationName: "Northbridge Legal LLP",
      role: "owner",
    });
  });

  test("ignores unchanged roles and non-elevated roles", () => {
    expect(
      organizationRoleElevationAlertEvent({
        organizationName: "Northbridge Legal LLP",
        previousRole: "owner",
        newRole: "owner",
      }),
    ).toBeNull();

    expect(
      organizationRoleElevationAlertEvent({
        organizationName: "Northbridge Legal LLP",
        previousRole: "admin",
        newRole: "member",
      }),
    ).toBeNull();
  });
});

describe("dispatchAccountSecurityAlert", () => {
  test("sends when transactional email is configured outside local dev", () => {
    const sent: { email: string; event: SecurityAlertEvent }[] = [];
    dispatchAccountSecurityAlert({
      email: "lawyer@example.com",
      event: { type: "sign-in-method-unlinked" },
      dependencies: {
        isLocalDev: () => false,
        isTransactionalEmailConfigured: () => true,
        sendAlert: (email, event) => {
          sent.push({ email, event });
        },
      },
    });
    expect(sent).toEqual([
      {
        email: "lawyer@example.com",
        event: { type: "sign-in-method-unlinked" },
      },
    ]);
  });

  test("skips in local dev, when email is unconfigured, or when event/email is absent", () => {
    const sent: { email: string; event: SecurityAlertEvent }[] = [];
    const sendAlert = (email: string, event: SecurityAlertEvent) => {
      sent.push({ email, event });
    };

    dispatchAccountSecurityAlert({
      email: "lawyer@example.com",
      event: { type: "two-factor-disabled" },
      dependencies: {
        isLocalDev: () => true,
        isTransactionalEmailConfigured: () => true,
        sendAlert,
      },
    });
    dispatchAccountSecurityAlert({
      email: "lawyer@example.com",
      event: { type: "two-factor-disabled" },
      dependencies: {
        isLocalDev: () => false,
        isTransactionalEmailConfigured: () => false,
        sendAlert,
      },
    });
    dispatchAccountSecurityAlert({
      email: null,
      event: { type: "two-factor-disabled" },
      dependencies: {
        isLocalDev: () => false,
        isTransactionalEmailConfigured: () => true,
        sendAlert,
      },
    });
    dispatchAccountSecurityAlert({
      email: "lawyer@example.com",
      event: null,
      dependencies: {
        isLocalDev: () => false,
        isTransactionalEmailConfigured: () => true,
        sendAlert,
      },
    });

    expect(sent).toEqual([]);
  });
});
