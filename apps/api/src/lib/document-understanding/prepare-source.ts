import { panic } from "better-result";
import { and, eq, sql } from "drizzle-orm";

import { PDF_MIME_TYPE } from "@stll/api-contract/mime-types";

import { documentProcessingRuns, organizationSettings } from "@/api/db/schema";
import type { RootDatabase } from "@/api/db/types";
import { getContentEncryptionMasterKey } from "@/api/env-content-encryption";
import { encryptContent } from "@/api/lib/content-encryption";
import { readCurrentDocumentSource } from "@/api/lib/document-processing-queue";
import {
  isCurrentNativeExtractionSource,
  isCurrentOcrSource,
} from "@/api/lib/document-processing-queue-policy";
import { createFileKey } from "@/api/lib/file-key";
import { presignAssignedSource } from "@/api/lib/s3-presign";
import { pickExtractionSource } from "@/api/lib/search/process-extraction";

// Only the trusted dispatcher signs. A stale selection can never populate
// the input of a replacement lease.
export const prepareAssignedSource = async (database: RootDatabase) => {
  if (!getContentEncryptionMasterKey()) {
    panic("Missing document encryption key");
  }
  const jobs = documentProcessingRuns;
  const next = (
    await database
      .select({ run: jobs, generation: sql<string>`l.lease_id` })
      .from(jobs)
      .innerJoin(sql`extraction_dispatch.leases l`, sql`l.run_id=${jobs.id}`)
      .leftJoin(
        organizationSettings,
        eq(organizationSettings.organizationId, jobs.organizationId),
      )
      .where(
        and(
          eq(jobs.status, "queued"),
          sql`l.issued_at <= statement_timestamp() AND l.expires_at > statement_timestamp()+interval '125 seconds'
 AND NOT EXISTS (SELECT FROM extraction_dispatch.inputs i WHERE i.run_id=l.run_id)
 AND (${jobs.kind}='native-extraction' OR (${jobs.kind}='ocr' AND (
 ${jobs.requestSource}='manual' OR ${organizationSettings.documentProcessingMode}='searchable-text'
 )))`,
        ),
      )
      .orderBy(sql`l.expires_at`, jobs.id)
      .limit(1)
  ).at(0);
  if (!next) {
    return;
  }
  const { run, generation } = next;
  const { organizationId, workspaceId, entityId, fieldId } = run;
  const source = await readCurrentDocumentSource({
    database,
    organizationId,
    workspaceId,
    entityId,
    fieldId,
  });
  let selected: { fileId: string; storageMimeType: string } | undefined;
  if (
    run.kind === "native-extraction" &&
    isCurrentNativeExtractionSource(run, source)
  ) {
    selected = pickExtractionSource(source.content);
  } else if (run.kind === "ocr" && isCurrentOcrSource({ run, source })) {
    selected = { fileId: run.sourceFileId, storageMimeType: PDF_MIME_TYPE };
  }
  if (!selected) {
    return;
  }
  const key = createFileKey({
    organizationId,
    workspaceId,
    fileId: selected.fileId,
    mimeType: selected.storageMimeType,
  });
  const input = await presignAssignedSource(key, {
    organizationId,
    workspaceId,
  });
  const { ciphertext, iv } = await encryptContent(
    organizationId,
    JSON.stringify({ ...input, generation, runId: run.id, kind: run.kind }),
  );
  // audit: skip - temporary encrypted input removed with its background lease
  await database.execute(sql`
 INSERT INTO extraction_dispatch.inputs (run_id,generation,ciphertext,iv,valid_until)
 SELECT l.run_id,l.lease_id,decode(${ciphertext.toString("base64")},'base64'),decode(${iv.toString("base64")},'base64'),to_timestamp(${input.expiresAt}::double precision/1000)
 FROM extraction_dispatch.leases l JOIN public.document_processing_runs j ON j.id=l.run_id
 WHERE l.run_id=${run.id}::uuid AND l.lease_id=${generation}::uuid AND j.status='queued'
 AND l.issued_at<=statement_timestamp() AND l.expires_at>statement_timestamp()+interval '125 seconds'
 ON CONFLICT DO NOTHING
 `);
};
