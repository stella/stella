import {
  describeMaintenanceLaneHolder,
  LANE_HOLDER_UNKNOWN,
  type LaneHolderReading,
} from "@/api/lib/case-law/maintenance-lane";

const MINUTE_MS = 60_000;

/** How long a removal waits behind another pass before it says so and ends. */
export const REMOVAL_LANE_WAIT_MS = 10 * MINUTE_MS;

type RemovalLaneRefusalOptions = {
  decisionId: string;
  holder: LaneHolderReading;
};

/** What an operator reads when a removal did not get its turn. */
export const removalLaneRefusal = ({
  decisionId,
  holder,
}: RemovalLaneRefusalOptions): string => {
  const unchanged = `Decision ${decisionId} was not redacted: nothing was hidden or erased.`;
  const held = `The case-law maintenance lane was held for ${REMOVAL_LANE_WAIT_MS / MINUTE_MS} minutes`;
  if (holder === null) {
    return `${unchanged} ${held} and is free again. Run this command again.`;
  }
  if (holder === LANE_HOLDER_UNKNOWN) {
    return `${unchanged} ${held}; the holder could not be read. Run this command again, or look at the lane.`;
  }
  return `${unchanged} ${held}, last by ${describeMaintenanceLaneHolder(holder)}. Stop that pass, then run this command again.`;
};
