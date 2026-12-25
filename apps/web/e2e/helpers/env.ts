export const e2eEnv = {
  get routeSmokeRunId() {
    return process.env["E2E_ROUTE_SMOKE_RUN_ID"];
  },
  get webOrigin() {
    return new URL(process.env["E2E_WEB_URL"] ?? "http://localhost:3000")
      .origin;
  },
  /** The server that several people editing one document connect to. */
  get collaborationOrigin() {
    return new URL(process.env["VITE_COLLAB_URL"] ?? "ws://localhost:3002")
      .origin;
  },
  /** Signs the payment provider's events; a run makes its own. */
  get usageProviderSecret() {
    return process.env["HOSTED_USAGE_WEBHOOK_SECRET"];
  },
  /** `off`, `report` or `enforce`: see ./storm-watch.ts. */
  get stormWatch() {
    return process.env["STELLA_STORM_WATCH"];
  },
  /** Where the merge leaves the verdict that scripts/core-journeys.ts reports. */
  get coreVerdictFile() {
    return process.env["CORE_VERDICT_FILE"];
  },
  /** Its counterpart for chats on the member's computer. */
  get localRunVerdictFile() {
    return process.env["LOCAL_RUN_VERDICT_FILE"];
  },
  get seedEnvironment() {
    return { ...process.env, NODE_ENV: "development", STELLA_LOCAL_DEV: "1" };
  },
};
