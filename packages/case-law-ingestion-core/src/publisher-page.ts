// parser-output-unchanged: A run control receives the same refusal the reader throws; accepted pages are unchanged.
// parser-output-unchanged: Keep transport facts on classified page failures without changing page validation or accepted records.
// parser-output-unchanged: A refusal hold's minimum length changes when the next request goes out, not what any read returns.
// parser-output-unchanged: The checked reader classifies missing data and returns valid payload values unchanged.
// parser-output-unchanged: The unusable-answer check reads the page reader's own classification and changes no read.
// parser-output-unchanged: The shared classifier preserves accepted payloads and distinguishes failed reads by evidence.
// parser-output-unchanged: expected payloads survive publisher interstitial markers.
// parser-output-unchanged: the common publisher page classifier preserves accepted payloads.
// parser-output-unchanged: extracted pure adapter runtime, PL, and AT-RIS modules into @stll/case-law-adapters; parsed output is unchanged.
// parser-output-unchanged: imports moved unchanged to @stll/case-law-parsers.
// parser-output-unchanged: imports moved to @stll/case-law-parsers; runtime behavior unchanged.
// parser-output-unchanged: HTML loads through @stll/html, which reproduces cheerio.load output; parsed content is unchanged.
// parser-output-unchanged: failure stop kinds and fingerprint fields classify rejected pages only; accepted page validation and parsed records are unchanged.
// parser-output-unchanged: challenge detection removes the same script/style/noscript nodes before checking visible text.
// parser-output-unchanged: Validation rejects invalid publisher responses without transforming parsed decision content.
// parser-output-unchanged: a bot-management challenge is rejected as a refusal; accepted pages and parsed records are unchanged.
// parser-output-unchanged: a closed gate is reported before any request leaves; accepted pages are unchanged.
import { panic, Result } from "better-result";
import { parseXmlDocument } from "slimdom";

import {
  isExcludedHtmlTag,
  visibleHtmlText,
} from "@stll/case-law-parsers/shared-inlines";
import { declareFingerprintFields } from "@stll/errors";
import { load } from "@stll/html";
import { isTag } from "@stll/html/nodes";
import {
  INGESTION_STOP_KIND,
  type IngestionStopKind,
} from "@stll/legal-atlas/ingestion-cycle";
import { decodeUtf8 } from "@stll/mojibake/declared-charset";
import { DAY_IN_MS, Temporal } from "@stll/time";

import { AdapterFetchError, ingestionStopKindOf } from "./adapter-fetch-error";
import { ADAPTER_KEYS, type AdapterKey } from "./ingestion-constants";
import { OWNER_STOP_KIND } from "./owned-adapter-failure";
import {
  publisherResponseEvidence,
  rememberPublisherFailure,
} from "./publisher-failure-evidence";
import {
  ADAPTER_PUBLISHER_GATES,
  deferPublisherGate,
  PUBLISHER_GATES,
  type PublisherGateId,
  publisherRunControls,
  readPublisherCooldown,
} from "./publisher-policy";
import {
  getPublisherRequestGate,
  type PublisherGateClosedError,
  type PublisherRequestGateConfig,
  type PublisherRequestGateImplementation,
  type PublisherRequestSlot,
} from "./publisher-request-gate-hook";
import {
  parsePublisherRetryAfter,
  PUBLISHER_REFUSAL_MIN_HOLD_MS,
  publisherRefusalRetryCeiling,
  publisherRetryDelay,
} from "./publisher-retry-after";
import {
  publisherRateLimitRefusal,
  runPublisherGateOperation,
} from "./publisher-transport-internal";
import {
  isLiveReadRefusal,
  type ReadOutcome,
  readOutcomeForHttpStatus,
  type ReadRefusal,
  type ReadRefusalScope,
  type UnavailablePublisherPageCause,
} from "./read-outcome";

type PublisherPageReason =
  | "too-small"
  | "content-type"
  | "interstitial"
  | "relayed-refusal"
  | "unexpected-format"
  | "invalid-syntax"
  | "invalid-shape";

const PUBLISHER_PAGE_CLASSIFICATION = {
  "too-small": "unavailable",
  "content-type": "unavailable",
  "unexpected-format": "unavailable",
  interstitial: "refusal",
  "relayed-refusal": "refusal",
  "invalid-syntax": "unusable",
  "invalid-shape": "unusable",
} as const satisfies Record<PublisherPageReason, string>;

const PUBLISHER_PAGE_STOP_KIND = {
  unavailable: INGESTION_STOP_KIND.SOURCE_UNREACHABLE,
  refusal: INGESTION_STOP_KIND.PUBLISHER_REFUSAL,
  unusable: INGESTION_STOP_KIND.ADAPTER_ERROR,
} as const satisfies Record<
  (typeof PUBLISHER_PAGE_CLASSIFICATION)[PublisherPageReason],
  IngestionStopKind
>;

const PAGE_CLASSIFIER = Symbol("publisher page classifier");

type PublisherPageContext = {
  adapterKey: string;
  cursor: string | null;
  headers?: Headers | undefined;
  bytesRead?: number | undefined;
  refusalScope?: ReadRefusalScope | undefined;
  httpStatus?: number | undefined;
  emptyBody?: "inspect" | undefined;
};

type PageEvidenceDetails = {
  cause?: Error | undefined;
  message?: string | undefined;
  httpStatus?: number | undefined;
};

type PageDiagnostic = "missing-result-count";

export type PublisherPageEvidence = PageEvidenceDetails &
  (
    | { type: "expected-content-missing" | "body-did-not-parse" }
    | { type: "expected-content-invalid"; diagnostic?: PageDiagnostic }
    | { type: "relay-envelope"; refusalEvidence?: "documented" | undefined }
  );

type ValidatorFailure =
  | "too-small"
  | "content-type"
  | "interstitial"
  | "invalid-syntax"
  | "invalid-shape";
type PageInspectionFailure =
  PublisherPageEvidence | (PageEvidenceDetails & { type: ValidatorFailure });

type PublisherPageFailureOptions = PublisherPageContext & {
  cause?: Error | undefined;
  reason: PublisherPageReason;
  message?: string | undefined;
  httpStatus?: number | undefined;
  diagnostic?: PageDiagnostic | undefined;
  failure?: AdapterFetchError | undefined;
  cooldownUntil?: string | undefined;
};

let pageFailure: (options: PublisherPageFailureOptions) => PublisherPageError;

export class PublisherPageError extends AdapterFetchError {
  static {
    declareFingerprintFields(this, ["reason"]);
    pageFailure = (options) => new PublisherPageError(PAGE_CLASSIFIER, options);
  }

  override readonly name = "PublisherPageError";
  readonly reason: PublisherPageReason;
  readonly responseStatus: number | undefined;
  readonly #classification: (typeof PUBLISHER_PAGE_CLASSIFICATION)[PublisherPageReason];
  readonly refusalScope: ReadRefusalScope;
  readonly diagnostic: PageDiagnostic | undefined;
  readonly cooldownUntil: string | undefined;

  private constructor(
    owner: typeof PAGE_CLASSIFIER,
    {
      adapterKey,
      cursor,
      headers,
      bytesRead,
      refusalScope = "source",
      reason,
      message,
      httpStatus,
      diagnostic,
      cause,
      failure,
      cooldownUntil,
    }: PublisherPageFailureOptions,
  ) {
    if (owner !== PAGE_CLASSIFIER) {
      panic("Publisher page failures require the shared classifier");
    }
    const classification = PUBLISHER_PAGE_CLASSIFICATION[reason];
    const retryAfter = headers?.get("Retry-After") ?? failure?.retryAfter;
    const failedStatus =
      httpStatus !== undefined && (httpStatus < 200 || httpStatus >= 300)
        ? httpStatus
        : undefined;
    super({
      adapterKey,
      cursor,
      message: message ?? `Publisher page rejected: ${reason}`,
      ...(failedStatus === undefined ? {} : { httpStatus: failedStatus }),
      ...(retryAfter === undefined ? {} : { retryAfter }),
      ...((failure ?? cause) === undefined ? {} : { cause: failure ?? cause }),
      [OWNER_STOP_KIND]: PUBLISHER_PAGE_STOP_KIND[classification],
    });
    this.reason = reason;
    this.responseStatus = httpStatus;
    this.#classification = classification;
    this.refusalScope = refusalScope;
    this.diagnostic = diagnostic;
    this.cooldownUntil = cooldownUntil;
    rememberPublisherFailure(
      this,
      publisherResponseEvidence(
        { status: httpStatus, headers },
        bytesRead ?? "unknown",
      ),
    );
  }

  get classification() {
    return this.#classification;
  }
}

/** How far a wrapped failure is followed to the page reader's own error. */
const MAX_CAUSE_DEPTH = 8;

/**
 * Whether the shared page reader read the publisher's answer and classified
 * it as unusable, through any wrapping the failure gathered on its way. Only
 * that reader decides; nothing else marks an answer unusable.
 */
export const isUnusablePublisherAnswer = (failure: unknown): boolean => {
  let current = failure;
  for (
    let depth = 0;
    depth < MAX_CAUSE_DEPTH && current instanceof Error;
    depth += 1
  ) {
    if (current instanceof PublisherPageError) {
      return current.classification === "unusable";
    }
    current = current.cause;
  }
  return false;
};

/** Preserve the checked page reason in the listed item's unavailable outcome. */
export const unavailablePublisherPageCause = (
  error: PublisherPageError,
): UnavailablePublisherPageCause | undefined => {
  switch (error.reason) {
    case "too-small":
    case "content-type":
    case "unexpected-format":
      return { kind: "publisher-page", reason: error.reason };
    case "interstitial":
    case "relayed-refusal":
    case "invalid-syntax":
    case "invalid-shape":
      break;
  }
  return undefined;
};

const publisherSessionCooldownError = ({
  expiry,
  failure,
  persistenceFailed,
  ...context
}: PublisherPageContext & {
  expiry: Date;
  failure?: AdapterFetchError | undefined;
  persistenceFailed?: boolean | undefined;
}): PublisherPageError => {
  const cooldownUntil = expiry.toISOString();
  const reason =
    failure instanceof PublisherPageError ? failure.reason : "interstitial";
  const detail = failure === undefined ? "" : `: ${failure.message}`;
  const retryAfter =
    failure?.retryAfter !== undefined
      ? ` (Retry-After: ${failure.retryAfter})`
      : "";
  return pageFailure({
    ...context,
    failure,
    cooldownUntil,
    reason,
    message: `Publisher refusal holds the session until ${cooldownUntil}${retryAfter}${detail}${persistenceFailed ? " (shared cooldown could not be stored)" : ""}`,
    httpStatus:
      failure instanceof PublisherPageError
        ? failure.responseStatus
        : failure?.httpStatus,
  });
};

/**
 * The publisher's gate sent nothing, so its source waits until it opens again
 * without counting as refused.
 */
export const publisherGateClosedPageError = (
  adapterKey: string,
  closed: PublisherGateClosedError,
): PublisherPageError => {
  const cooldownUntil = new Date(closed.opensAtEpochMs).toISOString();
  return pageFailure({
    adapterKey,
    cursor: null,
    reason: "interstitial",
    cooldownUntil,
    message: `Publisher requests resume at ${cooldownUntil} (${closed.reason})`,
  });
};

/** Read or record a session hold through the current runtime's gate. */
const createPublisherSessionGate = ({
  adapterKey,
  config,
  fallbackMs,
}: {
  adapterKey: string;
  config: PublisherRequestGateConfig;
  fallbackMs: number;
}) => {
  const slots = new WeakMap<
    PublisherRequestGateImplementation,
    PublisherRequestSlot
  >();
  const slot = () => {
    const implementation = getPublisherRequestGate();
    const cached = slots.get(implementation);
    if (cached !== undefined) {
      return cached;
    }
    const bound = implementation.createPublisherRequestSlot(config);
    slots.set(implementation, bound);
    return bound;
  };
  return {
    read: async (cursor: string) =>
      await runPublisherGateOperation(
        async () => {
          const stored = await slot().readCooldown();
          const expiry = stored === null ? null : new Date(stored);
          if (expiry === null || !Number.isFinite(expiry.getTime())) {
            return null;
          }
          return {
            epochMs: expiry.getTime(),
            error: publisherSessionCooldownError({
              adapterKey,
              cursor,
              expiry,
            }),
          };
        },
        {
          adapterKey,
          cursor,
          message: "Publisher session cooldown could not be read",
        },
      ),
    park: async (
      failure: AdapterFetchError,
      refusalScope: ReadRefusalScope,
    ) => {
      if (
        ingestionStopKindOf(failure, "adapter") !==
        INGESTION_STOP_KIND.PUBLISHER_REFUSAL
      ) {
        return Result.err(failure);
      }
      const now = Temporal.Now.instant().epochMilliseconds;
      const requested = parsePublisherRetryAfter(
        failure.retryAfter ?? null,
        now,
      );
      const delay =
        requested !== null &&
        Number.isSafeInteger(requested) &&
        Number.isFinite(new Date(now + requested).getTime())
          ? Math.max(config.intervalMs, requested)
          : fallbackMs;
      return await runPublisherGateOperation(
        async () => {
          const stored = await slot().defer(delay);
          return publisherSessionCooldownError({
            adapterKey,
            cursor: failure.cursor,
            failure,
            expiry: new Date(stored ?? now + delay),
            refusalScope,
          });
        },
        {
          adapterKey,
          cursor: failure.cursor,
          message: "Publisher session cooldown could not be persisted",
        },
      );
    },
  };
};

/** A refusal without Retry-After pauses new sessions for a day. */
export const PL_TK_SESSION_REFUSAL_COOLDOWN_MS = DAY_IN_MS;
const TK_SESSION_PUBLISHER = ADAPTER_PUBLISHER_GATES[ADAPTER_KEYS.PL_TK];
const tkGate = PUBLISHER_GATES[TK_SESSION_PUBLISHER];
export const plTkSessionCooldown = createPublisherSessionGate({
  adapterKey: ADAPTER_KEYS.PL_TK,
  config: {
    key: TK_SESSION_PUBLISHER,
    publisherCode: TK_SESSION_PUBLISHER,
    intervalMs: tkGate.intervalMs,
    publisher: tkGate.publisher,
  },
  fallbackMs: PL_TK_SESSION_REFUSAL_COOLDOWN_MS,
});

/** Hold a publisher after evidence from its checked reader or live HTTP response. */
export const parkPublisherReadRefusal = async (
  gateId: PublisherGateId,
  refusal: PublisherPageError | ReadRefusal,
  context: { adapterKey: AdapterKey; cursor: string | null },
  signal?: AbortSignal,
): Promise<AdapterFetchError> => {
  if (!(
    isLiveReadRefusal(refusal) ||
    (refusal instanceof PublisherPageError &&
      refusal.classification === "refusal")
  )) {
    return new AdapterFetchError({
      ...context,
      message: "Publisher hold requires a classified refusal",
    });
  }
  const retryAfter =
    refusal instanceof PublisherPageError
      ? (refusal.retryAfter ?? null)
      : refusal.cause.retryAfter;
  const now = Temporal.Now.instant().epochMilliseconds;
  const delay = Math.ceil(
    publisherRetryDelay({
      attempt: 0,
      retryAfter,
      now,
      random: Math.random(),
      retryAfterMaxMs: publisherRefusalRetryCeiling(retryAfter, now),
      minMs: PUBLISHER_REFUSAL_MIN_HOLD_MS,
    }),
  );
  const deferred = await Result.tryPromise({
    try: async () => await deferPublisherGate(gateId, delay, signal),
    catch: (cause) => cause,
  });
  signal?.throwIfAborted();
  const deadline = deferred.unwrapOr(null) ?? now + delay;
  const held =
    refusal instanceof PublisherPageError
      ? publisherSessionCooldownError({
          ...context,
          expiry: new Date(deadline),
          failure: refusal,
          persistenceFailed: deferred.isErr(),
          refusalScope: refusal.refusalScope,
        })
      : publisherRateLimitRefusal({
          ...context,
          publisherKey: gateId,
          status: refusal.status,
          retryAfter,
          cooldownUntilEpochMs: deadline,
        });
  publisherRunControls(gateId)?.onRefusal?.(held);
  return held;
};

export const settleCheckedPublisherPage = async <TValue>(
  checked: Result<TValue, PublisherPageError>,
  context: { adapterKey: AdapterKey; cursor: string | null },
  signal?: AbortSignal,
): Promise<Result<TValue, AdapterFetchError>> => {
  if (checked.isOk() || checked.error.classification !== "refusal") {
    return checked;
  }
  return Result.err(
    await parkPublisherReadRefusal(
      ADAPTER_PUBLISHER_GATES[context.adapterKey],
      checked.error,
      context,
      signal,
    ),
  );
};

/** Report an active shared publisher hold before a crawl sends a request. */
export const readPublisherHold = async (
  gateId: PublisherGateId,
  context: Pick<PublisherPageContext, "adapterKey" | "cursor">,
  persistedCooldownUntil?: string,
): Promise<Result<PublisherPageError | null, AdapterFetchError>> =>
  await runPublisherGateOperation(
    async () => {
      const deadline = await readPublisherCooldown(gateId);
      if (deadline !== null) {
        const expiry = new Date(deadline);
        return Number.isFinite(expiry.getTime())
          ? publisherSessionCooldownError({ ...context, expiry })
          : null;
      }
      if (persistedCooldownUntil === undefined) {
        return null;
      }
      const expiry = new Date(persistedCooldownUntil);
      return expiry.getTime() > Temporal.Now.instant().epochMilliseconds
        ? publisherSessionCooldownError({ ...context, expiry })
        : null;
    },
    { ...context, message: "Publisher cooldown could not be read" },
  );

/** A portal-entry status can withhold the session without stating a refusal. */
export const publisherSessionLandingFailure = (
  outcome: Exclude<ReadOutcome<unknown>, { type: "present" }>,
  context: Pick<PublisherPageContext, "adapterKey" | "cursor">,
): PublisherPageError | undefined => {
  let httpStatus: number | undefined;
  if (outcome.type === "absent") {
    if (outcome.evidence === "http-404") {
      httpStatus = 404;
    } else if (outcome.evidence === "http-410") {
      httpStatus = 410;
    }
  } else if (outcome.type === "unavailable" && "status" in outcome.cause) {
    httpStatus = outcome.cause.status;
  }
  if (httpStatus === undefined) {
    return undefined;
  }
  return pageFailure({
    ...context,
    reason: "unexpected-format",
    message: `Publisher session request failed: the portal opened no session (${httpStatus})`,
    httpStatus,
  });
};

/**
 * The bot-management products a publisher can put in front of its site.
 *
 * Their challenge pages answer an automated client in place of the page it
 * asked for, often with a 200, so a parser reads them as a malformed or empty
 * answer and the source fails as if our code were broken. Each is recognised
 * by a challenge header, or by a body marker when expected content is absent.
 */
type BotChallengeVendor = "imperva" | "cloudflare" | "aws-waf" | "datadome";

const BOT_CHALLENGE_BODY_MARKERS = [
  { vendor: "imperva", marker: "_Incapsula_Resource" },
  { vendor: "imperva", marker: "Incapsula incident ID" },
  { vendor: "cloudflare", marker: "/cdn-cgi/challenge-platform/" },
  { vendor: "aws-waf", marker: "AwsWafIntegration" },
  { vendor: "datadome", marker: "captcha-delivery.com" },
] as const satisfies readonly { vendor: BotChallengeVendor; marker: string }[];

/**
 * A challenge is a stub that loads a script or an iframe; a body longer than
 * this is a page someone published, whatever words it quotes.
 */
const BOT_CHALLENGE_MAX_CHARS = 64 * 1024;
const HTML_PAGE_PREFIX =
  /^\s*(?:<!doctype\s+html\b|<html\b|<head\b|<body\b|<form\b|<script\b|<iframe\b|<meta\b)/iu;
const EXPLICIT_INTERSTITIAL_HINT = /\b(?:password|http-equiv)\b/iu;

/**
 * The vendor whose bot challenge answered in place of the publisher, or null
 * when the response is the publisher's own. A challenge is the publisher
 * refusing automated clients, never a defect of the reader that met it.
 */
const readBotChallengeHeader = (
  headers?: Headers,
): BotChallengeVendor | null => {
  if (headers?.get("cf-mitigated")?.toLowerCase() === "challenge") {
    return "cloudflare";
  }
  const wafAction = headers?.get("x-amzn-waf-action")?.toLowerCase();
  if (wafAction === "challenge" || wafAction === "captcha") {
    return "aws-waf";
  }
  return null;
};

const readBotChallenge = (text: string): BotChallengeVendor | null => {
  if (
    text.length > BOT_CHALLENGE_MAX_CHARS ||
    !text.trimStart().startsWith("<") ||
    !BOT_CHALLENGE_BODY_MARKERS.some(({ marker }) => text.includes(marker))
  ) {
    return null;
  }
  // A decision can quote a vendor marker as text. Check the markup that
  // loads the challenge and stay out of the decision's visible text.
  const $ = load(text);
  const challengeMarkup = $("*")
    .toArray()
    .filter(
      (node) =>
        isTag(node) &&
        (isExcludedHtmlTag(node.name.toLowerCase()) || node.name === "iframe"),
    )
    .map((node) => $(node).toString())
    .join("\n");
  return (
    BOT_CHALLENGE_BODY_MARKERS.find(({ marker }) =>
      challengeMarkup.includes(marker),
    )?.vendor ?? null
  );
};

type PublisherPageKind = "json" | "html" | "xml" | "pdf" | "zip";

type PublisherPageReaderOptions<
  TBody,
  TValue,
  TEvidence = PublisherPageEvidence,
> = PublisherPageContext & {
  body: TBody;
  inspect: (body: TBody) => Result<TValue, TEvidence>;
  /** Whether validated content would settle the page without any records. */
  isEmpty: (value: TValue) => boolean;
};

const relayedErrorReason = ({
  httpStatus: status,
  refusalEvidence,
}: Extract<
  PublisherPageEvidence,
  { type: "relay-envelope" }
>): PublisherPageReason => {
  if (
    refusalEvidence === "documented" ||
    status === 429 ||
    (status !== undefined &&
      readOutcomeForHttpStatus(status, "source", null).type === "refused")
  ) {
    return "relayed-refusal";
  }
  return status !== undefined &&
    (status < 300 || status === 408 || status >= 500)
    ? "unexpected-format"
    : "invalid-shape";
};

const startsJsonContainer = (text: string): boolean => {
  const first = text.trimStart().at(0);
  return first === "{" || first === "[";
};

/** JSON readers supply their existing envelope parser as shape evidence. */
export const inspectPublisherJson = <TValue>(
  body: string,
  inspect: (json: unknown) => TValue | null | undefined,
): Result<TValue, PublisherPageEvidence> => {
  const parsed = Result.try((): unknown => JSON.parse(body));
  if (parsed.isErr()) {
    return Result.err({ type: "body-did-not-parse" });
  }
  const accepted = inspect(parsed.value);
  return accepted === null || accepted === undefined
    ? Result.err({ type: "expected-content-invalid" })
    : Result.ok(accepted);
};

const inspectedFailureReason = (
  failure: PageInspectionFailure,
  body: string | Uint8Array,
): PublisherPageReason => {
  if (failure.type === "relay-envelope") {
    return relayedErrorReason(failure);
  }
  if (failure.type === "expected-content-invalid") {
    return "invalid-shape";
  }
  if (failure.type === "body-did-not-parse") {
    const text = typeof body === "string" ? body : decodeUtf8(body);
    return startsJsonContainer(text) ? "invalid-syntax" : "unexpected-format";
  }
  return failure.type === "expected-content-missing"
    ? "unexpected-format"
    : failure.type;
};

const publisherPageRefusal = (
  context: PublisherPageContext,
  challenge: BotChallengeVendor | null,
): PublisherPageError =>
  pageFailure({
    ...context,
    reason: "interstitial",
    message:
      challenge === null
        ? undefined
        : `${context.adapterKey}: publisher answered a bot challenge (${challenge})`,
  });

/** Explicit refusal headers can reject before an archive or compressed body is read. */
export const checkPublisherPageRefusalHeader = (
  context: PublisherPageContext,
): Result<void, PublisherPageError> => {
  const challenge = readBotChallengeHeader(context.headers);
  return challenge === null
    ? Result.ok(undefined)
    : Result.err(publisherPageRefusal(context, challenge));
};

const readCheckedPublisherPage = <TBody extends string | Uint8Array, TValue>(
  {
    body,
    inspect,
    isEmpty,
    ...context
  }: PublisherPageReaderOptions<TBody, TValue, PageInspectionFailure>,
  challengeText: string,
): Result<TValue, PublisherPageError> => {
  const header = checkPublisherPageRefusalHeader(context);
  if (header.isErr()) {
    return Result.err(header.error);
  }
  const refusal = (challenge: BotChallengeVendor | null) =>
    Result.err(publisherPageRefusal(context, challenge));
  const hasRetryAfter = context.headers?.has("Retry-After") === true;
  const inspected: Result<TValue, PageInspectionFailure> =
    body.length === 0 && context.emptyBody !== "inspect"
      ? Result.err({ type: "too-small" })
      : inspect(body);
  if (inspected.isOk()) {
    return hasRetryAfter && isEmpty(inspected.value)
      ? refusal(null)
      : Result.ok(inspected.value);
  }
  if (hasRetryAfter) {
    return refusal(null);
  }
  if (inspected.error.type !== "expected-content-invalid") {
    const challenge = readBotChallenge(challengeText);
    if (
      challenge !== null ||
      (challengeText.length <= BOT_CHALLENGE_MAX_CHARS &&
        challengeText.trimStart().startsWith("<") &&
        EXPLICIT_INTERSTITIAL_HINT.test(challengeText) &&
        isExplicitHtmlInterstitial(load(challengeText)))
    ) {
      return refusal(challenge);
    }
  }
  const { message, httpStatus, cause } = inspected.error;
  return Result.err(
    pageFailure({
      ...context,
      reason: inspectedFailureReason(inspected.error, body),
      message,
      cause,
      diagnostic:
        inspected.error.type === "expected-content-invalid"
          ? inspected.error.diagnostic
          : undefined,
      httpStatus:
        inspected.error.type === "relay-envelope"
          ? httpStatus
          : (httpStatus ?? context.httpStatus),
    }),
  );
};

export const readPublisherTextPage = <TValue>(
  options: PublisherPageReaderOptions<string, TValue>,
): Result<TValue, PublisherPageError> =>
  readCheckedPublisherPage(options, options.body);

export const readPublisherBytesPage = <TValue>(
  options: PublisherPageReaderOptions<Uint8Array, TValue>,
): Result<TValue, PublisherPageError> =>
  readCheckedPublisherPage(
    { ...options, bytesRead: options.body.byteLength },
    challengeTextOf(options.body),
  );

const challengeTextOf = (body: string | Uint8Array): string => {
  if (typeof body === "string") {
    return body;
  }
  return body.byteLength <= BOT_CHALLENGE_MAX_CHARS ? decodeUtf8(body) : "";
};

type PublisherPageExpectation = {
  kind: PublisherPageKind;
  minBytes?: number;
  contentType?: "advisory" | undefined;
  xmlRootNames?: ReadonlySet<string>;
  /** Shape of the parsed JSON, or the text/bytes for other content kinds. */
  shape?: (value: unknown) => boolean;
};

type ValidatePublisherPageOptions = PublisherPageContext & {
  body: string | Uint8Array;
  expectation: PublisherPageExpectation;
  isEmpty: (value: unknown) => boolean;
};

const MIME_TYPES = {
  json: ["application/json", "text/json"],
  html: ["text/html", "application/xhtml+xml"],
  xml: ["application/xml", "text/xml"],
  pdf: ["application/pdf"],
  zip: ["application/zip", "application/x-zip-compressed"],
} as const satisfies Record<PublisherPageKind, readonly string[]>;

const matchesContentType = (
  headers: Headers | undefined,
  kind: PublisherPageKind,
): boolean => {
  const mime = headers
    ?.get("content-type")
    ?.split(";")
    .at(0)
    ?.trim()
    .toLowerCase();
  // Some publishers omit the header or serve binary downloads as octet-stream.
  // A declared structured type must agree with the response contract.
  if (!mime || mime === "text/plain" || mime === "application/octet-stream") {
    return true;
  }
  if (MIME_TYPES[kind].some((allowed) => allowed === mime)) {
    return true;
  }
  return (
    (kind === "json" && mime.endsWith("+json")) ||
    (kind === "xml" && mime.endsWith("+xml"))
  );
};

const isExplicitHtmlInterstitial = ($: ReturnType<typeof load>): boolean =>
  $("form input[type=password]").length > 0 ||
  $("meta[http-equiv]")
    .toArray()
    .some(
      (element) => $(element).attr("http-equiv")?.toLowerCase() === "refresh",
    );

const isHtmlInterstitial = (text: string): boolean => {
  const $ = load(text);
  if (isExplicitHtmlInterstitial($)) {
    return true;
  }
  const content = $("body").clone();
  content
    .find("*")
    .filter(
      (_, node) => isTag(node) && isExcludedHtmlTag(node.name.toLowerCase()),
    )
    .remove();
  content.find("noscript").remove();
  content.find("form").each((_index, form) => {
    const node = $(form);
    if (node.find("table, article, ol, ul").length === 0) {
      node.remove();
    }
  });
  return $("form, script").length > 0 && visibleHtmlText(content).trim() === "";
};

const isCompleteZip = (bytes: Uint8Array): boolean => {
  if (
    bytes.at(0) !== 0x50 ||
    bytes.at(1) !== 0x4b ||
    bytes.at(2) !== 3 ||
    bytes.at(3) !== 4
  ) {
    return false;
  }
  // The end record includes the comment length; accepting a signature alone
  // would let an interrupted archive reach the item reader.
  for (
    let offset = Math.max(0, bytes.length - 22 - 65_535);
    offset <= bytes.length - 22;
    offset++
  ) {
    if (
      bytes.at(offset) !== 0x50 ||
      bytes.at(offset + 1) !== 0x4b ||
      bytes.at(offset + 2) !== 5 ||
      bytes.at(offset + 3) !== 6
    ) {
      continue;
    }
    const commentLength =
      (bytes.at(offset + 20) ?? 0) + (bytes.at(offset + 21) ?? 0) * 256;
    if (offset + 22 + commentLength === bytes.length) {
      return true;
    }
  }
  return false;
};

type ReadPublisherPageContentOptions = {
  expectation: PublisherPageExpectation;
  body: string | Uint8Array;
  bytes: Uint8Array;
  text: string;
  reject: (reason: ValidatorFailure) => Result<never, PageInspectionFailure>;
};

const readPublisherPageContent = ({
  expectation: { kind, xmlRootNames },
  body,
  bytes,
  text,
  reject,
}: ReadPublisherPageContentOptions): Result<unknown, PageInspectionFailure> => {
  switch (kind) {
    case "json": {
      const parsed = Result.try({
        try: (): unknown => JSON.parse(text),
        catch: () => null,
      });
      if (parsed.isErr()) {
        return Result.err({ type: "body-did-not-parse" });
      }
      return Result.ok(parsed.value);
    }
    case "xml": {
      const parsed = Result.try({
        try: () => parseXmlDocument(text),
        catch: () => null,
      });
      if (parsed.isErr()) {
        return reject("invalid-syntax");
      }
      if (
        xmlRootNames !== undefined &&
        !xmlRootNames.has(parsed.value.documentElement?.localName ?? "")
      ) {
        return reject("invalid-shape");
      }
      return Result.ok(body);
    }
    case "pdf":
      if (!text.startsWith("%PDF-") || !text.trimEnd().endsWith("%%EOF")) {
        return reject("invalid-syntax");
      }
      return Result.ok(body);
    case "zip":
      if (!isCompleteZip(bytes)) {
        return reject("invalid-syntax");
      }
      return Result.ok(body);
    case "html":
      return Result.ok(body);
    default:
      kind satisfies never;
      return panic("Unhandled publisher page kind");
  }
};

/** Validate the response before a listing parser can mistake refusal for absence. */
export const validatePublisherPage = ({
  body,
  expectation,
  ...context
}: ValidatePublisherPageOptions): Result<unknown, PublisherPageError> =>
  readCheckedPublisherPage(
    {
      ...context,
      body,
      bytesRead: typeof body === "string" ? context.bytesRead : body.byteLength,
      inspect: (payload) =>
        inspectPublisherPage(payload, expectation, context.headers),
    },
    challengeTextOf(body),
  );

const inspectPublisherPage = (
  body: string | Uint8Array,
  expectation: PublisherPageExpectation,
  headers: Headers | undefined,
): Result<unknown, PageInspectionFailure> => {
  const reject = (
    type: ValidatorFailure,
  ): Result<never, PageInspectionFailure> => Result.err({ type });
  const bytes =
    typeof body === "string" ? new TextEncoder().encode(body) : body;
  if (bytes.byteLength < (expectation.minBytes ?? 1)) {
    return reject("too-small");
  }
  const text =
    typeof body === "string"
      ? body
      : decodeUtf8(expectation.kind === "zip" ? bytes.subarray(0, 256) : bytes);
  const wrongContentType =
    expectation.contentType !== "advisory" &&
    !matchesContentType(headers, expectation.kind);
  if (
    wrongContentType &&
    (expectation.kind !== "json" || !startsJsonContainer(text))
  ) {
    return reject("content-type");
  }
  if (
    (expectation.kind === "json" ||
      expectation.kind === "html" ||
      expectation.kind === "xml") &&
    text.trim() === ""
  ) {
    return reject("too-small");
  }
  if (HTML_PAGE_PREFIX.test(text) && expectation.kind !== "html") {
    return reject("content-type");
  }
  const content = readPublisherPageContent({
    expectation,
    body,
    bytes,
    text,
    reject,
  });
  if (content.isErr()) {
    return content;
  }
  if (expectation.shape !== undefined && !expectation.shape(content.value)) {
    return reject("invalid-shape");
  }
  if (wrongContentType) {
    return reject("content-type");
  }
  if (
    expectation.kind === "html" &&
    expectation.shape === undefined &&
    text.length <= BOT_CHALLENGE_MAX_CHARS &&
    (readBotChallenge(text) !== null || isHtmlInterstitial(text))
  ) {
    return reject("interstitial");
  }
  return content;
};
