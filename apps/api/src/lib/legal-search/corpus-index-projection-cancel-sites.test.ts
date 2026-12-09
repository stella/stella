import { expect, test } from "bun:test";
import path from "node:path";

/**
 * Every write that cancels a projection revision, by file, each with what it
 * does to the state it leaves behind. A cancel that leaves work runnable at
 * once with no backoff loops: the next pass reserves the same work again.
 * New cancels go through `settleCorpusProjectionReservationsTx`, which takes
 * a disposition; a raw one fails this check until it is listed here with
 * its own.
 */
const CANCEL_SITES: Record<string, readonly string[]> = {
  "corpus-index-projection-store.ts": [
    // settleCorpusProjectionReservationsTx: the disposition it is given.
    "settled by disposition",
    // classifyCorpusProjectionReservationFailureTx: a typed failure, charged
    // and backed off or blocked; a state that moved is superseded.
    "classified failure",
    // startCorpusProjectionAppendTx and startAppendBatchTx: a state that
    // moved is superseded, an unattested group holds the queue. An expired
    // lease is not backed off yet: the follow-up routes it through the
    // settlement as `lease_expired`.
    "append start (single)",
    "append start (batch)",
  ],
  // advanceCorpusProjectionErasuresTx: the state wants an erasure, which
  // supersedes the upsert revision.
  "corpus-index-projection-erasure-store.ts": ["superseded by erasure"],
  // recoverExpiredCorpusProjectionIntentsTx: an expired reservation. Not
  // backed off yet: the follow-up routes it through the settlement as
  // `lease_expired`.
  "corpus-index-projection-cleanup-store.ts": ["expired lease sweep"],
};

const CANCEL_WRITE = /status: "cancelled",/gu;

test("every cancel of a projection revision is a listed site with its disposition", async () => {
  const directory = path.join(import.meta.dir);
  const counted: Record<string, number> = {};
  for await (const file of new Bun.Glob("corpus-index-projection-*.ts").scan(
    directory,
  )) {
    if (file.endsWith(".test.ts")) {
      continue;
    }
    // db-await-in-loop: not a database read; one source file at a time
    const source = await Bun.file(path.join(directory, file)).text();
    const count = source.match(CANCEL_WRITE)?.length ?? 0;
    if (count > 0) {
      counted[file] = count;
    }
  }
  expect(counted).toEqual(
    Object.fromEntries(
      Object.entries(CANCEL_SITES).map(([file, sites]) => [file, sites.length]),
    ),
  );
});
