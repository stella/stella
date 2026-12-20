import { afterAll, beforeAll } from "bun:test";

import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";

let fixture: Awaited<ReturnType<typeof getRlsFixture>>;

// timeout: the shared PGlite schema is initialized on first use
beforeAll(async () => {
  fixture = await getRlsFixture();
}, 120_000);
afterAll(releaseRlsFixture);

export const getSignalRequestFixture = () => fixture;
