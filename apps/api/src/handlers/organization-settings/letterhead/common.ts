import { Result } from "better-result";
import * as v from "valibot";

import { RESOURCE_TYPE } from "@stll/api-contract";
import { isInternalMemberRole } from "@stll/permissions";

import { HandlerError } from "@/api/lib/errors/tagged-errors";
import {
  type AuthorizedMemberRole,
  roleForDisplay,
} from "@/api/lib/permission-authorization";
import { organizationResourceSetUpdates } from "@/api/lib/resource-set-realtime";

export const revisionSchema = v.pipe(
  v.string(),
  v.minLength(1),
  v.maxLength(64),
);
export const letterheadUpdates = organizationResourceSetUpdates(
  RESOURCE_TYPE.ORGANIZATION,
);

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
