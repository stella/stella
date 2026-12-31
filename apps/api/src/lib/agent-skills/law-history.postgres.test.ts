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
    test.each(["dated", "undated"] as const)(
      "%s work without blocks needs a recoverable baseline",
      async (kind) => {
        await withHistory(kind, async (history, legislationDb) => {
          const from = history.appliedVersion;
          expect(
            await history.publish({
              from,
              structure: "plain",
              text: "Plain text only.",
            }),
          ).toBe(history.documentId);
          const body = "§ 204/1 o. s. ř.";
          const prepared = await prepareSkillCitations(body, legislationDb);
          if (kind === "undated") {
            expect(prepared).toEqual({ body, rows: [], unresolved: 1 });
            return;
          }
          expect(prepared.unresolved).toBe(0);
          const pin = prepared.rows.at(0) ?? panic("Missing dated pin");
          expect(pin).toMatchObject({
            kind,
            documentId: history.documentId,
            appliedVersion: from,
            anchor: history.anchor,
            snapshotText: null,
            snapshotHash: null,
          });
          expect(
            await history.publish({ from, text: history.previously }),
          ).toBe(history.documentId);
          await history.publish();
          expect(
            (await readSkillLawChanges(pin, legislationDb)).unwrap().items,
          ).toMatchObject([
            { previously: history.previously, inForce: "2099-01-01" },
          ]);
        });
      },
    );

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
    test.each([-1, 0, 1])(
      "open changes with a cutoff are never announced (cutoff offset %i)",
      async (offset) => {
        await withHistory(
          "dated",
          async (
            { publish, documentId, anchor, appliedVersion },
            legislationDb,
          ) => {
            const from = legalDayFromToday("CZE", 10);
            await publish({
              from,
              claimCutoff: legalDayFromToday("CZE", 10 + offset),
            });
            const changes = await readSkillLawChanges(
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
            expect(
              changes.unwrap().items.map(({ inForce }) => inForce),
            ).toEqual([]);
          },
        );
      },
    );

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
        const versionId = await publish({ from: inForce, text: now });
        const versionKey = sha256Hex(JSON.stringify([versionId, inForce, now]));
        await publish({
          from: legalDayFromToday("CZE", 80),
          text: now,
          other: "(2) Odvolací soud o odmítnutí vyrozumí účastníky.",
        });
        const expected = Result.ok({
          items: [
            {
              previously,
              now,
              inForce,
              versionKey,
              transitional: null,
              recordedAt: expect.any(Date),
            },
          ],
          next: { id: versionId, opening: inForce },
        });
        expect(
          await readSkillLawChanges(citation, legislationDb, {
            id: versionId,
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
        const [change] = result.unwrap().items;
        expect(change?.versionKey).toBe(
          sha256Hex(
            JSON.stringify([
              current,
              legalDayFromToday("CZE", -1),
              change?.now,
            ]),
          ),
        );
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
                recordedAt: null,
              },
            ],
            next: null,
          }),
        );
      });
    });
  },
);
