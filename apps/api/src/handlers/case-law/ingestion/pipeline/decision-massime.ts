import { panic } from "better-result";
import { and, eq, getColumns, sql } from "drizzle-orm";
import * as v from "valibot";

import { ADAPTER_KEYS } from "@stll/case-law-ingestion-core/ingestion-constants";
import { MASSIMA_NUMBER } from "@stll/case-law-parsers/it-constitutional";

import { caseLawDecisionMassime } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import type { SafeId } from "@/api/lib/branded-types";
import { replayWrite } from "@/api/lib/case-law/replay-write";
import { isRecord } from "@/api/lib/type-guards";

const archiveSchema = v.object({
  decision: v.object({ decisionId: v.string() }),
  massimaHeaders: v.array(v.object({ decisionId: v.string() })),
  massime: v.array(
    v.looseObject({
      headerIndex: v.pipe(v.number(), v.safeInteger(), v.minValue(0)),
      massimaId: v.pipe(v.string(), v.regex(MASSIMA_NUMBER)),
    }),
  ),
});

type MassimeOptions = {
  adapterKey: string;
  sourceDocumentId: string | undefined;
  metadata: Record<string, unknown>;
  linkedMassime: unknown;
};

export const planDecisionMassime = ({
  adapterKey,
  sourceDocumentId,
  metadata,
  linkedMassime,
}: MassimeOptions) => {
  if (adapterKey !== ADAPTER_KEYS.IT_CONSTITUTIONAL) {
    return undefined;
  }
  const archive = metadata["italianArchive"];
  const parsed = v.safeParse(
    archiveSchema,
    isRecord(archive) ? { ...archive, massime: linkedMassime } : null,
  );
  if (
    !parsed.success ||
    parsed.output.decision.decisionId !== sourceDocumentId
  ) {
    return panic("Italian archive lacks a complete set of identified massime");
  }
  const ids = new Set<string>();
  for (const payload of parsed.output.massime) {
    if (
      parsed.output.massimaHeaders[payload.headerIndex]?.decisionId !==
        sourceDocumentId ||
      ids.has(payload.massimaId)
    ) {
      return panic("Invalid or repeated massima identity for this decision");
    }
    ids.add(payload.massimaId);
  }
  return parsed.output.massime;
};

const POSTGRES_PARAMETER_LIMIT = 65_535;
// Also bound statement size for headnotes with long publisher text.
const MASSIMA_BATCH_SIZE = Math.min(
  1000,
  Math.floor(
    POSTGRES_PARAMETER_LIMIT /
      Object.keys(getColumns(caseLawDecisionMassime)).length,
  ),
);

/**
 * The winning decision write holds the host row lock. Its complete annual
 * record supersedes the old set, including when the court now lists none.
 */
export const writeDecisionMassime = async (
  tx: Transaction,
  massime: ReturnType<typeof planDecisionMassime>,
  decisionId: SafeId<"caseLawDecision">,
) => {
  if (massime === undefined) {
    return;
  }
  // Keep the entire replacement set in one bind, even across insert batches.
  const ids = massime.map(({ massimaId }) => massimaId);

  // audit: skip — derived publisher records share the decision write.
  await tx
    .delete(caseLawDecisionMassime)
    .where(
      and(
        eq(caseLawDecisionMassime.decisionId, decisionId),
        ids.length
          ? sql`${caseLawDecisionMassime.massimaId} NOT IN (SELECT jsonb_array_elements_text(${JSON.stringify(ids)}::text::jsonb))`
          : undefined,
      ),
    );
  for (let start = 0; start < massime.length; start += MASSIMA_BATCH_SIZE) {
    const rows = massime
      .slice(start, start + MASSIMA_BATCH_SIZE)
      .map((payload) => ({
        decisionId,
        massimaId: payload.massimaId,
        payload,
      }));
    // db-await-in-loop: serial batches bound parameters and memory on one transaction connection.
    // audit: skip — derived publisher records share the decision write.
    await tx
      .insert(caseLawDecisionMassime)
      .values(rows)
      .onConflictDoUpdate({
        target: [
          caseLawDecisionMassime.decisionId,
          caseLawDecisionMassime.massimaId,
        ],
        ...replayWrite(caseLawDecisionMassime, {
          payload: sql`excluded.payload`,
        }),
      });
  }
};
