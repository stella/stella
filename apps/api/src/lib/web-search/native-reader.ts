/**
 * The built-in page reader behind `fetch_url`: fetches one page through the
 * SSRF-checked outbound transport and turns it into text for the model.
 * Markdown and plain text pass through, PDFs go to the PDF text worker, HTML
 * goes through main-content extraction. Every outcome is a `FetchUrlOutput`
 * branch; nothing a page does throws.
 */
import { panic, Result } from "better-result";
import {
  brotliDecompressSync,
  gunzipSync,
  inflateSync,
  zstdDecompressSync,
} from "node:zlib";

import {
  MARKDOWN_MIME_TYPE,
  OCTET_STREAM_MIME_TYPE,
  PDF_MIME_TYPE,
  PLAIN_TEXT_MIME_TYPE,
} from "@stll/api-contract/mime-types";
import { decodeDeclared } from "@stll/mojibake/declared-charset";

import { safeOutboundFetchBytes } from "@/api/lib/auth/authorized-outbound-fetch";
import { readShownPdfTextLines } from "@/api/lib/files/visible-pdf";
import { failureSink } from "@/api/lib/observability/failure";
import { observeFailure } from "@/api/lib/observability/observe-failure";
import {
  fetchBytesFollowingRedirects,
  RedirectChainError,
} from "@/api/lib/redirect-fetch";
import {
  isOutboundResponseTooLarge,
  isOutboundTimeout,
  isOutboundTransportFailure,
} from "@/api/lib/safe-outbound-fetch";
import type { SafeOutboundFetchError } from "@/api/lib/safe-outbound-fetch";
import { extractMainContent } from "@/api/lib/web-search/page-reader/main-content";
import type { HtmlReadFailed } from "@/api/lib/web-search/page-reader/main-content";
import {
  FETCH_URL_BLOCKED_REASON,
  FETCH_URL_STATUS,
} from "@/api/lib/web-search/types";
import type {
  FetchUrlOutput,
  UrlFetcher,
  UrlFetcherArgs,
} from "@/api/lib/web-search/types";

const PROVIDER = "native";

/** A page, PDF included, larger than this (sent or decoded) is not read. */
const NATIVE_READER_MAX_BYTES = 8 * 1024 * 1024;
const MAX_REDIRECT_HOPS = 5;
/**
 * The wait for each hop's response headers. The body is bounded by the byte
 * cap and by the caller's signal, which carries the tool's deadline for the
 * whole read.
 */
const HEADERS_TIMEOUT_MS = 15_000;
const PDF_TEXT_TIMEOUT_MS = 15_000;
const PDF_WORKER_RSS_BYTES = 512 * 1024 * 1024;

const MEDIA_TYPE = {
  markdown: MARKDOWN_MIME_TYPE,
  plain: PLAIN_TEXT_MIME_TYPE,
  html: "text/html",
  xhtml: "application/xhtml+xml",
  pdf: PDF_MIME_TYPE,
  octetStream: OCTET_STREAM_MIME_TYPE,
} as const;

const NATIVE_READER_ACCEPT = `${MEDIA_TYPE.markdown}, ${MEDIA_TYPE.plain};q=0.9, ${MEDIA_TYPE.html};q=0.8, ${MEDIA_TYPE.pdf};q=0.7`;

const PDF_MAGIC = new TextEncoder().encode("%PDF-");

const HINT = {
  blocked:
    "This address cannot be read: it is not a public HTTPS page. Use another source.",
  httpError: (status: number): string => {
    if (status === 401 || status === 403) {
      return `The site refused the request (HTTP ${status}); it may need a sign-in or block automated readers. Tell the user, or use another result.`;
    }
    if (status === 404 || status === 410) {
      return `The page does not exist (HTTP ${status}). Do not retry this URL; use another result.`;
    }
    if (status === 429) {
      return "The site is rate limiting requests (HTTP 429). Use another result, or tell the user to try later.";
    }
    if (status >= 500) {
      return `The site failed to serve the page (HTTP ${status}). Use another result, or tell the user to try later.`;
    }
    return `The site answered HTTP ${status} instead of the page. Use another result.`;
  },
  timeout:
    "The site did not answer in time. Use another result, or tell the user the page could not be read.",
  unreachable:
    "The site could not be reached (DNS, connection or redirect failure). Use another result.",
  tooLarge:
    "The page is too large to read here. Tell the user, or use a more specific page.",
  requiresBrowser:
    "The page builds its text with JavaScript, which this reader does not run. If a browser tool is available, use it; otherwise tell the user the page needs a browser.",
  unsupportedType: (contentType: string): string =>
    `The address serves ${contentType === "" ? "content without a type" : contentType}, not a web page, text or PDF. Tell the user it cannot be read here.`,
  pdfWithoutText:
    "The PDF has no text layer (it is likely a scan). Tell the user its text could not be read.",
  pdfUnreadable:
    "The PDF could not be opened. Tell the user its text could not be read.",
  pageWithoutText:
    "The page holds no readable text. Use another result, or tell the user it could not be read.",
  undecodable: (coding: string): string =>
    `The site sent the page compressed as "${coding}", which this reader cannot decode. Use another result.`,
  tooManyCodings:
    "The site sent the page compressed several times over, which this reader does not undo. Use another result.",
  pageUnparseable:
    "The page's HTML could not be read. Use another result, or tell the user it could not be read.",
  busy: "The reader is busy. Try again shortly, or continue without this page.",
} as const;

type FetchBytes = typeof safeOutboundFetchBytes;
type ReadPdfText = (
  bytes: Uint8Array,
  signal: AbortSignal,
) => Promise<PdfTextOutcome>;

export type PdfTextOutcome =
  | { type: "text"; text: string }
  | { type: "unreadable" }
  | { type: "busy"; retryAfterMs: number };

/** PDF text through the worker, admitted by the shared heavy-work pool. */
const readPdfTextInWorker: ReadPdfText = async (bytes, signal) => {
  const { admitWork, WorkRefusal } =
    await import("@/api/lib/load/work-admission");
  const worked = await admitWork({
    pool: "heavy-sidecar",
    kind: "web-page-pdf-text",
    bytes: bytes.byteLength,
    signal,
    run: async ({ signal: admittedSignal }) =>
      await readShownPdfTextLines(bytes, PDF_TEXT_TIMEOUT_MS, {
        signal: admittedSignal,
        maxRssBytes: PDF_WORKER_RSS_BYTES,
      }),
  });
  if (Result.isError(worked)) {
    return WorkRefusal.is(worked.error) && worked.error.reason !== "aborted"
      ? { type: "busy", retryAfterMs: worked.error.retryAfterMs }
      : { type: "unreadable" };
  }
  return Result.isError(worked.value)
    ? { type: "unreadable" }
    : { type: "text", text: worked.value.value.join("\n") };
};

type DecodeOptions = { maxOutputLength: number };

type ContentDecoder = (bytes: Uint8Array, options: DecodeOptions) => Uint8Array;

/**
 * Codings undone per response. A server that ignores `identity` compresses
 * once; a longer chain only multiplies the work a small body can demand.
 */
const MAX_CONTENT_CODINGS = 2;

/**
 * Decoders for the content codings a server may send even when asked for
 * `identity`, each bounded to the reader's byte cap.
 */
const CONTENT_DECODER_ENTRIES: readonly (readonly [string, ContentDecoder])[] =
  [
    ["gzip", gunzipSync],
    ["x-gzip", gunzipSync],
    ["deflate", inflateSync],
    ["br", brotliDecompressSync],
    ["zstd", zstdDecompressSync],
  ];

const CONTENT_DECODERS = new Map(CONTENT_DECODER_ENTRIES);

type DecodedBody =
  | { type: "bytes"; bytes: Uint8Array }
  | { type: "too_large" }
  | { type: "too_many_codings" }
  | { type: "undecodable"; coding: string };

const isDecodedOutputTooLarge = (error: unknown): boolean =>
  error instanceof RangeError &&
  "code" in error &&
  error.code === "ERR_BUFFER_TOO_LARGE";

const undoCoding = (bytes: Uint8Array, coding: string): DecodedBody => {
  const decoder = CONTENT_DECODERS.get(coding);
  if (decoder === undefined) {
    return { type: "undecodable", coding };
  }
  const decoded = Result.try(() =>
    decoder(bytes, {
      maxOutputLength: NATIVE_READER_MAX_BYTES,
    }),
  );
  if (Result.isError(decoded)) {
    return isDecodedOutputTooLarge(decoded.error.cause)
      ? { type: "too_large" }
      : { type: "undecodable", coding };
  }
  // The decoders stop at `maxOutputLength`; the cap holds even if one does not.
  return decoded.value.byteLength > NATIVE_READER_MAX_BYTES
    ? { type: "too_large" }
    : { type: "bytes", bytes: decoded.value };
};

/** The body with its content codings undone, last applied first. */
const decodeContent = (
  body: Uint8Array,
  contentEncoding: string | null,
): DecodedBody => {
  const codings = (contentEncoding ?? "")
    .split(",")
    .map((coding) => coding.trim().toLowerCase())
    .filter((coding) => coding !== "" && coding !== "identity");
  if (codings.length > MAX_CONTENT_CODINGS) {
    return { type: "too_many_codings" };
  }
  let decoded: DecodedBody = { type: "bytes", bytes: body };
  for (const coding of codings.toReversed()) {
    if (decoded.type !== "bytes") {
      break;
    }
    decoded = undoCoding(decoded.bytes, coding);
  }
  return decoded;
};

/** The media type, and the raw header the charset owner reads its charset from. */
type ContentType = { mediaType: string; header: string | null };

const parseContentType = (header: string | null): ContentType => ({
  mediaType: (header ?? "").split(";", 1)[0]?.trim().toLowerCase() ?? "",
  header,
});

/** Text in the charset the response or the document declares. */
const decodeText = ({ bytes, contentType }: ReadContext): string =>
  decodeDeclared(bytes, { contentType: contentType.header }).text;

const startsWithPdfMagic = (bytes: Uint8Array): boolean =>
  PDF_MAGIC.every((byte, index) => bytes[index] === byte);

const bounded = (
  text: string,
  maxChars: number,
): { content: string; truncated: boolean } => ({
  content: text.slice(0, maxChars),
  truncated: text.length > maxChars,
});

type ReadContext = {
  url: string;
  maxChars: number;
  bytes: Uint8Array;
  contentType: ContentType;
  signal: AbortSignal;
  readPdfText: ReadPdfText;
  extractPage: ExtractPage;
  captureReadFailure: CaptureReadFailure;
};

const readPdf = async ({
  url,
  maxChars,
  bytes,
  signal,
  readPdfText,
}: ReadContext): Promise<FetchUrlOutput> => {
  const pdf = await readPdfText(bytes, signal);
  switch (pdf.type) {
    case "busy":
      return {
        status: FETCH_URL_STATUS.busy,
        url,
        provider: PROVIDER,
        retryAfterMs: pdf.retryAfterMs,
        hint: HINT.busy,
      };
    case "unreadable":
      return {
        status: FETCH_URL_STATUS.unreadable,
        url,
        provider: PROVIDER,
        hint: HINT.pdfUnreadable,
      };
    case "text":
      if (pdf.text.trim() === "") {
        return {
          status: FETCH_URL_STATUS.unreadable,
          url,
          provider: PROVIDER,
          hint: HINT.pdfWithoutText,
        };
      }
      return {
        status: FETCH_URL_STATUS.ok,
        url,
        provider: PROVIDER,
        ...bounded(pdf.text, maxChars),
      };
    default:
      pdf satisfies never;
      return panic("unhandled PDF text outcome");
  }
};

const readHtml = (context: ReadContext): FetchUrlOutput => {
  const { url, maxChars } = context;
  const extraction = context.extractPage({
    html: decodeText(context),
    pageUrl: url,
    maxChars,
  });
  switch (extraction.type) {
    case "too_complex":
      return {
        status: FETCH_URL_STATUS.tooLarge,
        url,
        provider: PROVIDER,
        hint: HINT.tooLarge,
      };
    case "unparseable":
      context.captureReadFailure(extraction.error);
      return {
        status: FETCH_URL_STATUS.unreadable,
        url,
        provider: PROVIDER,
        hint: HINT.pageUnparseable,
      };
    case "requires_browser":
      return {
        status: FETCH_URL_STATUS.requiresBrowser,
        url,
        provider: PROVIDER,
        hint: HINT.requiresBrowser,
        ...(extraction.metadata.title === undefined
          ? {}
          : { title: extraction.metadata.title }),
      };
    case "content": {
      if (extraction.markdown.trim() === "") {
        return {
          status: FETCH_URL_STATUS.unreadable,
          url,
          provider: PROVIDER,
          hint: HINT.pageWithoutText,
        };
      }
      const { title, canonicalUrl, publishedAt, language } =
        extraction.metadata;
      const { content, truncated } = bounded(extraction.markdown, maxChars);
      return {
        status: FETCH_URL_STATUS.ok,
        url,
        provider: PROVIDER,
        content,
        truncated: truncated || extraction.truncated,
        ...(title === undefined ? {} : { title }),
        ...(canonicalUrl === undefined ? {} : { canonicalUrl }),
        ...(publishedAt === undefined ? {} : { publishedAt }),
        ...(language === undefined ? {} : { language }),
      };
    }
    default:
      extraction satisfies never;
      return panic("unhandled extraction outcome");
  }
};

const readBody = async (context: ReadContext): Promise<FetchUrlOutput> => {
  const { mediaType } = context.contentType;
  switch (mediaType) {
    case MEDIA_TYPE.markdown:
    case MEDIA_TYPE.plain:
      return {
        status: FETCH_URL_STATUS.ok,
        url: context.url,
        provider: PROVIDER,
        ...bounded(decodeText(context), context.maxChars),
      };
    case MEDIA_TYPE.html:
    case MEDIA_TYPE.xhtml:
      return readHtml(context);
    case MEDIA_TYPE.pdf:
      return await readPdf(context);
    default:
      // Servers often label PDFs as generic bytes; the file's magic decides.
      if (
        (mediaType === "" || mediaType === MEDIA_TYPE.octetStream) &&
        startsWithPdfMagic(context.bytes)
      ) {
        return await readPdf(context);
      }
      return {
        status: FETCH_URL_STATUS.unsupportedType,
        url: context.url,
        provider: PROVIDER,
        contentType: mediaType,
        hint: HINT.unsupportedType(mediaType),
      };
  }
};

const transportFailure = (
  error: SafeOutboundFetchError | RedirectChainError,
  url: string,
  signal: AbortSignal,
): FetchUrlOutput => {
  if (RedirectChainError.is(error)) {
    return {
      status: FETCH_URL_STATUS.unreachable,
      url,
      provider: PROVIDER,
      hint: HINT.unreachable,
    };
  }
  if (signal.aborted || isOutboundTimeout(error)) {
    return {
      status: FETCH_URL_STATUS.timeout,
      url,
      provider: PROVIDER,
      hint: HINT.timeout,
    };
  }
  if (isOutboundResponseTooLarge(error)) {
    return {
      status: FETCH_URL_STATUS.tooLarge,
      url,
      provider: PROVIDER,
      hint: HINT.tooLarge,
    };
  }
  if (isOutboundTransportFailure(error)) {
    return {
      status: FETCH_URL_STATUS.unreachable,
      url,
      provider: PROVIDER,
      hint: HINT.unreachable,
    };
  }
  // The transport's own refusal: not HTTPS, a private or local address.
  return {
    status: FETCH_URL_STATUS.blocked,
    url,
    provider: PROVIDER,
    reason: FETCH_URL_BLOCKED_REASON.unsafeDestination,
    hint: HINT.blocked,
  };
};

type ExtractPage = typeof extractMainContent;
type CaptureReadFailure = (error: HtmlReadFailed) => void;

const HTML_READ_FAILURE_SINK = failureSink({
  event: "web_search.native_reader.html_read_failed",
  expected: [],
});

/** A page the HTML tooling failed on is the page's problem, and ours to see. */
const captureHtmlReadFailure: CaptureReadFailure = (error) => {
  observeFailure(error, { sink: HTML_READ_FAILURE_SINK });
};

type NativeUrlFetcherDependencies = {
  fetchBytes?: FetchBytes | undefined;
  readPdfText?: ReadPdfText | undefined;
  extractPage?: ExtractPage | undefined;
  captureReadFailure?: CaptureReadFailure | undefined;
};

export const createNativeUrlFetcher = ({
  fetchBytes = safeOutboundFetchBytes,
  readPdfText = readPdfTextInWorker,
  extractPage = extractMainContent,
  captureReadFailure = captureHtmlReadFailure,
}: NativeUrlFetcherDependencies = {}): UrlFetcher => ({
  name: PROVIDER,
  fetch: async ({
    url,
    maxChars,
    signal,
    permit,
  }: UrlFetcherArgs): Promise<FetchUrlOutput> => {
    let finalUrl = url;
    const response = await fetchBytesFollowingRedirects({
      url,
      maxHops: MAX_REDIRECT_HOPS,
      // Each hop re-enters the transport, which validates and pins the
      // redirect target as it did the first URL.
      fetchBytes: async (target) => {
        finalUrl = target;
        return await fetchBytes({
          url: target,
          permit,
          maxBytes: NATIVE_READER_MAX_BYTES,
          timeout: { type: "headers", ms: HEADERS_TIMEOUT_MS },
          redirect: "manual",
          signal,
          headers: {
            Accept: NATIVE_READER_ACCEPT,
            "Accept-Encoding": "identity",
          },
        });
      },
    });
    if (Result.isError(response)) {
      return transportFailure(response.error, finalUrl, signal);
    }
    const { status, headers, body } = response.value;
    if (status < 200 || status >= 300) {
      return {
        status: FETCH_URL_STATUS.httpError,
        url: finalUrl,
        provider: PROVIDER,
        httpStatus: status,
        hint: HINT.httpError(status),
      };
    }
    const decoded = decodeContent(
      new Uint8Array(body),
      headers.get("content-encoding"),
    );
    switch (decoded.type) {
      case "too_large":
        return {
          status: FETCH_URL_STATUS.tooLarge,
          url: finalUrl,
          provider: PROVIDER,
          hint: HINT.tooLarge,
        };
      case "undecodable":
        return {
          status: FETCH_URL_STATUS.unreadable,
          url: finalUrl,
          provider: PROVIDER,
          hint: HINT.undecodable(decoded.coding),
        };
      case "too_many_codings":
        return {
          status: FETCH_URL_STATUS.unreadable,
          url: finalUrl,
          provider: PROVIDER,
          hint: HINT.tooManyCodings,
        };
      case "bytes":
        break;
      default:
        decoded satisfies never;
        return panic("unhandled content decoding outcome");
    }
    return await readBody({
      url: finalUrl,
      maxChars,
      bytes: decoded.bytes,
      contentType: parseContentType(headers.get("content-type")),
      signal,
      readPdfText,
      extractPage,
      captureReadFailure,
    });
  },
});
