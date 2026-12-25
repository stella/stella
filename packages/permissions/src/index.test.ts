import { describe, expect, test } from "bun:test";

import {
  assignableRoles,
  BILLING_MATTER_READ_PERMISSION,
  isInternalMemberRole,
  isOrganizationManagementRole,
  memberHasPermissions,
  ORGANIZATION_MANAGEMENT_ROLES,
  RATE_CARD_READ_PERMISSION,
  roles,
  withBillingRead,
} from "./index";

// Which role holds which right is stated once, in role-grants.test.ts.

const ROLE_NAMES = ["owner", "admin", "member", "intern", "external"] as const;

describe("organization management roles", () => {
  test("are exactly the roles holding the management grants", () => {
    const holdersOfManagementGrants = ROLE_NAMES.filter(
      (role) =>
        roles[role].authorize({ organizationSettings: ["update"] }).success,
    );

    expect(holdersOfManagementGrants.toSorted()).toEqual(
      ORGANIZATION_MANAGEMENT_ROLES.toSorted(),
    );
    for (const role of ROLE_NAMES) {
      expect(isOrganizationManagementRole(role)).toBe(
        holdersOfManagementGrants.some((holder) => holder === role),
      );
    }
    expect(isOrganizationManagementRole("superuser")).toBe(false);
  });
});

describe("memberHasPermissions", () => {
  test("billingAccess grants billing read without widening other privileges or mutating role statements", () => {
    for (const role of ROLE_NAMES) {
      const beforeStatements = structuredClone(roles[role].statements);

      expect(
        memberHasPermissions({
          role,
          billingAccess: true,
          permissions: { billing: ["read"] },
        }),
      ).toBe(true);

      // Granting billingAccess must never widen rate, invoice, or org-admin powers.
      expect(
        memberHasPermissions({
          role,
          billingAccess: true,
          permissions: { rate: ["read"] },
        }),
      ).toBe(roles[role].authorize({ rate: ["read"] }).success);
      expect(
        memberHasPermissions({
          role,
          billingAccess: true,
          permissions: { invoice: ["create"] },
        }),
      ).toBe(roles[role].authorize({ invoice: ["create"] }).success);
      expect(
        memberHasPermissions({
          role,
          billingAccess: true,
          permissions: { legalHold: ["place"] },
        }),
      ).toBe(roles[role].authorize({ legalHold: ["place"] }).success);

      // Base role statements remain unmutated after billingAccess evaluation.
      expect(roles[role].statements).toEqual(beforeStatements);
      expect(
        memberHasPermissions({
          role,
          billingAccess: false,
          permissions: { billing: ["read"] },
        }),
      ).toBe(roles[role].authorize({ billing: ["read"] }).success);
    }
  });
});

describe("assignableRoles", () => {
  test("owner can assign every role, admin cannot assign owner, and non-management assigns none", () => {
    expect(assignableRoles("owner")).toEqual([...ROLE_NAMES]);
    expect(assignableRoles("admin")).toEqual([
      "admin",
      "member",
      "intern",
      "external",
    ]);
    for (const role of ["member", "intern", "external"] as const) {
      expect(assignableRoles(role)).toEqual([]);
    }
  });
});

describe("withBillingRead", () => {
  test("requires billing and workspace read while preserving and deduplicating workspace actions", () => {
    expect(BILLING_MATTER_READ_PERMISSION).toEqual({
      billing: ["read"],
      workspace: ["read"],
    });
    expect(
      withBillingRead({ workspace: ["update", "read"], invoice: ["create"] }),
    ).toEqual({
      billing: ["read"],
      workspace: ["read", "update"],
      invoice: ["create"],
    });
  });

  test("adds the matter read right when the caller did not ask for it", () => {
    expect(withBillingRead({ invoice: ["create"] })).toEqual({
      billing: ["read"],
      workspace: ["read"],
      invoice: ["create"],
    });
    expect(withBillingRead({ workspace: ["update"] })).toEqual({
      billing: ["read"],
      workspace: ["read", "update"],
    });
  });

  test("a rate card shows money, so reading it needs all three rights", () => {
    expect(RATE_CARD_READ_PERMISSION).toEqual({
      rate: ["read"],
      billing: ["read"],
      workspace: ["read"],
    });
  });
});

describe("isInternalMemberRole", () => {
  test("accepts every role but external and rejects unknown values", () => {
    expect(ROLE_NAMES.filter(isInternalMemberRole)).toEqual([
      "owner",
      "admin",
      "member",
      "intern",
    ]);
    expect(isInternalMemberRole("")).toBe(false);
    expect(isInternalMemberRole("constructor")).toBe(false);
  });
});
