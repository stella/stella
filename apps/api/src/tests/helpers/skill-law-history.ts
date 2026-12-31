import { panic, Result } from "better-result";
import { eq } from "drizzle-orm";

import { LEGISLATION_IDENTITY_MODES } from "@stll/api-contract/legislation-expression";
import type { DocumentAst } from "@stll/legal-ast/document-ast";
import { sha256Hex } from "@stll/sha256/bun";

import { legislationDocuments, legislationSources } from "@/api/db/schema";
import { createSafeId } from "@/api/lib/branded-types";
import { processSingleLegislationDocument } from "@/api/tests/helpers/legislation-observation";
import { transactionScopedDb } from "@/api/tests/helpers/test-transaction";

const NAMESPACE = "skills";
const ANCHOR = "par_204-odst_1";
const PREVIOUS =
  "(1) Odvolání se podává do patnácti dnů od doručení rozhodnutí.";
const NEXT = "(1) Odvolání se podává do třiceti dnů od doručení rozhodnutí.";

type Publication = {
  claimCutoff?: string;
  structure?: "blocks" | "plain";
  from?: string | null;
  text?: string | null;
  other?: string;
};

/** Invented wording for isolated databases. The writer closes windows and enqueues changes. */
export const seedSkillLawHistory = async (
  db: Parameters<typeof transactionScopedDb>[0],
  kind: "dated" | "undated" = "dated",
) => {
  const sourceId = createSafeId<"legislationSource">();
  const eli = "https://www.e-sbirka.cz/eli/cz/sb/1963/99";
  const appliedVersion = kind === "dated" ? "2020-01-01" : null;
  const scopedDb = transactionScopedDb(db);
  await scopedDb(async (tx) => {
    await tx.insert(legislationSources).values({
      id: sourceId,
      adapterKey: `skill-history-${sourceId}`,
      name: "Civil procedure exercise",
      expressionNamespace: NAMESPACE,
      identityMode: LEGISLATION_IDENTITY_MODES.publisher,
    });
  });
  const cleanup = async () => {
    await scopedDb(async (tx) => {
      await tx
        .delete(legislationSources)
        .where(eq(legislationSources.id, sourceId));
    });
  };
  const publish = async ({
    claimCutoff,
    from = kind === "dated" ? "2099-01-01" : null,
    text = NEXT,
    structure = "blocks",
    other = "(2) Opožděné odvolání soud odmítne.",
  }: Publication = {}) => {
    const ast = {
      version: 1,
      source: { system: NAMESPACE, documentId: eli, webUrl: "", printUrl: "" },
      metadata: {
        caseNumber: null,
        ecli: null,
        court: null,
        decisionDate: null,
        decisionType: null,
        keywords: [],
        statutes: [],
      },
      blocks: [
        {
          id: "par_204",
          anchorId: "par_204",
          type: "heading",
          level: 2,
          plainText: "§ 204",
          inlines: [{ type: "text", text: "§ 204" }],
        },
        ...[text, other].flatMap((plainText, index) => {
          if (plainText === null) {
            return [];
          }
          const anchorId = `par_204-odst_${String(index + 1)}`;
          return {
            id: anchorId,
            anchorId,
            type: "paragraph" as const,
            plainText,
            inlines: [{ type: "text" as const, text: plainText }],
          };
        }),
      ],
    } satisfies DocumentAst;
    const fulltext = ast.blocks.map((block) => block.plainText).join("\n");
    const result = await processSingleLegislationDocument(
      {
        sourceId,
        eli,
        title: "99/1963 Sb., občanský soudní řád",
        country: "CZE",
        language: "cs",
        version:
          from === null
            ? { type: "unversioned" }
            : { type: "consolidation", validFrom: from, end: { type: "open" } },
        expression: {
          publisherId:
            from === null
              ? `${NAMESPACE}:work:${eli}`
              : `${NAMESPACE}:${eli}/${from}`,
        },
        ast: structure === "blocks" ? ast : { ...ast, blocks: [] },
        fulltext,
        rawHash: sha256Hex(fulltext),
      },
      scopedDb,
      {
        corpus: {
          mode: "off",
          write: async () =>
            await Promise.resolve(Result.ok(panic("Corpus storage is off"))),
        },
      },
    );
    if (result.type !== "stored") {
      return panic(`Expected a stored procedure act, got ${result.type}`);
    }
    // Model a published country with a stated limit independently of writer admission.
    if (claimCutoff !== undefined) {
      await scopedDb(
        async (tx) =>
          await tx
            .update(legislationDocuments)
            .set({ claimCutoff })
            .where(eq(legislationDocuments.id, result.id)),
      );
    }
    return result.id;
  };
  const documentId = await publish({ from: appliedVersion, text: PREVIOUS });
  return {
    sourceId,
    documentId,
    eli,
    anchor: ANCHOR,
    appliedVersion,
    previously: PREVIOUS,
    publish,
    cleanup,
  };
};
