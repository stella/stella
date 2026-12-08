import { runGatedTests } from "./run-gated-tests";

// Live upstream canaries: they read public publisher endpoints only, so the
// package.json declaration lists no service connection variables. The shared
// runner gives them the same test-process preloads as every other API suite.
process.exitCode = await runGatedTests({
  script: "test:smoke",
});
