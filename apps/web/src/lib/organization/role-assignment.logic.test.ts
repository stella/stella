import { describe, expect, test } from "bun:test";

import { ORGANIZATION_ROLE_NAMES } from "@stll/auth-model";
import { assignableRoles } from "@stll/permissions";

import {
  defaultInviteRole,
  hasOrganizationManagementAccess,
  roleAssignmentOptions,
} from "./role-assignment.logic";

describe("membership role control policy", () => {
  for (const actorRole of ORGANIZATION_ROLE_NAMES) {
    test(`${actorRole} sees exactly the shared assignable roles`, () => {
      const expected = [...assignableRoles(actorRole)];
      expect(hasOrganizationManagementAccess(actorRole)).toBe(
        expected.length > 0,
      );
      const options = roleAssignmentOptions(actorRole);
      expect(options.map(({ value }) => value)).toEqual(expected);
      expect(new Set(options.map(({ value }) => value)).size).toBe(
        options.length,
      );
    });
  }

  test("an unresolved actor is offered no role", () => {
    expect(hasOrganizationManagementAccess(undefined)).toBe(false);
    expect(hasOrganizationManagementAccess("unknown")).toBe(false);
    expect(roleAssignmentOptions(undefined)).toEqual([]);
  });
});

describe("default invitation role", () => {
  test("is the standard member for every actor who may assign it", () => {
    for (const actorRole of ORGANIZATION_ROLE_NAMES) {
      const roles = assignableRoles(actorRole);
      if (roles.length > 0) {
        expect(defaultInviteRole(roles)).toBe("member");
      }
    }
  });

  test("falls back to the last role when member is not on offer", () => {
    expect(defaultInviteRole(["admin", "external"])).toBe("external");
    expect(defaultInviteRole([])).toBeUndefined();
  });
});
