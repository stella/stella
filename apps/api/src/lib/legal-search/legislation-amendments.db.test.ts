import { panic, Result } from "better-result";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  setSystemTime,
  test,
} from "bun:test";
import {
  Column,
  eq,
  getColumns,
  getTableName,
  is,
  sql,
  TransactionRollbackError,
} from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import fc from "fast-check";
import { isDeepStrictEqual } from "node:util";

import { compareCodeUnit } from "@stll/collation";
import { assertProperty } from "@stll/property-testing";
import { rejectionOf } from "@stll/property-testing/rejection";
import { Temporal } from "@stll/time";

import type { ScopedDb } from "@/api/db/safe-db";
import {
  legislationAmendments,
  legislationAmendmentSnapshots,
  legislationDocuments,
  legislationSources,
} from "@/api/db/schema";
import { readPublicLegislationHandler } from "@/api/handlers/legislation/get";
import type { LegislationCorpusDependencies } from "@/api/handlers/legislation/ingestion";
import { AMENDMENTS_NOT_TRACKED } from "@/api/handlers/legislation/reader-response";
import { listStatuteVersionsHandler } from "@/api/handlers/legislation/versions";
import { toSafeId } from "@/api/lib/branded-types";
import {
  LEGISLATION_AMENDMENT_PAGE_MAX,
  LEGISLATION_AMENDMENT_SNAPSHOT_MAX,
  readLegislationAmendments,
  readLegislationAmendmentSnapshot,
  sanitizeLegislationAmendments,
  syncLegislationAmendmentsTx,
} from "@/api/lib/legal-search/legislation-amendments";
import type {
  LegislationAmendmentObservationErrorReason,
  SanitizedLegislationAmendmentSnapshot,
} from "@/api/lib/legal-search/legislation-amendments";
import type {
  LegislationAmendmentChannelObservation,
  LegislationAmendmentRelation,
  LegislationAmendmentSnapshot,
  LegislationAmendmentStoredCoverage,
  LegislationDocumentInput,
} from "@/api/lib/legal-search/legislation-ingestion-types";
import type {
  LegislationReadDb,
  LegislationReadTransaction,
} from "@/api/lib/legislation-public-read-db";
import { isPgConstraintError, PG_ERROR } from "@/api/lib/pg-error";
import { PUBLIC_LAW_COLUMN_GRANTS_BY_RELATION } from "@/api/lib/public-law-relations";
import { processSingleLegislationDocument } from "@/api/tests/helpers/legislation-observation";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { testTransaction } from "@/api/tests/helpers/test-transaction";
import {
  createTestPglite,
  grantedPublicLawColumns,
  withPublicLawReaderRole,
} from "@/api/tests/pglite-test-db";

const sourceId = toSafeId<"legislationSource">(
  "0198e331-e578-7000-8000-000000001a01",
);
const work = { sourceId, eli: "eli/cz/sb/2012/89", language: "cs" };
const documentId = toSafeId<"legislationDocument">(
  "0198e331-e578-7000-8000-000000001a02",
);
// Neutral model of an insertion, not a captured publisher response.
const relation = {
  publisherId: "publisher:159-2026-1",
  amendingEli: "eli/cz/sb/2026/159",
  amendingTitle: "Act 159/2026",
  amendingAnchor: "https://example.test/2026/159#article-I-point-1",
  affectedAnchor: "https://example.test/2012/89#section-1830a",
  changeKind: "inserted",
  effective: { type: "date", on: "2027-01-01" },
  publisherInstruction: "insert",
} satisfies LegislationAmendmentRelation;
const snapshot = (
  observedAt: string,
  relations: LegislationAmendmentRelation[],
): SanitizedLegislationAmendmentSnapshot =>
  sanitizeLegislationAmendments({
    observedAt,
    relations,
    coverage: { type: "complete" },
  }).unwrap();
let client: Awaited<ReturnType<typeof createTestPglite>>;
let db: ReturnType<typeof drizzle>;
let scopedDb: ScopedDb;
const corpus = {
  mode: "off",
  write: async () =>
    Result.ok({
      type: "skipped-empty" as const,
      written: null,
      contentHash: "0".repeat(64),
    }),
} satisfies LegislationCorpusDependencies;
const sync = async (input: SanitizedLegislationAmendmentSnapshot) =>
  await db.transaction(
    async (tx) =>
      await syncLegislationAmendmentsTx(testTransaction(tx), {
        work,
        snapshot: input,
      }),
  );
const incoming = async (limit = 10, cursor: string | null = null) =>
  await readLegislationAmendments(asTestRaw(db), {
    work,
    direction: "incoming",
    limit,
    cursor,
  });

const rejectedSnapshots = (): {
  reason: LegislationAmendmentObservationErrorReason;
  snapshot: LegislationAmendmentSnapshot;
}[] => [
  {
    reason: "invalid_observed_at",
    snapshot: {
      observedAt: "bad",
      relations: [],
      coverage: { type: "complete" },
    },
  },
  {
    reason: "relation_limit_exceeded",
    snapshot: {
      observedAt: "2026-10-18T10:00:00Z",
      relations: Array.from(
        { length: LEGISLATION_AMENDMENT_SNAPSHOT_MAX + 1 },
        (_, index) => ({ ...relation, publisherId: String(index) }),
      ),
      coverage: { type: "complete" },
    },
  },
  {
    reason: "empty_publisher_id",
    snapshot: {
      observedAt: "2026-10-18T10:00:00Z",
      relations: [{ ...relation, publisherId: "\u0000" }],
      coverage: { type: "complete" },
    },
  },
  {
    reason: "duplicate_publisher_id",
    snapshot: {
      observedAt: "2026-10-18T10:00:00Z",
      relations: [relation, relation],
      coverage: { type: "complete" },
    },
  },
  {
    reason: "empty_amending_eli",
    snapshot: {
      observedAt: "2026-10-18T10:00:00Z",
      relations: [{ ...relation, amendingEli: "\u0000" }],
      coverage: { type: "complete" },
    },
  },
  {
    // Incompressible on purpose: TOAST compression cannot shrink it under the
    // index entry limit, which is what made an unbounded identity unsafe.
    reason: "publisher_id_too_long",
    snapshot: {
      observedAt: "2026-10-18T10:00:00Z",
      relations: [
        {
          ...relation,
          publisherId: Array.from({ length: 3000 }, (_, index) =>
            String.fromCodePoint(0x4e_00 + ((index * 7919) % 20_000)),
          ).join(""),
        },
      ],
      coverage: { type: "complete" },
    },
  },
  {
    reason: "amending_eli_too_long",
    snapshot: {
      observedAt: "2026-10-18T10:00:00Z",
      relations: [{ ...relation, amendingEli: `eli/cz/sb/${"9".repeat(503)}` }],
      coverage: { type: "complete" },
    },
  },
  {
    reason: "empty_affected_anchor",
    snapshot: {
      observedAt: "2026-10-18T10:00:00Z",
      relations: [{ ...relation, affectedAnchor: "\u0000" }],
      coverage: { type: "complete" },
    },
  },
  {
    reason: "invalid_effective_date",
    snapshot: {
      observedAt: "2026-10-18T10:00:00Z",
      relations: [
        { ...relation, effective: { type: "date", on: "2027-02-30" } },
      ],
      coverage: { type: "complete" },
    },
  },
  {
    reason: "incomplete_coverage_without_reason",
    snapshot: {
      observedAt: "2026-10-18T10:00:00Z",
      relations: [],
      coverage: { type: "not-stated", reason: "\u0000" },
    },
  },
  {
    reason: "invalid_partial_unlocated_relations",
    snapshot: {
      observedAt: "2026-10-18T10:00:00Z",
      relations: [],
      coverage: { type: "partial", reason: "missing", unlocatedRelations: 0 },
    },
  },
  {
    reason: "unstated_coverage_with_relations",
    snapshot: {
      observedAt: "2026-10-18T10:00:00Z",
      relations: [relation],
      coverage: { type: "not-stated", reason: "No relation model" },
    },
  },
];
beforeAll(async () => {
  client = await createTestPglite();
  db = drizzle({ client });
  scopedDb = async (callback) =>
    await db.transaction(async (tx) => await callback(testTransaction(tx)));
});
beforeEach(async () => {
  await db
    .delete(legislationSources)
    .where(eq(legislationSources.id, sourceId));
  await db.insert(legislationSources).values({
    id: sourceId,
    name: "Amendment fixture",
    adapterKey: "amendment-fixture",
  });
  await db.insert(legislationDocuments).values({
    id: documentId,
    sourceId,
    eli: work.eli,
    title: "Civil Code",
    country: "CZE",
    language: work.language,
    contentHash: "a".repeat(64),
    versionValidFrom: "2027-01-01",
  });
});
afterAll(async () => {
  await client.close();
});

type ChannelReports = Map<string, SanitizedLegislationAmendmentSnapshot>;

const byChannelName = (
  [left]: readonly [string, unknown],
  [right]: readonly [string, unknown],
) => compareCodeUnit(left, right);

const modelCoverage = (
  reports: ChannelReports,
): LegislationAmendmentStoredCoverage => {
  const channels = [...reports]
    .toSorted(byChannelName)
    .map(([channel, { coverage }]) => ({ channel, coverage }));
  const first = channels.at(0) ?? panic("Missing channel report");
  if (channels.length === 1) {
    return first.coverage;
  }
  const representative =
    channels.find((item) => item.coverage.type === "partial") ?? first;
  const { channel, coverage } = representative;
  return {
    ...coverage,
    ...(coverage.type === "partial"
      ? { reason: `[${channel}] ${coverage.reason}` }
      : {}),
    aggregation: {
      representativeChannel: channel,
      channels,
      distinctUnlocatedTotal:
        coverage.type === "partial"
          ? { type: "unknown" }
          : { type: "exact", count: 0 },
    },
  };
};

type Contributions = Map<string, LegislationAmendmentChannelObservation>;

const projectedRow = (entries: Contributions) => {
  const observations = [...entries]
    .toSorted(byChannelName)
    .map(([, item]) => item);
  const active = observations.find((item) => item.status === "present");
  if (active?.status !== "present") {
    return panic("Missing positive evidence");
  }
  const { effective, ...columns } = active.relation;
  const disputed = observations.some((item) => item.status === "absent");
  return {
    sourceId,
    targetEli: work.eli,
    language: work.language,
    ...columns,
    observations,
    effectiveType: disputed ? "not-stated" : "date",
    effectiveDate: disputed ? null : relation.effective.on,
    effectiveText: null,
    effectDetails: disputed ? { type: "conflicting" } : effective,
  } satisfies typeof legislationAmendments.$inferSelect;
};

describe("publisher amendment snapshots", () => {
  test("channel observations preserve newer evidence and write only changed relations", async () => {
    const writes: string[] = [];
    const tracked = drizzle({
      client,
      logger: {
        logQuery(query) {
          const kind = /^(insert|update|delete) /iu.exec(query)?.at(1);
          if (kind) {
            const table =
              query.split('"').at(1) ?? panic("Missing mutation table");
            writes.push(`${kind.toLowerCase()} ${table}`);
          }
        },
      },
    });
    const delivery = fc.record({
      channel: fc.constantFrom("bulk", "sparql"),
      tick: fc.integer({ min: 1, max: 12 }),
      partial: fc.boolean(),
      title: fc.constantFrom(null, "Act 159/2026", "Act 159/2026, corrected"),
      second: fc.boolean(),
    });
    await assertProperty(
      "channel observations preserve newer evidence and write only changed relations",
      fc.asyncProperty(
        delivery,
        fc.array(delivery, { minLength: 4, maxLength: 10 }),
        async (first, rest) => {
          await db
            .delete(legislationAmendments)
            .where(eq(legislationAmendments.sourceId, sourceId));
          await db
            .delete(legislationAmendmentSnapshots)
            .where(eq(legislationAmendmentSnapshots.sourceId, sourceId));
          const latest: ChannelReports = new Map();
          const evidence = new Map<string, Contributions>();
          const ids = [relation.publisherId, "publisher:159-2026-2"] as const;
          const start = { ...first, tick: 1, title: relation.amendingTitle };
          const newer = { ...start, tick: 3, partial: false };
          const empty = {
            ...start,
            partial: false,
            title: null,
            second: false,
          };
          const other = start.channel === "bulk" ? "sparql" : "bulk";
          const sequence = [
            start,
            { ...start, channel: other, tick: 2 },
            newer,
            { ...start, tick: 2, title: null },
            newer,
            { ...newer, tick: 4, second: !start.second },
            { ...empty, tick: 5 },
            ...rest,
            { ...empty, tick: 13, partial: true },
            { ...empty, tick: 14, partial: true },
            { ...empty, tick: 15 },
            { ...empty, channel: other, tick: 13 },
            { ...empty, tick: 16 },
          ];
          for (const { channel, tick, partial, title, second } of sequence) {
            // Ticks 2 and 3 share a SQL millisecond but differ in channel order.
            const nanos = tick === 3 ? 2_000_001 : tick * 1_000_000;
            const input = sanitizeLegislationAmendments({
              channel,
              observedAt: `2026-10-20T10:00:00.${String(nanos).padStart(9, "0")}Z`,
              coverage: partial
                ? {
                    type: "partial",
                    unlocatedRelations: tick === 14 ? 2 : 1,
                    reason: "Unresolved link",
                  }
                : { type: "complete" },
              relations: [
                ...(title === null
                  ? []
                  : [{ ...relation, amendingTitle: title }]),
                ...(second ? [{ ...relation, publisherId: ids[1] }] : []),
              ],
            }).unwrap();
            const prior = latest.get(channel);
            const accepted =
              !prior ||
              Temporal.Instant.compare(prior.observedAt, input.observedAt) < 0;
            let deletes = false;
            let inserts = false;
            if (accepted) {
              latest.set(channel, input);
              for (const id of ids) {
                let changed = false;
                const entries: Contributions = new Map(evidence.get(id));
                const previous = entries.get(channel);
                const found = input.relations.find(
                  (item) => item.publisherId === id,
                );
                if (found) {
                  changed ||=
                    previous?.status !== "present" ||
                    !isDeepStrictEqual(previous.relation, found);
                  entries.set(channel, {
                    channel,
                    status: "present",
                    observedAt: input.observedAt,
                    relation: found,
                  });
                } else if (!partial && previous) {
                  changed ||= previous.status !== "absent";
                  entries.set(channel, {
                    channel,
                    status: "absent",
                    observedAt: input.observedAt,
                    lastPositive:
                      previous.status === "absent"
                        ? previous.lastPositive
                        : {
                            observedAt:
                              prior?.coverage.type === "complete" &&
                              prior.relations.some(
                                (item) => item.publisherId === id,
                              )
                                ? prior.observedAt
                                : previous.observedAt,
                            relation: previous.relation,
                          },
                  });
                }
                if (
                  ![...entries.values()].some(
                    (item) => item.status === "present",
                  )
                ) {
                  if (evidence.delete(id)) {
                    deletes = true;
                  }
                  continue;
                }
                for (const [name, report] of latest) {
                  if (
                    report.coverage.type === "complete" &&
                    !entries.has(name)
                  ) {
                    changed = true;
                    entries.set(name, {
                      channel: name,
                      status: "absent",
                      observedAt: report.observedAt,
                      lastPositive: null,
                    });
                  }
                }
                if (changed) {
                  deletes ||= evidence.has(id);
                  inserts = true;
                  evidence.set(id, entries);
                }
              }
            }
            writes.length = 0;
            const result = await tracked.transaction(async (tx) =>
              syncLegislationAmendmentsTx(testTransaction(tx), {
                work,
                snapshot: input,
              }),
            );
            expect(result).toBe(accepted ? "applied" : "superseded");
            const rows = await db.select().from(legislationAmendments);
            const stored = (
              await db.select().from(legislationAmendmentSnapshots)
            ).at(0);
            expect(stored?.channelSnapshots).toEqual(
              [...latest].toSorted(byChannelName).map(([name, report]) => ({
                channel: name,
                status: "active",
                observedAt: report.observedAt,
                coverage: report.coverage,
              })),
            );
            const coverage = modelCoverage(latest);
            expect(stored?.observedAt).toEqual(
              new Date(
                Math.max(
                  ...[...latest.values()].map((report) =>
                    Date.parse(report.observedAt),
                  ),
                ),
              ),
            );
            expect(stored?.coverage).toEqual(coverage);
            expect(rows).toHaveLength(evidence.size);
            for (const row of rows) {
              const entries =
                evidence.get(row.publisherId) ?? panic("Unexpected relation");
              expect(row).toEqual(projectedRow(entries));
            }
            const relationTable = getTableName(legislationAmendments);
            const watermarkTable = getTableName(legislationAmendmentSnapshots);
            expect(writes).toEqual([
              ...(deletes ? [`delete ${relationTable}`] : []),
              ...(inserts ? [`insert ${relationTable}`] : []),
              ...(accepted ? [`insert ${watermarkTable}`] : []),
            ]);
          }
        },
      ),
      { numRuns: 12 },
    );
  });

  test("a legacy row without observations acquires channel evidence", async () => {
    await sync(snapshot("2026-10-20T10:00:00Z", [relation]));
    await db
      .update(legislationAmendments)
      .set({ observations: null })
      .where(eq(legislationAmendments.sourceId, sourceId));
    await sync(snapshot("2026-10-21T10:00:00Z", [relation]));
    expect((await incoming()).items.at(0)?.observations).toMatchObject([
      { channel: "legacy", status: "present", relation },
    ]);
  });

  test.each(["bulk", "sparql"] as const)(
    "%s first ingestion retains conditional evidence in the public reader",
    async (firstChannel) => {
      const conditional = {
        ...relation,
        effective: {
          type: "conditional",
          condition: {
            text: "When the implementing rule takes effect",
            label: "Implementing rule",
          },
          workingDate: "2999-01-01",
          actualDate: null,
        },
      } satisfies LegislationAmendmentRelation;
      const input = {
        sourceId,
        eli: work.eli,
        title: "Amendment channel fixture",
        country: "CZE",
        language: work.language,
        version: {
          type: "consolidation",
          validFrom: "2027-01-01",
          end: { type: "open" },
        },
        fulltext: "Section 1",
        rawHash: "channel-fixture",
      } satisfies LegislationDocumentInput;
      const contribution = (channel: "bulk" | "sparql", observedAt: string) =>
        ({
          channel,
          observedAt,
          relations: [
            channel === "bulk"
              ? conditional
              : { ...relation, effective: { type: "date", on: "2999-01-01" } },
          ],
          coverage: { type: "complete" },
        }) satisfies LegislationAmendmentSnapshot;
      const bulk = await processSingleLegislationDocument(
        {
          ...input,
          amendments: contribution(firstChannel, "2026-10-20T10:00:00Z"),
        },
        scopedDb,
        { corpus },
      );
      expect(bulk.type).toBe("stored");
      const incremental = await processSingleLegislationDocument(
        {
          ...input,
          amendments: contribution(
            firstChannel === "bulk" ? "sparql" : "bulk",
            "2026-10-21T10:00:00Z",
          ),
        },
        scopedDb,
        { corpus },
      );
      if (incremental.type !== "stored") {
        throw new Error("Expected channel fixture ingestion");
      }
      const rows = await incoming();
      expect(rows.items).toHaveLength(1);
      expect(rows.items.at(0)).toMatchObject({
        effectiveDate: null,
        effectDetails: conditional.effective,
      });
      expect(
        rows.items.at(0)?.observations?.map(({ channel }) => channel),
      ).toEqual(["bulk", "sparql"]);
      const invalidProjection = await rejectionOf(
        db
          .update(legislationAmendments)
          .set({
            effectiveType: "date",
            effectiveDate: "2999-01-01",
            effectiveText: null,
          })
          .where(eq(legislationAmendments.sourceId, sourceId)),
      );
      expect(
        isPgConstraintError(
          invalidProjection,
          PG_ERROR.CHECK_VIOLATION,
          "legislation_amendments_effect_projection",
        ),
      ).toBe(true);
      expect(
        (
          await readLegislationAmendments(asTestRaw(db), {
            work,
            direction: "incoming",
            limit: 10,
            effectiveDates: ["2999-01-01"],
          })
        ).items,
      ).toEqual([]);
      const legislationDb: LegislationReadDb = async (read) =>
        await withPublicLawReaderRole(db, async (tx) => read(asTestRaw(tx)));
      const response = await readPublicLegislationHandler(
        incremental.id,
        legislationDb,
        "pages",
      );
      if ("code" in response) {
        throw new Error("Expected public amendment fixture");
      }
      expect(response.pendingChanges.items.at(0)).toMatchObject({
        effectiveDate: null,
        effective: conditional.effective,
        observations: [
          { channel: "bulk", relation: { effective: conditional.effective } },
          {
            channel: "sparql",
            relation: { effective: { type: "date", on: "2999-01-01" } },
          },
        ],
      });
      await sync(
        sanitizeLegislationAmendments({
          channel: "bulk",
          observedAt: "2026-10-22T10:00:00Z",
          relations: [
            {
              ...conditional,
              effective: { ...conditional.effective, actualDate: "2027-01-01" },
            },
          ],
          coverage: { type: "complete" },
        }).unwrap(),
      );
      expect(
        (
          await readLegislationAmendments(asTestRaw(db), {
            work,
            direction: "incoming",
            limit: 10,
            effectiveDates: ["2027-01-01"],
          })
        ).items.at(0),
      ).toMatchObject({
        effectiveDate: "2027-01-01",
        effectDetails: {
          type: "conditional",
          actualDate: "2027-01-01",
          workingDate: "2999-01-01",
        },
      });
    },
  );

  test("partial and stale channel snapshots cannot retract prior omitted links", async () => {
    const write = async (input: LegislationAmendmentSnapshot) =>
      sync(sanitizeLegislationAmendments(input).unwrap());
    await write({
      channel: "bulk",
      observedAt: "2026-10-20T12:00:00+02:00",
      relations: [relation],
      coverage: { type: "complete" },
    });
    await write({
      channel: "bulk",
      observedAt: "2026-10-21T10:00:00Z",
      relations: [],
      coverage: {
        type: "partial",
        unlocatedRelations: 2,
        reason: "Unresolved publisher links",
      },
    });
    expect(
      (await incoming()).items.map(({ publisherId }) => publisherId),
    ).toEqual([relation.publisherId]);
    expect(
      await write({
        channel: "bulk",
        observedAt: "2026-10-21T09:59:59Z",
        relations: [],
        coverage: { type: "complete" },
      }),
    ).toBe("superseded");
    await write({
      channel: "sparql",
      observedAt: "2026-10-22T10:00:00Z",
      relations: [],
      coverage: {
        type: "partial",
        unlocatedRelations: 2,
        reason: "Unresolved publisher links",
      },
    });
    const stored = await readLegislationAmendmentSnapshot(asTestRaw(db), work);
    expect(stored?.coverage).toMatchObject({
      type: "partial",
      unlocatedRelations: 2,
      aggregation: {
        representativeChannel: "bulk",
        distinctUnlocatedTotal: { type: "unknown" },
        channels: [
          {
            channel: "bulk",
            coverage: { type: "partial", unlocatedRelations: 2 },
          },
          {
            channel: "sparql",
            coverage: { type: "partial", unlocatedRelations: 2 },
          },
        ],
      },
    });
    expect((await incoming()).items).toHaveLength(1);
    await write({
      channel: "sparql",
      observedAt: "2026-10-23T10:00:00Z",
      relations: [],
      coverage: { type: "complete" },
    });
    expect((await incoming()).items).toHaveLength(1);
    expect(
      (await readLegislationAmendmentSnapshot(asTestRaw(db), work))?.coverage
        .type,
    ).toBe("partial");
    await write({
      channel: "bulk",
      observedAt: "2026-10-24T10:00:00Z",
      relations: [],
      coverage: { type: "not-stated", reason: "Channel has no relation model" },
    });
    expect((await incoming()).items).toHaveLength(1);
    await write({
      channel: "bulk",
      observedAt: "2026-10-25T10:00:00Z",
      relations: [],
      coverage: { type: "complete" },
    });
    expect((await incoming()).items).toEqual([]);
  });

  test("complete channel retraction retains disputed provenance until all channels retract", async () => {
    const write = async (
      channel: string,
      day: number,
      relations: LegislationAmendmentRelation[],
    ) =>
      sync(
        sanitizeLegislationAmendments({
          channel,
          observedAt: `2026-10-${day}T10:00:00Z`,
          relations,
          coverage: { type: "complete" },
        }).unwrap(),
      );
    const conditional = {
      ...relation,
      effective: {
        type: "conditional",
        condition: { text: "When the rule takes effect", label: null },
        workingDate: "2999-01-01",
        actualDate: null,
      },
    } satisfies LegislationAmendmentRelation;
    const working = {
      ...relation,
      effective: { type: "date", on: "2999-01-01" },
    } satisfies LegislationAmendmentRelation;
    await write("bulk", 20, [conditional]);
    await write("sparql", 21, [working]);
    await write("bulk", 22, []);
    expect((await incoming()).items.at(0)).toMatchObject({
      effectiveDate: null,
      effectDetails: { type: "conflicting" },
      observations: [
        {
          status: "absent",
          channel: "bulk",
          lastPositive: {
            observedAt: "2026-10-20T10:00:00Z",
            relation: conditional,
          },
        },
        { status: "present", channel: "sparql", relation: working },
      ],
    });
    await write("bulk", 23, [conditional]);
    expect((await incoming()).items.at(0)).toMatchObject({
      effectiveDate: null,
      effectDetails: conditional.effective,
      observations: [
        { status: "present", channel: "bulk" },
        { status: "present", channel: "sparql" },
      ],
    });
    await write("sparql", 24, []);
    await write("bulk", 25, []);
    expect((await incoming()).items).toEqual([]);
  });

  test("complete named contributions retire unknown legacy presence while retaining its evidence", async () => {
    await sync(snapshot("2026-10-20T10:00:00Z", [relation]));
    await sync(
      sanitizeLegislationAmendments({
        channel: "bulk",
        observedAt: "2026-10-21T10:00:00Z",
        relations: [],
        coverage: {
          type: "partial",
          unlocatedRelations: 1,
          reason: "Unresolved link",
        },
      }).unwrap(),
    );
    expect((await incoming()).items.at(0)?.observations?.at(0)?.status).toBe(
      "present",
    );
    await sync(
      sanitizeLegislationAmendments({
        channel: "bulk",
        observedAt: "2026-10-22T10:00:00Z",
        relations: [relation],
        coverage: { type: "complete" },
      }).unwrap(),
    );
    expect((await incoming()).items.at(0)?.observations).toMatchObject([
      { status: "present", channel: "bulk" },
      { status: "historical", channel: "legacy", relation },
    ]);
    await sync(
      sanitizeLegislationAmendments({
        channel: "bulk",
        observedAt: "2026-10-23T10:00:00Z",
        relations: [],
        coverage: { type: "complete" },
      }).unwrap(),
    );
    expect((await incoming()).items).toEqual([]);
    await sync(snapshot("2026-10-24T10:00:00Z", [relation]));
    expect((await incoming()).items).toEqual([]);
  });

  test("a legacy snapshot delivered after a complete named one is retired as if it came first", async () => {
    const excluded = {
      ...relation,
      publisherId: "publisher:159-2026-2",
      affectedAnchor: "https://example.test/2012/89#section-1830b",
    } satisfies LegislationAmendmentRelation;
    await sync(
      sanitizeLegislationAmendments({
        channel: "bulk",
        observedAt: "2026-10-22T10:00:00Z",
        relations: [relation],
        coverage: { type: "complete" },
      }).unwrap(),
    );
    await sync(snapshot("2026-10-20T10:00:00Z", [relation, excluded]));
    const items = (await incoming()).items;
    expect(items.map(({ publisherId }) => publisherId)).toEqual([
      relation.publisherId,
    ]);
    expect(items.at(0)?.observations).toMatchObject([
      { status: "present", channel: "bulk" },
      { status: "historical", channel: "legacy", relation },
    ]);
  });

  test("same-channel bare dates retain conditional evidence and expose contradictory claims", async () => {
    const conditional = {
      ...relation,
      effective: {
        type: "conditional",
        condition: { text: "When the rule takes effect", label: null },
        workingDate: "2999-01-01",
        actualDate: null,
      },
    } satisfies LegislationAmendmentRelation;
    const write = async (
      day: number,
      effective: LegislationAmendmentRelation["effective"],
    ) =>
      sync(
        sanitizeLegislationAmendments({
          channel: "bulk",
          observedAt: `2026-10-${day}T10:00:00Z`,
          relations: [{ ...relation, effective }],
          coverage: { type: "complete" },
        }).unwrap(),
      );
    await write(20, conditional.effective);
    for (const [day, effective] of [
      [21, { type: "date", on: "2999-01-01" }],
      [22, { type: "not-stated", text: null }],
    ] as const) {
      await write(day, effective);
      expect((await incoming()).items.at(0)).toMatchObject({
        effectiveDate: null,
        effectDetails: conditional.effective,
        observations: [
          {
            relation: { effective },
            retainedConditional: {
              observedAt: "2026-10-20T10:00:00Z",
              relation: conditional,
            },
          },
        ],
      });
    }
    await write(23, {
      ...conditional.effective,
      condition: {
        text: "When the replacement rule takes effect",
        label: null,
      },
      actualDate: "2028-01-01",
    });
    expect((await incoming()).items.at(0)).toMatchObject({
      effectiveDate: "2028-01-01",
      effectDetails: {
        type: "conditional",
        condition: { text: "When the replacement rule takes effect" },
      },
    });
    expect(
      (await incoming()).items.at(0)?.observations?.at(0),
    ).not.toHaveProperty("retainedConditional");
    const changed = {
      ...conditional.effective,
      condition: {
        text: "When the replacement rule takes effect",
        label: "Retained label",
      },
      actualDate: "2028-01-01",
    };
    await write(24, changed);
    const missing = {
      ...changed,
      condition: { text: changed.condition.text, label: null },
      workingDate: null,
      actualDate: null,
    };
    await write(25, missing);
    expect((await incoming()).items.at(0)).toMatchObject({
      effectiveDate: "2028-01-01",
      effectDetails: changed,
      observations: [
        {
          relation: { effective: missing },
          retainedConditional: {
            observedAt: "2026-10-24T10:00:00Z",
            relation: { effective: changed },
          },
        },
      ],
    });
    const priorEvidence = (await incoming()).items;
    await write(26, missing);
    expect((await incoming()).items).toEqual(priorEvidence);
    await write(27, { type: "date", on: "2999-01-01" });
    expect((await incoming()).items.at(0)).toMatchObject({
      effectiveDate: "2028-01-01",
      effectDetails: changed,
      observations: [
        {
          relation: { effective: { type: "date", on: "2999-01-01" } },
          retainedConditional: {
            observedAt: "2026-10-25T10:00:00Z",
            relation: { effective: changed },
          },
        },
      ],
    });
    await write(28, { type: "date", on: "2028-01-01" });
    expect((await incoming()).items.at(0)).toMatchObject({
      effectiveDate: "2028-01-01",
      effectDetails: { type: "conditional", actualDate: "2028-01-01" },
    });
    await write(29, { type: "date", on: "2029-01-01" });
    expect((await incoming()).items.at(0)).toMatchObject({
      effectiveDate: null,
      effectDetails: { type: "conflicting" },
      observations: [
        {
          relation: { effective: { type: "date", on: "2029-01-01" } },
          retainedConditional: {
            observedAt: "2026-10-25T10:00:00Z",
            relation: {
              effective: { type: "conditional", actualDate: "2028-01-01" },
            },
          },
        },
      ],
    });
    const legislationDb: LegislationReadDb = async (read) =>
      await withPublicLawReaderRole(db, async (tx) => read(asTestRaw(tx)));
    const response = await readPublicLegislationHandler(
      documentId,
      legislationDb,
      "pages",
    );
    if ("code" in response) {
      throw new Error("Expected public conditional evidence fixture");
    }
    expect(response.pendingChanges.items.at(0)).toMatchObject({
      effectiveDate: null,
      effective: { type: "conflicting" },
      observations: [
        {
          relation: { effective: { type: "date", on: "2029-01-01" } },
          retainedConditional: {
            relation: {
              effective: {
                type: "conditional",
                condition: { text: "When the replacement rule takes effect" },
              },
            },
          },
        },
      ],
    });
  });

  test("incompatible dates remain readable as a conflict rather than an actual date", async () => {
    for (const [channel, on] of [
      ["bulk", "2027-01-01"],
      ["incremental", "2028-01-01"],
    ] as const) {
      await sync(
        sanitizeLegislationAmendments({
          channel,
          observedAt: "2026-10-20T10:00:00Z",
          relations: [{ ...relation, effective: { type: "date", on } }],
          coverage: { type: "complete" },
        }).unwrap(),
      );
    }
    expect((await incoming()).items.at(0)).toMatchObject({
      effectiveDate: null,
      effectDetails: { type: "conflicting" },
    });
  });

  test("every rejected observation stores its statute and preserves the previous snapshot", async () => {
    await sync(snapshot("2026-10-16T11:00:00Z", [relation]));
    const beforeRelations = await incoming();
    const beforeSnapshot = await readLegislationAmendmentSnapshot(
      asTestRaw(db),
      work,
    );

    for (const [index, rejection] of rejectedSnapshots().entries()) {
      const result = await processSingleLegislationDocument(
        {
          sourceId,
          eli: work.eli,
          title: `Civil Code ${index}`,
          country: "CZE",
          language: work.language,
          version: {
            type: "consolidation",
            validFrom: "2027-01-01",
            end: { type: "open" },
          },
          fulltext: `wording ${index}`,
          rawHash: `rejected-observation-${index}`,
          amendments: rejection.snapshot,
        },
        scopedDb,
        { corpus },
      );
      expect(result.type).toBe("stored");
      if (result.type === "stored") {
        expect(result.amendmentObservation.type).toBe("rejected");
        if (result.amendmentObservation.type === "rejected") {
          expect(result.amendmentObservation.error.reason).toBe(
            rejection.reason,
          );
        }
      }
      expect(await incoming()).toEqual(beforeRelations);
      expect(
        await readLegislationAmendmentSnapshot(asTestRaw(db), work),
      ).toEqual(beforeSnapshot);
    }
  });

  test("unchanged ingestion sanitizes a newer amendment observation", async () => {
    const input = {
      sourceId,
      eli: "eli/cz/sb/2012/91",
      title: "Act 91/2012",
      country: "CZE",
      language: "cs",
      version: {
        type: "consolidation",
        validFrom: "2027-01-01",
        end: { type: "open" },
      },
      fulltext: "§ 1",
      rawHash: "unchanged-amendment-contract-v1",
      amendments: {
        observedAt: "2026-10-16T11:00:00Z",
        relations: [relation],
        coverage: { type: "complete" },
      },
    } satisfies LegislationDocumentInput;
    const first = await processSingleLegislationDocument(input, scopedDb, {
      corpus,
    });
    expect(first).toMatchObject({ type: "stored", skipped: false });

    const stored = await processSingleLegislationDocument(
      {
        ...input,
        amendments: {
          ...input.amendments,
          observedAt: "2026-10-17T11:00:00Z",
          relations: [{ ...relation, amendingTitle: "Act\u0000 159/2026" }],
        },
      },
      scopedDb,
      { corpus },
    );

    expect(stored).toMatchObject({ type: "stored", skipped: true });
    expect(
      (
        await readLegislationAmendments(asTestRaw(db), {
          work: { ...work, eli: input.eli },
          direction: "incoming",
          limit: 10,
        })
      ).items.find(({ publisherId }) => publisherId === relation.publisherId)
        ?.amendingTitle,
    ).toBe("Act 159/2026");
  });

  test("ingestion carries amendment observations through public statute and version reads", async () => {
    const dated = {
      ...relation,
      publisherId: "publisher:201-2026-1",
      amendingEli: "eli/cz/sb/2026/201",
      amendingTitle: "Act 201/2026",
    } satisfies LegislationAmendmentRelation;
    const notStated = {
      ...relation,
      publisherId: "publisher:202-2026-1",
      amendingEli: "eli/cz/sb/2026/202",
      amendingTitle: "Act 202/2026",
      effective: {
        type: "not-stated",
        text: "On the occurrence of the stated event",
      },
    } satisfies LegislationAmendmentRelation;
    const amendments = snapshot("2026-10-16T11:00:00Z", [dated, notStated]);
    const input = {
      sourceId,
      eli: "eli/cz/sb/2012/90",
      title: "Act 90/2012",
      country: "CZE",
      language: "cs",
      version: {
        type: "consolidation",
        validFrom: "2027-01-01",
        end: { type: "open" },
      },
      fulltext: "§ 1",
      rawHash: "amendment-contract-v1",
      amendments,
    } satisfies LegislationDocumentInput;
    const stored = await processSingleLegislationDocument(input, scopedDb, {
      corpus,
    });
    expect(stored.type).toBe("stored");
    if (stored.type !== "stored") {
      throw new Error(`Expected a stored document, got ${stored.type}`);
    }
    const legislationDb: LegislationReadDb = async (read) =>
      await withPublicLawReaderRole(db, async (tx) =>
        read(asTestRaw<LegislationReadTransaction>(tx)),
      );
    const readAmendmentIds = async () => {
      const statute = await readPublicLegislationHandler(
        stored.id,
        legislationDb,
        "pages",
      );
      const versions = await listStatuteVersionsHandler({
        documentId: stored.id,
        query: {},
        legislationDb,
        surface: "pages",
      });
      if ("code" in statute || "code" in versions) {
        throw new Error("Expected amendment reader fixtures to exist");
      }
      return {
        pending: statute.pendingChanges.items
          .map(({ publisherId }) => publisherId)
          .toSorted(),
        amendedBy: versions.items
          .flatMap(({ amendedBy }) =>
            amendedBy.items.map(({ publisherId }) => publisherId),
          )
          .toSorted(),
      };
    };
    const expected = [dated.publisherId, notStated.publisherId].toSorted();

    setSystemTime(new Date("2026-10-18T10:00:00.000Z"));
    try {
      expect(await readAmendmentIds()).toEqual({
        pending: expected,
        amendedBy: [dated.publisherId],
      });

      await processSingleLegislationDocument(
        { ...input, amendments: undefined },
        scopedDb,
        { corpus },
      );
      expect(await readAmendmentIds()).toEqual({
        pending: expected,
        amendedBy: [dated.publisherId],
      });

      await processSingleLegislationDocument(
        {
          ...input,
          amendments: snapshot("2026-10-17T11:00:00Z", []),
        },
        scopedDb,
        { corpus },
      );
      expect(await readAmendmentIds()).toEqual({ pending: [], amendedBy: [] });
    } finally {
      setSystemTime();
    }
  });

  test("a versions page assigns same-day effects to its default version once", async () => {
    const otherVersionId = toSafeId<"legislationDocument">(
      "0198e331-e578-7000-8000-000000001a03",
    );
    const relations = Array.from(
      { length: LEGISLATION_AMENDMENT_PAGE_MAX },
      (_, index) => ({
        ...relation,
        publisherId: `publisher:same-day-${index.toString().padStart(3, "0")}`,
      }),
    );

    expect(
      await rejectionOf(
        db.transaction(async (tx) => {
          // Production identity constraints normally collapse same-date rows. The
          // handler still defends its response budget while such rows are present.
          await tx.execute(
            sql`DROP INDEX legislation_documents_legacy_version_lang_idx`,
          );
          await tx.insert(legislationDocuments).values({
            id: otherVersionId,
            sourceId,
            eli: work.eli,
            title: "Civil Code as one text",
            country: "CZE",
            language: work.language,
            contentHash: "b".repeat(64),
            versionValidFrom: "2027-01-01",
            expressionKind: "unversioned",
          });
          await syncLegislationAmendmentsTx(testTransaction(tx), {
            work,
            snapshot: snapshot("2026-10-18T11:00:00Z", relations),
          });
          const versions = await listStatuteVersionsHandler({
            documentId,
            query: {},
            legislationDb: async (read) =>
              await read(asTestRaw<LegislationReadTransaction>(tx)),
            surface: "pages",
          });
          if (!("items" in versions)) {
            throw new Error("Expected same-day version fixtures to exist");
          }

          // These links restate one instruction, so a read shows it once and
          // names every link: each stored link is still reachable.
          const projected = versions.items.flatMap(({ id, amendedBy }) =>
            amendedBy.items.flatMap((effect) =>
              [effect.publisherId, ...effect.duplicatePublisherIds].map(
                (publisherId) => ({ ownerId: id, publisherId }),
              ),
            ),
          );
          expect(projected.length).toBeLessThanOrEqual(
            LEGISLATION_AMENDMENT_PAGE_MAX,
          );
          expect(
            projected.map(({ publisherId }) => publisherId).toSorted(),
          ).toEqual(relations.map(({ publisherId }) => publisherId).toSorted());
          expect(
            new Set(projected.map(({ publisherId }) => publisherId)).size,
          ).toBe(LEGISLATION_AMENDMENT_PAGE_MAX);
          expect(
            projected.every(({ ownerId }) => ownerId === otherVersionId),
          ).toBe(true);

          tx.rollback();
        }),
      ),
    ).toBeInstanceOf(TransactionRollbackError);
  });

  test("effects of the look-ahead version never crowd out a returned version", async () => {
    await db.insert(legislationDocuments).values({
      id: toSafeId<"legislationDocument">(
        "0198e331-e578-7000-8000-000000001a04",
      ),
      sourceId,
      eli: work.eli,
      title: "Civil Code",
      country: "CZE",
      language: work.language,
      contentHash: "c".repeat(64),
      versionValidFrom: "2026-01-01",
    });
    const opening = {
      ...relation,
      publisherId: "publisher:z-opening",
    } satisfies LegislationAmendmentRelation;
    const earlier = Array.from(
      { length: LEGISLATION_AMENDMENT_PAGE_MAX },
      (_, index) =>
        ({
          ...relation,
          publisherId: `publisher:a-${index.toString().padStart(3, "0")}`,
          effective: { type: "date", on: "2026-01-01" },
        }) satisfies LegislationAmendmentRelation,
    );
    await sync(snapshot("2026-10-18T11:00:00Z", [...earlier, opening]));

    const versions = await listStatuteVersionsHandler({
      documentId,
      query: { limit: 1 },
      legislationDb: async (read) =>
        await withPublicLawReaderRole(db, async (tx) =>
          read(asTestRaw<LegislationReadTransaction>(tx)),
        ),
      surface: "pages",
    });
    if (!("items" in versions)) {
      throw new Error("Expected version fixtures to exist");
    }

    expect(
      versions.items.map(({ id, amendedBy }) => ({
        id,
        effects: amendedBy.items.map(({ publisherId }) => publisherId),
      })),
    ).toEqual([{ id: documentId, effects: [opening.publisherId] }]);
  });

  test("public reads tolerate the pre-grant schema and expose amendments after the grant", async () => {
    await sync(snapshot("2026-10-16T11:00:00Z", [relation]));
    const amendmentRelations = [
      legislationAmendmentSnapshots,
      legislationAmendments,
    ] as const;
    const setAmendmentGrants = async (action: "GRANT" | "REVOKE") => {
      for (const definition of amendmentRelations) {
        const table = getTableName(definition);
        const columns = grantedPublicLawColumns(
          table,
          PUBLIC_LAW_COLUMN_GRANTS_BY_RELATION[table],
          new Set(
            Object.values(getColumns(definition)).map((column) => {
              if (!is(column, Column)) {
                return panic(`Expected a table column in ${table}`);
              }
              return column.name;
            }),
          ),
        );
        const direction = action === "GRANT" ? "TO" : "FROM";
        await db.execute(
          sql.raw(
            `${action} SELECT (${columns.map((column) => `"${column}"`).join(", ")}) ON TABLE "${table}" ${direction} stella_public_law_reader`,
          ),
        );
      }
    };
    const legislationDb: LegislationReadDb = async (read) =>
      await withPublicLawReaderRole(db, async (tx) =>
        read(asTestRaw<LegislationReadTransaction>(tx)),
      );
    const readBoth = async () => ({
      statute: await readPublicLegislationHandler(
        documentId,
        legislationDb,
        "pages",
      ),
      versions: await listStatuteVersionsHandler({
        documentId,
        query: {},
        legislationDb,
        surface: "pages",
      }),
    });

    // Pending changes are those effective after the legal day; pin the day
    // before the fixture's 2027-01-01 effective date.
    setSystemTime(new Date("2026-10-18T10:00:00.000Z"));
    try {
      await setAmendmentGrants("REVOKE");
      const beforeGrant = await readBoth();
      expect(beforeGrant.statute).toMatchObject({
        pendingChanges: AMENDMENTS_NOT_TRACKED,
      });
      expect(beforeGrant.versions).toMatchObject({
        items: [{ amendedBy: AMENDMENTS_NOT_TRACKED }],
      });

      await setAmendmentGrants("GRANT");
      const afterGrant = await readBoth();
      expect(afterGrant.statute).toMatchObject({
        pendingChanges: {
          items: [{ publisherId: relation.publisherId }],
        },
      });
      expect(afterGrant.versions).toMatchObject({
        items: [
          { amendedBy: { items: [{ publisherId: relation.publisherId }] } },
        ],
      });

      // On its effective day the amendment is in force, no longer pending.
      setSystemTime(new Date("2027-01-01T10:00:00.000Z"));
      expect(
        await readPublicLegislationHandler(documentId, legislationDb, "pages"),
      ).toMatchObject({ pendingChanges: { items: [] } });
    } finally {
      setSystemTime();
      await setAmendmentGrants("GRANT");
    }
  });

  test("replay and stale observations converge while staged dates and same-day acts retain their identities", async () => {
    const staged = {
      ...relation,
      publisherId: "publisher:159-2026-2",
      affectedAnchor: "https://example.test/2012/89#section-1830b",
      effective: { type: "date", on: "2027-07-01" },
    } satisfies LegislationAmendmentRelation;
    const sameDay = {
      ...relation,
      publisherId: "publisher:160-2026-1",
      amendingEli: "eli/cz/sb/2026/160",
      amendingTitle: "Act 160/2026",
    } satisfies LegislationAmendmentRelation;
    const conditional = {
      ...relation,
      publisherId: "publisher:161-2026-1",
      amendingEli: "eli/cz/sb/2026/161",
      effective: {
        type: "not-stated",
        text: "On the occurrence of the stated event",
      },
    } satisfies LegislationAmendmentRelation;
    const first = snapshot("2026-10-16T10:00:00Z", [
      relation,
      staged,
      sameDay,
      conditional,
    ]);
    expect(await sync(first)).toBe("applied");
    const rows = await incoming();
    expect(rows.items).toHaveLength(4);
    expect(
      rows.items
        .filter((row) => row.effectiveDate === "2027-01-01")
        .map((row) => row.amendingEli)
        .toSorted(),
    ).toEqual([relation.amendingEli, sameDay.amendingEli]);
    expect(
      rows.items.find((row) => row.publisherId === staged.publisherId)
        ?.effectiveDate,
    ).toBe("2027-07-01");
    expect(
      rows.items.find((row) => row.publisherId === conditional.publisherId),
    ).toMatchObject({
      effectiveType: "not-stated",
      effectiveDate: null,
      effectiveText: conditional.effective.text,
    });
    expect(
      await sync(
        sanitizeLegislationAmendments({
          observedAt: "2026-10-18T10:00:00Z",
          relations: [],
          coverage: {
            type: "not-stated",
            reason: "No relation model in this source channel",
          },
        }).unwrap(),
      ),
    ).toBe("not-observed");
    expect(await incoming()).toEqual(rows);
    expect(await sync(first)).toBe("superseded");
    expect(await incoming()).toEqual(rows);
    expect(await sync(snapshot("2026-10-16T11:00:00Z", first.relations))).toBe(
      "applied",
    );
    const refreshed = await incoming();
    expect(refreshed).toEqual(rows);
    expect(await sync(snapshot("2026-10-16T10:30:00Z", []))).toBe("superseded");
    expect(await incoming()).toEqual(refreshed);
    const pending = await readLegislationAmendments(asTestRaw(db), {
      work,
      direction: "incoming",
      limit: 10,
      effectiveAfter: "2027-01-01",
    });
    expect(pending.items.map((row) => row.publisherId)).toEqual([
      staged.publisherId,
      conditional.publisherId,
    ]);
    const outgoing = await readLegislationAmendments(asTestRaw(db), {
      work: { ...work, eli: relation.amendingEli },
      direction: "outgoing",
      limit: 10,
    });
    expect(outgoing.items.map((row) => row.publisherId).toSorted()).toEqual([
      relation.publisherId,
      staged.publisherId,
    ]);
    const firstPage = await incoming(2);
    const secondPage = await incoming(2, firstPage.nextCursor);
    expect([...firstPage.items, ...secondPage.items]).toEqual(refreshed.items);
    expect(secondPage.nextCursor).toBeNull();
    expect(
      (
        await readLegislationAmendmentSnapshot(asTestRaw(db), work)
      )?.observedAt.toISOString(),
    ).toBe("2026-10-16T11:00:00.000Z");
  });
  test("failed transactions roll back relation effects and the observation watermark", async () => {
    await sync(snapshot("2026-10-16T11:00:00Z", [relation]));
    const before = await incoming();
    expect(
      await rejectionOf(
        db.transaction(async (tx) => {
          await syncLegislationAmendmentsTx(testTransaction(tx), {
            work,
            snapshot: snapshot("2026-10-17T10:00:00Z", []),
          });
          tx.rollback();
        }),
      ),
    ).toBeInstanceOf(TransactionRollbackError);
    expect(await incoming()).toEqual(before);
    expect(
      (
        await readLegislationAmendmentSnapshot(asTestRaw(db), work)
      )?.observedAt.toISOString(),
    ).toBe("2026-10-16T11:00:00.000Z");
  });
  test("relation-bearing observations supersede an absence-only channel even when fetched earlier", async () => {
    await sync(
      sanitizeLegislationAmendments({
        observedAt: "2026-10-18T10:00:00Z",
        relations: [],
        coverage: {
          type: "not-stated",
          reason: "No relation model in this source channel",
        },
      }).unwrap(),
    );
    expect(await sync(snapshot("2026-10-16T11:00:00Z", [relation]))).toBe(
      "applied",
    );
    expect((await incoming()).items.map((row) => row.publisherId)).toEqual([
      relation.publisherId,
    ]);
  });
  test("a newer empty snapshot clears effects", async () => {
    await sync(snapshot("2026-10-16T11:00:00Z", [relation]));
    await sync(snapshot("2026-10-18T10:00:00Z", []));
    expect((await incoming()).items).toEqual([]);
  });
});
