import { Result } from "better-result";

import { PUBLIC_SITE_ORIGIN } from "@stll/api-contract/public-site";
import {
  readSbirkaAttachment,
  readSbirkaDetail,
  readSbirkaFilings,
  readSbirkaHop,
  readSbirkaSubject,
  SBIRKA_MAX_REDIRECTS,
  type SbirkaAttachment,
  sbirkaAttachmentRequest,
  sbirkaBlockedError,
  sbirkaDetailRequest,
  type SbirkaError,
  type SbirkaFiling,
  sbirkaListRequest,
  type SbirkaRead,
  type SbirkaRequest,
  type SbirkaResponse,
  sbirkaSearchRequest,
  type SbirkaSha256Hex,
  sbirkaTooLarge,
  sbirkaTooManyRedirects,
  sbirkaUnavailable,
  SbirkaUpstreamUnavailableError,
} from "@stll/business-registries/sbirka";
import {
  observeRegistryRequest,
  type RegistryRequestObservation,
} from "@stll/business-registries/shared/request-observer";
import { BoundedLruCache } from "@stll/collation";
import { sha256Hex } from "@stll/sha256/bun";
import { Temporal } from "@stll/time";

import { safeOutboundFetchBytes } from "@/api/lib/auth/authorized-outbound-fetch";
import {
  assertThirdPartyOutboundPermit,
  type ThirdPartyOutboundPermit,
} from "@/api/lib/auth/third-party-outbound-permit";
import { isOutboundResponseTooLarge } from "@/api/lib/safe-outbound-fetch";

import {
  createSbirkaRequestBudget,
  type SbirkaActor,
} from "./sbirka-request-budget";

const FILINGS_CACHE_MS = 15 * 60_000;
const SUBJECT_CACHE_MS = 60 * 60_000;
const FILINGS_CACHE_ENTRIES = 32;
const SUBJECT_CACHE_ENTRIES = 256;
const IN_FLIGHT_LIST_LIMIT = 32;
const BUSY_RETRY_SECONDS = 10;

const USER_AGENT = `stella (${PUBLIC_SITE_ORIGIN})`;

type SbirkaClientOptions = {
  actor: SbirkaActor;
  permit: ThirdPartyOutboundPermit;
  observer: RegistryRequestObservation;
  signal?: AbortSignal | undefined;
};

type SbirkaListOptions = Omit<SbirkaClientOptions, "signal"> & { ico: string };

type RequestReservation =
  { allowed: true } | { allowed: false; retryAfterSeconds: number };

/** Perform one register GET and read its body within the request's limit. */
export type SbirkaSend = (
  request: SbirkaRequest,
  signal: AbortSignal,
) => Promise<Result<SbirkaResponse, SbirkaError>>;

type SbirkaClientDependencies = {
  send: SbirkaSend;
  sha256Hex: SbirkaSha256Hex;
  /** Authorize and count each real GET, including an allowed redirect hop. */
  reserveRequest: (signal?: AbortSignal) => Promise<RequestReservation>;
  /** Share the register's pause with other callers. */
  onBlocked?: (retryAfterSeconds: number) => Promise<Result<void, unknown>>;
  signal?: AbortSignal | undefined;
};

/**
 * The register's pages and files, read one request at a time: every GET,
 * including a redirect hop, takes a budget slot first, and a pause the
 * register asks for is shared before the call fails.
 */
export const createSbirkaClient = ({
  send,
  sha256Hex: digest,
  reserveRequest,
  onBlocked,
  signal: callerSignal,
}: SbirkaClientDependencies) => {
  const shareBlock = async (retryAfterSeconds: number) => {
    const recorded =
      (await onBlocked?.(retryAfterSeconds)) ?? Result.ok(undefined);
    return recorded.isErr()
      ? Result.err(
          sbirkaUnavailable(
            "The register cooldown could not be recorded.",
            retryAfterSeconds,
          ),
        )
      : Result.err(sbirkaBlockedError(retryAfterSeconds));
  };

  const fetchAnswer = async (
    initial: SbirkaRequest,
  ): Promise<
    Result<{ request: SbirkaRequest; response: SbirkaResponse }, SbirkaError>
  > => {
    const timeoutSignal = AbortSignal.timeout(initial.timeoutMs);
    const signal =
      callerSignal === undefined
        ? timeoutSignal
        : AbortSignal.any([callerSignal, timeoutSignal]);
    let request = initial;
    for (let hop = 0; hop <= SBIRKA_MAX_REDIRECTS; hop++) {
      if (signal.aborted) {
        return Result.err(
          sbirkaUnavailable("The Czech register could not be reached."),
        );
      }
      const permit = await Result.tryPromise({
        try: async () => await reserveRequest(signal),
        catch: () =>
          sbirkaUnavailable("The register request budget is unavailable."),
      });
      if (permit.isErr()) {
        return Result.err(permit.error);
      }
      if (!permit.value.allowed) {
        return Result.err(
          sbirkaUnavailable(
            "The register request budget is busy.",
            permit.value.retryAfterSeconds,
          ),
        );
      }
      const response = await send(request, signal);
      if (response.isErr()) {
        return Result.err(response.error);
      }
      const reply = readSbirkaHop(request, response.value);
      if (reply.isErr()) {
        return Result.err(reply.error);
      }
      switch (reply.value.type) {
        case "answer":
          return Result.ok({ request, response: reply.value.response });
        case "blocked":
          return await shareBlock(reply.value.retryAfterSeconds);
        case "redirect":
          request = reply.value.request;
      }
    }
    return Result.err(sbirkaTooManyRedirects());
  };

  const read = async <T>(
    request: SbirkaRequest,
    readAnswer: (
      response: SbirkaResponse,
      request: SbirkaRequest,
    ) => Result<SbirkaRead<T>, SbirkaError>,
  ): Promise<Result<T, SbirkaError>> => {
    const answer = await fetchAnswer(request);
    if (answer.isErr()) {
      return Result.err(answer.error);
    }
    const value = readAnswer(answer.value.response, answer.value.request);
    if (value.isErr()) {
      return Result.err(value.error);
    }
    return value.value.type === "blocked"
      ? await shareBlock(value.value.retryAfterSeconds)
      : Result.ok(value.value.value);
  };

  return {
    findSubject: async (input: string) => {
      const search = sbirkaSearchRequest(input);
      return search.isErr()
        ? Result.err(search.error)
        : await read(search.value.request, (response) =>
            readSbirkaSubject(response, search.value.ico),
          );
    },
    listFilings: async (subjectId: string) => {
      const list = sbirkaListRequest(subjectId);
      return list.isErr()
        ? Result.err(list.error)
        : await read(list.value, (response) =>
            readSbirkaFilings(response, subjectId),
          );
    },
    resolveFiling: async (filingId: string) => {
      const detail = sbirkaDetailRequest(filingId);
      return detail.isErr()
        ? Result.err(detail.error)
        : await read(detail.value, (response, request) =>
            readSbirkaDetail(response, {
              filingId,
              request,
              sha256Hex: digest,
            }),
          );
    },
    download: async (attachment: SbirkaAttachment, maxBytes: number) => {
      const download = sbirkaAttachmentRequest(attachment, maxBytes);
      return download.isErr()
        ? Result.err(download.error)
        : await read(download.value, (response) =>
            readSbirkaAttachment(response, {
              attachment,
              sha256Hex: digest,
              retrievedAt: Temporal.Now.instant().toString(),
            }),
          );
    },
  };
};

type SbirkaClient = ReturnType<typeof createSbirkaClient>;
type ListResult = Result<SbirkaFiling[], SbirkaError>;
type CacheEntry<T> = {
  expiresAt: number;
  value: T;
};

/**
 * Send one register GET through the permit holder's outbound path, with
 * redirects returned to the client and the body capped at the request's limit.
 */
export const createSbirkaTransport =
  ({
    permit,
    observer,
  }: Pick<SbirkaClientOptions, "permit" | "observer">): SbirkaSend =>
  async (request, signal) => {
    observeRegistryRequest(observer);
    const response = await safeOutboundFetchBytes({
      permit,
      url: request.url,
      method: "GET",
      headers: { ...request.headers, "User-Agent": USER_AGENT },
      signal,
      maxBytes: request.maxBytes,
      // The request's deadline signal bounds the whole read; this bounds the
      // wait for the answer to start.
      timeout: { type: "headers", ms: request.timeoutMs },
      redirect: "manual",
    });
    if (response.isErr()) {
      return Result.err(
        isOutboundResponseTooLarge(response.error)
          ? sbirkaTooLarge(request.maxBytes)
          : sbirkaUnavailable("The Czech register could not be reached."),
      );
    }
    const { status, headers, body } = response.value;
    return Result.ok({ status, headers, body: new Uint8Array(body) });
  };

let budget: ReturnType<typeof createSbirkaRequestBudget> | undefined;

/** A detail or download must use a fresh, action-scoped client. */
export const sbirkaClientForActor = ({
  actor,
  permit,
  observer,
  signal,
}: SbirkaClientOptions): SbirkaClient => {
  assertThirdPartyOutboundPermit(permit);
  budget ??= createSbirkaRequestBudget();
  const requestBudget = budget;
  return createSbirkaClient({
    sha256Hex,
    send: createSbirkaTransport({ permit, observer }),
    signal,
    reserveRequest: async (requestSignal) =>
      await requestBudget.reserveRequest(actor, requestSignal),
    onBlocked: requestBudget.onBlocked,
  });
};

type FilingsCacheDependencies = {
  createClient: (
    options: SbirkaClientOptions,
  ) => Pick<SbirkaClient, "findSubject" | "listFilings">;
  now: () => number;
};

export const createSbirkaFilingsCache = ({
  createClient,
  now,
}: FilingsCacheDependencies) => {
  // Public metadata only. Attachment links are short-lived and stay out of both caches.
  const filings = new BoundedLruCache<string, CacheEntry<ListResult>>(
    FILINGS_CACHE_ENTRIES,
  );
  const subjects = new BoundedLruCache<string, CacheEntry<string>>(
    SUBJECT_CACHE_ENTRIES,
  );
  const inFlight = new Map<string, Promise<ListResult>>();
  const load = async ({ ico, actor, permit, observer }: SbirkaListOptions) => {
    // The list is shared across callers. Disconnecting one must not abort it for the others.
    const client = createClient({ actor, permit, observer });
    const cachedSubject = subjects.get(ico);
    let subjectId: string;
    if (cachedSubject !== undefined && cachedSubject.expiresAt > now()) {
      subjectId = cachedSubject.value;
    } else {
      const subject = await client.findSubject(ico);
      if (Result.isError(subject)) {
        return Result.err(subject.error);
      }
      subjectId = subject.value;
      subjects.set(ico, {
        expiresAt: now() + SUBJECT_CACHE_MS,
        value: subjectId,
      });
    }
    return await client.listFilings(subjectId);
  };
  const settles = (result: ListResult) =>
    result.isOk() ||
    result.error._tag === "company_not_found" ||
    result.error._tag === "no_filings";
  return async (options: SbirkaListOptions): Promise<ListResult> => {
    const { ico, permit } = options;
    const remember = async (loading: Promise<ListResult>) => {
      const result = await loading;
      if (settles(result)) {
        filings.set(ico, {
          expiresAt: now() + FILINGS_CACHE_MS,
          value: result,
        });
      }
      return result;
    };
    assertThirdPartyOutboundPermit(permit);
    const cached = filings.get(ico);
    if (cached !== undefined && cached.expiresAt > now()) {
      return cached.value;
    }
    const existing = inFlight.get(ico);
    if (existing !== undefined) {
      const joined = await existing;
      // A shared answer serves every caller; a refusal was decided by the
      // first caller's budget, so this caller asks with its own.
      return settles(joined) ? joined : await remember(load(options));
    }
    if (inFlight.size >= IN_FLIGHT_LIST_LIMIT) {
      return Result.err(
        new SbirkaUpstreamUnavailableError({
          message: "The Czech collection of deeds is busy",
          retryAfterSeconds: BUSY_RETRY_SECONDS,
        }),
      );
    }
    const pending = load(options).finally(() => {
      inFlight.delete(ico);
    });
    inFlight.set(ico, pending);
    return await remember(pending);
  };
};

let list: ReturnType<typeof createSbirkaFilingsCache> | undefined;

export const listSbirkaFilings = async (options: SbirkaListOptions) => {
  list ??= createSbirkaFilingsCache({
    createClient: sbirkaClientForActor,
    now: () => performance.now(),
  });
  return await list(options);
};
