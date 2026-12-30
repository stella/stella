import { panic, Result } from "better-result";
import { and, eq, sql } from "drizzle-orm";
import * as v from "valibot";

import { documentProcessingRuns } from "@/api/db/schema";
import type { RootDatabase, Transaction } from "@/api/db/types";
import type { SafeId } from "@/api/lib/branded-types";
import { executedRows } from "@/api/lib/db/executed-rows";
import type { DocumentOcrPayload } from "@/api/lib/document-processing-contract";
import {
  assembleDocumentOcrResult,
  parseOcrPage,
  validateOcrResult,
} from "@/api/lib/document-processing-ocr-result";
import { assignedCipher } from "@/api/lib/document-understanding/assignment-cipher";
import {
  activeAssignment,
  type AssignmentTarget,
} from "@/api/lib/document-understanding/assignment-dispatch";
import { DOCUMENT_STRUCTURE_LIMITS } from "@/api/lib/document-understanding/layers";
import { LIMITS } from "@/api/lib/limits";

type Run = typeof documentProcessingRuns.$inferSelect;
type Reading =
  | {
      kind: "native-extraction";
      text: string | null;
      unreadPages: readonly number[] | null;
    }
  | { kind: "ocr"; pages: DocumentOcrPayload["pages"] };

const envelope = v.object({
  generation: v.string(),
  claim: v.string(),
  runId: v.string(),
  reading: v.variant("kind", [
    v.object({
      kind: v.literal("native-extraction"),
      text: v.nullable(
        v.pipe(v.string(), v.maxLength(LIMITS.extractedContentMaxChars)),
      ),
      // A worker of the release before gives none.
      unreadPages: v.optional(
        v.nullable(v.array(v.pipe(v.number(), v.integer(), v.minValue(1)))),
        null,
      ),
    }),
    v.object({
      kind: v.literal("ocr"),
      pages: v.pipe(
        v.array(v.unknown()),
        v.maxLength(DOCUMENT_STRUCTURE_LIMITS.units),
      ),
    }),
  ]),
});

/** Only the reading crosses the assignment boundary. All identifiers and
 * publication targets come from the dispatcher's current database row. */
export const parseAssignedReading = (
  value: unknown,
  expected: {
    runId: string;
    generation: string;
    claim: string;
    kind: Run["kind"];
  },
) => {
  const parsed = v.safeParse(envelope, value);
  if (!parsed.success) {
    return panic("Invalid assigned reading");
  }
  const data = parsed.output;
  if (
    data.runId !== expected.runId ||
    data.claim !== expected.claim ||
    data.generation !== expected.generation ||
    data.reading.kind !== expected.kind
  ) {
    return panic("Document reading does not match the assignment");
  }
  if (data.reading.kind === "native-extraction") {
    return data.reading;
  }
  const pages = data.reading.pages.map(
    (page) => parseOcrPage(page) ?? panic("Invalid assigned page"),
  );
  return {
    kind: data.reading.kind,
    result: validateOcrResult(assembleDocumentOcrResult(pages)),
  } as const;
};

export const stageAssignedReading = async ({
  database,
  run,
  generation,
  claim,
  reading,
  signal,
}: {
  signal: AbortSignal;
  database: Pick<RootDatabase, "execute">;
  run: Run;
  generation: string;
  claim: string;
  reading: Reading;
}) => {
  signal.throwIfAborted();
  const { ciphertext, iv } = await assignedCipher(
    run,
    generation,
    "reading",
  ).encrypt(JSON.stringify({ generation, claim, runId: run.id, reading }));
  signal.throwIfAborted();
  // audit: skip - ephemeral encrypted assignment state consumed by the dispatcher
  await database.execute(sql`
 INSERT INTO extraction_dispatch.results (run_id, generation, claim_token, ciphertext, iv)
 VALUES (${run.id}::uuid, ${generation}::uuid, ${claim}, decode(${ciphertext.toString("base64")},'base64'), decode(${iv.toString("base64")},'base64'))
 `);
};

const transfers = v.pipe(
  v.array(
    v.object({
      body: v.string(),
      nonce: v.string(),
      previous_claim: v.string(),
    }),
  ),
  v.maxLength(1),
);

/** Transfer ownership and retire the generation in one short transaction.
 * Any decoding failure rolls the transfer back. */
export const takeAssignedReading = async (
  tx: Transaction,
  runId: SafeId<"documentProcessingRun">,
  generation: string,
  claim: string,
) => {
  const transfer = v
    .parse(
      transfers,
      executedRows(
        await tx.execute(sql`
 SELECT body, nonce, previous_claim FROM extraction_dispatch.take_result(${runId}::uuid,${generation}::uuid,${claim})
 `),
      ),
    )
    .at(0);
  if (!transfer) {
    return null;
  }
  const run =
    (
      await tx
        .select()
        .from(documentProcessingRuns)
        .where(
          and(
            eq(documentProcessingRuns.id, runId),
            eq(documentProcessingRuns.status, "running"),
            eq(documentProcessingRuns.claimedBy, claim),
          ),
        )
        .limit(1)
    ).at(0) ?? panic("Transferred document run unavailable");
  const iv = Buffer.from(transfer.nonce, "base64");
  if (iv.length !== 12 || iv.every((byte) => byte === 0)) {
    return panic("Encrypted reading required");
  }
  const raw = await assignedCipher(run, generation, "reading").decrypt(
    Buffer.from(transfer.body, "base64"),
    iv,
  );
  const decoded = Result.try((): unknown => JSON.parse(raw));
  if (Result.isError(decoded)) {
    return panic("Invalid assigned reading");
  }
  const reading = parseAssignedReading(decoded.value, {
    runId,
    generation,
    claim: transfer.previous_claim,
    kind: run.kind,
  });
  return { run, reading, assignment: undefined };
};

/** Selection is advisory. Only the atomic transfer awards the publication claim. */
export const assignedReadingStatus = async (
  database: Pick<RootDatabase, "select">,
  target: AssignmentTarget,
) =>
  (
    await database
      .select({
        runId: documentProcessingRuns.id,
        ready: sql<boolean>`r.run_id IS NOT NULL AND ${documentProcessingRuns.status} = 'running'`,
      })
      .from(documentProcessingRuns)
      .innerJoin(
        sql`extraction_dispatch.leases l`,
        sql`l.run_id = ${documentProcessingRuns.id}`,
      )
      .leftJoin(
        sql`extraction_dispatch.results r`,
        sql`r.run_id = l.run_id AND r.generation = l.lease_id AND r.claim_token = ${documentProcessingRuns.claimedBy}`,
      )
      .where(
        and(
          activeAssignment(target),
          sql`${documentProcessingRuns.status} IN ('queued', 'running')`,
        ),
      )
      .limit(1)
  ).at(0);
