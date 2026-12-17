import { panic, Result } from "better-result";
import { describe, expect, test } from "bun:test";

import { sha256Hex } from "@stll/sha256/bun";

import { prepareSkillCitations } from "@/api/lib/agent-skills/citations";
import {
  readSkillLawChanges,
  readSkillProvision,
} from "@/api/lib/agent-skills/law-history";
import type { LegislationReadDb } from "@/api/lib/legislation-public-read-db";
import { withGatedTestClients } from "@/api/tests/gated-test-database";
import { legalDayFromToday } from "@/api/tests/helpers/legal-day";
import { seedSkillLawHistory } from "@/api/tests/helpers/skill-law-history";
import { transactionScopedDb } from "@/api/tests/helpers/test-transaction";

type History = Awaited<ReturnType<typeof seedSkillLawHistory>>;

const withHistory = async (
  kind: "dated" | "undated",
  run: (history: History, legislationDb: LegislationReadDb) => Promise<void>,
) =>
  await withGatedTestClients(
    process.env["DATABASE_URL"] ?? panic("DATABASE_URL required"),
    async ({ openClient }) => {
      const { db } = openClient();
      const history = await seedSkillLawHistory(db, kind);
      try {
        await run(history, transactionScopedDb(db));
      } finally {
        await history.cleanup();
      }
    },
  );

describe.skipIf(process.env["STELLA_RUN_POSTGRES_TESTS"] !== "true")(
  "skill citations and provision wording",
  () => {
    test("one batch resolves distinct paragraphs and repeated mentions", async () => {
      await withHistory("undated", async (history, legislationDb) => {
        let reads = 0;
        const counted: LegislationReadDb = async (run) => {
          reads += 1;
          return await legislationDb(run);
        };
        const prepared = await prepareSkillCitations(
          [
            "§ 204/1 o. s. ř.",
            "§ 204/2 o. s. ř.",
            "§ 204/1 o. s. ř.",
            "§ 204/3 o. s. ř.",
            "§ 1 OZ",
          ].join("\n"),
          counted,
        );
        expect(reads).toBe(1);
        expect(prepared.rows.map((row) => row.snapshotText)).toEqual([
          history.previously,
          "(2) Opožděné odvolání soud odmítne.",
          history.previously,
        ]);
        expect(prepared.unresolved).toBe(2);
      });
    });
    test("only a change to the cited paragraph counts, once across reprints", async () => {
      await withHistory("dated", async (history, legislationDb) => {
        const { documentId, anchor, appliedVersion, previously, publish } =
          history;
        const citation = {
          documentId,
          anchor,
          appliedVersion,
          kind: "dated" as const,
          snapshotText: null,
          snapshotHash: null,
        };
        expect(
          await readSkillProvision({ documentId, anchor, legislationDb }),
        ).toEqual({
          text: previously,
          versionValidFrom: appliedVersion,
          eli: history.eli,
        });
        expect(
          await readSkillProvision({
            documentId,
            anchor: "par_204-odst_3",
            legislationDb,
          }),
        ).toBeNull();

        const today = legalDayFromToday("CZE", 0);
        await publish({
          from: today,
          text: previously.replaceAll(" ", "\u00a0"),
          other: "(2) Opožděné odvolání odmítne předseda senátu.",
        });
        expect(await readSkillLawChanges(citation, legislationDb)).toEqual(
          Result.ok({ items: [], next: null }),
        );

        const now = "(1) Odvolání se podává do dvaceti dnů.";
        const inForce = legalDayFromToday("CZE", 40);
        const versionKey = await publish({ from: inForce, text: now });
        await publish({
          from: legalDayFromToday("CZE", 80),
          text: now,
          other: "(2) Odvolací soud o odmítnutí vyrozumí účastníky.",
        });
        const expected = Result.ok({
          items: [{ previously, now, inForce, versionKey, transitional: null }],
          next: { id: versionKey, opening: inForce },
        });
        expect(
          await readSkillLawChanges(citation, legislationDb, {
            id: versionKey,
            opening: inForce,
          }),
        ).toEqual(Result.ok({ items: [], next: null }));
        expect(await readSkillLawChanges(citation, legislationDb)).toEqual(
          expected,
        );
        expect(await readSkillLawChanges(citation, legislationDb)).toEqual(
          expected,
        );
      });
    });

    test("current wording still differs when the introducing version has expired", async () => {
      await withHistory("dated", async (history, legislationDb) => {
        const { documentId, anchor, appliedVersion, publish } = history;
        await publish({ from: legalDayFromToday("CZE", -30) });
        const current = await publish({
          from: legalDayFromToday("CZE", -1),
          other: "(2) Nový odstavec.",
        });
        const result = await readSkillLawChanges(
          {
            documentId,
            anchor,
            appliedVersion,
            kind: "dated",
            snapshotText: null,
            snapshotHash: null,
          },
          legislationDb,
        );
        expect(result.unwrap().items.map((item) => item.versionKey)).toEqual([
          current,
        ]);
      });
    });

    test("a mutable undated work compares against the saved text without assigning a date", async () => {
      await withHistory("undated", async (history, legislationDb) => {
        const { documentId, anchor, previously, publish } = history;
        const citation = {
          documentId,
          anchor,
          kind: "undated" as const,
          appliedVersion: null,
          snapshotText: previously,
          snapshotHash: sha256Hex(previously),
        };
        expect(await readSkillLawChanges(citation, legislationDb)).toEqual(
          Result.ok({ items: [], next: null }),
        );
        const now = "(1) Odvolání se podává ve lhůtě jednoho měsíce.";
        expect(await publish({ text: now })).toBe(documentId);
        expect(await readSkillLawChanges(citation, legislationDb)).toEqual(
          Result.ok({
            items: [
              {
                previously,
                now,
                inForce: null,
                transitional: null,
                versionKey: sha256Hex(now),
              },
            ],
            next: null,
          }),
        );
      });
    });
  },
);
