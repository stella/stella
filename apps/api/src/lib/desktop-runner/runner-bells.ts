import { envBase } from "@/api/env-base";
import {
  createLocalDoorbell,
  createLocalRunBell,
  createRedisDoorbell,
  createRedisRunBell,
  type DesktopRunnerDoorbell,
  type DesktopRunnerRunBell,
} from "@/api/lib/desktop-runner/doorbell";
import { createRedisClient } from "@/api/lib/redis-client";

let doorbell: DesktopRunnerDoorbell | null = null;
/**
 * This process's way to nudge the task that holds a socket. Without Redis the
 * API runs as one task, so rings never leave the process.
 */
export const getRunnerDoorbell = () =>
  (doorbell ??=
    envBase.REDIS_URL === undefined
      ? createLocalDoorbell()
      : createRedisDoorbell({ createClient: createRedisClient }));

let runBell: DesktopRunnerRunBell | null = null;
/**
 * This process's way to wake a run's readers, which may sit on any task;
 * without Redis there is only this one.
 */
export const getRunnerRunBell = () =>
  (runBell ??=
    envBase.REDIS_URL === undefined
      ? createLocalRunBell()
      : createRedisRunBell({ createClient: createRedisClient }));
