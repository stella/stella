import * as v from "valibot";

import { DAY_IN_MS } from "@stll/time";

const DAY_IN_SECONDS = DAY_IN_MS / 1000;
export const SESSION_ABSOLUTE_AGE_SECONDS = 90 * DAY_IN_SECONDS;

const sessionSeconds = v.pipe(
  v.string(),
  v.digits(),
  v.toNumber(),
  v.integer(),
  v.minValue(1),
  v.maxValue(SESSION_ABSOLUTE_AGE_SECONDS),
);

export const webSessionSchema = v.object({
  SESSION_LIFETIME_SECONDS: v.optional(
    sessionSeconds,
    String(7 * DAY_IN_SECONDS),
  ),
  SESSION_UPDATE_AGE_SECONDS: v.optional(
    sessionSeconds,
    String(DAY_IN_SECONDS),
  ),
});

export type WebSessionEnvironment = v.InferOutput<typeof webSessionSchema>;

export const webSessionPolicy = ({
  SESSION_LIFETIME_SECONDS: expiresIn,
  SESSION_UPDATE_AGE_SECONDS: updateAge,
}: WebSessionEnvironment) => ({
  timing: { expiresIn, updateAge },
  // A cached read skips renewal. Never cache through the entire renewal window.
  cacheMaxAge: Math.min(60, updateAge, expiresIn - updateAge),
});
