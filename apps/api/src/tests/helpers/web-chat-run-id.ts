import { Temporal } from "@stll/time";

/**
 * A run id as the web client's AG-UI client makes one (`run-<ms>-<random>`).
 * It is no UUID: a request a test sends as the web page does carries this, so
 * a read that takes it for the id of a stored run fails.
 */
export const webChatRunId = (): string =>
  `run-${String(Temporal.Now.instant().epochMilliseconds)}-${Bun.randomUUIDv7().slice(-6)}`;
