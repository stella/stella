import { describe, expect, test } from "bun:test";

import type { OrganizationRoleName } from "@stll/auth-model";

import { roles } from "./index";
import { roleAllows, roleGrantsAction, type statements } from "./role-grants";

/** Each role holds every right of the roles before it. */
const ROLES_BY_REACH = [
  "external",
  "intern",
  "member",
  "admin",
  "owner",
] as const satisfies readonly OrganizationRoleName[];

type LowestRoleByRight = {
  [Resource in keyof typeof statements]: Record<
    (typeof statements)[Resource][number],
    OrganizationRoleName
  >;
};

/**
 * The access policy, stated a second time on purpose: the least privileged
 * role that holds each right. `ROLE_GRANTS` is the only other place it is
 * written, and every client and the server read that one, so comparing them
 * with each other cannot notice a wrong grant. A new right does not compile
 * until it is placed here.
 */
const LOWEST_ROLE_WITH = {
  organization: { update: "admin", delete: "owner" },
  member: { create: "admin", update: "admin", delete: "admin" },
  invitation: { create: "admin", cancel: "admin" },
  team: { create: "admin", update: "admin", delete: "admin" },
  ac: { create: "admin", read: "member", update: "admin", delete: "admin" },
  legalHold: { place: "admin", release: "admin" },
  workspace: {
    read: "external",
    create: "member",
    update: "member",
    delete: "member",
  },
  contact: { create: "member", update: "member", delete: "member" },
  invoice: { create: "member", update: "member", delete: "member" },
  // An intern generates documents from templates without authoring them.
  template: {
    use: "intern",
    create: "member",
    update: "member",
    delete: "member",
  },
  styleSet: {
    use: "intern",
    create: "member",
    update: "member",
    delete: "member",
  },
  clause: { create: "member", update: "member", delete: "member" },
  libraryWork: { create: "member", update: "member", delete: "member" },
  entity: { create: "member", update: "member", delete: "member" },
  timeEntry: {
    read: "intern",
    create: "intern",
    update: "intern",
    delete: "member",
    approve: "admin",
  },
  expense: {
    create: "intern",
    update: "intern",
    delete: "member",
    approve: "admin",
  },
  view: { create: "member", update: "member", delete: "member" },
  property: { create: "member", update: "member", delete: "member" },
  playbook: {
    create: "member",
    update: "member",
    delete: "member",
    apply: "member",
    approve: "admin",
  },
  flow: {
    create: "member",
    update: "member",
    delete: "member",
    run: "member",
    review: "member",
  },
  signal: { create: "external", resolve: "member", triage: "member" },
  billingCode: { create: "member", update: "member", delete: "member" },
  rate: { read: "admin", create: "admin", update: "admin", delete: "admin" },
  billing: { read: "admin" },
  chat: { create: "intern", update: "intern", delete: "intern" },
  organizationSettings: { update: "admin" },
  organizationGroup: { read: "external", update: "admin" },
  auditLog: { read: "admin" },
  dataExport: { create: "admin", read: "admin" },
  agentSkill: {
    create: "member",
    update: "member",
    delete: "member",
    propose: "member",
    comment: "member",
  },
  firmMemory: { create: "admin", update: "admin" },
  // Every run spends AI budget.
  caseLawResearch: {
    create: "member",
    update: "member",
    delete: "member",
    run: "member",
  },
  // The caller's own work: everyone but an external collaborator keeps it.
  legalReaderAnnotation: {
    create: "intern",
    update: "intern",
    delete: "intern",
  },
  savedSearch: { create: "intern", update: "intern", delete: "intern" },
  integration: { create: "intern", update: "intern", delete: "intern" },
  // Everyone who can open a task may answer on it.
  comment: { create: "external", update: "external", delete: "external" },
  // Private traces of the caller's own reading and speech: no role is refused.
  searchHistory: { read: "external", create: "external", delete: "external" },
  dictationLearnedFix: {
    read: "external",
    update: "external",
    delete: "external",
  },
  // A check searches matters beyond the runner's own.
  conflictCheck: { run: "member", review: "admin" },
} as const satisfies LowestRoleByRight;

describe("role grants", () => {
  test.each(ROLES_BY_REACH)(
    "%s holds exactly the rights the policy gives it, in the clients and on the server",
    (role) => {
      const reach = ROLES_BY_REACH.indexOf(role);
      const expected: string[] = [];
      const offeredByClients: string[] = [];
      for (const [resource, rights] of Object.entries(LOWEST_ROLE_WITH)) {
        for (const [action, lowest] of Object.entries(rights)) {
          if (ROLES_BY_REACH.indexOf(lowest) <= reach) {
            expected.push(`${resource}.${action}`);
          }
          if (roleGrantsAction(role, resource, action)) {
            offeredByClients.push(`${resource}.${action}`);
          }
        }
      }
      const allowedByServer = Object.entries(roles[role].statements).flatMap(
        ([resource, actions]) =>
          actions.map((action) => `${resource}.${action}`),
      );

      expect(offeredByClients).toEqual(expected);
      expect(allowedByServer.toSorted()).toEqual(expected.toSorted());
    },
  );
});

describe("roleAllows", () => {
  test("grants a set only when every action in it is granted", () => {
    expect(roleAllows("member", { entity: ["create", "update"] })).toBe(true);
    expect(roleAllows("intern", { chat: ["create"], entity: ["update"] })).toBe(
      false,
    );
    expect(roleAllows("member", { timeEntry: ["update", "approve"] })).toBe(
      false,
    );
  });

  test("grants nothing to a role it does not know", () => {
    for (const role of ["", "constructor", "superuser"]) {
      expect(roleAllows(role, { workspace: ["read"] })).toBe(false);
      expect(roleGrantsAction(role, "workspace", "read")).toBe(false);
    }
  });

  test("rejects prototype property names as resources or actions", () => {
    expect(roleGrantsAction("owner", "constructor", "toString")).toBe(false);
    expect(roleGrantsAction("owner", "__proto__", "toString")).toBe(false);
    expect(roleGrantsAction("owner", "workspace", "toString")).toBe(false);
  });
});
