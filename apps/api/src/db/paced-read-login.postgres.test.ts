import { panic } from "better-result";
import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import { sql } from "drizzle-orm";
import nodePath from "node:path";

import { rejectionOf } from "@stll/property-testing/rejection";

import { LoadIndicatorsDeniedError } from "@/api/db/indicator-query";
import {
  stella,
  stellaCorpusSampleReader,
  stellaIngestion,
  stellaPublicSanctionsReader,
} from "@/api/db/rls";
import { createIngestionDb, markRlsDatabase } from "@/api/db/scoped";
import { openCaseLawReadOnlySession } from "@/api/lib/case-law/maintenance-lane";
import * as brakeSignals from "@/api/lib/case-law/read-brake-signals";
import * as ebsSignalReader from "@/api/lib/db/ebs-signal-reader";
import { executedRows } from "@/api/lib/db/executed-rows";
import { logger } from "@/api/lib/observability/logger";
import { withGatedTestClients } from "@/api/tests/gated-test-database";

import { runMigrations } from "./migration-runner";

const databaseUrl = process.env["DATABASE_URL"];
const runPostgresTests = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";
const migrationsFolder = nodePath.resolve(import.meta.dir, "../../drizzle");

const BY_NAME_ONLY = "WITH INHERIT FALSE, SET TRUE";

/** What each login that may open a paced read session is granted. */
const LOGINS = {
  "corpus sample": {
    attributes: "INHERIT",
    grants: [{ role: stellaCorpusSampleReader.name, options: "" }],
  },
  "ingestion repair": {
    attributes: "NOINHERIT",
    grants: [{ role: stellaIngestion.name, options: BY_NAME_ONLY }],
  },
  "API runtime": {
    attributes: "NOINHERIT",
    grants: [
      { role: stella.name, options: BY_NAME_ONLY },
      { role: stellaIngestion.name, options: BY_NAME_ONLY },
    ],
  },
  // A worker's login: member of one role that has no part in the corpus.
  "other worker": {
    attributes: "INHERIT",
    grants: [{ role: stellaPublicSanctionsReader.name, options: "" }],
  },
  "no right at all": { attributes: "INHERIT", grants: [] },
} as const satisfies Record<
  string,
  {
    attributes: string;
    grants: readonly { role: string; options: string }[];
  }
>;
type LoginName = "owner" | keyof typeof LOGINS;

type LoginSession = { read: () => Promise<unknown> };

type TestDatabase = ReturnType<
  Parameters<Parameters<typeof withGatedTestClients>[1]>[0]["openClient"]
>["db"];

const openSession = async (db: TestDatabase): Promise<LoginSession> => {
  // The test server is local and has no metrics; the deployment's is neither.
  spyOn(brakeSignals, "readBrakeSignalSource").mockResolvedValue({
    type: "configured",
  });
  spyOn(ebsSignalReader, "resolveEbsConfiguration").mockReturnValue({
    type: "disabled",
  });
  const { rootDb } = await openCaseLawReadOnlySession({
    reads: "interactive",
    handles: {
      rootDb: db,
      ingestionDb: createIngestionDb(markRlsDatabase(db)),
    },
  });
  return {
    read: async () =>
      executedRows(
        await rootDb.execute(
          sql`SELECT current_user = session_user AS "ownRole"`,
        ),
      ).at(0),
  };
};

/** Opens the paced session as the owner or as a login of its own. */
const withLogin = async (
  name: LoginName,
  use: (session: LoginSession) => Promise<void>,
) => {
  const url = databaseUrl ?? panic("DATABASE_URL is required");
  await withGatedTestClients(url, async ({ openClient }) => {
    const { sql: owner } = openClient({ max: 1 });
    const connection = await owner.reserve();
    try {
      await runMigrations({
        connection,
        migrationsFolder,
        databaseUrl: url,
        ebs: { type: "disabled" },
      });
    } finally {
      await connection.release();
    }
    if (name === "owner") {
      await use(await openSession(openClient({ max: 1 }).db));
      return;
    }
    const login = `paced_reader_${Bun.randomUUIDv7().replaceAll("-", "")}`;
    const password = Bun.randomUUIDv7();
    const { attributes, grants } = LOGINS[name];
    await owner.unsafe(
      `CREATE ROLE "${login}" LOGIN PASSWORD '${password}' ${attributes}`,
    );
    try {
      for (const { role, options } of grants) {
        await owner.unsafe(`GRANT ${role} TO "${login}" ${options}`);
      }
      const loginUrl = new URL(url);
      loginUrl.username = login;
      loginUrl.password = password;
      await use(
        await openSession(openClient({ databaseUrl: loginUrl.href }).db),
      );
    } finally {
      // A login belongs to the server, not to this test's database.
      await owner.unsafe(`DROP ROLE "${login}"`);
    }
  });
};

describe.skipIf(!runPostgresTests)("a paced read session's own login", () => {
  afterEach(() => mock.restore());

  test.each([
    "owner",
    "corpus sample",
    "ingestion repair",
    "API runtime",
  ] as const)(
    "the %s login reads the load and is not held; its own reads keep its role",
    async (name) => {
      const held = spyOn(logger, "info");
      await withLogin(name, async ({ read }) => {
        expect(await read()).toEqual({ ownRole: true });
      });
      expect(held).not.toHaveBeenCalledWith(
        "case_law.read_brake.held",
        expect.anything(),
      );
    },
  );

  test.each(["other worker", "no right at all"] as const)(
    "the %s login is refused at once, by the function's name",
    async (name) => {
      const held = spyOn(logger, "info");
      await withLogin(name, async ({ read }) => {
        const refusal = await rejectionOf(read());
        expect(LoadIndicatorsDeniedError.is(refusal)).toBe(true);
        expect(refusal).toMatchObject({
          failureCause: "execute_denied",
          message: expect.stringContaining("stella_database_load_indicators"),
        });
        // The session ended: the next read gets the same answer.
        expect(await rejectionOf(read())).toBe(refusal);
      });
      expect(held).not.toHaveBeenCalledWith(
        "case_law.read_brake.held",
        expect.anything(),
      );
    },
  );
});
