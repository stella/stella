import { afterAll, beforeAll } from "bun:test";

import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";

// Workflow registration files contain one test call. Keep the suite hooks
// specific to the invoice transition workflow that imports this fixture.
let fixture: Awaited<ReturnType<typeof getRlsFixture>>;

beforeAll(async () => {
  fixture = await getRlsFixture();
});

afterAll(releaseRlsFixture);

export const invoiceTransitionFixture = () => fixture;
