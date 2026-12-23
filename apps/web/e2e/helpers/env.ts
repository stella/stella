export const e2eEnv = {
  get routeSmokeRunId() {
    return process.env["E2E_ROUTE_SMOKE_RUN_ID"];
  },
  get webOrigin() {
    return new URL(process.env["E2E_WEB_URL"] ?? "http://localhost:3000")
      .origin;
  },
  /** The test stack's mail server, which keeps every email it is given. */
  get mailCatcherOrigin() {
    return process.env["E2E_MAIL_CATCHER_URL"] ?? "http://127.0.0.1:8025";
  },
  /** The server that several people editing one document connect to. */
  get collaborationOrigin() {
    return new URL(process.env["VITE_COLLAB_URL"] ?? "ws://localhost:3002")
      .origin;
  },
  /** `off`, `report` or `enforce`: see ./storm-watch.ts. */
  get stormWatch() {
    return process.env["STELLA_STORM_WATCH"];
  },
  /** Where the merge leaves the verdict that scripts/core-journeys.ts reports. */
  get coreVerdictFile() {
    return process.env["CORE_VERDICT_FILE"];
  },
  get seedEnvironment() {
    return { ...process.env, NODE_ENV: "development", STELLA_LOCAL_DEV: "1" };
  },
};
