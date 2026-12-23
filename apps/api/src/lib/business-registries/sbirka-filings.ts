import { panic, Result } from "better-result";
import type * as v from "valibot";

import type { SbirkaError } from "@stll/business-registries/sbirka";
import type { PermissionInput } from "@stll/permissions";
import { sha256Base64Url } from "@stll/sha256/bun";
import { stripDiacritics } from "@stll/text-normalize";

import type { ScopedDb } from "@/api/db/safe-db-types";
import { ownerSyntheticSessionAuthorityReader } from "@/api/lib/auth";
import type { ThirdPartyOutboundPermit } from "@/api/lib/auth/third-party-outbound-permit";
import type { SafeId } from "@/api/lib/branded-types";
import {
  listSbirkaFilings,
  sbirkaClientForActor,
} from "@/api/lib/business-registries/sbirka-access";
import type { LIST_SBIRKA_FILINGS_PROJECTION } from "@/api/lib/business-registries/sbirka-tool-contract";
import { callerAbortRefusal } from "@/api/lib/errors/request-abort";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { DELIVERY_CAPABILITY_SCOPES } from "@/api/lib/file-delivery/capability-scopes";
import type { FileDelivery } from "@/api/lib/file-delivery/delivery";
import { deliveryRights } from "@/api/lib/file-delivery/grant";
import {
  FileDeliveryCapacityError,
  storeFileDelivery,
} from "@/api/lib/file-delivery/store";
import { scanUpload } from "@/api/lib/file-scan/scan-upload";
import { scanErrorForHandler } from "@/api/lib/file-scan/scan-upload-handler";
import { FILE_SIZE_LIMIT_BYTES, LIMITS } from "@/api/lib/limits";
import { DOCUMENT_BYTES_ADMISSION } from "@/api/lib/load/document-bytes-admission";
import {
  decodePaginationCursor,
  encodePaginationCursor,
} from "@/api/lib/pagination";
import type { SignedDownloadSource } from "@/api/lib/s3-presign";
import { sanitizeFilename } from "@/api/lib/sanitize-filename";
import {
  ACTION_COST_CALL_KIND,
  actionRequestObserver,
} from "@/api/lib/usage/action-costs/context";

/** Filings one page returns when the caller names no limit. */
export const SBIRKA_FILINGS_PAGE_SIZE = 30;

/** Reading a filing takes no more than being able to work in stella. */
export const SBIRKA_FILING_PERMISSIONS = {
  workspace: ["read"],
} as const satisfies PermissionInput;

export type SbirkaFilingPage = v.InferInput<
  typeof LIST_SBIRKA_FILINGS_PROJECTION
>;

/** Seams a test replaces; production reads use the shared owners. */
export type SbirkaFilingDependencies = {
  listSbirkaFilings?: typeof listSbirkaFilings;
  sbirkaClientForActor?: typeof sbirkaClientForActor;
  scanUpload?: typeof scanUpload;
  storeFileDelivery?: typeof storeFileDelivery;
};

type SbirkaCaller = {
  organizationId: SafeId<"organization">;
  userId: SafeId<"user">;
  permit: ThirdPartyOutboundPermit;
  dependencies?: SbirkaFilingDependencies | undefined;
};

const LIST_AGAIN =
  "List the company's filings again and use a current filing id.";

/** One answer per register outcome, worded for every surface that reads it. */
const sbirkaHandlerError = (error: SbirkaError): HandlerError => {
  switch (error._tag) {
    case "invalid_ico":
      return new HandlerError({
        status: 400,
        code: "validation_error",
        message: "Invalid Czech IČO.",
        hint: "Check the company's eight-digit IČO and list its filings again.",
      });
    case "invalid_filing_id":
      return new HandlerError({
        status: 400,
        code: "validation_error",
        message: "Invalid filing id.",
        hint: "Use a filing id from the company's filing list.",
      });
    case "company_not_found":
      return new HandlerError({
        status: 404,
        code: "company_not_found",
        message:
          "The Czech public register did not find a company for this IČO.",
        hint: "Verify the IČO and list the company's filings again.",
      });
    case "no_filings":
      return new HandlerError({
        status: 404,
        code: "no_filings",
        message: "The company has no filings in the Collection of Deeds.",
        hint: "Confirm the IČO if you expected filings.",
      });
    case "filing_not_found":
      return new HandlerError({
        status: 404,
        code: "not_found",
        message: "The filing was not found.",
        hint: LIST_AGAIN,
      });
    case "no_digital_copy":
      return noDigitalCopy();
    case "unsupported_format":
      return new HandlerError({
        status: 422,
        code: "unsupported_format",
        message: "The attachment is not a supported PDF or XHTML document.",
        hint: "Open the filing on the official register to inspect the available rendition.",
      });
    case "too_large":
      return new HandlerError({
        status: 413,
        code: "filing_too_large",
        message: "The filing attachment exceeds stella's document limit.",
        hint: "Download it directly from the official register.",
      });
    case "unreadable_page":
      return new HandlerError({
        status: 502,
        code: "upstream_unavailable",
        message:
          "The Czech Collection of Deeds served a page this read cannot use.",
        hint: "Don't retry; open the Collection of Deeds on the official register.",
        retryable: false,
      });
    case "upstream_unavailable":
      return new HandlerError({
        status: 503,
        code: "upstream_unavailable",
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

const noDigitalCopy = () =>
  new HandlerError({
    status: 404,
    code: "no_digital_copy",
    message: "No downloadable copy is available for this filing.",
    hint: "Choose another filing with a digital copy or open the Collection of Deeds on the official register.",
  });

const invalidListCursor = () =>
  new HandlerError({
    status: 400,
    code: "validation_error",
    message: "The filings page cursor is no longer valid for this result.",
    hint: "List the filings again with the same filters and no cursor.",
  });

const filingTypeMatchKey = (label: string) =>
  stripDiacritics(label).trim().toLocaleLowerCase("cs");

const registryObserver = (organizationId: SafeId<"organization">) =>
  actionRequestObserver(organizationId, ACTION_COST_CALL_KIND.registryRequest);

/**
 * One page of a company's Collection of Deeds, filtered by filing ids, type
 * and year. The cursor is bound to the company, the filters and the listed ids, so
 * a cursor from another listing is refused instead of skipping filings.
 */
export const listSbirkaFilingPage = async ({
  ico,
  ids,
  type,
  year,
  limit = SBIRKA_FILINGS_PAGE_SIZE,
  cursor,
  organizationId,
  userId,
  permit,
  dependencies,
}: SbirkaCaller & {
  ico: string;
  ids?: readonly string[] | undefined;
  type?: string | undefined;
  year?: number | undefined;
  limit?: number | undefined;
  cursor?: string | undefined;
}): Promise<Result<SbirkaFilingPage, HandlerError>> => {
  const list = dependencies?.listSbirkaFilings ?? listSbirkaFilings;
  const listed = await list({
    ico,
    actor: { userId, organizationId },
    observer: registryObserver(organizationId),
    permit,
  });
  if (Result.isError(listed)) {
    return Result.err(sbirkaHandlerError(listed.error));
  }
  const typeFilter = type === undefined ? undefined : filingTypeMatchKey(type);
  const yearFilter = year?.toString();
  const filings = listed.value.filter(
    (filing) =>
      (ids === undefined || ids.includes(filing.id)) &&
      (typeFilter === undefined ||
        filing.types.some((label) =>
          filingTypeMatchKey(label).includes(typeFilter),
        )) &&
      (yearFilter === undefined || filing.filedOn?.slice(0, 4) === yearFilter),
  );
  const fingerprint = sha256Base64Url(
    JSON.stringify([ico, ids, typeFilter, year, filings.map(({ id }) => id)]),
  );
  let offset = 0;
  if (cursor !== undefined) {
    const parts = decodePaginationCursor(cursor);
    if (parts === null) {
      return Result.err(invalidListCursor());
    }
    const [binding, start] = parts;
    if (
      binding !== fingerprint ||
      typeof start !== "number" ||
      !Number.isSafeInteger(start) ||
      start <= 0 ||
      start >= filings.length
    ) {
      return Result.err(invalidListCursor());
    }
    offset = start;
  }
  const next = offset + limit;
  return Result.ok({
    filings: filings.slice(offset, next).map(({ sourceUrl, ...filing }) => ({
      ...filing,
      source_url: sourceUrl,
    })),
    total: filings.length,
    nextCursor:
      next < filings.length
        ? encodePaginationCursor([fingerprint, next])
        : null,
  });
};

/** The refusal once the caller has stopped the request, else null. */
const stoppedBy = (signal: AbortSignal) =>
  signal.aborted ? callerAbortRefusal(signal.reason) : null;

/**
 * Fetch one filing's original attachment and hand it over as a FileDelivery.
 * A filing with several attachments answers `attachment_required` with the
 * choices in `attachments`; the caller repeats the read with the one it wants.
 * A stopped request downloads, scans and stores nothing.
 */
export const deliverSbirkaFiling = async ({
  filingId,
  attachmentId,
  includeText = true,
  organizationId,
  userId,
  permit,
  scopedDb,
  signal,
  source,
  dependencies,
}: SbirkaCaller & {
  filingId: string;
  attachmentId?: string | undefined;
  includeText?: boolean | undefined;
  scopedDb: ScopedDb;
  signal: AbortSignal;
  source: SignedDownloadSource;
}): Promise<Result<FileDelivery, HandlerError>> => {
  const release = await DOCUMENT_BYTES_ADMISSION.acquire(
    FILE_SIZE_LIMIT_BYTES.document,
    LIMITS.documentBytesAdmissionWaitMs,
  );
  if (release === null) {
    return Result.err(
      new HandlerError({
        status: 429,
        code: "rate_limited",
        message: "Filing downloads are busy.",
        hint: "Retry the read after the indicated delay.",
        retryAfterMs: LIMITS.documentBytesAdmissionWaitMs,
        retryable: true,
      }),
    );
  }
  try {
    const createClient =
      dependencies?.sbirkaClientForActor ?? sbirkaClientForActor;
    const client = createClient({
      actor: { userId, organizationId },
      observer: registryObserver(organizationId),
      permit,
      signal,
    });
    const detail = await client.resolveFiling(filingId);
    if (Result.isError(detail)) {
      return Result.err(sbirkaHandlerError(detail.error));
    }
    const { attachments, sourceUrl } = detail.value;
    if (attachments.length === 0) {
      return Result.err(noDigitalCopy());
    }
    const attachment =
      attachmentId === undefined && attachments.length === 1
        ? attachments.at(0)
        : attachments.find(({ id }) => id === attachmentId);
    if (attachment === undefined) {
      return Result.err(
        new HandlerError({
          status: 409,
          code: "attachment_required",
          message: "Choose an attachment from this filing.",
          hint: "Read the same filing again with one attachmentId from attachments.",
          attachments: attachments.map(({ id, filename }) => ({
            attachmentId: id,
            fileName: filename,
          })),
        }),
      );
    }
    const beforeDownload = stoppedBy(signal);
    if (beforeDownload !== null) {
      return Result.err(beforeDownload);
    }
    const downloaded = await client.download(
      attachment,
      FILE_SIZE_LIMIT_BYTES.document,
    );
    if (Result.isError(downloaded)) {
      return Result.err(sbirkaHandlerError(downloaded.error));
    }
    const beforeScan = stoppedBy(signal);
    if (beforeScan !== null) {
      return Result.err(beforeScan);
    }
    const file = downloaded.value;
    const fileName = sanitizeFilename(file.filename);
    const scan = dependencies?.scanUpload ?? scanUpload;
    const scanned = await scan({
      bytes: file.bytes,
      declaredMimeType: file.contentType,
      fileName,
      ownership: "transfer",
    });
    if (Result.isError(scanned)) {
      return Result.err(
        scanErrorForHandler(
          scanned.error,
          "Fetch the same filing again; nothing was stored.",
        ),
      );
    }
    const beforeStore = stoppedBy(signal);
    if (beforeStore !== null) {
      return Result.err(beforeStore);
    }
    const store = dependencies?.storeFileDelivery ?? storeFileDelivery;
    const stored = await store({
      bytes: new Uint8Array(scanned.value.bytes),
      contentType: file.contentType,
      fileName,
      includeText,
      kind: "delivery",
      organizationId,
      readSessionAuthority: ownerSyntheticSessionAuthorityReader,
      rights: deliveryRights(
        { permissions: SBIRKA_FILING_PERMISSIONS },
        DELIVERY_CAPABILITY_SCOPES[
          "contacts.business-registries.filings.deliveries.create"
        ],
      ),
      scopedDb,
      signal,
      source,
      sourceUrl,
      expectedSha256: file.sha256,
      userId,
    });
    if (Result.isError(stored)) {
      if (FileDeliveryCapacityError.is(stored.error.cause)) {
        return Result.err(
          new HandlerError({
            status: 429,
            code: "rate_limited",
            message: "Temporary file storage is full.",
            hint: "Wait for older downloads to expire and retry the read.",
            retryable: true,
          }),
        );
      }
      return Result.err(
        new HandlerError({
          status: 502,
          code: "upstream_unavailable",
          message: "The filing could not be prepared for download.",
          hint: "Fetch the same filing again.",
          retryable: true,
          cause: stored.error.cause,
        }),
      );
    }
    return Result.ok(stored.value.delivery);
  } finally {
    release();
  }
};
