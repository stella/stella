import * as v from "valibot";

import { legislationWindowEnd } from "@stll/api-contract/legislation-expression";

import { APP_PROVISION_HISTORY_SCHEMA } from "../shared/generated/contracts";

export const parseStatuteTimelineHistory = (payload: unknown) => {
  const parsed = v.safeParse(APP_PROVISION_HISTORY_SCHEMA, payload);
  if (!parsed.success) {
    return undefined;
  }
  return {
    ...parsed.output,
    items: parsed.output.items.map((item) => ({
      ...item,
      windowEnd: legislationWindowEnd({
        ...item,
        claimCutoff: item.windowEnd?.on ?? null,
      }),
    })),
  };
};

export type StatuteTimelineHistory = NonNullable<
  ReturnType<typeof parseStatuteTimelineHistory>
>;
export type ProvisionVersion = StatuteTimelineHistory["items"][number];
