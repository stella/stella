import * as v from "valibot";

import { RESOURCE_TYPE } from "@stll/api-contract";
import {
  MAX_ORGANIZATION_GROUP_NAME_LENGTH,
  ORGANIZATION_GROUP_ERROR,
} from "@stll/api-contract/organization-groups";
import { normalizeUnicode } from "@stll/text-normalize";

import type { SafeDbError } from "@/api/db/safe-db";
import { ACCOUNT_ACCESS } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import {
  authProviderIdSchema,
  displayNameSchema,
  resourceIdSchema,
} from "@/api/lib/custom-schema";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { isPgConstraintError, PG_ERROR } from "@/api/lib/pg-error";
import { organizationResourceSetUpdates } from "@/api/lib/resource-set-realtime";

export const groupWrite = {
  effect: "write",
  permissions: { organizationGroup: ["update"] },
  realtime: organizationResourceSetUpdates(RESOURCE_TYPE.ORGANIZATION),
  accountAccess: ACCOUNT_ACCESS.standard,
  aggregateMutation: {
    type: "independent",
    reason:
      "Each change affects one group or one membership. Organization-scoped foreign keys and unique indexes enforce membership and name uniqueness atomically.",
  },
} satisfies Omit<HandlerConfig, "description" | "mcp" | "contract">;

const groupId = resourceIdSchema("organizationGroup");
export const groupParams = v.strictObject({ groupId });
export const membershipParams = v.strictObject({
  groupId,
  userId: authProviderIdSchema,
});
export const groupBody = v.strictObject({
  name: v.pipe(
    displayNameSchema({ maxLength: MAX_ORGANIZATION_GROUP_NAME_LENGTH }),
    v.trim(),
    v.minLength(1),
  ),
  description: v.optional(
    v.nullable(v.pipe(v.string(), v.trim(), v.maxLength(2000))),
  ),
});

export const groupFields = ({
  name,
  description,
}: v.InferOutput<typeof groupBody>) => ({
  name,
  nameKey: normalizeUnicode(name, "NFC").toLowerCase(),
  description,
});

export const groupWriteError = (error: SafeDbError) =>
  isPgConstraintError(
    error,
    PG_ERROR.UNIQUE_VIOLATION,
    "organization_groups_org_name_uidx",
  )
    ? new HandlerError({
        status: 409,
        code: ORGANIZATION_GROUP_ERROR.nameTaken,
        message: "This group name is already in use. Choose another name.",
      })
    : error;

export const groupNotFound = () =>
  new HandlerError({
    status: 404,
    code: ORGANIZATION_GROUP_ERROR.notFound,
    message:
      "Group not found. List the organization's groups and choose a current group.",
  });
