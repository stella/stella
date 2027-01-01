import { panic } from "better-result";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import { eq } from "drizzle-orm";

import { dbClock } from "@stll/test-kit/db";
import { DAY_IN_MS } from "@stll/time";

import { user } from "@/api/db/auth-schema";
import { accountExports } from "@/api/db/schema";
import { envBase } from "@/api/env-base";
import { AccountExportArchiveError } from "@/api/lib/account-export/archive";
import type { AccountExportDataDb } from "@/api/lib/account-export/pages";
import {
  processAccountExport,
  recoverAccountExport,
} from "@/api/lib/account-export/queue";
import type { AccountExportProcessDeps } from "@/api/lib/account-export/queue";
import {
  canReclaimAccountExportAttempt,
  claimAccountExport,
  completeAccountExport,
  failAccountExport,
  requestAccountExport,
} from "@/api/lib/account-export/store";
import type { AccountExportDb } from "@/api/lib/account-export/store";
import { deleteS3Keys, S3Error } from "@/api/lib/files/utils";
import { mintAuthProviderId } from "@/api/tests/helpers/auth-provider-id";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import type { FakeS3 } from "@/api/tests/helpers/fake-s3";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { getTestDb, releaseTestDb } from "@/api/tests/security/test-utils";
import type { TestDatabase } from "@/api/tests/security/test-utils";

let database: TestDatabase;
let store: FakeS3;

// timeout: migrates the shared test database on a first run.
beforeAll(async () => {
  database = await getTestDb();
}, 30_000);

afterAll(async () => {
  await releaseTestDb();
});

beforeEach(() => {
  store = startFakeS3();
});

afterEach(() => {
  store.stop();
});

const workerDb = () =>
  asTestRaw<AccountExportDataDb & AccountExportDb>(database);

/** An export a person has just asked for. */
const requestedExport = async () => {
  const userId = mintAuthProviderId<"user">();
  await database.insert(user).values({
    id: userId,
    name: "Export owner",
    email: `${userId}@example.test`,
  });
  return (await requestAccountExport(userId, { db: workerDb() })).unwrap().id;
};

const publish: AccountExportProcessDeps["build"] = async ({ objectKey }) => {
  store.put(envBase.S3_BUCKET, objectKey, "archive", "application/zip");
  return await Promise.resolve({ kind: "account" });
};

const buildFailure = new AccountExportArchiveError({ message: "Build failed" });

/** Leaves its archive in the store and fails after that. */
const publishAndFail: AccountExportProcessDeps["build"] = async (options) => {
  await publish(options);
  throw buildFailure;
};

/** One run of the worker; what it reported and how it ended. */
const work = async (id: string, deps: Partial<AccountExportProcessDeps>) => {
  const reported: unknown[] = [];
  const run = processAccountExport({
    id,
    db: workerDb(),
    deps: {
      claim: claimAccountExport,
      build: publish,
      complete: completeAccountExport,
      fail: failAccountExport,
      canReclaim: canReclaimAccountExportAttempt,
      deleteObjects: deleteS3Keys,
      capture: (error) => {
        reported.push(error);
      },
      ...deps,
    },
  });
  const failure = await run.then(
    () => null,
    (error: unknown) => error,
  );
  return { failure, reported };
};

const stored = async (id: string) => {
  const [row] = await database
    .select({
      status: accountExports.status,
      objectKey: accountExports.objectKey,
      attemptCount: accountExports.attemptCount,
    })
    .from(accountExports)
    .where(eq(accountExports.id, id));
  return row ?? panic("The export has no row");
};

const archives = () =>
  [...store.objects.keys()].map((key) =>
    key.replace(`${envBase.S3_BUCKET}/`, ""),
  );

/** One pass of the sweep over the export; what it failed with, if it did. */
const sweep = async (id: string): Promise<unknown> => {
  const [row] = await database
    .select()
    .from(accountExports)
    .where(eq(accountExports.id, id));
  return await recoverAccountExport({
    row: row ?? panic("The export has no row"),
    db: workerDb(),
    signal: new AbortController().signal,
  }).then(
    () => null,
    (error: unknown) => error,
  );
};

const endAvailability = async (id: string) => {
  await database
    .update(accountExports)
    .set({ expiresAt: dbClock.fromNow(-1000) })
    .where(eq(accountExports.id, id));
};

/** Past the time in which an upload of any attempt can still arrive. */
const endAttempts = async (id: string) => {
  await database
    .update(accountExports)
    .set({ updatedAt: dbClock.fromNow(-DAY_IN_MS) })
    .where(eq(accountExports.id, id));
};

describe("account export worker", () => {
  test("a finished export is ready with its archive, and running it again changes nothing", async () => {
    const id = await requestedExport();

    expect(await work(id, {})).toEqual({ failure: null, reported: [] });

    const ready = await stored(id);
    expect(ready).toMatchObject({ status: "ready", attemptCount: 1 });
    expect(archives()).toEqual([ready.objectKey ?? ""]);

    expect(
      await work(id, { build: () => panic("A ready export is not rebuilt") }),
    ).toEqual({ failure: null, reported: [] });
    expect(await stored(id)).toEqual(ready);
    expect(archives()).toEqual([ready.objectKey ?? ""]);
  });

  test("a failed build is reported, leaves no archive and can be tried again", async () => {
    const id = await requestedExport();

    expect(await work(id, { build: publishAndFail })).toEqual({
      failure: buildFailure,
      reported: [buildFailure],
    });

    expect(await stored(id)).toEqual({
      status: "requested",
      objectKey: null,
      attemptCount: 1,
    });
    expect(archives()).toEqual([]);

    expect(await work(id, {})).toEqual({ failure: null, reported: [] });
    expect(await stored(id)).toMatchObject({ status: "ready" });
  });

  test("an attempt overtaken by a newer one removes only its own archive", async () => {
    const id = await requestedExport();
    let overtakenKey = "";

    const overtaken = await work(id, {
      build: async (options) => {
        overtakenKey = options.objectKey;
        const built = await publish(options);
        await database
          .update(accountExports)
          .set({ leaseExpiresAt: dbClock.fromNow(-1000) })
          .where(eq(accountExports.id, id));
        expect(await work(id, {})).toEqual({ failure: null, reported: [] });
        return built;
      },
    });

    expect(overtaken).toEqual({ failure: null, reported: [] });
    const ready = await stored(id);
    expect(ready).toMatchObject({ status: "ready", attemptCount: 2 });
    expect(ready.objectKey).not.toBe(overtakenKey);
    expect(archives()).toEqual([ready.objectKey ?? ""]);
  });

  test("an archive that was made ready stays when the answer about it is lost", async () => {
    const id = await requestedExport();
    const lost = new AccountExportArchiveError({ message: "Answer lost" });

    expect(
      await work(id, {
        complete: async (options) => {
          await completeAccountExport(options);
          throw lost;
        },
      }),
    ).toEqual({ failure: lost, reported: [lost] });

    const ready = await stored(id);
    expect(ready.status).toBe("ready");
    expect(archives()).toEqual([ready.objectKey ?? ""]);
  });

  test("the sweep deletes an archive at its end and leaves the key of an earlier attempt for later", async () => {
    const id = await requestedExport();
    let earlierKey = "";
    await work(id, {
      build: async (options) => {
        earlierKey = options.objectKey;
        return await publishAndFail(options);
      },
    });
    expect(await work(id, {})).toEqual({ failure: null, reported: [] });
    const published = await stored(id);

    expect(await sweep(id)).toBeNull();
    expect(archives()).toEqual([published.objectKey ?? ""]);

    await endAvailability(id);
    // The upload of the failed attempt arrives only now.
    store.put(envBase.S3_BUCKET, earlierKey, "late", "application/zip");
    expect(await sweep(id)).toBeNull();

    expect(await stored(id)).toMatchObject({
      status: "expired",
      objectKey: null,
    });
    expect(archives()).toEqual([earlierKey]);

    await endAttempts(id);
    expect(await sweep(id)).toBeNull();
    expect(archives()).toEqual([]);
  });

  test("an archive storage did not delete at its end goes with a later sweep", async () => {
    const id = await requestedExport();
    await work(id, {});
    const { objectKey } = await stored(id);
    await endAvailability(id);
    store.failNext({ method: "DELETE", code: "AccessDenied", status: 403 });

    expect(await sweep(id)).toBeInstanceOf(S3Error);
    expect(await stored(id)).toMatchObject({
      status: "expired",
      objectKey: null,
    });
    expect(archives()).toEqual([objectKey ?? ""]);

    await endAttempts(id);
    expect(await sweep(id)).toBeNull();
    expect(archives()).toEqual([]);
  });

  test("an attempt whose time is already over does not begin to build", async () => {
    const id = await requestedExport();

    const { failure, reported } = await work(id, {
      claim: async (...claimed) => {
        const claim = await claimAccountExport(...claimed);
        return claim === null
          ? null
          : { ...claim, leaseExpiresAt: new Date(0) };
      },
      build: () => panic("Nothing is built after the lease"),
    });

    expect(failure).toBeInstanceOf(AccountExportArchiveError);
    expect(failure).toMatchObject({
      message: "Account export lease expired before build",
    });
    expect(reported).toEqual([failure]);
    expect(await stored(id)).toMatchObject({ status: "requested" });
  });
});
