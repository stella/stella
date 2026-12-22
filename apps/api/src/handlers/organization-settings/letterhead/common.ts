import * as v from "valibot";

import { RESOURCE_TYPE } from "@stll/api-contract";

import { organizationResourceSetUpdates } from "@/api/lib/resource-set-realtime";

export const revisionSchema = v.pipe(
  v.string(),
  v.minLength(1),
  v.maxLength(64),
);
export const letterheadUpdates = organizationResourceSetUpdates(
  RESOURCE_TYPE.ORGANIZATION,
);
