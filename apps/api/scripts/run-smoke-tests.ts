import { runGatedTests } from "./run-gated-tests";

// Live upstream canaries: they read public publisher endpoints only, so no
// service connection is required. The shared runner gives them the same
// test-process preloads as every other API suite.
process.exitCode = await runGatedTests({
  requiredEnv: [],
  script: "test:smoke",
});
