import { describe, expect, test } from "bun:test";
import * as v from "valibot";

import { ORGANIZATION_ROLE_NAMES } from "@stll/auth-model";
import { assignableRoles } from "@stll/permissions";

import { inviteMemberSchema } from "./invite-member-schema.logic";
import {
  defaultInviteRole,
  hasOrganizationManagementAccess,
  roleAssignmentOptions,
} from "./role-assignment.logic";

describe("membership role control policy", () => {
  for (const actorRole of ORGANIZATION_ROLE_NAMES) {
    test(`${actorRole} sees and submits exactly the shared assignable roles`, () => {
      const expected = [...assignableRoles(actorRole)];
      expect(hasOrganizationManagementAccess(actorRole)).toBe(
        expected.length > 0,
      );
      const options = roleAssignmentOptions(actorRole);
      expect(options.map(({ value }) => value)).toEqual(expected);
      expect(new Set(options.map(({ value }) => value)).size).toBe(
        options.length,
      );

      const schema = inviteMemberSchema(actorRole, "Invalid email");
      const accepted = ORGANIZATION_ROLE_NAMES.filter(
        (role) =>
          v.safeParse(schema, { email: "member@example.com", role }).success,
      );
      expect(accepted).toEqual(expected);
      for (const { value: role } of options) {
        expect(v.parse(schema, { email: "member@example.com", role })).toEqual({
          email: "member@example.com",
          role,
        });
      }
      for (const role of [
        "unknown",
        "admin,member",
        ["admin", "member"],
        " owner ",
      ]) {
        expect(
          v.safeParse(schema, { email: "member@example.com", role }).success,
        ).toBe(false);
      }
    });
  }

  test("an unresolved actor cannot offer or submit a role", () => {
    expect(hasOrganizationManagementAccess(undefined)).toBe(false);
    expect(hasOrganizationManagementAccess("unknown")).toBe(false);
    expect(roleAssignmentOptions(undefined)).toEqual([]);
    for (const role of ORGANIZATION_ROLE_NAMES) {
      expect(
        v.safeParse(inviteMemberSchema(undefined, "Invalid email"), {
          email: "member@example.com",
          role,
        }).success,
      ).toBe(false);
    }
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
