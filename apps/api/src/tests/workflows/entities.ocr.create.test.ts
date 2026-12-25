import { spyOn } from "bun:test";
import { eq } from "drizzle-orm";
import * as v from "valibot";

import { DOCUMENT_OCR_AVAILABILITY } from "@stll/api-contract/document-ocr-availability";
import { PDF_MIME_TYPE } from "@stll/api-contract/mime-types";

import { documentProcessingRuns, fields } from "@/api/db/schema";
import requestOcr from "@/api/handlers/entities/ocr/create";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import * as readiness from "@/api/lib/document-processing-readiness";
import {
  initAgentAuthTestDb,
  releaseAgentAuthTestDb,
} from "@/api/tests/helpers/mock-agent-auth-db";
import {
  expectNoChange,
  expectRefusals,
  FORBIDDEN,
  NOT_FOUND,
  rlsActors,
} from "@/api/tests/helpers/rls-actors";
import { testRlsWriteWorkflow } from "@/api/tests/helpers/rls-write-workflow";

testRlsWriteWorkflow(
  requestOcr,
  "asking for a scan's text queues one recognition run however often it is asked, and a cell that is no file queues none",
  async (verify, fixture) => {
    const { people, request, eventsAbout, ids, testDb } =
      await rlsActors(fixture);
    const scan = {
      version: 1 as const,
      type: "file" as const,
      id: ids.fileObjectA1,
      fileName: "scan.pdf",
      mimeType: PDF_MIME_TYPE,
      sizeBytes: 1024,
      encrypted: false,
      sha256Hex: "a".repeat(64),
      pdfFileId: null,
    };
    await testDb
      .update(fields)
      .set({ content: scan })
      .where(eq(fields.id, ids.fileFieldA1));
    await testDb.delete(documentProcessingRuns);
    const input = (by: keyof typeof people, fieldId = ids.fileFieldA1) => {
      const matter = by === "stranger" ? ids.wsB1 : ids.wsA1;
      return request(requestOcr, {
        by,
        matter,
        method: "POST",
        route: "/v1/entities/:workspaceId/entity/:entityId/ocr",
        params: { workspaceId: matter, entityId: ids.entityA1 },
        body: v.parse(requestOcr.config.body, { fieldId }),
      });
    };
    const read = async () => ({
      runs: await testDb
        .select({
          id: documentProcessingRuns.id,
          organizationId: documentProcessingRuns.organizationId,
          entityVersionId: documentProcessingRuns.entityVersionId,
          fieldId: documentProcessingRuns.fieldId,
          sourceFileId: documentProcessingRuns.sourceFileId,
          kind: documentProcessingRuns.kind,
          status: documentProcessingRuns.status,
          requestSource: documentProcessingRuns.requestSource,
          requestedBy: documentProcessingRuns.requestedBy,
        })
        .from(documentProcessingRuns),
      // Every request is on record, also one that joins the queued run.
      requests: new Set(
        Array.from(
          await eventsAbout(AUDIT_RESOURCE_TYPE.ENTITY),
          ({ userId, action, resourceId }) =>
            [userId, action, resourceId].join(" "),
        ),
      ),
    });
    const answer = (runId: string) => ({
      outcome: "queued",
      runId,
      availability: DOCUMENT_OCR_AVAILABILITY.batched,
    });
    await initAgentAuthTestDb();
    const worker = spyOn(
      readiness,
      "getDocumentOcrAvailability",
    ).mockResolvedValue(DOCUMENT_OCR_AVAILABILITY.batched);
    try {
      await expectRefusals(requestOcr, read, [
        { input: input("intern"), refusal: FORBIDDEN },
        { input: input("stranger"), refusal: NOT_FOUND },
      ]);
      await verify({
        read,
        before: { runs: [], requests: new Set() },
        refused: input("lawyer", ids.fieldA1),
        refusal: { code: 400, response: { message: "Field is not a file" } },
        retry: input("lawyer"),
        seededIds: [ids.entityA1, ids.fileFieldA1, ids.entityVersionA1],
        createdResponse: { idKey: "runId", expected: answer },
        created: (id) => ({
          runs: [
            {
              id,
              organizationId: ids.orgA,
              entityVersionId: ids.entityVersionA1,
              fieldId: ids.fileFieldA1,
              sourceFileId: scan.id,
              kind: "ocr",
              status: "queued",
              requestSource: "manual",
              requestedBy: people.lawyer.userId,
            },
          ],
          requests: new Set([
            [people.lawyer.userId, AUDIT_ACTION.EXECUTE, ids.entityA1].join(
              " ",
            ),
          ]),
        }),
      });
      const [run] = (await read()).runs;
      await expectNoChange(requestOcr, read, {
        input: input("lawyer"),
        value: answer(run?.id ?? "missing"),
      });
    } finally {
      worker.mockRestore();
      await releaseAgentAuthTestDb();
    }
  },
);
