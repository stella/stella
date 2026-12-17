import { Result } from "better-result";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { and, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";

import { DECISION_SUPPLEMENT_KIND } from "@stll/case-law-ingestion-core/decision-supplement-kind";
import { plainTextIngestionResult } from "@stll/case-law-ingestion-core/plain-text-assembly";
import { sha256Hex } from "@stll/sha256/bun";

import { authRelationsPart } from "@/api/db/auth-schema";
import type { ScopedDb } from "@/api/db/safe-db";
import {
  CASE_LAW_CORPUS_UPLOAD_INTENT_STATUS,
  caseLawCorpusTombstones,
  caseLawCorpusUploadIntents,
  caseLawDecisions,
  caseLawSources,
  caseLawWithdrawalHolds,
  relations,
} from "@/api/db/schema";
import {
  CASE_LAW_REPLAY_SCOPE,
  selectReplayPage,
  selectScopeEnd,
} from "@/api/handlers/case-law/ingestion/replay";
import { absorptionWithdrawalEnd } from "@/api/handlers/case-law/ingestion/supplement-absorption";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { ABSORBED_INTO_METADATA_KEY } from "@/api/lib/case-law/decision-absorption";
import {
  absentDecisionTextFields,
  TEXT_ABSENCE_REASON,
} from "@/api/lib/case-law/decision-text";
import { decisionTextShown } from "@/api/lib/case-law/decision-text-availability";
import { timestampCasToken } from "@/api/lib/db/timestamp-cas";
import {
  formatCorpusLocation,
  parseCorpusLocation,
} from "@/api/lib/legal-search/corpus-location";
import type { EncodedPack } from "@/api/lib/legal-search/corpus-pack";
import { openCorpusPackBatch } from "@/api/lib/legal-search/corpus-pack-batch";
import {
  corpusKeys,
  planCorpusDocumentWrite,
} from "@/api/lib/legal-search/corpus-storage";
import { writeCaseLawWithdrawalTombstonesTx } from "@/api/lib/legal-search/corpus-tombstones";
import {
  WITHDRAWAL_HOLD_OWNER,
  WITHDRAWAL_HOLD_STATE,
} from "@/api/lib/legal-search/withdrawal-hold-state";
import { recordWithdrawalHoldTx } from "@/api/lib/legal-search/withdrawal-hold-store";
import { refuseObjectWrites } from "@/api/tests/helpers/corpus-transfer";
import {
  interruptedScopedDb,
  testTransaction,
} from "@/api/tests/helpers/test-transaction";
import { createTestPglite } from "@/api/tests/pglite-test-db";

import { processDecision, processStoredDecision } from "./decision";
import type { CaseLawCorpusDependencies } from "./dependencies";
import { PROCESS_DECISION_STATUS } from "./outcomes";
import { DECISION_REFRESH } from "./types";
import type { OwnWithdrawalEnd } from "./types";

/**
 * A withdrawal ends only through the end its own owner builds
 * (`OwnWithdrawalEnd`). A document from the publisher is stored on the
 * withdrawn row and not served; an observation without a document, and any
 * input rebuilt from bytes stored earlier, write no text.
 */

let client: Awaited<ReturnType<typeof createTestPglite>>;
let db: ReturnType<typeof drizzle>;
let scopedDb: ScopedDb;
const sourceId = createSafeId<"caseLawSource">();
const WITHDRAWN_AT = new Date("2026-01-03T00:00:00Z");
const TAKEN_DOWN_AT = new Date("2026-01-04T00:00:00Z");
const FIRST_TEXT = "První znění rozhodnutí.";
const corpus = {
  mode: "off",
  transfer: {
    layout: "packs",
    writeObjects: refuseObjectWrites,
    putPacks: () => {
      throw new TypeError("inline test must not transfer");
    },
  },
} satisfies CaseLawCorpusDependencies;

const input = (documentId: string, fulltext: string) =>
  plainTextIngestionResult({
    sourceDocumentId: documentId,
    caseNumber: `7 As ${documentId}/2026`,
    court: "Nejvyšší správní soud",
    country: "CZE",
    language: "cs",
    fulltext,
    rawHash: fulltext || "empty",
    documentAst: {
      version: 1,
      source: { system: "test", documentId, webUrl: "", printUrl: "" },
      metadata: {
        caseNumber: null,
        ecli: null,
        court: null,
        decisionDate: null,
        decisionType: null,
        keywords: [],
        statutes: [],
      },
      blocks: [],
    },
    metadata: {},
    textFields: absentDecisionTextFields(TEXT_ABSENCE_REASON.NOT_PUBLISHED),
  });

const observedAtOf = (observationOrder: bigint) =>
  new Date(`2026-01-0${String(observationOrder)}T00:00:00Z`);

const observe = async (
  documentId: string,
  fulltext: string,
  observationOrder: bigint,
  refresh: (typeof DECISION_REFRESH)[keyof typeof DECISION_REFRESH] = DECISION_REFRESH.ALWAYS,
) => {
  const result = (
    await processDecision({
      input: input(documentId, fulltext),
      sourceId,
      scopedDb,
      observedAt: observedAtOf(observationOrder),
      observationOrder,
      refresh,
      corpus,
    })
  ).unwrap();
  expect(result.status).toBe(PROCESS_DECISION_STATUS.COMPLETE);
};

const rowOf = async (documentId: string) =>
  (
    await db
      .select({
        id: caseLawDecisions.id,
        fulltext: caseLawDecisions.fulltext,
        sourceRawS3Key: caseLawDecisions.sourceRawS3Key,
        redactedAt: caseLawDecisions.redactedAt,
        textWithdrawnAt: caseLawDecisions.textWithdrawnAt,
      })
      .from(caseLawDecisions)
      .where(eq(caseLawDecisions.sourceDocumentId, documentId))
  ).at(0) ?? panicMissing(documentId);

const panicMissing = (documentId: string): never => {
  throw new TypeError(`fixture row ${documentId} is missing`);
};

const deniedAddresses = async (
  decisionId: SafeId<"caseLawDecision">,
): Promise<string[]> =>
  (
    await db
      .select({ location: caseLawCorpusTombstones.location })
      .from(caseLawCorpusTombstones)
      .where(eq(caseLawCorpusTombstones.decisionId, decisionId))
  )
    .map(({ location }) => location)
    .toSorted();

/** The objects of this decision the scheduled cleanup has to remove. */
const queuedCleanups = async (
  decisionId: SafeId<"caseLawDecision">,
): Promise<string[]> =>
  (
    await db
      .select({
        textKey: caseLawCorpusUploadIntents.textS3Key,
        sectionsKey: caseLawCorpusUploadIntents.normalizedS3Key,
        astKey: caseLawCorpusUploadIntents.astS3Key,
      })
      .from(caseLawCorpusUploadIntents)
      .where(
        and(
          eq(caseLawCorpusUploadIntents.decisionId, decisionId),
          eq(
            caseLawCorpusUploadIntents.status,
            CASE_LAW_CORPUS_UPLOAD_INTENT_STATUS.CLEANUP,
          ),
        ),
      )
  )
    .flatMap(({ textKey, sectionsKey, astKey }) => [
      textKey,
      sectionsKey,
      astKey,
    ])
    .toSorted();

/** The end the withdrawal's own owner builds for a row it marked. */
const ownerEndOf = async (
  id: SafeId<"caseLawDecision">,
): Promise<OwnWithdrawalEnd> => {
  await scopedDb(async (tx) => {
    const marked = (
      await tx
        .select({ since: timestampCasToken(caseLawDecisions.textWithdrawnAt) })
        .from(caseLawDecisions)
        .where(eq(caseLawDecisions.id, id))
    ).at(0);
    await recordWithdrawalHoldTx(tx, {
      key: {
        decisionId: id,
        ownerKind: WITHDRAWAL_HOLD_OWNER.ABSORPTION,
        ownerDecisionId: id,
      },
      since: marked?.since ?? panicMissing("withdrawal mark"),
      state: WITHDRAWAL_HOLD_STATE.ABSORBED,
      now: WITHDRAWN_AT,
    });
  });
  return (
    (await absorptionWithdrawalEnd(scopedDb, id)) ??
    panicMissing("withdrawal end")
  );
};

/** The row as a finished withdrawal leaves it: no text, its raw kept. */
const withdraw = async (documentId: string) => {
  await db
    .update(caseLawDecisions)
    .set({
      textWithdrawnAt: WITHDRAWN_AT,
      fulltext: "",
      sourceRawS3Key: `case-law/raw/${sourceId}/${documentId}`,
    })
    .where(eq(caseLawDecisions.sourceDocumentId, documentId));
};

const replayIds = async (): Promise<SafeId<"caseLawDecision">[]> => {
  const until = await selectScopeEnd({
    scopedDb,
    sourceId,
    scope: CASE_LAW_REPLAY_SCOPE.SOURCE,
  });
  if (until === null) {
    return [];
  }
  const page = await selectReplayPage({
    scopedDb,
    sourceId,
    scope: CASE_LAW_REPLAY_SCOPE.SOURCE,
    after: null,
    until,
    limit: 50,
  });
  return page.map((row) => row.id);
};

beforeAll(async () => {
  client = await createTestPglite();
  db = drizzle({ client, relations: { ...relations, ...authRelationsPart } });
  scopedDb = async (callback) =>
    await db.transaction(async (tx) => await callback(testTransaction(tx)));
  await db.insert(caseLawSources).values({
    id: sourceId,
    adapterKey: "document-withdrawal-end-test",
    name: "Document withdrawal end test",
  });
});

afterAll(async () => {
  await client.close();
});

test("a publisher document onto a withdrawn row is stored and keeps it withdrawn", async () => {
  await observe("withdrawal-end-1", FIRST_TEXT, 1n);
  await withdraw("withdrawal-end-1");

  await observe("withdrawal-end-1", "Nové znění rozhodnutí.", 2n);

  const row = await rowOf("withdrawal-end-1");
  expect(row.textWithdrawnAt).toEqual(WITHDRAWN_AT);
  expect(row.fulltext).toBe("Nové znění rozhodnutí.");
  expect(decisionTextShown(row)).toBe(false);
});

test("an unchanged publisher document keeps the withdrawal", async () => {
  await observe(
    "withdrawal-end-5",
    FIRST_TEXT,
    1n,
    DECISION_REFRESH.WHEN_SOURCE_CHANGED,
  );
  await withdraw("withdrawal-end-5");

  // The same document again: its publisher hash matches the stored one.
  await observe(
    "withdrawal-end-5",
    FIRST_TEXT,
    2n,
    DECISION_REFRESH.WHEN_SOURCE_CHANGED,
  );

  const row = await rowOf("withdrawal-end-5");
  expect(row.textWithdrawnAt).toEqual(WITHDRAWN_AT);
  expect(decisionTextShown(row)).toBe(false);
});

type ConfirmedInCorpusOptions = {
  mode?: CaseLawCorpusDependencies["mode"];
  /** Only a decision refused at its pack members is stored as objects. */
  writeObjects?: typeof refuseObjectWrites;
  refresh?: (typeof DECISION_REFRESH)[keyof typeof DECISION_REFRESH];
};

/** A row whose document the corpus confirmed, and the writes that meet it. */
const confirmedInCorpus = async (
  documentId: string,
  {
    mode = "canonical",
    writeObjects = refuseObjectWrites,
    refresh = DECISION_REFRESH.ALWAYS,
  }: ConfirmedInCorpusOptions = {},
) => {
  let transfers = 0;
  const stores = {
    mode,
    transfer: {
      layout: "packs",
      writeObjects,
      putPacks: async () => {
        transfers += 1;
        return await Promise.resolve(Result.ok(undefined));
      },
    },
  } satisfies CaseLawCorpusDependencies;
  const observeAgain = async (
    order: bigint,
    endsWithdrawal?: OwnWithdrawalEnd,
    through: ScopedDb = scopedDb,
  ) => {
    const result = (
      await processDecision({
        input: input(documentId, FIRST_TEXT),
        sourceId,
        scopedDb: through,
        observedAt: observedAtOf(order),
        observationOrder: order,
        refresh,
        corpus: stores,
        endsWithdrawal,
      })
    ).unwrap();
    expect(result.status).toBe(PROCESS_DECISION_STATUS.COMPLETE);
    return transfers;
  };
  const pointers = async () =>
    (
      await db
        .select({
          textS3Key: caseLawDecisions.textS3Key,
          normalizedS3Key: caseLawDecisions.normalizedS3Key,
          astS3Key: caseLawDecisions.astS3Key,
          contentHash: caseLawDecisions.contentHash,
          status: caseLawDecisions.corpusMirrorStatus,
          textWithdrawnAt: caseLawDecisions.textWithdrawnAt,
          fulltext: caseLawDecisions.fulltext,
        })
        .from(caseLawDecisions)
        .where(eq(caseLawDecisions.sourceDocumentId, documentId))
    ).at(0) ?? panicMissing(documentId);

  expect(await observeAgain(1n)).toBe(1);
  const settled = await pointers();
  expect(settled.textS3Key).toBeString();
  const { id } = await rowOf(documentId);
  /** The withdrawal marked the row and stopped before it emptied it. */
  const markWithdrawn = async (
    names: Partial<StoredPointers> = {},
  ): Promise<void> => {
    await db
      .update(caseLawDecisions)
      .set({ ...names, textWithdrawnAt: WITHDRAWN_AT })
      .where(eq(caseLawDecisions.id, id));
  };
  return { id, settled, observeAgain, pointers, markWithdrawn };
};

type StoredPointers = Record<
  "textS3Key" | "normalizedS3Key" | "astS3Key",
  string
>;

const addressesOf = ({
  textS3Key,
  normalizedS3Key,
  astS3Key,
}: Record<keyof StoredPointers, string | null>): string[] =>
  [textS3Key, normalizedS3Key, astS3Key]
    .filter((address) => address !== null)
    .toSorted();

/** The same member in a pack it shares with other decisions. */
const inSharedPack = (address: string | null): string => {
  const location = parseCorpusLocation(address ?? panicMissing("address"));
  return location.type === "packed"
    ? formatCorpusLocation({
        ...location,
        packKey: location.packKey.replace(/[0-9a-f]{64}/u, (digest) =>
          sha256Hex(digest),
        ),
      })
    : panicMissing("packed address");
};

test("writes of an unchanged document leave a withdrawn row's intact members where they are", async () => {
  const stored = await confirmedInCorpus("withdrawal-end-7");
  expect(await stored.observeAgain(2n)).toBe(1);
  const shared = {
    textS3Key: inSharedPack(stored.settled.textS3Key),
    normalizedS3Key: inSharedPack(stored.settled.normalizedS3Key),
    astS3Key: inSharedPack(stored.settled.astS3Key),
  };
  expect(shared.textS3Key).not.toBe(stored.settled.textS3Key);
  await stored.markWithdrawn(shared);

  // The withdrawal still needs the pointers: they say what it has to remove.
  expect(await stored.observeAgain(3n)).toBe(1);
  expect(await stored.pointers()).toEqual({
    ...stored.settled,
    ...shared,
    textWithdrawnAt: WITHDRAWN_AT,
  });

  expect(await stored.observeAgain(4n, await ownerEndOf(stored.id))).toBe(1);
  expect(await stored.pointers()).toEqual({ ...stored.settled, ...shared });
  expect(await deniedAddresses(stored.id)).toEqual([]);
  expect(await queuedCleanups(stored.id)).toEqual([]);
});

test("an owner's end stores an unchanged document again when a member is denied", async () => {
  const stored = await confirmedInCorpus("withdrawal-end-8");
  const shared = {
    textS3Key: inSharedPack(stored.settled.textS3Key),
    normalizedS3Key: inSharedPack(stored.settled.normalizedS3Key),
    astS3Key: inSharedPack(stored.settled.astS3Key),
  };
  await stored.markWithdrawn(shared);
  await scopedDb(async (tx) => {
    await writeCaseLawWithdrawalTombstonesTx(tx, {
      decisionId: stored.id,
      addresses: [shared.astS3Key],
    });
  });

  expect(await stored.observeAgain(2n, await ownerEndOf(stored.id))).toBe(2);

  // The row names the new copy, and nothing it stopped naming is served.
  expect(await stored.pointers()).toEqual(stored.settled);
  expect(await deniedAddresses(stored.id)).toEqual(addressesOf(shared));
});

test("an owner's end stores an unchanged document again when its objects may be gone", async () => {
  const stored = await confirmedInCorpus("withdrawal-end-9");
  const { textKey, sectionsKey, astKey } = corpusKeys({
    documentId: stored.id,
    jurisdiction: "CZE",
    contentHash: stored.settled.contentHash ?? panicMissing("content hash"),
  });
  const standalone = {
    textS3Key: textKey,
    normalizedS3Key: sectionsKey,
    astS3Key: astKey,
  };
  await stored.markWithdrawn(standalone);

  expect(await stored.observeAgain(2n, await ownerEndOf(stored.id))).toBe(2);

  expect(await stored.pointers()).toEqual(stored.settled);
  // The row let go of the old objects, so the cleanup has to know of them.
  expect(await queuedCleanups(stored.id)).toEqual(addressesOf(standalone));
});

/** Stores the objects of a decision refused at its pack members. */
const recordingObjects = () => {
  const texts: (string | null)[] = [];
  const writeObjects: typeof refuseObjectWrites = async (payload) => {
    texts.push(payload.text);
    const planned = planCorpusDocumentWrite(payload);
    return await Promise.resolve(
      Result.ok(
        planned.type === "put"
          ? { type: "written" as const, written: planned.written }
          : planned,
      ),
    );
  };
  return { texts, writeObjects };
};

const refuse = async (
  decisionId: SafeId<"caseLawDecision">,
  addresses: readonly (string | null)[],
) => {
  await scopedDb(async (tx) => {
    await writeCaseLawWithdrawalTombstonesTx(tx, { decisionId, addresses });
  });
};

test.each(
  (["canonical", "dual-write"] as const).flatMap((mode) =>
    Object.values(DECISION_REFRESH).flatMap((refresh) =>
      (["text", "sections", "ast"] as const).map((member) => ({
        mode,
        refresh,
        member,
      })),
    ),
  ),
)(
  "an unchanged document whose $member readers refuse is stored again ($mode, $refresh)",
  async ({ mode, refresh, member }) => {
    const { texts, writeObjects } = recordingObjects();
    const stored = await confirmedInCorpus(
      `refused-copy-${mode}-${refresh}-${member}`,
      { mode, refresh, writeObjects },
    );
    expect(texts).toEqual([]);
    const { textS3Key, normalizedS3Key, astS3Key } = stored.settled;
    await refuse(stored.id, [
      { text: textS3Key, sections: normalizedS3Key, ast: astS3Key }[member],
    ]);

    await stored.observeAgain(2n);

    // The text reached new addresses before the row stopped carrying it.
    expect(texts).toEqual([FIRST_TEXT]);
    const row = await stored.pointers();
    expect(row).toMatchObject({
      contentHash: stored.settled.contentHash,
      status: stored.settled.status,
      fulltext: stored.settled.fulltext,
      textWithdrawnAt: null,
    });
    expect(
      addressesOf(row).map((address) => parseCorpusLocation(address).type),
    ).toEqual(["object", "object", "object"]);

    // Once stored, the same document is unchanged again.
    await stored.observeAgain(3n);
    expect(texts).toHaveLength(1);
    expect(await stored.pointers()).toEqual(row);
  },
);

test("a withdrawn row keeps refused pointers until its owner's end", async () => {
  const { texts, writeObjects } = recordingObjects();
  const stored = await confirmedInCorpus("refused-copy-withdrawn", {
    writeObjects,
  });
  await refuse(stored.id, [stored.settled.astS3Key]);
  await stored.markWithdrawn();

  await stored.observeAgain(2n);
  expect(texts).toEqual([]);
  expect(await stored.pointers()).toEqual({
    ...stored.settled,
    textWithdrawnAt: WITHDRAWN_AT,
  });

  await stored.observeAgain(3n, await ownerEndOf(stored.id));
  expect(texts).toEqual([FIRST_TEXT]);
  const row = await stored.pointers();
  expect(row.textWithdrawnAt).toBeNull();
  const refused = await deniedAddresses(stored.id);
  expect(refused).toEqual(addressesOf(stored.settled));
  expect(
    addressesOf(row).filter((address) => refused.includes(address)),
  ).toEqual([]);
});

test("a refused copy in a pack two decisions share is stored again for its own decision only", async () => {
  const { texts, writeObjects } = recordingObjects();
  const documents = ["refused-copy-shared-a", "refused-copy-shared-b"];
  const packs: EncodedPack[] = [];
  const transfer = {
    layout: "packs",
    writeObjects,
    putPacks: async ({ packs: sent }) => {
      packs.push(...sent);
      return await Promise.resolve(Result.ok(undefined));
    },
  } satisfies CaseLawCorpusDependencies["transfer"];
  const observeBoth = async (order: bigint) => {
    const corpusBatch = openCorpusPackBatch({ scopedDb, transfer });
    for (const documentId of documents) {
      // db-await-in-loop: two fixture decisions, one page
      (
        await processDecision({
          input: input(documentId, FIRST_TEXT),
          sourceId,
          scopedDb,
          observedAt: observedAtOf(order),
          observationOrder: order,
          refresh: DECISION_REFRESH.ALWAYS,
          corpus: { mode: "canonical", transfer },
          corpusBatch,
        })
      ).unwrap();
    }
    (await corpusBatch.flush()).unwrap();
  };
  const pointersOf = async (documentId: string | undefined) =>
    (
      await db
        .select({
          id: caseLawDecisions.id,
          textS3Key: caseLawDecisions.textS3Key,
          normalizedS3Key: caseLawDecisions.normalizedS3Key,
          astS3Key: caseLawDecisions.astS3Key,
        })
        .from(caseLawDecisions)
        .where(eq(caseLawDecisions.sourceDocumentId, documentId ?? ""))
    ).at(0) ?? panicMissing("shared pack row");
  const packsOf = (row: Awaited<ReturnType<typeof pointersOf>>) =>
    new Set(
      addressesOf(row).map((address) => {
        const location = parseCorpusLocation(address);
        return location.type === "packed" ? location.packKey : address;
      }),
    );

  await observeBoth(1n);
  const [refusedRow, servedRow] = [
    await pointersOf(documents.at(0)),
    await pointersOf(documents.at(1)),
  ];
  expect(packs).toHaveLength(1);
  const packKey = packs.at(0)?.packKey ?? "";
  expect(packsOf(refusedRow)).toEqual(new Set([packKey]));
  expect(packsOf(servedRow)).toEqual(new Set([packKey]));
  await refuse(refusedRow.id, addressesOf(refusedRow));

  await observeBoth(2n);

  expect(await pointersOf(documents.at(1))).toEqual(servedRow);
  expect(await deniedAddresses(servedRow.id)).toEqual([]);
  // Alone in its pack the same document has new addresses, which nobody
  // refuses, so it needs no objects.
  const [, second, ...others] = packs;
  expect(others).toEqual([]);
  expect(
    new Set(second?.entries.map(({ member }) => member.documentId)),
  ).toEqual(new Set([refusedRow.id]));
  expect(packsOf(await pointersOf(documents.at(0)))).toEqual(
    new Set([second?.packKey ?? ""]),
  );
  expect(texts).toEqual([]);
});

type RefusalOutcome = "before-commit" | "after-commit" | "not-reached";

/**
 * A write of an unchanged document, with its stored copy refused just before
 * the write's `nth` transaction. The row keeps naming its pack until the write
 * commits, so a refusal that lands sooner must reach the write's decision.
 */
const writeWithRefusalBefore = async (
  writer: "publisher" | "owner",
  nth: number,
): Promise<RefusalOutcome> => {
  const { texts, writeObjects } = recordingObjects();
  const stored = await confirmedInCorpus(
    `refused-copy-${writer}-step-${String(nth)}`,
    { writeObjects },
  );
  if (writer === "owner") {
    await stored.markWithdrawn();
  }
  const orderOf = async () =>
    (
      await db
        .select({ order: caseLawDecisions.sourceObservationOrder })
        .from(caseLawDecisions)
        .where(eq(caseLawDecisions.id, stored.id))
    ).at(0)?.order ?? panicMissing("observation order");
  const outcomes: RefusalOutcome[] = [];
  const between = async () => {
    outcomes.push((await orderOf()) === 1n ? "before-commit" : "after-commit");
    await refuse(stored.id, addressesOf(stored.settled));
  };

  await stored.observeAgain(
    2n,
    writer === "owner" ? await ownerEndOf(stored.id) : undefined,
    interruptedScopedDb(scopedDb, { nth, between }),
  );

  const outcome = outcomes.at(0) ?? "not-reached";
  if (outcome === "after-commit") {
    // The next write of the same document finds it.
    await stored.observeAgain(3n);
  }
  const row = await stored.pointers();
  expect(row.textWithdrawnAt).toBeNull();
  expect(row.status).toBe(stored.settled.status);
  if (outcome === "not-reached") {
    expect(row).toEqual(stored.settled);
    expect(texts).toEqual([]);
  } else {
    const refused = await deniedAddresses(stored.id);
    expect(refused).toEqual(addressesOf(stored.settled));
    expect(
      addressesOf(row).filter((address) => refused.includes(address)),
    ).toEqual([]);
    expect(texts).toEqual([FIRST_TEXT]);
  }
  return outcome;
};

test.each(["publisher", "owner"] as const)(
  "a copy refused at any step of the %s's write of an unchanged document is not kept",
  async (writer) => {
    const outcomes: RefusalOutcome[] = [];
    while (outcomes.at(-1) !== "not-reached") {
      outcomes.push(await writeWithRefusalBefore(writer, outcomes.length + 1));
    }
    // Before the plan asks, and between its answer and the commit.
    expect(
      outcomes.filter((outcome) => outcome === "before-commit").length,
    ).toBeGreaterThan(1);
  },
);

type MoveOutcome = "moved" | "too-late" | "not-reached";

/**
 * An owner's end of an unchanged document, with its standalone copy moved
 * into a pack just before the end's `nth` transaction, unless the row let go
 * of that copy by then. Checks that each address is still accounted for.
 */
const endWithMoveBefore = async (nth: number): Promise<MoveOutcome> => {
  const stored = await confirmedInCorpus(`withdrawal-end-step-${String(nth)}`);
  const { textKey, sectionsKey, astKey } = corpusKeys({
    documentId: stored.id,
    jurisdiction: "CZE",
    contentHash: stored.settled.contentHash ?? panicMissing("content hash"),
  });
  const standalone = {
    textS3Key: textKey,
    normalizedS3Key: sectionsKey,
    astS3Key: astKey,
  };
  const shared = {
    textS3Key: inSharedPack(stored.settled.textS3Key),
    normalizedS3Key: inSharedPack(stored.settled.normalizedS3Key),
    astS3Key: inSharedPack(stored.settled.astS3Key),
  };
  await stored.markWithdrawn(standalone);
  const outcomes: MoveOutcome[] = [];
  const between = async () => {
    const rows = await db
      .update(caseLawDecisions)
      .set(shared)
      .where(
        and(
          eq(caseLawDecisions.id, stored.id),
          eq(caseLawDecisions.textS3Key, textKey),
        ),
      )
      .returning({ id: caseLawDecisions.id });
    outcomes.push(rows.length > 0 ? "moved" : "too-late");
  };

  await stored.observeAgain(
    2n,
    await ownerEndOf(stored.id),
    interruptedScopedDb(scopedDb, { nth, between }),
  );

  const outcome = outcomes.at(0) ?? "not-reached";
  const row = await stored.pointers();
  expect(row.textWithdrawnAt).toBeNull();
  expect(row.status).toBe(stored.settled.status);
  if (outcome === "moved") {
    expect([
      ...addressesOf(row),
      ...(await deniedAddresses(stored.id)),
    ]).toEqual(expect.arrayContaining(addressesOf(shared)));
  } else {
    expect(await queuedCleanups(stored.id)).toEqual(addressesOf(standalone));
  }
  return outcome;
};

test("a copy moved into a pack at any step of an owner's end stays named or is denied", async () => {
  const outcomes: MoveOutcome[] = [];
  while (outcomes.at(-1) !== "not-reached") {
    outcomes.push(await endWithMoveBefore(outcomes.length + 1));
  }
  // Both sides of the write that lets go of the old copy were reached.
  expect(
    outcomes.filter((outcome) => outcome === "moved").length,
  ).toBeGreaterThan(1);
  expect(outcomes).toContain("too-late");
});

/** A stored row naming three packed members. */
const storedWithPackedMembers = async (documentId: string) => {
  await observe(documentId, FIRST_TEXT, 1n);
  const { id } = await rowOf(documentId);
  const member = (offset: number) =>
    formatCorpusLocation({
      type: "packed",
      packKey: `case-law/packs/${documentId}.stlpack`,
      offset,
      length: 10,
      sha256: "a".repeat(64),
    });
  const members = [member(0), member(10), member(20)] as const;
  const [textS3Key, normalizedS3Key, astS3Key] = members;
  await db
    .update(caseLawDecisions)
    .set({ textS3Key, normalizedS3Key, astS3Key })
    .where(eq(caseLawDecisions.id, id));
  return { id, members: members.toSorted() };
};

const LATER_TEXT = "Pozdější znění rozhodnutí.";

test.each(["publisher", "owner"] as const)(
  "another document the %s writes onto a withdrawn row denies the members it named",
  async (writer) => {
    const documentId = `withdrawal-end-moved-${writer}`;
    const { id, members } = await storedWithPackedMembers(documentId);
    // The withdrawal marked the row and stopped before it emptied it.
    await db
      .update(caseLawDecisions)
      .set({ textWithdrawnAt: WITHDRAWN_AT })
      .where(eq(caseLawDecisions.id, id));

    (
      await processDecision({
        input: input(documentId, LATER_TEXT),
        sourceId,
        scopedDb,
        observedAt: observedAtOf(2n),
        observationOrder: 2n,
        refresh: DECISION_REFRESH.ALWAYS,
        corpus,
        endsWithdrawal: writer === "owner" ? await ownerEndOf(id) : undefined,
      })
    ).unwrap();

    const row = await rowOf(documentId);
    expect(row.fulltext).toBe(LATER_TEXT);
    expect(row.textWithdrawnAt).toEqual(
      writer === "owner" ? null : WITHDRAWN_AT,
    );
    expect(await deniedAddresses(id)).toEqual(members);
  },
);

/**
 * Where a takedown lands after an absorption's end was read, and before the
 * write that carries the end: on the judgment that holds the row, on the
 * decision that judgment went into, or nowhere.
 */
const TAKEDOWN_AFTER_END = ["judgment", "host", "none"] as const;

test.each(TAKEDOWN_AFTER_END)(
  "an absorption's end read before a takedown of the %s clears the withdrawal only when nothing is taken down",
  async (takedown) => {
    const row = `takedown-${takedown}`;
    await observe(row, FIRST_TEXT, 1n);
    await observe(`${row}-judgment`, "Rozsudek.", 1n);
    await observe(`${row}-host`, "Hostitelské rozhodnutí.", 1n);
    await withdraw(row);
    const supplement = await rowOf(row);
    const judgment = await rowOf(`${row}-judgment`);
    const host = await rowOf(`${row}-host`);
    await scopedDb(async (tx) => {
      const marked = (
        await tx
          .select({
            since: timestampCasToken(caseLawDecisions.textWithdrawnAt),
          })
          .from(caseLawDecisions)
          .where(eq(caseLawDecisions.id, supplement.id))
      ).at(0);
      await recordWithdrawalHoldTx(tx, {
        key: {
          decisionId: supplement.id,
          ownerKind: WITHDRAWAL_HOLD_OWNER.ABSORPTION,
          ownerDecisionId: judgment.id,
        },
        since: marked?.since ?? panicMissing("withdrawal mark"),
        state: WITHDRAWAL_HOLD_STATE.ABSORBED,
        now: WITHDRAWN_AT,
      });
    });
    await db
      .update(caseLawDecisions)
      .set({
        metadata: {
          [ABSORBED_INTO_METADATA_KEY]: {
            decisionId: host.id,
            kind: DECISION_SUPPLEMENT_KIND.REASONS,
            sourceDocumentId: `${row}-judgment`,
          },
        },
      })
      .where(eq(caseLawDecisions.id, judgment.id));
    // Read while nothing is taken down, as `keepSupplementStandalone` reads it.
    const end =
      (await absorptionWithdrawalEnd(scopedDb, supplement.id)) ??
      panicMissing("absorption end");

    const takenDown = { judgment: judgment.id, host: host.id, none: null }[
      takedown
    ];
    if (takenDown !== null) {
      // The redaction's own row write: marked, its payload erased.
      await db
        .update(caseLawDecisions)
        .set({
          redactedAt: TAKEN_DOWN_AT,
          fulltext: null,
          sections: null,
          documentAst: null,
          contentHash: null,
        })
        .where(eq(caseLawDecisions.id, takenDown));
    }
    const written = await processDecision({
      input: input(row, "Nové znění odůvodnění."),
      sourceId,
      scopedDb,
      observedAt: observedAtOf(2n),
      observationOrder: 2n,
      endsWithdrawal: end,
      refresh: DECISION_REFRESH.ALWAYS,
      corpus,
    });

    expect(Result.isOk(written)).toBe(true);
    const after = await rowOf(row);
    const holds = await db
      .select({ owner: caseLawWithdrawalHolds.ownerDecisionId })
      .from(caseLawWithdrawalHolds)
      .where(eq(caseLawWithdrawalHolds.decisionId, supplement.id));
    expect({
      shown: decisionTextShown(after),
      textWithdrawnAt: after.textWithdrawnAt,
      holds,
    }).toEqual(
      takenDown === null
        ? { shown: true, textWithdrawnAt: null, holds: [] }
        : {
            shown: false,
            textWithdrawnAt: WITHDRAWN_AT,
            holds: [{ owner: judgment.id }],
          },
    );
  },
);

test("an observation without a document leaves the withdrawal in force", async () => {
  await observe("withdrawal-end-2", FIRST_TEXT, 1n);
  await withdraw("withdrawal-end-2");

  await observe("withdrawal-end-2", "", 2n);

  expect((await rowOf("withdrawal-end-2")).textWithdrawnAt).toEqual(
    WITHDRAWN_AT,
  );
});

test("replay of a withdrawn row keeps it withdrawn and writes no text", async () => {
  await observe("withdrawal-end-3", FIRST_TEXT, 1n);
  await withdraw("withdrawal-end-3");
  const withdrawn = await rowOf("withdrawal-end-3");

  const result = (
    await processStoredDecision({
      input: input("withdrawal-end-3", FIRST_TEXT),
      sourceId,
      scopedDb,
      decisionId: withdrawn.id,
      sourceRawS3Key: withdrawn.sourceRawS3Key ?? panicMissing("raw key"),
      observedAt: observedAtOf(2n),
      observationOrder: 2n,
      corpus,
    })
  ).unwrap();

  expect(result.status).toBe(PROCESS_DECISION_STATUS.COMPLETE);
  const after = await rowOf("withdrawal-end-3");
  expect(after.fulltext).toBe("");
  expect(after.textWithdrawnAt).toEqual(WITHDRAWN_AT);
});

test("replay does not visit a withdrawn row", async () => {
  await observe("withdrawal-end-4", FIRST_TEXT, 1n);
  await withdraw("withdrawal-end-4");
  await observe("withdrawal-end-6", FIRST_TEXT, 1n);
  await db
    .update(caseLawDecisions)
    .set({ sourceRawS3Key: `case-law/raw/${sourceId}/withdrawal-end-6` })
    .where(eq(caseLawDecisions.sourceDocumentId, "withdrawal-end-6"));

  const visited = await replayIds();

  expect(visited).toContain((await rowOf("withdrawal-end-6")).id);
  expect(visited).not.toContain((await rowOf("withdrawal-end-4")).id);
});
