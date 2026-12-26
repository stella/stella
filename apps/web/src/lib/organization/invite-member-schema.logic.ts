import * as v from "valibot";

import type { OrganizationRoleName } from "@stll/auth-model";
import { assignableRoles } from "@stll/permissions";

import { emailSchema } from "@/lib/schema";

// Apart from the role policy (`role-assignment.logic`), which loading views
// read and which therefore reaches no form library.
export const inviteMemberSchema = (
  actorRole: OrganizationRoleName | undefined,
  invalidEmail: string,
) =>
  v.strictObject({
    email: emailSchema(invalidEmail),
    role: v.picklist(actorRole === undefined ? [] : assignableRoles(actorRole)),
  });
