import { Result } from "better-result";

import { parseIntegerToken } from "@stll/agent-input/numeric-token";
import type { CheerioAPI } from "@stll/html/bounded";

import { normalizeIco, validateIco } from "../ares/validation.js";
import { parseRetryAfterMs } from "../shared/retry-after.js";
import {
  SbirkaCompanyNotFoundError,
  type SbirkaError,
  SbirkaFilingNotFoundError,
  SbirkaInvalidFilingIdError,
  SbirkaInvalidIcoError,
  SbirkaNoDigitalCopyError,
  SbirkaNoFilingsError,
  SbirkaTooLargeError,
  SbirkaUnreadablePageError,
  SbirkaUnsupportedFormatError,
  SbirkaUpstreamUnavailableError,
} from "./errors.js";
import { sbirkaFileFormat } from "./formats.js";
import {
  isSbirkaUnexpectedPage,
  parseSbirkaDetail,
  parseSbirkaFilings,
  parseSbirkaHtml,
  parseSbirkaSubject,
} from "./parse.js";
import type {
  SbirkaAttachment,
  SbirkaDownload,
  SbirkaFiling,
  SbirkaFilingDetail,
  SbirkaSha256Hex,
} from "./types.js";
import {
  detailUrl,
  downloadUrl,
  isSubjectId,
  listUrl,
  redirectUrl,
  searchUrl,
} from "./urls.js";

/** Redirects one register request may follow before it is refused. */
export const SBIRKA_MAX_REDIRECTS = 2;
/** The largest register page read; an attachment sets its own limit. */
export const SBIRKA_MAX_PAGE_BYTES: number = 4 * 1024 * 1024;

const PAGE_TIMEOUT_MS = 10_000;
const ATTACHMENT_TIMEOUT_MS = 30_000;
const PAGE_PREFIX_BYTES = 64 * 1024;
const DEFAULT_RETRY_SECONDS = 60;
const REDIRECT_STATUS_CODES = new Set([301, 302, 303, 307, 308]);
const BLOCKED_STATUS_CODES = new Set([403, 429]);

/** One GET the caller performs, with redirects left to `readSbirkaHop`. */
export type SbirkaRequest = {
  url: URL;
  kind: "search" | "list" | "detail" | "attachment";
  headers: Readonly<Record<string, string>>;
  timeoutMs: number;
  maxBytes: number;
};

/** The answer to a `SbirkaRequest`, read in full within its `maxBytes`. */
export type SbirkaResponse = {
  status: number;
  headers: Headers;
  body: Uint8Array<ArrayBuffer>;
};

/** The register asked for a pause; share it with other callers. */
export type SbirkaBlocked = { type: "blocked"; retryAfterSeconds: number };

/** What one response means for the request that asked for it. */
export type SbirkaHop =
  | { type: "answer"; response: SbirkaResponse }
  | { type: "redirect"; request: SbirkaRequest }
  | SbirkaBlocked;

/** A page or file read, or the register's request to pause. */
export type SbirkaRead<T> = { type: "read"; value: T } | SbirkaBlocked;

const read = <T>(value: T): SbirkaRead<T> => ({ type: "read", value });

const REQUEST_HEADERS = { "Accept-Encoding": "identity" } as const;

const pageRequest = (
  url: URL,
  kind: "search" | "list" | "detail",
): SbirkaRequest => ({
  url,
  kind,
  headers: REQUEST_HEADERS,
  timeoutMs: PAGE_TIMEOUT_MS,
  maxBytes: SBIRKA_MAX_PAGE_BYTES,
});

export const sbirkaUnavailable = (
  message: string,
  retryAfterSeconds: number = DEFAULT_RETRY_SECONDS,
): SbirkaUpstreamUnavailableError =>
  new SbirkaUpstreamUnavailableError({ message, retryAfterSeconds });

/** The error a caller returns once it has shared a register pause. */
export const sbirkaBlockedError = (
  retryAfterSeconds: number,
): SbirkaUpstreamUnavailableError =>
  sbirkaUnavailable(
    "The Czech register asked for a pause. Try again after the retry interval.",
    retryAfterSeconds,
  );

export const sbirkaTooLarge = (maxBytes: number): SbirkaTooLargeError =>
  new SbirkaTooLargeError({
    message: "The register response exceeds the permitted file size.",
    maxBytes,
  });

const invalidPage = (): SbirkaUnreadablePageError =>
  new SbirkaUnreadablePageError({
    message: "The Czech register returned a page this lookup cannot read.",
  });

/** The company search for a Czech IČO. */
export const sbirkaSearchRequest = (
  input: string,
): Result<{ ico: string; request: SbirkaRequest }, SbirkaInvalidIcoError> => {
  const ico = normalizeIco(input);
  return validateIco(ico)
    ? Result.ok({ ico, request: pageRequest(searchUrl(ico), "search") })
    : Result.err(
        new SbirkaInvalidIcoError({ message: "Enter a valid Czech IČO." }),
      );
};

/** The filing list of a company the search found. */
export const sbirkaListRequest = (
  subjectId: string,
): Result<SbirkaRequest, SbirkaUpstreamUnavailableError> =>
  isSubjectId(subjectId)
    ? Result.ok(pageRequest(listUrl(subjectId), "list"))
    : Result.err(
        sbirkaUnavailable(
          "The Czech register returned an invalid company reference.",
        ),
      );

/** The detail page of a filing id the listing returned. */
export const sbirkaDetailRequest = (
  filingId: string,
): Result<SbirkaRequest, SbirkaInvalidFilingIdError> => {
  const url = detailUrl(filingId);
  return url === null
    ? Result.err(
        new SbirkaInvalidFilingIdError({
          message: "Use a filing id returned by the Czech register listing.",
        }),
      )
    : Result.ok(pageRequest(url, "detail"));
};

/** The download of one attachment, read up to `maxBytes`. */
export const sbirkaAttachmentRequest = (
  attachment: SbirkaAttachment,
  maxBytes: number,
): Result<SbirkaRequest, SbirkaUpstreamUnavailableError> => {
  const url = downloadUrl(attachment.downloadUrl);
  return url === null
    ? Result.err(
        sbirkaUnavailable(
          "The Czech register returned an invalid attachment link.",
        ),
      )
    : Result.ok({
        url,
        kind: "attachment",
        headers: REQUEST_HEADERS,
        timeoutMs: ATTACHMENT_TIMEOUT_MS,
        maxBytes,
      });
};

const retryAfterSecondsOf = (headers: Headers): number | null => {
  const milliseconds = parseRetryAfterMs({ headers });
  return milliseconds === null || !Number.isSafeInteger(milliseconds)
    ? null
    : Math.max(1, Math.ceil(milliseconds / 1000));
};

const blocked = (
  headers: Headers,
  retryAfterSeconds = retryAfterSecondsOf(headers),
): SbirkaBlocked => ({
  type: "blocked",
  retryAfterSeconds: retryAfterSeconds ?? DEFAULT_RETRY_SECONDS,
});

/**
 * Classify one response: the answer, a redirect the register may take on the
 * same page or download, or a pause. Anything else fails the request.
 */
export const readSbirkaHop = (
  request: SbirkaRequest,
  response: SbirkaResponse,
): Result<SbirkaHop, SbirkaError> => {
  const { status, headers, body } = response;
  if (status === 200) {
    // A declared length is read only when it is a plain byte count; the
    // body's own size decides otherwise.
    const declared = parseIntegerToken(headers.get("content-length"), {
      sign: "unsigned",
    }).unwrapOr(0);
    if (declared <= request.maxBytes && body.byteLength <= request.maxBytes) {
      return Result.ok({ type: "answer", response });
    }
    // An oversized page is no page this lookup reads; only a file is too
    // large for stella.
    return Result.err(
      request.kind === "attachment"
        ? sbirkaTooLarge(request.maxBytes)
        : invalidPage(),
    );
  }
  // Read once: the pause chosen is the pause published.
  const retryAfterSeconds = retryAfterSecondsOf(headers);
  if (BLOCKED_STATUS_CODES.has(status) || retryAfterSeconds !== null) {
    return Result.ok(blocked(headers, retryAfterSeconds));
  }
  if (status === 404 && request.kind === "detail") {
    return Result.err(
      new SbirkaFilingNotFoundError({ message: "Filing not found." }),
    );
  }
  const location = headers.get("location");
  if (!REDIRECT_STATUS_CODES.has(status) || location === null) {
    return Result.err(
      sbirkaUnavailable(
        "The Czech register did not return the requested resource.",
      ),
    );
  }
  const next = redirectUrl(location, request.url);
  return next === null
    ? Result.err(
        sbirkaUnavailable(
          "The Czech register returned an unexpected redirect.",
        ),
      )
    : Result.ok({ type: "redirect", request: { ...request, url: next } });
};

/** The redirect limit a caller reports once `SBIRKA_MAX_REDIRECTS` is spent. */
export const sbirkaTooManyRedirects = (): SbirkaUpstreamUnavailableError =>
  sbirkaUnavailable("The Czech register exceeded the permitted redirects.");

const readPage = ({
  body,
  headers,
}: SbirkaResponse): Result<
  SbirkaRead<CheerioAPI>,
  SbirkaUnreadablePageError
> => {
  const parsed = Result.try({
    try: () => new TextDecoder("utf-8", { fatal: true }).decode(body),
    catch: () => invalidPage(),
  }).andThen((html) => parseSbirkaHtml(html).mapError(() => invalidPage()));
  if (parsed.isErr()) {
    return Result.err(parsed.error);
  }
  return isSbirkaUnexpectedPage(parsed.value)
    ? Result.ok(blocked(headers))
    : Result.ok(read(parsed.value));
};

/** The register's id for the company with this IČO. */
export const readSbirkaSubject = (
  response: SbirkaResponse,
  ico: string,
): Result<SbirkaRead<string>, SbirkaError> =>
  Result.gen(function* () {
    const page = yield* readPage(response);
    if (page.type === "blocked") {
      return Result.ok(page);
    }
    const subject = parseSbirkaSubject(page.value, ico);
    if (subject.type === "not_found") {
      return Result.err(
        new SbirkaCompanyNotFoundError({
          message: "Company not found in the Czech register.",
        }),
      );
    }
    if (subject.type === "invalid_page") {
      return Result.err(invalidPage());
    }
    return Result.ok(read(subject.subjectId));
  });

/** Every filing on the company's list page. */
export const readSbirkaFilings = (
  response: SbirkaResponse,
  subjectId: string,
): Result<SbirkaRead<SbirkaFiling[]>, SbirkaError> =>
  Result.gen(function* () {
    const page = yield* readPage(response);
    if (page.type === "blocked") {
      return Result.ok(page);
    }
    const filings = parseSbirkaFilings(page.value, subjectId);
    if (filings === null) {
      return Result.err(invalidPage());
    }
    return filings.length === 0
      ? Result.err(
          new SbirkaNoFilingsError({
            message: "The Czech register has no filings for this company.",
          }),
        )
      : Result.ok(read(filings));
  });

type ReadSbirkaDetailOptions = {
  filingId: string;
  request: SbirkaRequest;
  sha256Hex: SbirkaSha256Hex;
};

/** A filing's reference and the attachments of its digital copy. */
export const readSbirkaDetail = (
  response: SbirkaResponse,
  { filingId, request, sha256Hex }: ReadSbirkaDetailOptions,
): Result<SbirkaRead<SbirkaFilingDetail>, SbirkaError> =>
  Result.gen(function* () {
    const page = yield* readPage(response);
    if (page.type === "blocked") {
      return Result.ok(page);
    }
    const filing = parseSbirkaDetail({
      document: page.value,
      id: filingId,
      sourceUrl: request.url.href,
      sha256Hex,
    });
    if (filing === null) {
      return Result.err(invalidPage());
    }
    return filing.attachments.length === 0
      ? Result.err(
          new SbirkaNoDigitalCopyError({
            message: "The Czech register has no digital copy of this filing.",
          }),
        )
      : Result.ok(read(filing));
  });

type ReadSbirkaAttachmentOptions = {
  attachment: SbirkaAttachment;
  sha256Hex: SbirkaSha256Hex;
  /** When the caller read the file, as an ISO instant. */
  retrievedAt: string;
};

/** An attachment that is a PDF or XHTML document, with its digest. */
export const readSbirkaAttachment = (
  { body, headers }: SbirkaResponse,
  { attachment, sha256Hex, retrievedAt }: ReadSbirkaAttachmentOptions,
): Result<SbirkaRead<SbirkaDownload>, SbirkaUnsupportedFormatError> => {
  const contentType = sbirkaFileFormat(body, headers.get("content-type"));
  if (
    contentType === null &&
    headers.get("content-type")?.toLowerCase().startsWith("text/html") === true
  ) {
    // A web page in place of the file is a pause. The prefix may end inside
    // a character; streaming leaves that tail undecoded. Bytes that are not
    // UTF-8 are no register page.
    const html = Result.try(() =>
      new TextDecoder("utf-8", { fatal: true }).decode(
        body.subarray(0, PAGE_PREFIX_BYTES),
        { stream: true },
      ),
    ).andThen(parseSbirkaHtml);
    if (html.isOk() && isSbirkaUnexpectedPage(html.value)) {
      return Result.ok(blocked(headers));
    }
  }
  if (contentType === null) {
    return Result.err(
      new SbirkaUnsupportedFormatError({
        message:
          "The Czech register attachment is not a supported PDF or XHTML document.",
      }),
    );
  }
  return Result.ok(
    read({
      bytes: body,
      filename: attachment.filename,
      contentType,
      sha256: sha256Hex(body),
      retrievedAt,
    }),
  );
};
