import { panic } from "better-result";
import { expect, spyOn, test } from "bun:test";
import { rejects } from "node:assert";

import { env } from "@/api/env";
import * as storage from "@/api/tests/helpers/fake-s3";
import { withSummaryModel } from "@/api/tests/helpers/template-summary-model";

test("a failed template store startup releases the scripted model", async () => {
  const previous = env.USE_MOCK_AI;
  const start = spyOn(storage, "startFakeS3").mockImplementation(() =>
    panic("Store unavailable"),
  );
  try {
    await rejects(
      withSummaryModel("Lease renewed", async () => panic("Unexpected run")),
      /Store unavailable/u,
    );
    expect(env.USE_MOCK_AI).toBe(previous);
  } finally {
    start.mockRestore();
  }
});
