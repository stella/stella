import type {
  addPushToStartTokenListener as AddPushToStartTokenListener,
  LiveActivityFactory,
} from "expo-widgets";

import type { TimerActivityProps } from "@stll/api-contract/timer-activity";

/** Live Activities are iOS's; elsewhere there is none to start. */
export const TimerActivity: LiveActivityFactory<TimerActivityProps> | null =
  null;

/** No token ever comes: `expo-widgets` has no native part to load here. */
export const addPushToStartTokenListener: typeof AddPushToStartTokenListener =
  () => ({ remove: () => undefined });
