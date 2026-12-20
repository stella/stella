import { afterAll, beforeAll } from "bun:test";

import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";

// Each registration suite needs its own hooks because Bun caches imports.
let fixture: Awaited<ReturnType<typeof getRlsFixture>>;
beforeAll(async () => {
  fixture = await getRlsFixture();
});
afterAll(releaseRlsFixture);

export const docxDecisionFixture = () => fixture;
