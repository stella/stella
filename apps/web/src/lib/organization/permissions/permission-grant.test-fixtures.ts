import { panic } from "better-result";

import type { PermissionInput } from "@stll/permissions";

import { permissionGrantFor } from "@/lib/organization/permissions/permission-grant";
import type { PermissionGrant } from "@/lib/organization/permissions/permission-grant";

/** The grant the organization's owner gets, for a test that is about something else. */
export const ownerGrant = <const P extends PermissionInput>(
  permissions: P,
): PermissionGrant<P> =>
  permissionGrantFor({ role: "owner", billingAccess: false, permissions }) ??
  panic("An owner holds every permission");
