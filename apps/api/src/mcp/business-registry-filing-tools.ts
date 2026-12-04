import { panic, Result } from "better-result";
import * as v from "valibot";

import {
  businessRegistryQuerySchema,
  positiveIntegerSchema,
} from "@stll/api-contract/domain-schemas";
import {
  isSbirkaAttachmentId,
  isSbirkaFilingId,
  normalizeIco,
  type SbirkaError,
  validateIco,
} from "@stll/business-registries/sbirka";
import { sha256Base64Url } from "@stll/sha256/bun";
import { stripDiacritics } from "@stll/text-normalize";

import { ownerSyntheticSessionAuthorityReader } from "@/api/lib/auth";
import {
  listSbirkaFilings,
  sbirkaClientForActor,
} from "@/api/lib/business-registries/sbirka-access";
import { LIST_SBIRKA_FILINGS_PROJECTION } from "@/api/lib/business-registries/sbirka-tool-contract";
import {
  type FileDelivery,
  fileDeliverySchema,
  fileDeliveryTextInput,
} from "@/api/lib/file-delivery/delivery";
import {
  FileDeliveryCapacityError,
  storeFileDelivery,
} from "@/api/lib/file-delivery/store";
import { scanUploadForHandler } from "@/api/lib/file-scan/scan-upload-handler";
import { FILE_SIZE_LIMIT_BYTES, LIMITS } from "@/api/lib/limits";
import { DOCUMENT_BYTES_ADMISSION } from "@/api/lib/load/document-bytes-admission";
import {
  decodePaginationCursor,
  encodePaginationCursor,
} from "@/api/lib/pagination";
import { projectionPayload } from "@/api/lib/projection-totality";
import { sanitizeFilename } from "@/api/lib/sanitize-filename";
import {
  ACTION_COST_CALL_KIND,
  actionRequestObserver,
} from "@/api/lib/usage/action-costs/context";
import {
  cursorInput,
  FILTER_NORMALIZATION,
  nullAsAbsent,
} from "@/api/mcp/input-schemas";
import { withThirdPartyOutbound } from "@/api/mcp/third-party-outbound";
import { defineMcpToolSet } from "@/api/mcp/tool-types";
import {
  internalFailureResult,
  structuredErrorResult,
  toolDataResult,
  validationErrorResult,
} from "@/api/mcp/tool-utils";
import {
  defineChatProjectionMcpToolOutput,
  defineMcpToolOutput,
  defineValibotMcpTool,
} from "@/api/mcp/valibot-tool-definition";

const PAGE_SIZE = 30;
const REGISTRY = "cz-sbirka-listin";

const filingTypeMatchKey = (label: string) =>
  stripDiacritics(label).trim().toLocaleLowerCase("cs");

const listInput = nullAsAbsent(
  v.strictObject({
    registry: v.pipe(
      v.picklist([REGISTRY]),
      v.description("Business register to query."),
    ),
    query: v.pipe(
      businessRegistryQuerySchema,
      v.description("Czech company number (IČO), including any leading zero."),
      v.transform(normalizeIco),
      v.check(validateIco, "Enter a valid Czech IČO."),
    ),
    type: v.optional(
      v.pipe(
        v.string(),
        v.maxLength(LIMITS.mcpRegistryFilingTypeMaxChars),
        v.description(
          "Filter by a Czech filing type label or part of one, for example účetní závěrka.",
        ),
      ),
    ),
    year: v.optional(
      v.pipe(
        v.number(),
        v.integer(),
        v.minValue(LIMITS.mcpRegistryFilingYearMin),
        v.maxValue(LIMITS.mcpRegistryFilingYearMax),
        v.description("Calendar year of the filing date."),
      ),
    ),
    limit: v.optional(
      v.pipe(
        positiveIntegerSchema(LIMITS.mcpListPageSizeMax),
        v.description("Max filings to return"),
      ),
    ),
    cursor: cursorInput({
      description:
        "nextCursor from the previous page. Keep the same IČO and filters.",
    }),
  }),
);

const readInput = nullAsAbsent(
  v.strictObject({
    filing_id: v.pipe(
      v.string(),
      v.maxLength(LIMITS.mcpRegistryFilingIdMaxChars),
      v.check(
        isSbirkaFilingId,
        "Use a filing id returned by list_business_registry_filings.",
      ),
      v.description(
        "The filing id returned by list_business_registry_filings.",
      ),
    ),
    attachment_id: v.optional(
      v.pipe(
        v.string(),
        v.maxLength(LIMITS.mcpRegistryAttachmentIdMaxChars),
        v.check(
          isSbirkaAttachmentId,
          "Use an attachment id returned by read_business_registry_filing.",
        ),
        v.description(
          "Attachment id from an attachment_required response. Omit for a filing with one attachment.",
        ),
      ),
    ),
    include_text: fileDeliveryTextInput.include_text,
  }),
);

export const LIST_BUSINESS_REGISTRY_FILINGS_DEFINITION = defineValibotMcpTool({
  consumesServices: true,
  annotations: {
    title: "List Czech business registry filings",
    destructiveHint: false,
    readOnlyHint: true,
    openWorldHint: true,
  },
  description:
    "List a Czech company's Collection of Deeds (Sbírka listin) by IČO. Use lookup_business_registry to find the company identifier. Optionally filter by filing type and filing year. Returns references, types, dates, pages, and digital-copy availability. Pass a returned id as filing_id to read_business_registry_filing. Continue with nextCursor and the same filters.",
  inputSchema: listInput,
  inputNormalization: { type: FILTER_NORMALIZATION },
  jsonSchemaProjectionWaiver: {
    ignoreActions: ["check"],
    reason: "The server validates the Czech company number checksum.",
  },
  access: "read",
  permissions: { type: "all", permissions: { workspace: ["read"] } },
  readClass: "tenant",
  anonymized: { exposure: "excluded", reason: "dynamic_tenant_payload" },
  name: "list_business_registry_filings",
  scope: "stella:read",
});

export const READ_BUSINESS_REGISTRY_FILING_DEFINITION = defineValibotMcpTool({
  consumesServices: true,
  annotations: {
    title: "Read Czech business registry filing",
    destructiveHint: false,
    openWorldHint: true,
    readOnlyHint: true,
  },
  description:
    "Read an original Collection of Deeds attachment using the filing_id from list_business_registry_filings. When several attachments are available, choose an attachment_id from the response and call again. Returns an expiring download and the embedded PDF text layer when available. Use read_file_delivery_text for more text pages. To file it into a matter, pass downloadUrl as download_url to save_document.",
  inputSchema: readInput,
  jsonSchemaProjectionWaiver: {
    ignoreActions: ["check"],
    reason:
      "Provider-scoped identifiers are validated by the registry adapter.",
  },
  access: "read",
  permissions: { type: "all", permissions: { workspace: ["read"] } },
  readClass: "tenant",
  anonymized: { exposure: "excluded", reason: "dynamic_tenant_payload" },
  name: "read_business_registry_filing",
  scope: "stella:read",
});

const sourceError = (error: SbirkaError) => {
  switch (error._tag) {
    case "invalid_ico":
      return structuredErrorResult({
        code: "validation_error",
        message: "Invalid Czech IČO.",
        hint: "Check the company's eight-digit IČO and call list_business_registry_filings again.",
      });
    case "invalid_filing_id":
      return structuredErrorResult({
        code: "validation_error",
        message: "Invalid filing ID.",
        hint: "Use a filing ID from list_business_registry_filings.",
      });
    case "company_not_found":
      return structuredErrorResult({
        code: error._tag,
        message:
          "The Czech public register did not find a company for this IČO.",
        hint: "Verify the IČO and call list_business_registry_filings again.",
      });
    case "no_filings":
      return structuredErrorResult({
        code: error._tag,
        message: "The company has no filings in the Collection of Deeds.",
        hint: "Confirm the IČO if you expected filings.",
      });
    case "filing_not_found":
      return structuredErrorResult({
        code: "not_found",
        message: "The filing was not found.",
        hint: "Call list_business_registry_filings again and use a current filing ID.",
      });
    case "no_digital_copy":
      return structuredErrorResult({
        code: error._tag,
        message: "No downloadable copy is available for this filing.",
        hint: "Choose another filing with a digital copy or open the Collection of Deeds on the official register.",
      });
    case "unsupported_format":
      return structuredErrorResult({
        code: error._tag,
        message: "The attachment is not a supported PDF or XHTML document.",
        hint: "Open the filing on the official register to inspect the available rendition.",
      });
    case "too_large":
      return structuredErrorResult({
        code: "filing_too_large",
        message: "The filing attachment exceeds stella's document limit.",
        hint: "Download it directly from the official register.",
      });
    case "unreadable_page":
      return structuredErrorResult({
        code: "upstream_unavailable",
        message:
          "The Czech Collection of Deeds served a page this read cannot use.",
        hint: "Don't retry; open the Collection of Deeds on the official register.",
        retryable: false,
      });
    case "upstream_unavailable":
      return structuredErrorResult({
        code: error._tag,
        message: "The Czech Collection of Deeds is temporarily unavailable.",
        hint: "Retry after the indicated delay.",
        retryAfterMs: error.retryAfterSeconds * 1000,
        retryable: true,
      });
    default:
      error satisfies never;
      return panic("Unhandled Czech filing failure");
  }
};

const invalidListCursor = () =>
  structuredErrorResult({
    code: "validation_error",
    message: "The filings page cursor is no longer valid for this result.",
    hint: "Call list_business_registry_filings again with the same filters and omit cursor.",
  });

export const handleListBusinessRegistryFilings = withThirdPartyOutbound<
  v.InferInput<typeof LIST_SBIRKA_FILINGS_PROJECTION>
>(async ({ args, context, permit }) => {
  const parsed = v.safeParse(listInput, args);
  if (!parsed.success) {
    return validationErrorResult(parsed.issues);
  }
  const { query: ico, type, year, limit = PAGE_SIZE, cursor } = parsed.output;
  const list = context.testDependencies?.listSbirkaFilings ?? listSbirkaFilings;
  const listed = await list({
    ico,
    actor: { userId: context.userId, organizationId: context.organizationId },
    observer: actionRequestObserver(
      context.organizationId,
      ACTION_COST_CALL_KIND.registryRequest,
    ),
    permit,
  });
  if (Result.isError(listed)) {
    return sourceError(listed.error);
  }
  const typeFilter = type === undefined ? undefined : filingTypeMatchKey(type);
  const yearFilter = year?.toString();
  const filings = listed.value.filter(
    (filing) =>
      (typeFilter === undefined ||
        filing.types.some((label) =>
          filingTypeMatchKey(label).includes(typeFilter),
        )) &&
      (yearFilter === undefined || filing.filedOn?.slice(0, 4) === yearFilter),
  );
  const fingerprint = sha256Base64Url(
    JSON.stringify([ico, typeFilter, year, filings.map(({ id }) => id)]),
  );
  let offset = 0;
  if (cursor !== undefined) {
    const parts = decodePaginationCursor(cursor);
    if (parts === null) {
      return invalidListCursor();
    }
    const [binding, start] = parts;
    if (
      binding !== fingerprint ||
      typeof start !== "number" ||
      !Number.isSafeInteger(start) ||
      start <= 0 ||
      start >= filings.length
    ) {
      return invalidListCursor();
    }
    offset = start;
  }
  const next = offset + limit;
  return toolDataResult(
    projectionPayload(LIST_SBIRKA_FILINGS_PROJECTION, {
      filings: filings.slice(offset, next).map(({ sourceUrl, ...filing }) => ({
        ...filing,
        source_url: sourceUrl,
      })),
      total: filings.length,
      nextCursor:
        next < filings.length
          ? encodePaginationCursor([fingerprint, next])
          : null,
    }),
  );
});

export const handleReadBusinessRegistryFiling =
  withThirdPartyOutbound<FileDelivery>(async ({ args, context, permit }) => {
    const parsed = v.safeParse(readInput, args);
    if (!parsed.success) {
      return validationErrorResult(parsed.issues);
    }
    const {
      attachment_id: attachmentId,
      filing_id: filingId,
      include_text: includeText = true,
    } = parsed.output;

    const release = await DOCUMENT_BYTES_ADMISSION.acquire(
      FILE_SIZE_LIMIT_BYTES.document,
      LIMITS.documentBytesAdmissionWaitMs,
    );
    if (release === null) {
      return structuredErrorResult({
        code: "rate_limited",
        message: "Filing downloads are busy.",
        hint: "Retry read_business_registry_filing after the indicated delay.",
        retryAfterMs: LIMITS.documentBytesAdmissionWaitMs,
        retryable: true,
      });
    }
    try {
      const createClient =
        context.testDependencies?.sbirkaClientForActor ?? sbirkaClientForActor;
      const client = createClient({
        actor: {
          userId: context.userId,
          organizationId: context.organizationId,
        },
        observer: actionRequestObserver(
          context.organizationId,
          ACTION_COST_CALL_KIND.registryRequest,
        ),
        permit,
        signal: context.request?.signal,
      });
      const detail = await client.resolveFiling(filingId);
      if (Result.isError(detail)) {
        return sourceError(detail.error);
      }
      const { attachments, sourceUrl } = detail.value;
      if (attachments.length === 0) {
        return structuredErrorResult({
          code: "no_digital_copy",
          message: "No downloadable copy is available for this filing.",
          hint: "Choose another filing with a digital copy.",
        });
      }
      const attachment =
        attachmentId === undefined && attachments.length === 1
          ? attachments.at(0)
          : attachments.find(({ id }) => id === attachmentId);
      if (attachment === undefined) {
        return structuredErrorResult({
          code: "attachment_required",
          message: "Choose an attachment from this filing.",
          hint: "Call read_business_registry_filing again with the same filing_id and your chosen attachment_id.",
          issues: attachments.map(({ id, filename }) => ({
            path: "attachment_id",
            message: `${filename} (${id})`,
          })),
        });
      }
      const downloaded = await client.download(
        attachment,
        FILE_SIZE_LIMIT_BYTES.document,
      );
      if (Result.isError(downloaded)) {
        return sourceError(downloaded.error);
      }
      const file = downloaded.value;
      const fileName = sanitizeFilename(file.filename);
      const scanned = await scanUploadForHandler(
        {
          bytes: file.bytes,
          declaredMimeType: file.contentType,
          fileName,
          ownership: "transfer",
        },
        context.testDependencies?.scanUpload,
      );
      if (Result.isError(scanned)) {
        const error = scanned.error;
        // The scan owner already reported a scanner failure; the caller only
        // needs to know the read can be repeated.
        if (error.status === 503) {
          return structuredErrorResult({
            code: "internal_error",
            message: error.message,
            hint: "Retry read_business_registry_filing with the same arguments.",
            retryable: true,
          });
        }
        return internalFailureResult(
          error,
          "mcp.readBusinessRegistryFiling.scan",
        );
      }
      const store =
        context.testDependencies?.storeFileDelivery ?? storeFileDelivery;
      const stored = await store({
        bytes: new Uint8Array(scanned.value.bytes),
        contentType: file.contentType,
        fileName,
        includeText,
        kind: "delivery",
        organizationId: context.organizationId,
        readSessionAuthority: ownerSyntheticSessionAuthorityReader,
        scopedDb: context.scopedDb,
        signal: context.request?.signal ?? AbortSignal.any([]),
        source: { kind: "background", reason: "MCP credential request" },
        sourceUrl,
        expectedSha256: file.sha256,
        userId: context.userId,
      });
      if (Result.isError(stored)) {
        if (FileDeliveryCapacityError.is(stored.error.cause)) {
          return structuredErrorResult({
            code: "rate_limited",
            message: "Temporary file storage is full.",
            hint: "Wait for older downloads to expire and retry read_business_registry_filing.",
            retryable: true,
          });
        }
        return internalFailureResult(
          stored.error.cause,
          "mcp.readBusinessRegistryFiling.delivery",
        );
      }
      return toolDataResult(
        projectionPayload(fileDeliverySchema, stored.value.delivery),
      );
    } finally {
      release();
    }
  });

export const BUSINESS_REGISTRY_FILING_TOOL_SET = defineMcpToolSet(
  [
    LIST_BUSINESS_REGISTRY_FILINGS_DEFINITION,
    READ_BUSINESS_REGISTRY_FILING_DEFINITION,
  ],
  {
    list_business_registry_filings: handleListBusinessRegistryFilings,
    read_business_registry_filing: handleReadBusinessRegistryFiling,
  },
  {
    list_business_registry_filings: defineChatProjectionMcpToolOutput(
      LIST_SBIRKA_FILINGS_PROJECTION,
    ),
    read_business_registry_filing: defineMcpToolOutput(fileDeliverySchema),
  },
);
