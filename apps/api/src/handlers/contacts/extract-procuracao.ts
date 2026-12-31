import { Result } from "better-result";
import { and, eq, gt, lt, or } from "drizzle-orm";
import * as v from "valibot";

import type { OwnedResult } from "@stll/api-contract/ai-execution";
import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import { classifyFailure } from "@stll/errors";
import { sha256Base64ToHex } from "@stll/sha256";
import { Temporal } from "@stll/time";

import type { SafeDb, SafeDbError } from "@/api/db/safe-db-types";
import { contactExtractionUploads } from "@/api/db/schema";
import {
  type CustomerObjectDeps,
  customerObjectDeps,
} from "@/api/lib/ai-execution/customer-completion";
import { openMemberAction } from "@/api/lib/ai-execution/member-action";
import { detached } from "@/api/lib/analytics/capture";
import {
  ACCOUNT_ACCESS,
  configuredModelAdmission,
  createSafeRootHandler,
} from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import type { SafeId } from "@/api/lib/branded-types";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { scanUploadForHandler } from "@/api/lib/file-scan/scan-upload-handler";
import { readZipNameCodePage } from "@/api/lib/files/organization-zip-name-code-page";
import type { ZipNameCodePage } from "@/api/lib/files/zip-name-code-page";
import {
  createRequestBudget,
  RequestOutOfTimeError,
} from "@/api/lib/load/request-budget";
import type { RequestBudget } from "@/api/lib/load/request-budget";
import {
  REQUEST_WORK_LIMIT_MS,
  requestTimeoutFor,
} from "@/api/lib/load/request-time-limits";
import { failureSink } from "@/api/lib/observability/failure";
import { observeFailure } from "@/api/lib/observability/observe-failure";
import {
  documentJson,
  type DocumentPrompt,
  documentPrompt,
} from "@/api/lib/prompt-safety";
import {
  headObject,
  readTenantS3ArrayBuffer,
  S3ObjectMissingError,
} from "@/api/lib/s3-presign";
import {
  extractFileText,
  resolveExtractionMimeType,
} from "@/api/lib/search/extract-content";
import { contactExtractionUploadKey } from "@/api/lib/uploads/contact-extraction-upload";
import { deleteStagedObject } from "@/api/lib/uploads/staged-object-deletion";

const UPLOAD_CLEANUP_FAILED = failureSink({
  event: "extract_procuracao.upload_cleanup_failed",
  expected: [],
});
const MAX_SOURCE_CHARS = 30_000;
const PROCESSING_LEASE_MS = 3 * 60 * 1000;

const extractProcuracaoBodySchema = v.object({
  uploadId: resourceIdSchema("contactExtractionUpload"),
});

// strictObject + nullable-required members: OpenAI strict structured output
// rejects plain objects and optional properties (see templates/prefill.ts).
const outorganteCandidateSchema = v.strictObject({
  nome: v.nullable(v.string()),
  taxId: v.nullable(v.string()),
  rg: v.nullable(v.string()),
  nacionalidade: v.nullable(v.string()),
  estadoCivil: v.nullable(v.string()),
  uniaoEstavel: v.nullable(v.string()),
  profissao: v.nullable(v.string()),
  email: v.nullable(v.string()),
  endereco: v.nullable(v.string()),
  contactType: v.nullable(v.picklist(["person", "organization"])),
});

/** Read by the structured-output role contract test. @public */
export const extractProcuracaoOutputSchema = v.strictObject({
  outorgantes: v.array(outorganteCandidateSchema),
});

type ProcuracaoExtraction = OwnedResult<
  v.InferOutput<typeof extractProcuracaoOutputSchema> & { truncated: boolean }
>;

const SYSTEM_PROMPT = `You extract the OUTORGANTE(S) — the person or entity granting power of attorney — from a Brazilian "procuração" (power of attorney) document. Never extract the OUTORGADO (the lawyer/attorney receiving the power) as an outorgante, even when their qualification (OAB number, address) appears alongside the outorgante's.

Copy every value verbatim from the document; never invent, guess, complete, or normalize a value the document does not state (do not expand abbreviations, do not infer a marital status from context, do not compute a CPF check digit). Return null for any field the document does not state for that person.

A document may name more than one outorgante — for example spouses granting power together, or several co-owners. Return one entry per outorgante, including every one you find.

When an outorgante is a minor represented or assisted by a parent or legal guardian, return the minor as their own entry — using the minor's own name, document numbers, and qualification — and do not also return the parent/guardian as a second entry, unless that parent or guardian is independently named as a separate, additional outorgante in their own right.

When the outorgante is a pessoa jurídica (company) represented by an individual (e.g. "outorgante: [empresa], neste ato representada por seu sócio administrador [nome], CPF..."), return the company itself as the outorgante entry (nome = company name, taxId = CNPJ, contactType = "organization"); do not create a second entry for the representing individual.

If the uploaded document is not a procuração, or you cannot identify any outorgante in it, return an empty outorgantes array — do not guess or fabricate an entry.

Field notes:
- taxId: CPF (11 digits) for a person, CNPJ (14 digits) for a company. Copy the digits/punctuation as written; do not reformat.
- rg: the RG/Carteira de Identidade number, however it is labeled ("RG", "Carteira de Identidade", "Carteira de Identidade Profissional", etc.).
- estadoCivil, profissao, nacionalidade, uniaoEstavel: only set when the document states them for that specific outorgante; leave null otherwise.
- contactType: "person" for an individual outorgante, "organization" for a company outorgante.`;

const buildPrompt = (documentText: string): DocumentPrompt =>
  documentPrompt`Document (procuração, JSON string):\n${documentJson(documentText)}`;

const config = {
  effect: "write",
  contract: "patch",
  actionAdmission: {
    type: "handler",
    actionKind: "contacts.extract-power-of-attorney",
  },
  contentDelivery: {
    type: "none",
    reason: "Extracts contact fields without returning the source file.",
  },
  permissions: { contact: ["create"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  requestTimeoutMs: requestTimeoutFor(REQUEST_WORK_LIMIT_MS),
  mcp: { type: "internal", reason: "upload_mechanics" },
  body: extractProcuracaoBodySchema,
  requiresUsage: { actionType: "chat", modelTask: "short-text" },
} satisfies HandlerConfig;

type UploadClaim = {
  safeDb: SafeDb;
  uploader: { organizationId: SafeId<"organization">; userId: SafeId<"user"> };
  uploadId: SafeId<"contactExtractionUpload">;
  claimToken: string;
};

/** Leases the member's upload, or null when there is none left to read. */
const claimUpload = async ({
  safeDb,
  uploader,
  uploadId,
  claimToken,
}: UploadClaim) =>
  await safeDb(async (tx) => {
    // audit: skip — this row is an ephemeral upload-processing lease
    const [claimed] = await tx
      .update(contactExtractionUploads)
      .set({
        status: "processing",
        claimToken,
        processingStartedAt: new Date(),
      })
      .where(
        and(
          eq(contactExtractionUploads.id, uploadId),
          eq(contactExtractionUploads.organizationId, uploader.organizationId),
          eq(contactExtractionUploads.userId, uploader.userId),
          gt(contactExtractionUploads.expiresAt, new Date()),
          or(
            eq(contactExtractionUploads.status, "pending"),
            and(
              eq(contactExtractionUploads.status, "processing"),
              lt(
                contactExtractionUploads.processingStartedAt,
                new Date(
                  Temporal.Now.instant().epochMilliseconds -
                    PROCESSING_LEASE_MS,
                ),
              ),
            ),
          ),
        ),
      )
      .returning({
        id: contactExtractionUploads.id,
        declaredMime: contactExtractionUploads.declaredMime,
        declaredName: contactExtractionUploads.declaredName,
        declaredSha256: contactExtractionUploads.declaredSha256,
        declaredSize: contactExtractionUploads.declaredSize,
      });
    return claimed ?? null;
  });

const releaseUpload = async ({
  safeDb,
  uploader,
  uploadId,
  claimToken,
}: UploadClaim) =>
  await safeDb(async (tx) => {
    // audit: skip — releasing ephemeral upload-processing coordination
    await tx
      .update(contactExtractionUploads)
      .set({
        status: "pending",
        claimToken: null,
        processingStartedAt: null,
      })
      .where(
        and(
          eq(contactExtractionUploads.id, uploadId),
          eq(contactExtractionUploads.organizationId, uploader.organizationId),
          eq(contactExtractionUploads.userId, uploader.userId),
          eq(contactExtractionUploads.status, "processing"),
          eq(contactExtractionUploads.claimToken, claimToken),
        ),
      );
  });

/** Marks the upload used, or null when its lease has passed to another. */
const finalizeUpload = async ({
  safeDb,
  uploader,
  uploadId,
  claimToken,
}: UploadClaim) =>
  await safeDb(async (tx) => {
    // audit: skip — terminal upload bookkeeping, not a domain mutation
    const [row] = await tx
      .update(contactExtractionUploads)
      .set({
        status: "used",
        claimToken: null,
        processingStartedAt: null,
        usedAt: new Date(),
      })
      .where(
        and(
          eq(contactExtractionUploads.id, uploadId),
          eq(contactExtractionUploads.organizationId, uploader.organizationId),
          eq(contactExtractionUploads.userId, uploader.userId),
          eq(contactExtractionUploads.status, "processing"),
          eq(contactExtractionUploads.claimToken, claimToken),
        ),
      )
      .returning({ id: contactExtractionUploads.id });
    return row ?? null;
  });

type ReadUploadTextOptions = {
  budget: RequestBudget;
  /** What the member's client declared, which the stored bytes must match. */
  upload: {
    declaredMime: string;
    declaredName: string;
    declaredSha256: string;
    declaredSize: number;
  };
  key: string;
  organizationId: SafeId<"organization">;
  zipNameCodePage: ZipNameCodePage;
};

const readUploadText = async ({
  budget,
  upload,
  key,
  organizationId,
  zipNameCodePage,
}: ReadUploadTextOptions): Promise<Result<string, HandlerError>> => {
  const mimeType = resolveExtractionMimeType({
    fileName: upload.declaredName,
    mimeType: upload.declaredMime,
  });
  if (mimeType !== DOCX_MIME_TYPE) {
    return Result.err(
      new HandlerError({
        status: 400,
        code: "document_format_unsupported",
        message: "The source file must be a DOCX document.",
      }),
    );
  }

  const objectHead = await headObject(key, budget.signal);
  if (Result.isError(objectHead)) {
    return Result.err(
      S3ObjectMissingError.is(objectHead.error)
        ? new HandlerError({
            status: 422,
            code: "upload_not_found",
            message: "The source upload is incomplete",
            cause: objectHead.error,
          })
        : classifyFailure(
            new HandlerError({
              status: 500,
              message: "Failed to read the source upload",
              cause: objectHead.error,
            }),
            "upstream_unavailable",
          ),
    );
  }
  if (
    objectHead.value.contentLength !== upload.declaredSize ||
    objectHead.value.checksumSHA256 === null ||
    sha256Base64ToHex(objectHead.value.checksumSHA256) !== upload.declaredSha256
  ) {
    return Result.err(
      new HandlerError({
        status: 422,
        code: "file_corrupted",
        message: "The source upload failed its integrity check",
      }),
    );
  }

  const fileBufferResult = await Result.tryPromise({
    try: async () =>
      await readTenantS3ArrayBuffer({
        key,
        scope: { organizationId, workspaceId: null },
        signal: budget.signal,
      }),
    catch: (cause) =>
      new HandlerError({
        status: 500,
        message: "Failed to read the source upload",
        cause,
      }),
  });
  if (Result.isError(fileBufferResult)) {
    return fileBufferResult;
  }

  // The presigned extraction upload was never scanned: its key is a
  // staging key, not a file key, so it cannot be read as a stored file.
  const scanned = await scanUploadForHandler({
    bytes: fileBufferResult.value,
    declaredMimeType: mimeType,
    fileName: upload.declaredName,
  });
  if (Result.isError(scanned)) {
    return scanned;
  }

  const textResult = await Result.tryPromise({
    try: async () =>
      await extractFileText(
        scanned.value,
        { source: "contacts-extract-procuracao" },
        { signal: budget.signal, zipNameCodePage },
      ),
    catch: (cause) =>
      new HandlerError({
        status: 500,
        message: "Failed to read the source document",
        cause,
      }),
  });
  if (Result.isError(textResult)) {
    return textResult;
  }

  const text = textResult.value;
  if (text === null || text.trim() === "") {
    // A read the budget cut short also comes back without text.
    const left = budget.remaining();
    if (Result.isError(left)) {
      return Result.err(left.error);
    }
    return Result.err(
      new HandlerError({
        status: 422,
        code: "file_unreadable",
        message: "No text could be extracted from the source document.",
      }),
    );
  }
  return Result.ok(text);
};

/**
 * AI extraction for the "Extrair de procuração" contact-intake flow: read
 * one uploaded DOCX power-of-attorney, identify every outorgante (grantor)
 * it names, and return their legal qualification for client-side review.
 * Nothing is written to the database — the client shows the candidates for
 * review and bulk-creates via the existing contacts import endpoint. Where
 * the completion runs is supplied, so that a proof can pass a fake computer.
 */
export const createExtractProcuracao = (
  completionDeps: (safeDb: SafeDb) => CustomerObjectDeps = customerObjectDeps,
) =>
  createSafeRootHandler(
    config,
    async function* ({
      modelAdmission,
      session,
      body,
      user,
      safeDb,
      request,
      getOrgAISettings,
    }) {
      const budget = createRequestBudget({
        workMs: REQUEST_WORK_LIMIT_MS,
        signal: request.signal,
      });
      const organizationId = session.activeOrganizationId;
      // Refused before the upload is claimed, so it stays usable.
      const action = yield* Result.await(
        openMemberAction({
          budget,
          actionKind: "contacts.extract-power-of-attorney",
          task: "short-text",
          organizationId,
          userId: user.id,
          safeDb,
          getOrgAISettings,
          completionDeps,
        }),
      );

      // Read before the upload is claimed, so a failed read leaves no lease.
      const zipNameCodePage = yield* Result.await(
        budget.read(
          async () =>
            await safeDb(
              async (tx) => await readZipNameCodePage(tx, organizationId),
            ),
        ),
      );
      const claimToken = Bun.randomUUIDv7();
      const uploader = { organizationId, userId: user.id };
      const upload = yield* Result.await(
        budget.store(
          async () =>
            await claimUpload({
              safeDb,
              uploader,
              uploadId: body.uploadId,
              claimToken,
            }),
        ),
      );
      if (!upload) {
        return Result.err(
          new HandlerError({
            status: 404,
            code: "upload_not_found",
            message: "Extraction upload was not found or has expired",
          }),
        );
      }

      const key = contactExtractionUploadKey({
        organizationId,
        uploadId: upload.id,
      });
      const extractionResult = await (async (): Promise<
        Result<ProcuracaoExtraction, HandlerError | SafeDbError>
      > => {
        const text = await readUploadText({
          budget,
          upload,
          key,
          organizationId,
          zipNameCodePage,
        });
        if (Result.isError(text)) {
          return text;
        }

        const normalizedText = text.value.trim();
        const truncated = normalizedText.length > MAX_SOURCE_CHARS;
        const generated = await action.generateObject({
          admission: configuredModelAdmission({ modelAdmission }),
          feature: "contacts.extractProcuracao",
          workspaceId: null,
          reads: null,
          cacheScopeKey: null,
          system: SYSTEM_PROMPT,
          prompt: buildPrompt(
            normalizedText.slice(0, MAX_SOURCE_CHARS),
          ) satisfies DocumentPrompt,
          outputSchema: extractProcuracaoOutputSchema,
          serviceTier: "standard",
          fallback: {
            status: 500,
            message: "Failed to extract contacts from the document.",
          },
        });
        return generated.map(({ object, ranOn }) => ({
          ...object,
          truncated,
          ranOn,
        }));
      })();

      const claim = { safeDb, uploader, uploadId: upload.id, claimToken };
      const release = async () =>
        await budget.finish(async () => await releaseUpload(claim));
      if (Result.isError(extractionResult)) {
        const { error } = extractionResult;
        yield* Result.await(release());
        return Result.err(
          HandlerError.is(error) ? budget.explain(error) : error,
        );
      }
      if (request.signal.aborted) {
        yield* Result.await(release());
        return Result.err(new RequestOutOfTimeError());
      }

      // The answer may take all the time there is, on the member's computer
      // above all: one that came is recorded however late it is.
      const finalizing = await budget.finish(
        async () => await finalizeUpload(claim),
      );
      if (Result.isError(finalizing)) {
        yield* Result.await(release());
        return Result.err(finalizing.error);
      }
      const finalized = finalizing.value;
      if (!finalized) {
        return Result.err(
          new HandlerError({
            status: 409,
            code: "conflict",
            message: "The extraction upload lease expired; retry the upload.",
          }),
        );
      }

      // recovered-by: contacts.sweepExtractionUploads
      detached(async () => {
        const deleted = await deleteStagedObject({ key });
        if (Result.isError(deleted)) {
          observeFailure(deleted.error, { sink: UPLOAD_CLEANUP_FAILED });
        }
      }, "extract-procuracao.delete-upload");

      return extractionResult;
    },
  );

export default createExtractProcuracao();
