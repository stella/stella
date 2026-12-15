import { RESOURCE_TYPE } from "@stll/api-contract";

import { organizationResourceSetUpdates } from "@/api/lib/resource-set-realtime";

export const MEMORY_RESOURCE_SET_UPDATES = organizationResourceSetUpdates(
  RESOURCE_TYPE.AI_MEMORY,
);
