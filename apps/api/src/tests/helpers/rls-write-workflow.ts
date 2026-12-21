import { afterAll, beforeAll } from "bun:test";

import { testWriteWorkflow } from "@/api/tests/helpers/write-workflow";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";

type Workflow<Input> = Parameters<typeof testWriteWorkflow<Input, []>>;
type Fixture = Awaited<ReturnType<typeof getRlsFixture>>;

// Register per suite. Module-level hooks would only run for the first importer.
export const testRlsWriteWorkflow = <Input>(
  subject: Workflow<Input>[0],
  title: string,
  setup: (
    verify: Parameters<Workflow<Input>[2]>[0],
    fixture: Fixture,
  ) => Promise<void>,
) => {
  let fixture: Fixture;
  // timeout: the first suite initializes the shared PGlite schema
  beforeAll(async () => {
    fixture = await getRlsFixture();
  }, 120_000);
  afterAll(releaseRlsFixture);
  testWriteWorkflow(
    subject,
    title,
    async (verify) => await setup(verify, fixture),
  );
};
