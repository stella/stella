import { Result } from "better-result";

import { isInternalMemberRole } from "@stll/permissions";

import { HandlerError } from "@/api/lib/errors/tagged-errors";
import {
  type AuthorizedMemberRole,
  roleForDisplay,
} from "@/api/lib/permission-authorization";
// External collaborators can read assigned matters but not organization stationery.
export const requireInternalMember = (role: AuthorizedMemberRole) =>
  isInternalMemberRole(roleForDisplay(role))
    ? Result.ok(undefined)
    : Result.err(
        new HandlerError({
          status: 403,
          message:
            "Only internal members can read the organization letterhead.",
        }),
      );
