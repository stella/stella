import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import * as v from "valibot";

import { waitForExternalState } from "@stll/property-testing/external-state";

import { toSafeId } from "@/api/lib/branded-types";
import { getCorpusIndexClient } from "@/api/lib/legal-search/corpus-index-client";
import { COPY_EPOCH_FIELD } from "@/api/lib/legal-search/corpus-index-config";
import { acceptedCorpusCopy } from "@/api/lib/legal-search/corpus-index-copy-order";
import { corpusEngineMutationBase } from "@/api/tests/helpers/corpus-engine-publication";
import {
  createEngineIndex,
  ingestUsCopies,
  publishedEngineSplits,
  readUsPage,
  splitsOfKind,
  US_COMMON_WORD,
  US_MANIFEST,
  US_PASSAGE_KIND,
  type UsCopy,
  usCopyOf,
  usIndexConfig,
} from "@/api/tests/helpers/us-index-engine";

/**
 * One index passed from engine build to engine build and back, over one
 * Postgres metastore and one data volume. Each build reads what the one before
 * wrote, merges it with splits of its own into one split of several days, and
 * deletes copies from it. The runner starts the builds in order and runs this
 * file once on each (`run-corpus-engine-suites.ts`), so a stage knows what the
 * earlier ones did only from the script below.
 */
const runEngineTests = process.env["STELLA_RUN_CORPUS_ENGINE_TESTS"] === "true";

const REQUEST_TIMEOUT_MS = 60_000;
const MERGE_TIMEOUT_MS = 120_000;
/** The engine's delete pipeline polls for work about once a minute. */
const DELETE_TIMEOUT_MS = 240_000;
const STAGE_TIMEOUT_MS = 600_000;
const POLL_MS = 1000;

const client = getCorpusIndexClient("q09");

/** One commit's decisions, each an opening and a body passage. */
const DECISIONS_PER_COMMIT = 4;
const PARAGRAPHS = 2;
const COMMITS_PER_MERGE = 3;

const GENERATION = usIndexConfig("engine_handover_usa");
const INDEX_ID = GENERATION.index_id;
/**
 * The generation's configuration at the size of this script. The engine also
 * merges fewer splits than the factor once they reach the target together, so
 * the target is one document above two commits: the third commit of a kind
 * triggers its merge. The result reaches the target even after a stage's
 * deletes, and the engine deletes only from a split that will not merge again.
 */
const CONFIG = {
  ...GENERATION,
  indexing_settings: {
    ...GENERATION.indexing_settings,
    split_num_docs_target: (COMMITS_PER_MERGE - 1) * DECISIONS_PER_COMMIT + 1,
    merge_policy: {
      ...GENERATION.indexing_settings.merge_policy,
      merge_factor: COMMITS_PER_MERGE,
      max_merge_factor: COMMITS_PER_MERGE,
    },
  },
};

const idOf = (kind: "a" | "b", serial: number) =>
  `0198e331-e578-7000-${kind}000-${serial.toString(16).padStart(12, "0")}`;

/** Stages share no memory, so every copy's ids follow from its place here. */
let copySerial = 0;
const copy = (
  name: string,
  decisionDate: string,
  epoch = 1n,
): UsCopy & { name: string } => {
  copySerial += 1;
  return {
    ...usCopyOf({ decisionDate, word: name, epoch, paragraphs: PARAGRAPHS }),
    name,
    documentId: toSafeId<"caseLawDecision">(idOf("a", Bun.hash.crc32(name))),
    revision: toSafeId<"corpusIndexProjectionIntent">(idOf("b", copySerial)),
  };
};

const bystanders = (decisionDate: string, names: readonly string[]) =>
  names.map((name) => copy(name, decisionDate));

const firstAmber = copy("amberlight", "2021-03-01");
const firstBlue = copy("bluestone", "2021-03-01");
const lostCopper = copy("copperfield", "2021-03-02");
const erasedDrift = copy("driftwood", "2021-03-02");
const secondAmber = copy("amberlight", "2021-03-03", 2n);
const keptCopper = copy("copperfield", "2021-03-02");
const firstEver = copy("evergreen", "2021-04-01");
const secondEver = copy("evergreen", "2021-04-03", 2n);
const secondBlue = copy("bluestone", "2021-04-03", 2n);

const COMMITS = [
  [
    firstAmber,
    firstBlue,
    ...bystanders("2021-03-01", ["foxglove", "goldfinch"]),
  ],
  [
    lostCopper,
    erasedDrift,
    ...bystanders("2021-03-02", ["hawthorn", "ironwood"]),
  ],
  [
    secondAmber,
    keptCopper,
    ...bystanders("2021-03-03", ["juniper", "kingfisher"]),
  ],
  [
    firstEver,
    ...bystanders("2021-04-01", ["lavender", "marigold", "nightjar"]),
  ],
  bystanders("2021-04-02", [
    "oleander",
    "peregrine",
    "quicksilver",
    "rosewood",
  ]),
  [
    secondEver,
    secondBlue,
    ...bystanders("2021-04-03", ["sandpiper", "thistle"]),
  ],
] as const;

type ScriptCopy = ReturnType<typeof copy>;

const storedPassage = v.object({
  document_id: v.string(),
  chunk_id: v.string(),
  projection_revision: v.string(),
  epoch: v.number(),
  passage_count: v.number(),
});

const storedPassages = async () => {
  const read = (
    await client.search({
      observer: "unobserved",
      indexId: INDEX_ID,
      query: "*",
      maxHits: 1000,
    })
  ).unwrap();
  const hits = read.hits.map((hit) => v.parse(storedPassage, hit));
  expect(hits).toHaveLength(read.numHits);
  return hits;
};

const passagesPerRevision = (
  passages: Awaited<ReturnType<typeof storedPassages>>,
) => {
  const counts: Record<string, number> = {};
  for (const { projection_revision: revision } of passages) {
    counts[revision] = (counts[revision] ?? 0) + 1;
  }
  return counts;
};

const wholeCopies = (copies: readonly ScriptCopy[]) =>
  Object.fromEntries(copies.map(({ revision }) => [revision, PARAGRAPHS]));

/** The index holds exactly these copies, whole, and serves the current ones. */
const expectCopies = async (
  copies: readonly ScriptCopy[],
  erasedAtEpoch: ReadonlyMap<string, number> = new Map(),
) => {
  const passages = await storedPassages();
  expect(passagesPerRevision(passages)).toEqual(wholeCopies(copies));
  expect(
    (await client.attestIndexConfig(CONFIG, "unobserved")).unwrap().status,
  ).toBe("matching");

  // What the stored fields alone accept, against the script's last copy.
  const current = new Map(
    copies
      .filter(({ documentId }) => !erasedAtEpoch.has(documentId))
      .map((held) => [held.documentId, held]),
  );
  for (const documentId of new Set(copies.map((held) => held.documentId))) {
    expect(
      acceptedCorpusCopy({
        passages: passages.filter((hit) => hit.document_id === documentId),
        erasedAtEpoch: erasedAtEpoch.get(documentId) ?? null,
      }),
    ).toBe(current.get(documentId)?.revision ?? null);
  }
  for (const scan of ["decisions", "passages"] as const) {
    const page = await readUsPage({
      indexId: INDEX_ID,
      text: US_COMMON_WORD,
      copies: [...current.values()],
      excerpts: "read",
      scan,
    });
    expect(page.pageRanked.map(({ id }) => id).toSorted()).toEqual(
      [...current.keys()].toSorted(),
    );
    for (const documentId of current.keys()) {
      expect(page.snippetById.get(documentId)).toContain(US_COMMON_WORD);
    }
  }
};

const daySeconds = (date: string) => Date.parse(`${date}T00:00:00Z`) / 1000;

/** Waits until one split of each kind holds every document of these commits. */
const waitForMerge = async (commits: readonly (readonly ScriptCopy[])[]) => {
  const days = commits
    .flat()
    .map(({ decisionDate }) =>
      daySeconds(
        decisionDate ?? panic("Every decision of the script is dated"),
      ),
    );
  const decisions = commits.flat().length;
  const expected = {
    [US_PASSAGE_KIND.values.opening]: decisions,
    [US_PASSAGE_KIND.values.body]: decisions * (PARAGRAPHS - 1),
  };
  await waitForExternalState({
    description: `the splits of ${String(commits.length)} commits to merge`,
    intervalMs: POLL_MS,
    timeoutMs: MERGE_TIMEOUT_MS,
    read: async () => {
      const splits = await publishedEngineSplits(INDEX_ID);
      return Object.entries(expected).every(
        ([kind, documents]) =>
          splitsOfKind(splits, kind).filter(
            ({ num_docs, time_range: { start, end } }) =>
              num_docs === documents &&
              start === Math.min(...days) &&
              end === Math.max(...days),
          ).length === 1,
      );
    },
  });
};

const sendDelete = async (query: string) => {
  const response = await fetch(
    `${corpusEngineMutationBase()}/api/v1/${INDEX_ID}/delete-tasks`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ query }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    },
  );
  if (!response.ok) {
    panic(`delete ${String(response.status)}: ${await response.text()}`);
  }
};

const generationField =
  US_MANIFEST.engine.indexConfig.doc_mapping.field_mappings.find(
    ({ name }) => name === "projection_generation",
  )?.name ?? panic("The generation marks its documents");

/** Every copy of the decision up to an epoch, the limit inside the query. */
const deleteThrough = async ({ documentId, epoch }: ScriptCopy) =>
  await sendDelete(
    `document_id:"${documentId}" AND ${generationField}:"${US_MANIFEST.generation}" AND ${COPY_EPOCH_FIELD}:[* TO ${String(epoch)}]`,
  );

const deleteRevision = async ({ revision }: ScriptCopy) =>
  await sendDelete(
    `${US_MANIFEST.projection.projectionRevisionField}:"${revision}"`,
  );

const waitForCopies = async (copies: readonly ScriptCopy[]) => {
  const expected = copies.length * PARAGRAPHS;
  await waitForExternalState({
    description: `deletes to leave ${String(copies.length)} copies`,
    intervalMs: POLL_MS,
    timeoutMs: DELETE_TIMEOUT_MS,
    read: async () => (await storedPassages()).length <= expected,
  });
};

const [first, second, third, fourth, fifth, sixth] = COMMITS;
const afterFirst = [...first, ...second];
const beforeSecondDeletes = [...afterFirst, ...third];
const afterSecondDeletes = beforeSecondDeletes.filter(
  (held) => held !== firstAmber && held !== lostCopper && held !== erasedDrift,
);
const afterSecond = [...afterSecondDeletes, ...fourth, ...fifth];
const beforeThirdDeletes = [...afterSecond, ...sixth];
const afterThird = beforeThirdDeletes.filter(
  (held) => held !== firstEver && held !== firstBlue,
);

const STAGES = [
  {
    name: "writes two commits",
    run: async () => {
      await createEngineIndex(CONFIG);
      await ingestUsCopies(INDEX_ID, first);
      await ingestUsCopies(INDEX_ID, second);
      await expectCopies(afterFirst);
    },
  },
  {
    name: "reads the other build's splits, merges them with its own and deletes from the result",
    run: async () => {
      await expectCopies(afterFirst);
      await ingestUsCopies(INDEX_ID, third);
      await waitForMerge([first, second, third]);
      await expectCopies(
        beforeSecondDeletes,
        new Map([[erasedDrift.documentId, Number(erasedDrift.epoch) + 1]]),
      );
      await deleteThrough(firstAmber);
      await deleteThrough(erasedDrift);
      await deleteRevision(lostCopper);
      await waitForCopies(afterSecondDeletes);
      await expectCopies(afterSecondDeletes);
      await ingestUsCopies(INDEX_ID, fourth);
      await ingestUsCopies(INDEX_ID, fifth);
      await expectCopies(afterSecond);
    },
  },
  {
    name: "takes the index back, merges the later build's splits and deletes from what it merged and rewrote",
    run: async () => {
      await expectCopies(afterSecond);
      await ingestUsCopies(INDEX_ID, sixth);
      await waitForMerge([fourth, fifth, sixth]);
      await expectCopies(beforeThirdDeletes);
      await deleteThrough(firstEver);
      await deleteThrough(firstBlue);
      await waitForCopies(afterThird);
      await expectCopies(afterThird);
    },
  },
] as const;

describe.skipIf(!runEngineTests)("one index across two engine builds", () => {
  const stage = Number(process.env["STELLA_CORPUS_ENGINE_TEST_STAGE"] ?? 0);
  const { name, run } =
    STAGES[stage] ?? panic(`The script has no stage ${String(stage)}`);

  // timeout: waits for merges and for deletes the engine polls for.
  test(
    `stage ${String(stage + 1)} ${name}`,
    async () => {
      await run();
    },
    STAGE_TIMEOUT_MS,
  );
});
