import { Result } from "better-result";
import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import { roles, statements } from "@stll/permissions";
import type { PermissionInput } from "@stll/permissions";
import { assertProperty } from "@stll/property-testing";

import { createHttpApp } from "@/api/http/app";
import { routes } from "@/api/http/route";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import { AUTH_REJECTION_BODY } from "@/api/lib/auth";
import { isMemberRole } from "@/api/lib/member-roles";
import type { MemberRole } from "@/api/lib/member-roles";
import {
  authorizedMemberRole,
  credentialPermissionsForContext,
  grantsPermissions,
  hasManagementPermission,
  hasMemberPermission,
  readAuthorizedMemberRole,
  sessionMemberRole,
  withCurrentMemberRole,
} from "@/api/lib/permission-authorization";
import { serveForTest } from "@/api/tests/helpers/test-server";

const MEMBER_ROLES = Object.keys(roles).filter(isMemberRole);

type ResourceActions = Record<string, readonly string[]>;
const STATEMENTS: ResourceActions = statements;
const RESOURCES = Object.keys(STATEMENTS);

/** A random permission set over the real statement table, possibly empty. */
const permissionSet = fc
  .array(
    fc
      .constantFrom(...RESOURCES)
      .chain((resource) =>
        fc
          .subarray([...(STATEMENTS[resource] ?? [])], { minLength: 1 })
          .map((actions) => [resource, actions] as const),
      ),
    { maxLength: 6 },
  )
  .map((pairs): ResourceActions => Object.fromEntries(pairs));

/** One requested resource with a non-empty action subset. */
const requested = fc
  .constantFrom(...RESOURCES)
  .chain((resource) =>
    fc
      .subarray([...(STATEMENTS[resource] ?? [])], { minLength: 1 })
      .map((actions) => ({ [resource]: actions })),
  );

// Generated sets come from the statement table itself, so every one is a
// valid permission input; the guard only proves that to the compiler.
const isPermissionInput = (
  candidate: ResourceActions,
): candidate is PermissionInput =>
  Object.entries(candidate).every(([resource, actions]) =>
    actions.every((action) => STATEMENTS[resource]?.includes(action) ?? false),
  );

const toPermissionInput = (value: ResourceActions): PermissionInput => {
  if (!isPermissionInput(value)) {
    throw new TypeError("generated set is not a permission input");
  }
  return value;
};

// The oracle: the role table for the role half, and a plain subset check over
// the request for the credential half.
const roleGrants = (role: MemberRole, request: ResourceActions): boolean =>
  roles[role].authorize(toPermissionInput(request)).success;
const subsetOf = (granted: ResourceActions, request: ResourceActions) =>
  Object.entries(request).every(([resource, actions]) =>
    actions.every(
      (action) =>
        (Object.hasOwn(granted, resource)
          ? granted[resource]
          : undefined
        )?.includes(action) ?? false,
    ),
  );

const individualActions = Object.entries(STATEMENTS).flatMap(
  ([resource, actions]) =>
    actions.map((action) => ({
      resource,
      action,
      request: toPermissionInput({ [resource]: [action] }),
      other:
        resource === "workspace"
          ? toPermissionInput({ chat: ["create"] })
          : toPermissionInput({ workspace: ["read"] }),
    })),
);
const currentMemberships = MEMBER_ROLES.flatMap((role) =>
  [false, true].map((billingAccess) => ({ role, billingAccess })),
);

describe("permission authorization", () => {
  test("reads only a known member role with a credential from request context", () => {
    const contextWithInheritedMemberRole: object = Object.create({
      memberRole: sessionMemberRole("owner"),
    });
    const memberRoleWithInheritedRole: object = Object.create({
      role: "owner",
      credential: { type: "session" },
    });

    const sessionOwner = sessionMemberRole("owner");
    expect(readAuthorizedMemberRole({ memberRole: sessionOwner })).toBe(
      sessionOwner,
    );
    expect(readAuthorizedMemberRole({})).toBeNull();
    expect(readAuthorizedMemberRole({ memberRole: null })).toBeNull();
    expect(readAuthorizedMemberRole(contextWithInheritedMemberRole)).toBeNull();
    expect(
      readAuthorizedMemberRole({ memberRole: memberRoleWithInheritedRole }),
    ).toBeNull();
    for (const role of ["custom", "constructor"]) {
      expect(
        readAuthorizedMemberRole({
          memberRole: { role, credential: { type: "session" } },
        }),
      ).toBeNull();
    }
  });

  test("refuses a context whose credential is missing or unknown", () => {
    // A context built without the credential must not read as the role's full
    // authority.
    expect(
      readAuthorizedMemberRole({ memberRole: { role: "owner" } }),
    ).toBeNull();
    expect(
      readAuthorizedMemberRole({
        memberRole: { role: "owner", credential: { type: "machine" } },
      }),
    ).toBeNull();
    expect(
      readAuthorizedMemberRole({
        memberRole: { role: "owner", credential: { type: "attenuated" } },
      }),
    ).toBeNull();
    const authority = authorizedMemberRole({
      role: "owner",
      credential: { type: "attenuated", permissions: { view: ["create"] } },
    });
    expect(readAuthorizedMemberRole({ memberRole: authority })).toBe(authority);
  });

  test("authorizes a session from the local role map", () => {
    expect(
      hasMemberPermission(sessionMemberRole("owner"), {
        organization: ["delete"],
      }),
    ).toBe(true);
    expect(
      hasMemberPermission(sessionMemberRole("member"), {
        organization: ["delete"],
      }),
    ).toBe(false);
    expect(
      hasMemberPermission(sessionMemberRole("external"), {
        workspace: ["read"],
      }),
    ).toBe(true);
  });

  test("request and tool contexts own separate copies of the grant", () => {
    const permissions = toPermissionInput({ entity: ["create"] });
    const data = {
      role: "member",
      credential: { type: "attenuated", permissions },
    } satisfies Parameters<typeof authorizedMemberRole>[0];
    const authority = authorizedMemberRole(data);
    permissions.entity?.push("delete");
    data.credential.permissions = { entity: ["update"] };
    const exported = credentialPermissionsForContext(authority);
    expect(exported).toEqual({ entity: ["create"] });
    exported?.entity?.push("update");
    expect(credentialPermissionsForContext(authority)).toEqual({
      entity: ["create"],
    });
    expect(hasMemberPermission(authority, { entity: ["create"] })).toBe(true);
    expect(hasMemberPermission(authority, { entity: ["update"] })).toBe(false);
    expect(hasMemberPermission(authority, { entity: ["delete"] })).toBe(false);
  });

  test.each(MEMBER_ROLES)(
    "rechecks every action after a role change from %s without widening the credential",
    (previous) => {
      for (const { resource, action, request, other } of individualActions) {
        for (const granted of [true, false]) {
          const authority = authorizedMemberRole({
            role: previous,
            billingAccess: true,
            credential: {
              type: "attenuated",
              permissions: granted ? request : other,
            },
          });
          for (const { role, billingAccess } of currentMemberships) {
            const current = withCurrentMemberRole({
              authority,
              role,
              billingAccess,
            });
            const expected =
              granted &&
              (roleGrants(role, request) ||
                (billingAccess && resource === "billing" && action === "read"));
            expect(
              hasMemberPermission(current, request),
              `${role} ${resource}.${action} billing=${billingAccess} grant=${granted}`,
            ).toBe(expected);
          }
        }
      }
    },
  );

  test("a session spends exactly its role", async () => {
    await assertProperty(
      "a session spends exactly its role",
      fc.property(
        fc.constantFrom(...MEMBER_ROLES),
        requested,
        (role, request) => {
          expect(
            hasMemberPermission(
              sessionMemberRole(role),
              toPermissionInput(request),
            ),
          ).toBe(roleGrants(role, request));
        },
      ),
    );
  });

  test("an attenuated credential spends what both its role and its set grant", async () => {
    await assertProperty(
      "an attenuated credential spends what both its role and its set grant",
      fc.property(
        fc.constantFrom(...MEMBER_ROLES),
        permissionSet,
        requested,
        (role, granted, request) => {
          const authority = authorizedMemberRole({
            role,
            credential: {
              type: "attenuated",
              permissions: toPermissionInput(granted),
            },
          });
          const input = toPermissionInput(request);

          expect(hasMemberPermission(authority, input)).toBe(
            roleGrants(role, request) && subsetOf(granted, request),
          );
          expect(grantsPermissions(toPermissionInput(granted), input)).toBe(
            subsetOf(granted, request),
          );
        },
      ),
    );
  });

  test("management overrides need the role and the permission they spend", () => {
    const view = { view: ["create"] } satisfies PermissionInput;
    const update = { agentSkill: ["update"] } satisfies PermissionInput;
    expect(hasManagementPermission(sessionMemberRole("owner"), update)).toBe(
      true,
    );
    expect(hasManagementPermission(sessionMemberRole("member"), update)).toBe(
      false,
    );
    expect(
      hasManagementPermission(
        authorizedMemberRole({
          role: "owner",
          credential: { type: "attenuated", permissions: view },
        }),
        update,
      ),
    ).toBe(false);
    expect(
      hasManagementPermission(
        authorizedMemberRole({
          role: "admin",
          credential: { type: "attenuated", permissions: update },
        }),
        update,
      ),
    ).toBe(true);
  });

  test("a permission-gated handler authenticates before checking permissions", async () => {
    const protectedRoute = createSafeRootHandler(
      {
        effect: "read",
        contract: "patch",
        accountAccess: ACCOUNT_ACCESS.sandbox,
        permissions: { workspace: ["read"] },
        mcp: { type: "internal", reason: "dev_only" },
      },
      async function* () {
        return Result.ok({ ok: true });
      },
    );
    await using server = serveForTest(
      createHttpApp({
        middleware: [],
        routes: routes({ "/protected": { GET: protectedRoute } }),
      }),
    );

    const response = await server.fetch("http://localhost/protected");

    expect(response.status).toBe(401);
    expect(await response.json()).toEqual(AUTH_REJECTION_BODY[401]);
  });
});
