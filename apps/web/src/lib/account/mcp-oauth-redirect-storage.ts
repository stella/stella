import { Result } from "better-result";
import * as v from "valibot";

import { Temporal } from "@stll/time";

import { requireBrowserStorage } from "@/lib/account/browser-storage";
import { MCP_OAUTH_REQUEST_STORAGE_KEY } from "@/lib/account/storage-keys";
import { getAnalytics } from "@/lib/analytics/provider";

export const REDIRECT_REQUEST_STORAGE_PREFIX = `${MCP_OAUTH_REQUEST_STORAGE_KEY}:`;
const redirectRequestSchema = v.strictObject({
  expiresAt: v.number(),
});

export function isLiveRedirectRecord(serialized: string): boolean {
  const parsed = Result.try(() => {
    const value: unknown = JSON.parse(serialized);
    return value;
  }).andThen((value) => {
    const result = v.safeParse(redirectRequestSchema, value);
    return result.success ? Result.ok(result.output) : Result.err(undefined);
  });
  return (
    parsed.isOk() &&
    Temporal.Now.instant().epochMilliseconds < parsed.value.expiresAt
  );
}

// Records the callback never consumed (tab closed mid-flow) would otherwise
// outlive the session. One pass: collect keys first, since removal shifts
// indexes.
export function sweepStaleRedirectRequests(): void {
  const swept = requireBrowserStorage("session").andThen((storage) =>
    Result.try(() => {
      const stale: string[] = [];
      for (let index = 0; index < storage.length; index += 1) {
        const key = storage.key(index);
        if (key === null || !key.startsWith(REDIRECT_REQUEST_STORAGE_PREFIX)) {
          continue;
        }
        const value = storage.getItem(key);
        if (value === null || !isLiveRedirectRecord(value)) {
          stale.push(key);
        }
      }
      for (const key of stale) {
        storage.removeItem(key);
      }
    }),
  );
  if (swept.isErr()) {
    getAnalytics().captureError(swept.error, {
      fingerprintKey: "sweepStaleRedirectRequests:failure",
      scope: { type: "handler", handlerId: "sweepStaleRedirectRequests" },
    });
  }
}
