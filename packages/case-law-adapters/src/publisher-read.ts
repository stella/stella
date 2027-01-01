// parser-output-unchanged: The gate receives refusal scope while the reader returns the same accepted bytes.
// parser-output-unchanged: a refusal of one document is scoped to that document; a served body reads as before.
// parser-output-unchanged: Page bodies decode the same bytes as before and add their wire byte count for failure evidence only.
// parser-output-unchanged: Count the existing capped reader's chunks for failure evidence without altering its accepted bytes.
// parser-output-unchanged: Checked body reads preserve successful response bytes and add HTTP evidence for the page owner.
// parser-output-unchanged: Live transport evidence changes only failed reads and preserves every accepted body.
// parser-output-unchanged: extracted pure adapter runtime, PL, and AT-RIS modules into @stll/case-law-adapters; parsed output is unchanged.
// parser-output-unchanged: acceptRedirect is opt-in for manual redirect callers; existing readPublisher callers and decision parsing are unchanged.
// parser-output-unchanged: the byte ceiling moved to its own module; a decoded body over it maps to the existing too-large outcome.
// parser-output-unchanged: readGatedResponse export removed; its implementation and internal calls are unchanged.
// parser-output-unchanged: Typed gate refusals retain their scope and retry metadata; successful response bodies and decision parsing are unchanged.
// parser-output-unchanged: a process without a registered gate stops before the read; an answer is read as before.
/**
 * The typed way a case-law adapter reads its publisher.
 *
 * {@link readPublisher} sends the request through `fetchPublisher` (same gate,
 * budget and retry policy) and states what the answer established as a
 * {@link ReadOutcome}: the response, an absence the publisher stated (404 or
 * 410 only), a refusal (401, 403, 451), or a failure to read. A failure or a
 * refusal cannot be mistaken for an absence, so a helper built on it cannot
 * hand its caller "nothing here" for a 500, a timeout, an empty 204 or a 403.
 *
 * Bodies are read through {@link readPublisherText} or
 * {@link readPublisherBytes}, which stop at a byte ceiling; a caller that
 * inspects the headers first hands the outcome to {@link readBodyText} or
 * {@link readBodyBytes}.
 * `no-unbounded-response-body` reports a whole-body read of the `Response`
 * that {@link readPublisher} returns.
 *
 * Where a refusal ends the cycle and where it describes one read:
 * - It ends the cycle (rejects) when it is a source-level stop: the caller
 *   opted into `refusalMode: "stop-refusal"` (a session workflow, where a
 *   401/403/429 on any request means the source is refusing the crawl), or the
 *   shared publisher gate refused for a rate-limit cooldown. Both arrive as an
 *   `AdapterFetchError` whose stop kind is `publisher_refusal`, and they halt
 *   the whole source, as before.
 * - Every other 401, 403 or 451 answer is about the one address read: it
 *   becomes a `refused` outcome with the caller's `refusalScope` (default
 *   "document"), for the adapter to store as a typed marker.
 * - A 429 is the publisher's rate-limit refusal (rule 19a): a typed halt. A
 *   read sends `refusalMode: "stop-rate-limit"` at least, so it rejects with
 *   an `AdapterFetchError` carrying the status after one request; the page
 *   fails with its cursor untouched and no later read in the cycle spends the
 *   budget the refusal protects.
 *
 * Cancellation by the caller's signal also rejects.
 */

import { Result, TaggedError } from "better-result";

import type { AdapterKey } from "@stll/case-law-ingestion-core/ingestion-constants";
import {
  observePublisherBody,
  rememberPublisherFailure,
} from "@stll/case-law-ingestion-core/publisher-failure-evidence";
import {
  checkPublisherPageRefusalHeader,
  type PublisherPageError,
  type PublisherPageEvidence,
  readPublisherBytesPage,
  readPublisherTextPage,
  settleCheckedPublisherPage,
} from "@stll/case-law-ingestion-core/publisher-page";
import { getPublisherRequestGate } from "@stll/case-law-ingestion-core/publisher-request-gate-hook";
import {
  type GatedReadOptions,
  readGatedResponse,
  readStep,
} from "@stll/case-law-ingestion-core/publisher-response";
import {
  type ReadOutcome,
  readPresent,
  type ReadRefusalScope,
  readUnavailable,
  type ReadUnavailableCause,
} from "@stll/case-law-ingestion-core/read-outcome";
import { BodyByteLimitError } from "@stll/fetch/body-reader";
import { readCappedBytes } from "@stll/skills/streaming";

import { PUBLISHER_BODY_MAX_BYTES } from "./publisher-response-limit";
import { fetchPublisher, type PublisherFetchInit } from "./retry";

export {
  publisherReadStatusError,
  readGatedResponse,
  unavailablePublisherStatus,
  unreadPublisherError,
  type UnreadPublisherOutcome,
} from "@stll/case-law-ingestion-core/publisher-response";
export { PUBLISHER_BODY_MAX_BYTES } from "./publisher-response-limit";

// parser-output-unchanged: a type-only change to the read options; no parsed record changes.
/**
 * An intersection, not `Omit`: `Omit` over the timeout union collapses it, and
 * the intersection narrows `refusalMode` all the same.
 */
export type PublisherReadInit = PublisherFetchInit & {
  /** "stop-refusal" for a session workflow; a 429 ends the cycle either way. */
  refusalMode?: "stop-refusal" | "session-refusal" | undefined;
  /**
   * What a 401, 403 or 451 answer withholds; "document" when omitted. A
   * request for one document never withholds the source.
   */
  refusalScope?: ReadRefusalScope | undefined;
  /**
   * When true (with `redirect: "manual"`), 301/302/303/307/308 answers are
   * returned as `present` so callers can inspect and validate the `Location`
   * header instead of classifying the redirect as `unavailable`.
   */
  acceptRedirect?: boolean | undefined;
};

/**
 * The most a publisher body read through this module may hold in memory. It
 * matches the largest per-adapter ceiling (a full listing export) and the raw
 * payload verification ceiling, so anything larger could not be stored and
 * verified as a raw source payload anyway.
 */
// parser-output-unchanged: a live response whose body differs from its stated length fails the read; a stored payload is never read through here.
/** A body that ended before, or ran past, the length its response stated. */
export class BodyLengthMismatchError extends TaggedError(
  "BodyLengthMismatchError",
)<{
  message: string;
  stated: number;
  read: number;
}> {}

const CONTENT_LENGTH = /^\d{1,15}$/u;

/**
 * The length a response states for the bytes this reader receives, when it
 * states one. A compressed body's `Content-Length` counts the compressed
 * bytes, not the decoded ones read here, so it bounds nothing and is ignored.
 */
const statedBodyLength = (response: Response): number | undefined => {
  const encoding = response.headers.get("content-encoding")?.trim();
  if (
    encoding !== undefined &&
    encoding !== "" &&
    encoding.toLowerCase() !== "identity"
  ) {
    return undefined;
  }
  const stated = response.headers.get("content-length")?.trim();
  if (stated === undefined || !CONTENT_LENGTH.test(stated)) {
    return undefined;
  }
  let length = 0;
  for (const digit of stated) {
    // The pattern above admits ASCII digits only.
    length = length * 10 + ((digit.codePointAt(0) ?? 48) - 48);
  }
  return length;
};

/**
 * The body of a present read, whole, up to {@link PUBLISHER_BODY_MAX_BYTES}.
 * A body over the ceiling stops the read at the ceiling and is `too-large`; a
 * served but empty body is `empty-body`; a body that fails after the headers,
 * or whose length differs from the length its response states, is `thrown`.
 * All are failures to read, never a document: a body cut short must not reach
 * a parser as if it were whole. Any other outcome passes through unread.
 */
// parser-output-unchanged: Export the existing byte decoder for callers that inspect response headers. Existing reads and parser output are unchanged.
export const readBodyBytes = async (
  outcome: ReadOutcome<Response>,
  signal: AbortSignal | undefined,
): Promise<ReadOutcome<Uint8Array>> => {
  if (outcome.type !== "present") {
    return outcome;
  }
  const { body, status } = outcome.value;
  const observation = observePublisherBody(
    outcome.value,
    PUBLISHER_BODY_MAX_BYTES,
  );
  const unavailable = (cause: ReadUnavailableCause): ReadOutcome<Uint8Array> =>
    readUnavailable(
      rememberPublisherFailure(
        cause,
        observation.evidence(cause.kind === "thrown" ? cause.error : undefined),
      ),
    );
  if (body === null) {
    return unavailable({ kind: "empty-body", status });
  }
  const bytes = await readStep(
    async () =>
      await readCappedBytes(
        body,
        PUBLISHER_BODY_MAX_BYTES,
        observation.onChunk,
      ),
    signal,
  );
  if (Result.isError(bytes)) {
    if (
      bytes.error.type === "unavailable" &&
      bytes.error.cause.kind === "thrown" &&
      BodyByteLimitError.is(bytes.error.cause.error)
    ) {
      return unavailable({
        kind: "too-large",
        maxBytes: bytes.error.cause.error.limit,
      });
    }
    return bytes.error.type === "unavailable"
      ? unavailable(bytes.error.cause)
      : bytes.error;
  }
  if (bytes.value === null) {
    return unavailable({
      kind: "too-large",
      maxBytes: PUBLISHER_BODY_MAX_BYTES,
    });
  }
  if (bytes.value.length === 0) {
    return unavailable({ kind: "empty-body", status });
  }
  const stated = statedBodyLength(outcome.value);
  if (stated !== undefined && stated !== bytes.value.length) {
    return unavailable({
      kind: "thrown",
      error: new BodyLengthMismatchError({
        message: `Body of ${bytes.value.length} bytes where the response states ${stated}`,
        stated,
        read: bytes.value.length,
      }),
    });
  }
  return readPresent(bytes.value);
};

/** Decode publisher text with the same replacement behavior as Response.text(). */
export const decodePublisherUtf8 = (bytes: Uint8Array): string =>
  new TextDecoder().decode(bytes);

/**
 * The body of a present read as UTF-8 text, with the bounds and failures of
 * {@link readBodyBytes}. Decoding matches `Response.text()`.
 */
export const readBodyText = async (
  outcome: ReadOutcome<Response>,
  signal: AbortSignal | undefined,
): Promise<ReadOutcome<string>> => {
  const bytes = await readBodyBytes(outcome, signal);
  return bytes.type === "present"
    ? readPresent(decodePublisherUtf8(bytes.value))
    : bytes;
};

type PublisherPageBody<T> = {
  body: T;
  headers: Headers;
  httpStatus: number;
  /** Bytes read off the wire, kept for a rejected page's failure evidence. */
  bytesRead: number;
};

const readPageResponse = async <T>(
  response: Response,
  signal: AbortSignal | undefined,
  decode: (bytes: Uint8Array) => T,
): Promise<ReadOutcome<PublisherPageBody<T>>> => {
  const read = await readBodyBytes(readPresent(response), signal);
  const { headers, status: httpStatus } = response;
  const page = (bytes: Uint8Array) =>
    readPresent({
      body: decode(bytes),
      headers,
      httpStatus,
      bytesRead: bytes.byteLength,
    });
  if (read.type === "present") {
    return page(read.value);
  }
  if (read.type === "unavailable" && read.cause.kind === "empty-body") {
    return page(new Uint8Array());
  }
  return read;
};

/** Preserve HTTP evidence, including on an empty body, for the checked page owner. */
export const readPageResponseText = async (
  response: Response,
  signal: AbortSignal | undefined,
): Promise<ReadOutcome<PublisherPageBody<string>>> =>
  await readPageResponse(response, signal, decodePublisherUtf8);

/** Preserve HTTP evidence, including on an empty body, for a checked byte reader. */
export const readPageResponseBytes = async (
  response: Response,
  signal: AbortSignal | undefined,
): Promise<ReadOutcome<PublisherPageBody<Uint8Array>>> =>
  await readPageResponse(response, signal, (bytes) => bytes);

const sharedGateRead = (
  url: string | URL,
  { acceptRedirect, refusalScope, refusalMode, ...init }: PublisherReadInit,
): GatedReadOptions => ({
  request: async () =>
    // oxlint-disable-next-line require-safe-outbound-target/require-safe-outbound-target -- the publisher read boundary: the lint rule checks each target where readPublisher, readPublisherBytes or readPublisherText is called
    await fetchPublisher(url, {
      ...init,
      refusalScope,
      refusalMode: refusalMode ?? "stop-rate-limit",
    }),
  signal: init.signal ?? undefined,
  refusalScope:
    init.fetchStage === "document" && refusalScope === "source"
      ? "document"
      : (refusalScope ?? "document"),
  acceptRedirect,
});

/** One publisher request, typed by what its answer established. */
export const readPublisher = async (
  url: string | URL,
  init: PublisherReadInit,
): Promise<ReadOutcome<Response>> => {
  // Before the read: a process without a gate is not an unavailable publisher.
  getPublisherRequestGate();
  return await readGatedResponse(sharedGateRead(url, init));
};

/** {@link readGatedResponse} whose body is text; see {@link readBodyText}. */
export const readGatedResponseText = async (
  options: GatedReadOptions,
): Promise<ReadOutcome<string>> =>
  await readBodyText(await readGatedResponse(options), options.signal);

/** One publisher request whose body is binary; see {@link readBodyBytes}. */
export const readPublisherBytes = async (
  url: string | URL,
  init: PublisherReadInit,
): Promise<ReadOutcome<Uint8Array>> =>
  await readBodyBytes(await readPublisher(url, init), init.signal ?? undefined);

/** One publisher request whose body is text; see {@link readBodyText}. */
export const readPublisherText = async (
  url: string | URL,
  init: PublisherReadInit,
): Promise<ReadOutcome<string>> =>
  await readBodyText(await readPublisher(url, init), init.signal ?? undefined);

type CheckedDocumentRead<T> = {
  adapterKey: AdapterKey;
  cursor?: string | null;
  refusalScope?: ReadRefusalScope | undefined;
  signal?: AbortSignal | null | undefined;
  inspect: (body: T) => Result<T, PublisherPageEvidence>;
};

/** Releasing a rejected body has no bearing on the response evidence. */
export const releaseRejectedPublisherBody = async (response: Response) => {
  const { body } = response;
  if (body !== null) {
    const released = await Result.tryPromise({
      try: async () => await body.cancel(),
      catch: (cause) => cause,
    });
    if (released.isErr()) {
      // The response can already have been released by the transport.
      return;
    }
  }
};

const checkDocumentBody = async <T>(
  outcome: ReadOutcome<Response>,
  {
    adapterKey,
    cursor = null,
    refusalScope,
    signal,
    inspect,
  }: CheckedDocumentRead<T>,
  readBody: (
    response: Response,
    signal?: AbortSignal,
  ) => Promise<ReadOutcome<PublisherPageBody<T>>>,
  check: (
    input: PublisherPageBody<T> & {
      adapterKey: AdapterKey;
      cursor: string | null;
      refusalScope: ReadRefusalScope | undefined;
      inspect: CheckedDocumentRead<T>["inspect"];
      isEmpty: () => false;
    },
  ) => Result<T, PublisherPageError>,
): Promise<ReadOutcome<T>> => {
  if (outcome.type !== "present") {
    return outcome;
  }
  const context = { adapterKey, cursor };
  const header = checkPublisherPageRefusalHeader({
    ...context,
    refusalScope,
    headers: outcome.value.headers,
    httpStatus: outcome.value.status,
  });
  if (header.isErr()) {
    await releaseRejectedPublisherBody(outcome.value);
    const settled = await settleCheckedPublisherPage(
      header,
      context,
      signal ?? undefined,
    );
    if (settled.isErr()) {
      return readUnavailable({ kind: "thrown", error: settled.error });
    }
  }
  const body = await readBody(outcome.value, signal ?? undefined);
  if (body.type !== "present") {
    return body;
  }
  const checked = await settleCheckedPublisherPage(
    check({
      ...context,
      ...body.value,
      refusalScope,
      inspect,
      isEmpty: () => false,
    }),
    context,
    signal ?? undefined,
  );
  return checked.isOk()
    ? readPresent(checked.value)
    : readUnavailable({ kind: "thrown", error: checked.error });
};

/** Classify a document's captured text before passing any payload to its parser. */
export const readCheckedDocumentText = async (
  outcome: ReadOutcome<Response>,
  options: CheckedDocumentRead<string>,
): Promise<ReadOutcome<string>> =>
  await checkDocumentBody(
    outcome,
    options,
    readPageResponseText,
    readPublisherTextPage,
  );

/** Classify a document's captured bytes before passing any payload to its parser. */
export const readCheckedDocumentBytes = async (
  outcome: ReadOutcome<Response>,
  options: CheckedDocumentRead<Uint8Array>,
): Promise<ReadOutcome<Uint8Array>> =>
  await checkDocumentBody(
    outcome,
    options,
    readPageResponseBytes,
    readPublisherBytesPage,
  );
