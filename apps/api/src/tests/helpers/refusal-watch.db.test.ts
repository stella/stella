import { createTestPglite } from "@/api/tests/pglite-test-db";

import { testRefusalWatch } from "./refusal-watch-suite";

testRefusalWatch({
  engine: "pglite",
  withDatabase: async (run) => {
    const client = await createTestPglite();
    const commit = async (statement: string) => {
      await client.exec(statement);
    };
    try {
      await run({ commit, commitElsewhere: commit });
    } finally {
      await client.close();
    }
  },
});
