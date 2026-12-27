import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";

// Read as text because starting the entrypoint needs a real database login and
// object store before it reaches any of this. That a host starts its workers
// only when enabled, and closes them, is run in bullmq-worker-host.test.ts.
test("the derivative entrypoint owns the derivative worker host and shutdown", () => {
  // oxlint-disable-next-line no-source-text-assertion/no-source-text-assertion -- an older check, still to be replaced by the entrypoint started in a process of its own and ended with SIGTERM while a job runs
  const source = readFileSync(
    new URL("file-derivative-worker.ts", import.meta.url),
    "utf-8",
  );
  expect(source).toContain(
    'createBullMqWorkerHost(\n  "file-derivative-worker"',
  );
  expect(source).toContain('process.once("SIGTERM"');
  expect(source).toContain("await workers.close()");
  expect(source).toContain("envFileDerivativeWorker.SCHEDULED_JOBS_MODE");
});
