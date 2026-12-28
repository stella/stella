// One of several processes that open the test database at the same time, for
// pglite-direct-snapshot.db.test.ts. Its builder publishes a prepared snapshot
// and records that it ran.
import { PGlite } from "@electric-sql/pglite";
import { pg_trgm } from "@electric-sql/pglite/contrib/pg_trgm";
import { panic } from "better-result";
import { appendFileSync } from "node:fs";

import {
  acquireDirectSnapshot,
  openTestDatabase,
} from "@/api/tests/pglite-direct-snapshot";

const [cacheDir, prepared, buildLog] = Bun.argv.slice(2);
if (
  cacheDir === undefined ||
  prepared === undefined ||
  buildLog === undefined
) {
  panic("usage: open-direct-snapshot.ts <cache-dir> <prepared> <build-log>");
}

const client = await openTestDatabase({
  configured: undefined,
  cached: await acquireDirectSnapshot({
    environment: { STELLA_PGLITE_SNAPSHOT_CACHE_DIR: cacheDir },
    key: () => "a".repeat(64),
    build: async (snapshotPath) => {
      appendFileSync(buildLog, "build\n");
      await Bun.write(snapshotPath, Bun.file(prepared));
    },
  }),
  load: async (snapshotPath) =>
    await PGlite.create({
      extensions: { pg_trgm },
      loadDataDir: Bun.file(snapshotPath),
    }),
  buildFull: () => panic("expected the shared snapshot"),
});
const { rows } = await client.query<{ relation: string | null }>(
  "SELECT to_regclass('public.case_law_decisions')::text AS relation",
);
await client.close();
process.stdout.write(String(rows.at(0)?.relation));
