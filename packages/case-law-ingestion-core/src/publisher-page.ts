// parser-output-unchanged: Refusal identity includes the request body.
// parser-output-unchanged: Publisher holds affect request timing and refused reads only.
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
import { AsyncLocalStorage } from "node:async_hooks";
import { parseXmlDocument } from "slimdom";

import {
  EXCLUDED_HTML_SELECTOR,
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
import { sha256Hex } from "@stll/sha256/bun";
import { DAY_IN_MS, Temporal } from "@stll/time";

import { AdapterFetchError, ingestionStopKindOf } from "./adapter-fetch-error";
import { ADAPTER_TIMEOUT } from "./case-law-consts";
import { ADAPTER_KEYS, type AdapterKey } from "./ingestion-constants";
import { OWNER_STOP_KIND } from "./owned-adapter-failure";
import {
  publisherResponseEvidence,
  rememberPublisherFailure,
} from "./publisher-failure-evidence";
import { isExclusivePublisherGate } from "./publisher-gates";
import {
  ADAPTER_PUBLISHER_GATES,
  deferPublisherGate,
  PUBLISHER_GATES,
  type PublisherGateId,
  publisherRunControls,
  readPublisherCooldown,
} from "./publisher-policy";
import {
  MAX_REFUSED_DOCUMENTS,
  PUBLISHER_REFUSAL_BASE_HOLD_MS,
  refusedDocuments,
} from "./publisher-refusal-hold";
import {
  getPublisherRequestGate,
  type PublisherGateClosedError,
  type PublisherRequestGateConfig,
  type PublisherRequestGateImplementation,
  type PublisherRequestSlot,
} from "./publisher-request-gate-hook";
import { peekPublisherResponse } from "./publisher-response-limit";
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

export const CONSECUTIVE_DOCUMENT_REFUSALS = "consecutive-document-refusals";

type PublisherPageReason =
  | typeof CONSECUTIVE_DOCUMENT_REFUSALS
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
  [CONSECUTIVE_DOCUMENT_REFUSALS]: "refusal",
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
    case CONSECUTIVE_DOCUMENT_REFUSALS:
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
  const held = pageFailure({
    ...context,
    failure,
    refusalScope:
      failure instanceof PublisherPageError
        ? failure.refusalScope
        : context.refusalScope,
    cooldownUntil,
    reason,
    message: `Publisher refusal holds the session until ${cooldownUntil}${retryAfter}${detail}${persistenceFailed ? " (shared cooldown could not be stored)" : ""}`,
    httpStatus:
      failure instanceof PublisherPageError
        ? failure.responseStatus
        : failure?.httpStatus,
  });
  const run = publisherReadRun.getStore();
  if (
    run !== undefined &&
    failure instanceof PublisherPageError &&
    failure.refusalScope === "source" &&
    failure.adapterKey === run.key
  ) {
    run.sequence.refusal = held;
  }
  return held;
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

type DocumentRead = {
  refused?: { identity: string; response: Response };
  answered?: true;
  replayed?: true;
};
type ReadSequence = {
  lastRefused?: DocumentRead["refused"];
  replay?: ReturnType<typeof refusedDocuments>;
  replayed?: Record<string, number>;
  liveRefusal?: true;
  held?: Record<string, number>;
  refusal?: PublisherPageError;
};

const replayOnly = (sequence: ReadSequence) =>
  sequence.replayed !== undefined && !sequence.liveRefusal;

type PublisherRun = {
  key: AdapterKey;
  sequence: ReadSequence;
  cursor?: string | null;
  document?: DocumentRead;
  wire?: string;
  observation: { refused?: true };
};

// context-store: case-law-ingestion.publisher-read
const publisherReadRun = new AsyncLocalStorage<PublisherRun>();

export const isPublisherReadActive = (key: AdapterKey) =>
  publisherReadRun.getStore()?.key === key;

export const publisherReadRefusal = (gate: PublisherGateId) => {
  const run = publisherReadRun.getStore();
  return run !== undefined && ADAPTER_PUBLISHER_GATES[run.key] === gate
    ? run.sequence.refusal
    : undefined;
};

// Documents read at the same time are counted in the order in which they finish.
const countDocument = async (
  { key, cursor, sequence }: PublisherRun,
  { refused, answered }: DocumentRead,
) => {
  if (!refused) {
    if (answered) {
      sequence.lastRefused = undefined;
    }
    return;
  }
  const previous = sequence.lastRefused;
  sequence.lastRefused = refused;
  // A single remaining slot cannot admit another pair without eviction.
  if (
    (previous && previous.identity !== refused.identity) ||
    Object.keys(sequence.replay ?? {}).length === MAX_REFUSED_DOCUMENTS - 1
  ) {
    sequence.held = {
      ...(previous ? { [previous.identity]: previous.response.status } : {}),
      [refused.identity]: refused.response.status,
    };
    const context = { adapterKey: key, cursor: cursor ?? null };
    const refusal = pageFailure({
      ...context,
      reason: CONSECUTIVE_DOCUMENT_REFUSALS,
      httpStatus: refused.response.status,
      headers: refused.response.headers,
    });
    sequence.refusal = refusal;
    await Promise.reject(
      await parkPublisherReadRefusal(
        ADAPTER_PUBLISHER_GATES[key],
        refusal,
        context,
      ),
    );
  }
};

const runPublisherRead = async <T>(
  run: PublisherRun,
  read: () => Promise<T>,
  accepted?: (value: T) => boolean,
): Promise<T> => {
  if (run.sequence.refusal) {
    return await Promise.reject(run.sequence.refusal);
  }
  const nested = publisherReadRun.getStore()?.sequence === run.sequence;
  return await publisherReadRun.run(run, async () => {
    const attempt = read();
    const result = await Result.tryPromise({
      try: async () => await attempt,
      catch: (cause) => cause,
    });
    const { document, sequence } = run;
    if (sequence.refusal) {
      // A nested reader can return the refusal as a value. Let its page attach
      // the cursor and cause. The shared stop already blocks further sends.
      if (nested && result.isOk()) {
        return result.value;
      }
      // Preserve the reader's cursor and failure context if it propagated the hold.
      if (
        result.isErr() &&
        result.error instanceof AdapterFetchError &&
        result.error.stopKind === INGESTION_STOP_KIND.PUBLISHER_REFUSAL
      ) {
        return await attempt;
      }
      return await Promise.reject(sequence.refusal);
    }
    if (
      document &&
      !document.replayed &&
      (document.refused ||
        (document.answered &&
          result.isOk() &&
          (accepted?.(result.value) ?? true)))
    ) {
      await countDocument(run, document);
    }
    if (result.isErr()) {
      return await attempt;
    }
    return result.value;
  });
};

export const withPublisherReadRun = async <T>(
  key: AdapterKey,
  read: () => Promise<T>,
  cursor: string | null = null,
): Promise<T> => {
  const parent = publisherReadRun.getStore();
  if (parent?.key === key) {
    return parent.sequence.refusal
      ? await Promise.reject(parent.sequence.refusal)
      : await read();
  }
  return await runPublisherRead(
    { key, cursor, sequence: {}, observation: {} },
    read,
  );
};

type PublisherReadOptions<T> = {
  cursor?: string | null;
  observation?: PublisherRun["observation"];
  accepted?: (value: T) => boolean;
};

export const createPublisherReadSequence = (
  adapterKey: string,
  config?: Record<string, unknown> | null,
) => {
  const key = Object.values(ADAPTER_KEYS).find(
    (candidate) => candidate === adapterKey,
  );
  const sequence: ReadSequence = config
    ? { replay: refusedDocuments(config) }
    : {};
  const reader =
    (stage: "page" | "document") =>
    async <T>(
      read: () => Promise<T>,
      options?: PublisherReadOptions<T>,
    ): Promise<T> => {
      if (key === undefined) {
        return await read();
      }
      const current = publisherReadRun.getStore();
      const parent = current?.key === key ? current : undefined;
      // An item builder inside pagination belongs to the enclosing judgment.
      if (parent?.document) {
        return await read();
      }
      return await runPublisherRead(
        {
          key,
          sequence: parent?.sequence ?? sequence,
          cursor: parent?.cursor ?? options?.cursor ?? null,
          observation: parent?.observation ?? options?.observation ?? {},
          ...(stage === "document" ? { document: {} } : {}),
        },
        read,
        options?.accepted,
      );
    };
  return {
    readPage: reader("page"),
    readDocument: reader("document"),
    heldDocuments: () => sequence.held,
    replayedDocuments: () => sequence.replayed,
    onlyReplayed: () => replayOnly(sequence),
  };
};

export const createDocumentReadSequence = (key: string) =>
  createPublisherReadSequence(key).readDocument;

class ReplayedDocumentRefusal extends Response {}

// A parked status belongs only to the reader. It must not pause a gate or spend a retry.
export const isReplayedDocumentRefusal = (response: Response): boolean =>
  response instanceof ReplayedDocumentRefusal;

export const checkDocumentResponse = async (
  send: () => Promise<Response>,
  {
    gate,
    target,
    request,
    scope,
    session,
  }: {
    session?: boolean;
    gate: PublisherGateId;
    target: string | URL;
    request: Pick<RequestInit, "body" | "headers">;
    scope?: ReadRefusalScope | undefined;
  },
) => {
  const run = publisherReadRun.getStore();
  if (
    !run ||
    scope === "part" ||
    ADAPTER_PUBLISHER_GATES[run.key] !== gate ||
    session
  ) {
    return await send();
  }
  if (run.sequence.refusal) {
    return await Promise.reject(run.sequence.refusal);
  }
  const identity = sha256Hex(
    JSON.stringify([
      String(target),
      request.body instanceof URLSearchParams
        ? request.body.toString()
        : request.body,
      new Headers(request.headers).get("range"),
    ]),
  ).slice(0, 32);
  const stored = run.sequence.replay?.[identity];
  if (stored !== undefined) {
    (run.sequence.replayed ??= {})[identity] = stored;
    if (run.document) {
      run.document.replayed = true;
    }
    return new ReplayedDocumentRefusal(null, { status: stored });
  }
  const response = await publisherReadRun.run({ ...run, wire: identity }, send);
  const document: DocumentRead = run.document ?? {};
  if (response.ok) {
    document.answered = true;
  } else if ([401, 403, 451].includes(response.status)) {
    run.sequence.liveRefusal = true;
    run.observation.refused = true;
    // One address may serve many documents, told apart by the form sent or
    // the byte range asked for. Keep the first refused request per owner and
    // compare retries by their wire identity.
    document.refused ??= {
      identity,
      response,
    };
  }
  if (!run.document) {
    await countDocument(run, document);
  }
  return response;
};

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
  const retryDelay = Math.ceil(
    publisherRetryDelay({
      attempt: 0,
      retryAfter,
      now,
      random: Math.random(),
      retryAfterMaxMs: publisherRefusalRetryCeiling(retryAfter, now),
      minMs: PUBLISHER_REFUSAL_MIN_HOLD_MS,
    }),
  );
  // An exclusive connection can be taken by another source as soon as the
  // reader releases it, before the crawl commits the source hold.
  const delay =
    isExclusivePublisherGate(gateId) &&
    (refusal instanceof PublisherPageError
      ? refusal.refusalScope
      : refusal.scope) === "source" &&
    (parsePublisherRetryAfter(retryAfter, now) ?? 0) <= 0
      ? Math.max(retryDelay, PUBLISHER_REFUSAL_BASE_HOLD_MS)
      : retryDelay;
  const run = publisherReadRun.getStore();
  const replay = run?.key === context.adapterKey && replayOnly(run.sequence);
  const deferred = replay
    ? Result.ok(now)
    : await Result.tryPromise({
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
  if (!replay) {
    publisherRunControls(gateId)?.onRefusal?.(held);
  }
  return held;
};

export const settleCheckedPublisherPage = async <TValue>(
  checked: Result<TValue, PublisherPageError>,
  context: { adapterKey: AdapterKey; cursor: string | null },
  signal?: AbortSignal,
): Promise<Result<TValue, PublisherPageError>> => {
  if (checked.isOk() || checked.error.classification !== "refusal") {
    return checked;
  }
  const held = await parkPublisherReadRefusal(
    ADAPTER_PUBLISHER_GATES[context.adapterKey],
    checked.error,
    context,
    signal,
  );
  if (!(held instanceof PublisherPageError)) {
    return panic("A checked refusal must retain its page evidence");
  }
  return Result.err(held);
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

/** Check even a short hold before starting work on an exclusive connection. */
export const readListingHold = async (
  adapterKey: AdapterKey,
  cursor: string | null,
) =>
  await readPublisherHold(ADAPTER_PUBLISHER_GATES[adapterKey], {
    adapterKey,
    cursor,
  });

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
 * by a header or challenge markup. Passive scripts need missing content too.
 */
type BotChallengeVendor = "imperva" | "cloudflare" | "aws-waf" | "datadome";

const BOT_CHALLENGE_BODY_MARKERS = [
  { vendor: "imperva", marker: "_Incapsula_Resource" },
  { vendor: "imperva", marker: "Incapsula incident ID" },
  { vendor: "cloudflare", marker: "_cf_chl_opt" },
  { vendor: "cloudflare", marker: "/cdn-cgi/challenge-platform/" },
  { vendor: "aws-waf", marker: "AwsWafIntegration" },
  { vendor: "datadome", marker: "captcha-delivery.com" },
] as const satisfies readonly { vendor: BotChallengeVendor; marker: string }[];

/** Limit markup inspection to the opening of the response, even for archives. */
const BOT_CHALLENGE_MAX_CHARS = 64 * 1024;
/** Elements that say nothing by themselves; any other may be the answer. */
const EMPTY_CONTAINER_SELECTOR = "link, meta, div, span, p, br";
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

const readBotChallenge = (
  text: string,
  phase: "before-inspection" | "missing-content",
  /** The text is the page's start only, so what it lacks may still follow. */
  cut = false,
): BotChallengeVendor | null => {
  if (
    !text.trimStart().startsWith("<") ||
    !BOT_CHALLENGE_BODY_MARKERS.some(({ marker }) => text.includes(marker))
  ) {
    return null;
  }
  // A decision can quote a vendor marker as text. Check the markup that
  // loads the challenge and stay out of the decision's visible text.
  const $ = load(text);
  // A passive script beside nothing to read is all the publisher answered.
  const conclusive =
    phase === "missing-content" ||
    (!cut &&
      visibleHtmlText($("body")).trim() === "" &&
      $("body *, frame").not(
        `${EXCLUDED_HTML_SELECTOR}, ${EMPTY_CONTAINER_SELECTOR}`,
      ).length === 0);
  for (const node of $(`${EXCLUDED_HTML_SELECTOR}, iframe`).toArray()) {
    const markup = $(node).toString();
    for (const { marker, vendor } of BOT_CHALLENGE_BODY_MARKERS) {
      if (!markup.includes(marker)) {
        continue;
      }
      if (
        conclusive ||
        node.name === "iframe" ||
        marker === "Incapsula incident ID" ||
        (node.name === "script" &&
          (vendor === "datadome" ||
            marker === "_cf_chl_opt" ||
            (vendor === "cloudflare" && /chl_page|orchestrate/u.test(markup))))
      ) {
        return vendor;
      }
    }
  }
  return null;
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
    : Result.err(
        publisherPageRefusal({ ...context, refusalScope: "source" }, challenge),
      );
};

export const RATE_LIMIT_PAGE =
  /(?:\brate[\s-]*limit|too\s*many\s*requests|request\s*limit|throttl)/iu;

const REFUSAL_TITLE =
  /^(?:request rejected|access denied|too many requests|attention required|just a moment(?:\.\.\.|…))$/iu;

// Only markup in the head can establish a refusal title. Court text can
// quote the same phrases or share the page with a vendor's script.
const checkPublisherEvidence = (
  context: PublisherPageContext,
  body: string | Uint8Array,
  /** The caller read the body's start only. */
  cut = false,
): Result<void, PublisherPageError> => {
  const header = checkPublisherPageRefusalHeader(context);
  if (header.isErr()) {
    return header;
  }
  const prefix =
    typeof body === "string"
      ? body.slice(0, BOT_CHALLENGE_MAX_CHARS)
      : decodeUtf8(body.subarray(0, BOT_CHALLENGE_MAX_CHARS));
  if (
    (context.httpStatus === 404 || context.httpStatus === 410) &&
    // A missing page's own script may name throttling.
    RATE_LIMIT_PAGE.test(
      prefix.trimStart().startsWith("<")
        ? visibleHtmlText(load(prefix).root())
        : prefix,
    )
  ) {
    return Result.err(
      publisherPageRefusal({ ...context, refusalScope: "source" }, null),
    );
  }
  if (!prefix.trimStart().startsWith("<")) {
    return Result.ok(undefined);
  }
  const challenge = readBotChallenge(
    prefix,
    "before-inspection",
    cut || body.length > BOT_CHALLENGE_MAX_CHARS,
  );
  const head = prefix.slice(0, /<\/head\s*>|<body\b/iu.exec(prefix)?.index);
  const title =
    /<\/title\s*>/iu.test(head) &&
    REFUSAL_TITLE.test(
      visibleHtmlText(load(head)("head > title").first())
        .trim()
        .replace(/\s+/gu, " "),
    );
  if (!title && challenge === null) {
    return Result.ok(undefined);
  }
  return Result.err(
    publisherPageRefusal({ ...context, refusalScope: "source" }, challenge),
  );
};

// Inspect a bounded prefix without consuming the caller's response. A
// header challenge needs no bytes, even if the body never arrives.
export const checkPublisherResponse = async (
  adapterKey: AdapterKey,
  response: Response,
  {
    gate = ADAPTER_PUBLISHER_GATES[adapterKey],
    timeoutMs = ADAPTER_TIMEOUT.REQUEST,
  }: {
    gate?: PublisherGateId;
    timeoutMs?: number;
  } = {},
) => {
  const run = publisherReadRun.getStore();
  const context = {
    adapterKey,
    cursor: run?.cursor ?? null,
    headers: response.headers,
    httpStatus: response.status,
  };
  // Let the transport own rate limits, including the gate deadline and retry policy.
  if (response.status === 429) {
    if (run?.key === adapterKey) {
      run.sequence.liveRefusal = true;
      run.sequence.refusal ??= publisherPageRefusal(context, null);
    }
    return response;
  }
  const inspected =
    readBotChallengeHeader(response.headers) === null
      ? await peekPublisherResponse(response, {
          limit: BOT_CHALLENGE_MAX_CHARS,
          idleMs: timeoutMs,
        })
      : { response, prefix: "" };
  const checked = checkPublisherEvidence(
    context,
    inspected.prefix,
    inspected.prefix.length >= BOT_CHALLENGE_MAX_CHARS ||
      "failure" in inspected,
  );
  if (checked.isOk()) {
    const absence = response.status === 404 || response.status === 410;
    if ((response.ok || absence) && "failure" in inspected) {
      return await Promise.reject(
        inspected.failure instanceof Error
          ? inspected.failure
          : new AdapterFetchError({
              adapterKey,
              cursor: context.cursor,
              message: "Publisher response body could not be read",
              cause: inspected.failure,
            }),
      );
    }
    return inspected.response;
  }
  if (run?.key === adapterKey) {
    if (
      run.wire &&
      !run.sequence.refusal &&
      [401, 403, 451].includes(response.status)
    ) {
      run.sequence.held = { [run.wire]: response.status };
    }
    run.sequence.liveRefusal = true;
    run.sequence.refusal = checked.error;
  }
  (
    await Result.tryPromise(async () => await inspected.response.body?.cancel())
  ).unwrapOr(undefined);
  return await Promise.reject(
    await parkPublisherReadRefusal(gate, checked.error, context),
  );
};

const readCheckedPublisherPage = <TBody extends string | Uint8Array, TValue>({
  body,
  inspect,
  isEmpty,
  ...evidence
}: PublisherPageReaderOptions<TBody, TValue, PageInspectionFailure>): Result<
  TValue,
  PublisherPageError
> => {
  const context =
    typeof body === "string"
      ? evidence
      : { ...evidence, bytesRead: body.byteLength };
  const checked = checkPublisherEvidence(context, body);
  if (checked.isErr()) {
    return Result.err(checked.error);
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
  if (inspected.error.type !== "expected-content-invalid") {
    const challengeText = challengeTextOf(body);
    const challenge = readBotChallenge(challengeText, "missing-content");
    if (challenge !== null) {
      return Result.err(
        publisherPageRefusal({ ...context, refusalScope: "source" }, challenge),
      );
    }

    if (
      challengeText.length <= BOT_CHALLENGE_MAX_CHARS &&
      challengeText.trimStart().startsWith("<") &&
      EXPLICIT_INTERSTITIAL_HINT.test(challengeText) &&
      isExplicitHtmlInterstitial(load(challengeText))
    ) {
      return refusal(null);
    }
  }
  if (hasRetryAfter) {
    return refusal(null);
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
): Result<TValue, PublisherPageError> => readCheckedPublisherPage(options);

export const readPublisherBytesPage = <TValue>(
  options: PublisherPageReaderOptions<Uint8Array, TValue>,
): Result<TValue, PublisherPageError> => readCheckedPublisherPage(options);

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
  readCheckedPublisherPage({
    ...context,
    body,
    inspect: (payload) =>
      inspectPublisherPage(payload, expectation, context.headers),
  });

type LivePageContext = {
  adapterKey: AdapterKey;
  signal?: AbortSignal | undefined;
};

/** A live response settles its refusal before control returns to the adapter. */
export const readLivePublisherPage = async <
  TValue,
  TBody extends string | Uint8Array = string,
>({
  signal,
  ...options
}: PublisherPageReaderOptions<TBody, TValue> & LivePageContext) =>
  await settleCheckedPublisherPage(
    readCheckedPublisherPage(options),
    { adapterKey: options.adapterKey, cursor: options.cursor },
    signal,
  );

export const validateLivePublisherPage = async ({
  signal,
  ...options
}: ValidatePublisherPageOptions & LivePageContext) =>
  await settleCheckedPublisherPage(
    validatePublisherPage(options),
    { adapterKey: options.adapterKey, cursor: options.cursor },
    signal,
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
    isHtmlInterstitial(text)
  ) {
    return reject("interstitial");
  }
  return content;
};
