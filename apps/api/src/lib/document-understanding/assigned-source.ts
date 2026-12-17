import { panic, Result } from "better-result";
import { sql } from "drizzle-orm";
import * as v from "valibot";

import { Temporal } from "@stll/time";

import type { documentProcessingRuns } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { getContentEncryptionMasterKey } from "@/api/env-content-encryption";
import { decryptContent } from "@/api/lib/content-encryption";
import { executedRows } from "@/api/lib/db/executed-rows";
import { assignedSourceReader } from "@/api/lib/s3-presign";

const envelope = v.object({
  generation: v.string(),
  runId: v.string(),
  kind: v.picklist(["native-extraction", "ocr"]),
  key: v.string(),
  query: v.string(),
  expiresAt: v.number(),
});

export const loadAssignedSource = async (
  tx: Transaction,
  run: typeof documentProcessingRuns.$inferSelect,
  generation: string,
) => {
  const row = v
    .parse(
      v.array(v.object({ body: v.string(), nonce: v.string() })),
      executedRows(
        await tx.execute(sql`
 SELECT encode(ciphertext,'base64') AS body, encode(iv,'base64') AS nonce
 FROM extraction_dispatch.inputs WHERE run_id=${run.id}::uuid AND generation=${generation}::uuid
 AND valid_until > statement_timestamp()
 `),
      ),
    )
    .at(0);
  if (!row || !getContentEncryptionMasterKey()) {
    return panic("Assigned source unavailable");
  }
  const iv = Buffer.from(row.nonce, "base64");
  if (iv.length !== 12 || iv.every((byte) => byte === 0)) {
    return panic("Encrypted source required");
  }
  const raw = await decryptContent(
    run.organizationId,
    Buffer.from(row.body, "base64"),
    iv,
  );
  const parsed = Result.try((): unknown => JSON.parse(raw));
  const data = v.safeParse(
    envelope,
    Result.isError(parsed) ? null : parsed.value,
  );
  if (
    !data.success ||
    data.output.runId !== run.id ||
    data.output.generation !== generation ||
    data.output.kind !== run.kind ||
    data.output.expiresAt <= Temporal.Now.instant().epochMilliseconds
  ) {
    return panic("Invalid assigned source");
  }
  return assignedSourceReader(data.output);
};
