import { withGatedTestClients } from "@/api/tests/gated-test-database";

/**
 * Runs `work` against an empty database of its own on the server
 * `databaseUrl` names, created from `template0` and dropped afterwards. A
 * fixture that needs objects of its own in `public` gets them without a
 * cluster of its own: creating a database is a file copy, not a cluster boot.
 * `work` closes the clients it opens on the database before it returns.
 */
export const withScratchDatabase = async <T>(
  databaseUrl: string,
  prefix: string,
  work: (scratchUrl: string) => Promise<T>,
): Promise<T> =>
  await withGatedTestClients(databaseUrl, async ({ openClient }) => {
    const admin = openClient().sql;
    const database = `${prefix}_${Bun.randomUUIDv7().replaceAll("-", "")}`;
    await admin.unsafe(`CREATE DATABASE ${database} TEMPLATE template0`);
    try {
      const url = new URL(databaseUrl);
      url.pathname = `/${database}`;
      return await work(url.toString());
    } finally {
      await admin.unsafe(`DROP DATABASE IF EXISTS ${database}`);
    }
  });
