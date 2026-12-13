import { afterAll, beforeAll, setDefaultTimeout } from "bun:test";

import { defineMembershipAssignmentPolicyShardTests } from "@/api/tests/helpers/membership-role-invariants-harness";
import {
  initAgentAuthTestDb,
  releaseAgentAuthTestDb,
} from "@/api/tests/helpers/mock-agent-auth-db";
import type { TestDatabase } from "@/api/tests/security/test-utils";

// timeout: Each test creates organizations and hashes passwords for every target role.
setDefaultTimeout(120_000);
let testDb: TestDatabase;
const getTestDatabase = () => testDb;
beforeAll(async () => {
  testDb = await initAgentAuthTestDb();
});
afterAll(async () => {
  await releaseAgentAuthTestDb();
});

defineMembershipAssignmentPolicyShardTests({
  shardIndex: 2,
  getTestDatabase,
});
