import { Result } from "better-result";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { and, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";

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
import { corpusKeys } from "@/api/lib/legal-search/corpus-storage";
import { writeCaseLawWithdrawalTombstonesTx } from "@/api/lib/legal-search/corpus-tombstones";
import {
  WITHDRAWAL_HOLD_OWNER,
  WITHDRAWAL_HOLD_STATE,
} from "@/api/lib/legal-search/withdrawal-hold-state";
import { recordWithdrawalHoldTx } from "@/api/lib/legal-search/withdrawal-hold-store";
import { refuseObjectWrites } from "@/api/tests/helpers/corpus-transfer";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { interruptedScopedDb } from "@/api/tests/helpers/test-transaction";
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
    await db.transaction(async (tx) => await callback(asTestRaw(tx)));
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

/** A row whose document the corpus confirmed, and the writes that meet it. */
const confirmedInCorpus = async (documentId: string) => {
  let transfers = 0;
  const canonical = {
    mode: "canonical",
    transfer: {
      layout: "packs",
      writeObjects: refuseObjectWrites,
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
        refresh: DECISION_REFRESH.ALWAYS,
        corpus: canonical,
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
