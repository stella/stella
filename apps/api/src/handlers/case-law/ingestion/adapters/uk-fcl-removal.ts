// parser-output-unchanged: Share the removal rate-limit pattern with absence checks.
// parser-output-unchanged: Publisher holds affect request timing and refused reads only.
import { panic, Result } from "better-result";

import { readLivePublisherPage } from "@stll/case-law-adapters/publisher-page";
import { readPublisher } from "@stll/case-law-adapters/publisher-read";
import { ADAPTER_KEYS } from "@stll/case-law-ingestion-core/case-law-consts";
import { RATE_LIMIT_PAGE } from "@stll/case-law-ingestion-core/publisher-page";
import { iterateBodyWithIdleDeadline } from "@stll/fetch/body-reader";

import type { PublisherRemovalRead } from "@/api/handlers/case-law/ingestion/removal-reconciliation";
import { INGESTION_USER_AGENT } from "@/api/lib/case-law/ingestion-user-agent";
import { AdapterFetchError } from "@/api/lib/errors/tagged-errors";
import { REMOVAL_UNPROBEABLE_REASON } from "@/api/lib/legal-search/removal-reconciliation-state";

const removalReadStep = async <T>(step: () => Promise<T>) =>
  await Result.tryPromise({
    try: step,
    catch: (cause) =>
      cause instanceof AdapterFetchError
        ? cause
        : new AdapterFetchError({
            message: "Publisher removal read failed",
            adapterKey: ADAPTER_KEYS.UK_FCL,
            cursor: null,
            cause,
          }),
  });

const REMOVAL_READ_TIMEOUT_MS = 30_000;
const REMOVAL_PREFIX_MAX_BYTES = 64 * 1024;
const AKN_ROOT = /^<(?:[\w.-]+:)?akomaNtoso(?=[\s/>])/u;
const hasDocumentPrefix = (prefix: string): boolean => {
  let rest = prefix.trimStart();
  while (rest.startsWith("<?") || rest.startsWith("<!--")) {
    const close = rest.startsWith("<?") ? "?>" : "-->";
    const end = rest.indexOf(close);
    if (end === -1) {
      return false;
    }
    rest = rest.slice(end + close.length).trimStart();
  }
  return AKN_ROOT.test(rest);
};

/** Recheck presence without buffering the judgment. */
const readRemovalPrefix = async (
  response: Response,
  signal: AbortSignal,
): Promise<string> => {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let prefix = "";
  let remaining = REMOVAL_PREFIX_MAX_BYTES;
  for await (const chunk of iterateBodyWithIdleDeadline(response, {
    idleMs: REMOVAL_READ_TIMEOUT_MS,
    signal,
  })) {
    const bytes = chunk.subarray(0, remaining);
    prefix += decoder.decode(bytes, { stream: true });
    remaining -= bytes.byteLength;
    if (remaining === 0 || hasDocumentPrefix(prefix)) {
      return prefix;
    }
  }
  return prefix + decoder.decode();
};

/** Recheck the exact document endpoint through the source's existing request gate. */
export const probeUkFclRemoval = async (
  sourceDocumentId: string,
  signal: AbortSignal,
): Promise<Result<PublisherRemovalRead, AdapterFetchError>> =>
  await Result.gen(async function* () {
    if (
      !/^[a-zA-Z0-9_-]+(?:\/[a-zA-Z0-9_-]+)*$/u.test(sourceDocumentId) ||
      sourceDocumentId.length > 256
    ) {
      return Result.ok({
        type: "unprobeable",
        reason: REMOVAL_UNPROBEABLE_REASON.INVALID_IDENTITY,
      } as const);
    }
    const outcome = yield* Result.await(
      removalReadStep(
        async () =>
          await readPublisher(
            `https://caselaw.nationalarchives.gov.uk/${sourceDocumentId}/data.xml`,
            {
              adapterKey: ADAPTER_KEYS.UK_FCL,
              fetchStage: "document",
              refusalScope: "document",
              isRateLimitRedirect: (response) =>
                response.status >= 300 &&
                response.status < 400 &&
                (response.headers.has("Retry-After") ||
                  /(?:rate[-_]?limit|too[-_]?many[-_]?requests|throttl)/iu.test(
                    response.headers.get("location") ?? "",
                  )),
              redirect: "manual",
              headers: { "User-Agent": INGESTION_USER_AGENT },
              signal,
              timeoutMs: REMOVAL_READ_TIMEOUT_MS,
            },
          ),
      ),
    );
    switch (outcome.type) {
      case "present": {
        const { headers, status } = outcome.value;
        const prefix = yield* Result.await(
          removalReadStep(
            async () => await readRemovalPrefix(outcome.value, signal),
          ),
        );
        const checked = await readLivePublisherPage<null>({
          signal,
          body: prefix,
          headers,
          httpStatus: status,
          adapterKey: ADAPTER_KEYS.UK_FCL,
          cursor: null,
          // A rate-limit page stops this source's sweep, while a refusal
          // status on one document is scoped by the transport read above.
          refusalScope: "source",
          inspect: (body) => {
            const isDocument =
              !headers
                .get("content-type")
                ?.toLowerCase()
                .includes("text/html") && hasDocumentPrefix(body);
            if (!isDocument && RATE_LIMIT_PAGE.test(body)) {
              return Result.err({
                type: "relay-envelope",
                refusalEvidence: "documented",
                message: "Publisher removal request paused",
              });
            }
            return isDocument
              ? Result.ok(null)
              : Result.err({ type: "expected-content-missing" });
          },
          isEmpty: () => false,
        });
        if (checked.isOk()) {
          return Result.ok({ type: "present", value: checked.value } as const);
        }
        if (checked.error.classification === "refusal") {
          return yield* Result.err(checked.error);
        }
        return Result.ok({
          type: "unavailable",
          cause: {
            kind: prefix.length === 0 ? "empty-body" : "status",
            status,
          },
        } as const);
      }
      case "absent":
        if (outcome.evidence === "stated-zero") {
          return panic("A document endpoint cannot establish a listing count");
        }
        return Result.ok({
          type: "absent",
          evidence: outcome.evidence,
        } as const);
      case "refused":
      case "unavailable":
        return Result.ok(outcome);
      default:
        outcome satisfies never;
        return panic("Unhandled removal probe outcome");
    }
  });
