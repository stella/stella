import * as v from "valibot";

import { DESKTOP_RUNNER_MAX_BACKGROUND_TASKS } from "./desktop-runner";

/**
 * Whether the work can be stopped, and how a stop the member asked for goes.
 *
 * - `unavailable`: nothing runs, or the computer's app takes no such stop.
 * - `available`: it can be stopped.
 * - `stopping`: asked for; the computer has not said yet that it ended.
 * - `failed`: the computer did not say so in time. It can be asked again.
 * - `undelivered`: the computer went away before it said so. The count is
 *   the last one it reported.
 */
export const CHAT_BACKGROUND_STOP_STATUSES = [
  "unavailable",
  "available",
  "stopping",
  "failed",
  "undelivered",
] as const;
export type ChatBackgroundStopStatus =
  (typeof CHAT_BACKGROUND_STOP_STATUSES)[number];

/**
 * How long a computer has to say that the work it was asked to stop ended;
 * after that a stop reads `failed` or `undelivered`. Longer than ending it takes
 * there at worst: asking each task, then the process, then its tree, five
 * seconds each.
 */
export const CHAT_BACKGROUND_STOP_CONFIRM_MS = 30_000;

/**
 * What a chat's agent left running in the background on the member's
 * computer after its last turn, while the chat waits for its next one:
 * `GET /chat/threads/:threadId/background-tasks`, and the answer to
 * `POST /chat/threads/:threadId/background-tasks/stop`. Only a connected
 * computer's count holds; one that went away shows none, unless it still owes
 * the answer to a stop.
 */
export const chatBackgroundTasksSchema = v.object({
  count: v.pipe(
    v.number(),
    v.integer(),
    v.minValue(0),
    v.maxValue(DESKTOP_RUNNER_MAX_BACKGROUND_TASKS),
  ),
  stop: v.picklist(CHAT_BACKGROUND_STOP_STATUSES),
});
export type ChatBackgroundTasks = v.InferOutput<
  typeof chatBackgroundTasksSchema
>;
