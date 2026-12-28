import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import { drizzle } from "drizzle-orm/pglite";

import { defaultConfig, type VerdictKind } from "@stll/db-load-gate/health";
import { rejectionOf } from "@stll/property-testing/rejection";

import { envBase } from "@/api/env-base";
import * as maintenanceLane from "@/api/lib/case-law/maintenance-lane";
import {
  caseLawPayloadOwnerFromRow,
  readAdmittedCaseLawPayload,
} from "@/api/lib/case-law/payload-read-admission";
import {
  caseLawReadKindOf,
  createCaseLawReadBrake,
} from "@/api/lib/case-law/read-brake";
import { zstdCompress } from "@/api/lib/compression";
import { formatCorpusLocation } from "@/api/lib/legal-search/corpus-location";
import {
  corpusMemberDigest,
  encodePack,
} from "@/api/lib/legal-search/corpus-pack";
import { createStoredRawCliReader } from "@/api/scripts/stored-raw-cli";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import {
  createIngestionRoleScopedDb,
  createTestPglite,
} from "@/api/tests/pglite-test-db";

let client: Awaited<ReturnType<typeof createTestPglite>>;
beforeAll(async () => {
  client = await createTestPglite();
});
afterAll(async () => {
  await client.close();
});

const HELD_MS = 90_000;

test("a run waits out a hold of more than a minute and then reads the payload", async () => {
  const payload = new TextEncoder().encode("Rozsudek soudu.");
  const pack = await encodePack({
    jurisdiction: "CZE",
    members: [
      {
        kind: "raw",
        documentId: "4-as-52-2022",
        contentHash: corpusMemberDigest(payload),
        bytes: zstdCompress(payload),
      },
    ],
  });
  const { location } = pack.entries.at(0) ?? expect.unreachable();
  const owner = caseLawPayloadOwnerFromRow({
    decisionId: "4-as-52-2022",
    generation: "2022-10-17T10:00:00Z",
    redactedAt: null,
    textWithdrawnAt: null,
  });

  const scopedDb = createIngestionRoleScopedDb(drizzle({ client }));
  const openSession = maintenanceLane.openCaseLawReadOnlySession;
  let now = 0;
  const deadlinesStartedAt: number[] = [];
  const session = spyOn(
    maintenanceLane,
    "openCaseLawReadOnlySession",
  ).mockImplementation(async (options) => {
    const kind = caseLawReadKindOf(options.reads);
    if (kind === "self-governed") {
      return expect.unreachable();
    }
    return await openSession({
      reads: options.reads,
      handles: {
        rootDb: { transaction: scopedDb, execute: async () => [] },
        ingestionDb: scopedDb,
      },
      brake: createCaseLawReadBrake({
        reads: kind,
        config: defaultConfig,
        clock: () => now,
        readVerdict: async () => {
          const verdict: VerdictKind = now < HELD_MS ? "stop" : "normal";
          return await Promise.resolve({ kind: verdict, signals: [] });
        },
        sleep: async (milliseconds) => {
          now += milliseconds;
          await Promise.resolve();
        },
        onHold: () => undefined,
        onEnded: () => undefined,
      }),
    });
  });
  const store = startFakeS3();
  try {
    store.put(
      envBase.LEGAL_CORPUS_S3_BUCKET ?? envBase.S3_BUCKET,
      pack.packKey,
      pack.bytes,
    );
    const read = createStoredRawCliReader(readAdmittedCaseLawPayload, {
      reads: { listedFor: "src/scripts/replay-case-law-source.ts" },
      scheduleTimeout: () => {
        deadlinesStartedAt.push(now);
        return () => undefined;
      },
    });
    expect(await read(formatCorpusLocation(location), owner)).toEqual(payload);
    // The read's own deadline starts once the hold is over, so the wait can
    // never use it up.
    expect(deadlinesStartedAt.length).toBeGreaterThan(0);
    expect(Math.min(...deadlinesStartedAt)).toBeGreaterThanOrEqual(HELD_MS);
  } finally {
    store.stop();
    session.mockRestore();
  }
});

test("a dry run reads as a walk, and a session that did not open is opened again", async () => {
  const failure = new TypeError("the session did not open");
  const opened: unknown[] = [];
  const session = spyOn(
    maintenanceLane,
    "openCaseLawReadOnlySession",
  ).mockImplementation(async ({ reads }) => {
    opened.push(reads);
    return await Promise.reject(failure);
  });
  const owner = caseLawPayloadOwnerFromRow({
    decisionId: "4-as-52-2022",
    generation: "2022-10-17T10:00:00Z",
    redactedAt: null,
    textWithdrawnAt: null,
  });
  const key = formatCorpusLocation({
    type: "packed",
    packKey: "legal-corpus/packs/fixture.pack",
    offset: 0,
    length: 1,
    sha256: "a".repeat(64),
  });
  try {
    for (const reads of [
      { listedFor: "src/scripts/replay-case-law-source.ts" },
      "paged",
    ] as const) {
      opened.length = 0;
      const read = createStoredRawCliReader(readAdmittedCaseLawPayload, {
        reads,
      });
      // db-await-in-loop: no database, the second read follows the first's failure
      expect(await rejectionOf(read(key, owner))).toBe(failure);
      expect(await rejectionOf(read(key, owner))).toBe(failure);
      expect(opened).toEqual([reads, reads]);
    }
  } finally {
    session.mockRestore();
  }
});
