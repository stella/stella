import { panic, Result } from "better-result";
import { describe, expect, test } from "bun:test";
import { eq, inArray, sql } from "drizzle-orm";
import { readFileSync } from "node:fs";
import path from "node:path";

import { organization, user } from "@/api/db/auth-schema";
import {
  CASE_LAW_DECISION_ALIAS_PAIR_KIND,
  caseLawDecisionAliases,
  caseLawDecisions,
  caseLawIndexJobs,
  caseLawSources,
  legalReaderAnnotations,
} from "@/api/db/schema";
import { createScopedDb, markRlsDatabase } from "@/api/db/scoped";
import { redactCaseLawDecision } from "@/api/handlers/case-law/erasure";
import { createSafeId } from "@/api/lib/branded-types";
import type {
  CaseLawPublicReadDb,
  CaseLawPublicReadTransaction,
} from "@/api/lib/case-law-public-read-db";
import { deleteCorpusDocument } from "@/api/lib/legal-search/corpus-storage";
import {
  openGatedTestDatabase,
  withGatedTestClients,
} from "@/api/tests/gated-test-database";
import { mintAuthProviderId } from "@/api/tests/helpers/auth-provider-id";
import { deleteOrganizationsForTest } from "@/api/tests/helpers/organization-deletion";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { transactionScopedDb } from "@/api/tests/helpers/test-transaction";
import {
  explainRoot,
  scanOccurrences,
} from "@/api/tests/query-plans/plan-walker";

import { readMatterLinkDecisions } from "./matter-link-decisions";
import {
  CaseLawWithdrawalReadError,
  readWithdrawnCopies,
} from "./withdrawn-copies";

type PlanReader = (
  db: CaseLawPublicReadDb,
  ids: Parameters<typeof readMatterLinkDecisions>[1],
) => Promise<unknown>;

const planReaders = {
  "lib/case-law/withdrawn-copies.ts": async (caseLawDb, decisionIds) =>
    (
      await readWithdrawnCopies({ values: null, decisionIds, caseLawDb })
    ).unwrap(),
  "lib/case-law/matter-link-decisions.ts": readMatterLinkDecisions,
} satisfies Record<string, PlanReader>;

test("every withdrawal status reader is covered by the plan test", () => {
  const cwd = path.resolve(import.meta.dir, "../..");
  const readers = [];
  for (const file of new Bun.Glob("**/*.{ts,tsx}").scanSync({ cwd })) {
    if (file.includes(".test.") || file.startsWith("tests/")) {
      continue;
    }
    const source = readFileSync(path.join(cwd, file), "utf-8");
    if (
      /\bwithdrawnReferenceSql\b|\bcaseLawWithdrawalStatus\b(?!:)|\b(?:from|join)\s+(?:"?public"?\.)?"?case_law_withdrawal_status\b/iu.test(
        source,
      ) &&
      file !== "db/schema/case-law-withdrawal-status.ts"
    ) {
      readers.push(file);
    }
  }
  expect(readers.toSorted()).toEqual(Object.keys(planReaders).toSorted());
});

const enabled = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";

describe.skipIf(!enabled)("withdrawn copies (postgres)", () => {
  const url =
    process.env["DATABASE_URL"] ??
    panic("Withdrawal tests require DATABASE_URL");
  const { db, cleanUp } = openGatedTestDatabase(url);
  const sourceId = createSafeId<"caseLawSource">();
  const ids = [
    createSafeId<"caseLawDecision">(),
    createSafeId<"caseLawDecision">(),
    createSafeId<"caseLawDecision">(),
  ];
  const orgId = mintAuthProviderId<"organization">();
  const userId = mintAuthProviderId<"user">();
  const tenantDb = createScopedDb(markRlsDatabase(db), [], orgId, userId);
  const annotationId = createSafeId<"legalReaderAnnotation">();
  const scopedDb = transactionScopedDb(db);
  let lookups = 0;
  const reader = asTestRaw<CaseLawPublicReadDb>(
    async <T>(read: (tx: CaseLawPublicReadTransaction) => Promise<T>) => {
      lookups++;
      return await db.transaction(async (tx) => {
        await tx.execute(sql`SET LOCAL ROLE stella_public_law_reader`);
        return await read(tx);
      });
    },
  );

  cleanUp(async () => {
    await tenantDb((tx) =>
      tx
        .delete(legalReaderAnnotations)
        .where(eq(legalReaderAnnotations.id, annotationId)),
    );
    await db
      .delete(caseLawDecisionAliases)
      .where(inArray(caseLawDecisionAliases.retiredDecisionId, ids));
    await db
      .delete(caseLawIndexJobs)
      .where(inArray(caseLawIndexJobs.decisionId, ids));
    await db.delete(caseLawDecisions).where(inArray(caseLawDecisions.id, ids));
    await db.delete(caseLawSources).where(eq(caseLawSources.id, sourceId));
    await deleteOrganizationsForTest(db, [orgId]);
    await db.delete(user).where(eq(user.id, userId));
  });

  test("canonical redaction covers inline and standalone documents without changing tenant copies", async () => {
    const [inline, standalone, active] = ids;
    if (
      inline === undefined ||
      standalone === undefined ||
      active === undefined
    ) {
      panic("Withdrawal fixture requires three decisions");
    }
    await db.insert(user).values({
      id: userId,
      name: "Reader",
      email: `${userId}@example.test`,
      emailVerified: true,
    });
    await db.insert(organization).values({
      id: orgId,
      name: "Reader organization",
      slug: orgId,
      createdAt: new Date(),
    });
    await db.insert(caseLawSources).values({
      id: sourceId,
      adapterKey: `withdrawal-${sourceId}`,
      name: "Fixture",
      enabled: false,
    });
    await db.insert(caseLawDecisions).values(
      ids.map((id) => ({
        id,
        sourceId,
        sourceDocumentId: id,
        caseNumber: id,
        court: "Fixture court",
        country: "POL",
        language: "pl",
        fulltext: "Judgment quotation",
        metadata: { legalSentence: "Delivery terms", keywords: ["delivery"] },
        contentHash: "fixture-hash",
        textS3Key: id === standalone ? `corpus/${id}.txt` : null,
      })),
    );
    await tenantDb((tx) =>
      tx.insert(legalReaderAnnotations).values({
        id: annotationId,
        organizationId: orgId,
        userId,
        targetType: "decision",
        targetId: inline,
        kind: "comment",
        blockAnchorId: "p1",
        startOffset: 0,
        endOffset: 18,
        quote: "Judgment quotation",
        body: "My own note",
      }),
    );
    const before = (
      await readWithdrawnCopies({
        values: null,
        decisionIds: ids,
        caseLawDb: reader,
      })
    ).unwrap();
    expect(before.marker(null, inline)).toBeNull();
    const summary = async () =>
      (await readMatterLinkDecisions(reader, [active])).at(0);
    expect(await summary()).toMatchObject({
      decisionId: active,
      headnote: "Delivery terms",
      keywords: ["delivery"],
    });
    await db.insert(caseLawDecisionAliases).values({
      canonicalDecisionId: inline,
      retiredDecisionId: active,
      pairKind: CASE_LAW_DECISION_ALIAS_PAIR_KIND.sourceTwin,
    });
    const hiddenSummary = {
      decisionId: active,
      headnote: null,
      keywords: null,
    };
    expect(await summary()).toMatchObject(hiddenSummary);
    const retired = (
      await readWithdrawnCopies({
        values: null,
        decisionIds: [active],
        caseLawDb: reader,
      })
    ).unwrap();
    expect(retired.marker(null, active)).toBeNull();
    await db
      .update(caseLawDecisions)
      .set({ textWithdrawnAt: new Date("2026-03-16") })
      .where(eq(caseLawDecisions.id, inline));
    const saved = (
      await readWithdrawnCopies({
        values: null,
        decisionIds: [active],
        caseLawDb: reader,
      })
    ).unwrap();
    expect(saved.marker(null, active)).not.toBeNull();
    expect(await summary()).toMatchObject(hiddenSummary);
    await db
      .update(caseLawDecisions)
      .set({ textWithdrawnAt: null })
      .where(eq(caseLawDecisions.id, inline));
    await db
      .delete(caseLawDecisionAliases)
      .where(eq(caseLawDecisionAliases.retiredDecisionId, active));
    for (const decisionId of [inline, standalone]) {
      const redacted = await redactCaseLawDecision({
        reason: "takedown",
        decisionId,
        scopedDb,
        sweepRaw: async () => ({ type: "swept", legacy: "none" }),
        deleteCorpus: async (keys, options) =>
          await deleteCorpusDocument(keys, {
            ...options,
            deleteObject: async () => undefined,
          }),
      });
      expect(redacted.isOk()).toBe(true);
    }
    const unknown = createSafeId<"caseLawDecision">();
    for (const size of [10, 100]) {
      lookups = 0;
      const projection = (
        await readWithdrawnCopies({
          values: Array.from({ length: size }, (_, index) => ({
            decisionId:
              index === 0 ? inline : createSafeId<"caseLawDecision">(),
          })),
          decisionIds: [standalone, active, unknown],
          locale: "cs",
          caseLawDb: reader,
        })
      ).unwrap();
      expect(lookups).toBe(1);
      expect(projection.marker(null, inline)).toBe("Staženo vydavatelem");
      expect(projection.marker(null, standalone)).toBe("Staženo vydavatelem");
      expect(projection.marker(null, active)).toBeNull();
      expect(projection.marker(null, unknown)).toBeNull();
      const row =
        (
          await tenantDb((tx) =>
            tx
              .select()
              .from(legalReaderAnnotations)
              .where(eq(legalReaderAnnotations.id, annotationId)),
          )
        ).at(0) ?? panic("Missing annotation fixture");
      expect(projection.annotation(row, inline)).toMatchObject({
        quote: "Staženo vydavatelem",
        body: "My own note",
      });
      expect(row.quote).toBe("Judgment quotation");
    }
    const stored = (
      await tenantDb((tx) =>
        tx
          .select()
          .from(legalReaderAnnotations)
          .where(eq(legalReaderAnnotations.id, annotationId)),
      )
    ).at(0);
    expect(stored?.quote).toBe("Judgment quotation");
    expect(stored?.body).toBe("My own note");
  });

  test("withdrawal status readers look up saved ids by key", async () => {
    await withGatedTestClients(url, async ({ openClient }) => {
      const statements: { query: string; params: unknown[] }[] = [];
      const { db: planDb, sql: client } = openClient({
        max: 1,
        logger: {
          logQuery: (query, params) => {
            statements.push({ query, params });
          },
        },
      });
      const tx = asTestRaw<CaseLawPublicReadTransaction>(planDb);
      const planReader = asTestRaw<CaseLawPublicReadDb>(
        async <T>(read: (reader: CaseLawPublicReadTransaction) => Promise<T>) =>
          await read(tx),
      );
      const source = createSafeId<"caseLawSource">();
      // This file owns a fresh worker clone. Analyze committed rows before switching roles.
      // Keep the 500-id lookup selective and both smaller tables above the scan threshold.
      await planDb.insert(caseLawSources).values({
        id: source,
        adapterKey: `plan-${source}`,
        name: "Fixture",
        enabled: false,
      });
      await planDb.execute(sql`
        INSERT INTO case_law_decisions
          (id, source_id, case_number, court, country, language, fulltext, text_withdrawn_at)
        SELECT gen_random_uuid(), ${source}, n::text, 'Fixture', 'POL', 'pl',
          repeat('Judgment. ', 120), CASE WHEN n % 6 = 0 THEN now() END
        FROM generate_series(1, 3000) n`);
      await planDb.execute(sql`
        INSERT INTO case_law_removed_decisions (decision_id)
        SELECT gen_random_uuid() FROM generate_series(1, 750)`);
      await planDb.execute(sql`
        INSERT INTO case_law_decision_aliases
          (retired_decision_id, canonical_decision_id, pair_kind)
        SELECT id, canonical, ${CASE_LAW_DECISION_ALIAS_PAIR_KIND.sourceTwin}
        FROM (
          SELECT id, case_number, lead(id) OVER (ORDER BY case_number::int) AS canonical
          FROM case_law_decisions WHERE source_id = ${source}
        ) pairs WHERE case_number::int % 6 = 5`);
      await client.unsafe(
        "ANALYZE case_law_decisions, case_law_removed_decisions, case_law_decision_aliases",
      );
      await client.unsafe("BEGIN READ ONLY");
      try {
        const rows = await planDb
          .select({ id: caseLawDecisions.id })
          .from(caseLawDecisions)
          .where(eq(caseLawDecisions.sourceId, source))
          .limit(500);
        expect(rows).toHaveLength(500);
        await client.unsafe("SET LOCAL ROLE stella_public_law_reader");
        for (const [file, run] of Object.entries(planReaders)) {
          for (const size of [1, 10, 500]) {
            statements.length = 0;
            await run(
              planReader,
              rows.slice(0, size).map(({ id }) => id),
            );
            expect(statements).toHaveLength(1);
            const { query, params } =
              statements.at(0) ?? panic("Missing status lookup");
            const root = explainRoot(
              await client.unsafe(`EXPLAIN (FORMAT JSON) ${query}`, params),
            );
            const scans = scanOccurrences(root);
            const copies =
              query.match(/\bfrom\s+"case_law_withdrawal_status"/giu)?.length ??
              0;
            expect(copies).toBeGreaterThan(0);
            for (const [relation, key] of Object.entries({
              // The index on source and id is a key lookup too.
              case_law_decisions: /(?:^|AND )\(+id = /u,
              case_law_removed_decisions: /^\(decision_id = /u,
              case_law_decision_aliases: /^\(retired_decision_id = /u,
            })) {
              const reads = scans.filter((scan) => scan.relation === relation);
              expect(reads.length).toBeGreaterThanOrEqual(copies);
              for (const scan of reads) {
                expect(
                  scan.indexCond ?? scan.nodeType,
                  `${file} / ${size} / ${scan.alias ?? relation}`,
                ).toMatch(key);
              }
            }
            for (const alias of [
              /^case_law_decisions(?:_\d+)?$/u,
              /^decision(?:_\d+)?$/u,
            ]) {
              expect(
                scans.filter(
                  (scan) =>
                    scan.relation === "case_law_decisions" &&
                    alias.test(scan.alias ?? ""),
                ).length,
              ).toBeGreaterThanOrEqual(copies);
            }
          }
        }
      } finally {
        await client.unsafe("ROLLBACK");
      }
    });
  });

  test("a failed status read is a failure rather than an unknown verdict", async () => {
    const failed = asTestRaw<CaseLawPublicReadDb>(
      async () => await Promise.reject(new TypeError("Fixture read failure")),
    );
    const read = await readWithdrawnCopies({
      values: null,
      decisionIds: ids,
      caseLawDb: failed,
    });
    expect(Result.isError(read)).toBe(true);
    if (read.isErr()) {
      expect(read.error).toBeInstanceOf(CaseLawWithdrawalReadError);
    }
  });
});
