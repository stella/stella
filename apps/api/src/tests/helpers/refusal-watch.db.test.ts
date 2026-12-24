import { createTestPglite } from "@/api/tests/pglite-test-db";

import { testRefusalWatch } from "./refusal-watch-suite";

testRefusalWatch({
  engine: "pglite",
  withDatabase: async (run) => {
    const client = await createTestPglite();
    const commit = async (statement: string) => {
      await client.transaction(async (tx) => await tx.exec(statement));
    };
    try {
      await run({
        commit,
        commitAlone: async (statement) => {
          await client.query(statement);
        },
        commitElsewhere: commit,
        commitUnnamed: async (statement) => {
          await client.exec(statement);
        },
        rollBack: async (statement) => {
          await client.transaction(async (tx) => {
            await tx.exec(statement);
            await tx.rollback();
          });
        },
      });
    } finally {
      await client.close();
    }
  },
});
