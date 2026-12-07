// parser-output-unchanged: This module remembers diagnostic facts about failed reads. It neither reads nor transforms parser inputs.
import { Result } from "better-result";

declare const transportErrorName: unique symbol;
type TransportErrorName = string & { readonly [transportErrorName]: true };
type MediaType = `${string}/${string}`;

/** The transport facts already observed when a publisher read failed. */
export type PublisherFailureEvidence = Readonly<{
  status: number | "unknown";
  contentType: MediaType | "unknown";
  bytesRead: number | "unknown";
  transportError: TransportErrorName | "unknown";
}>;

const UNKNOWN: PublisherFailureEvidence = {
  status: "unknown",
  contentType: "unknown",
  bytesRead: "unknown",
  transportError: "unknown",
};
const evidenceByFailure = new WeakMap<object, PublisherFailureEvidence>();
const MIME_TYPE = /^[a-z0-9!#$&^_.+-]{1,63}\/[a-z0-9!#$&^_.+-]{1,63}$/u;
const ERROR_NAME = /^[a-z][a-z0-9_.-]{0,63}$/iu;

const isMediaType = (value: string): value is MediaType =>
  MIME_TYPE.test(value);
const isTransportErrorName = (value: string): value is TransportErrorName =>
  ERROR_NAME.test(value);

export const publisherResponseEvidence = (
  response: { status: number | undefined; headers: Headers | undefined },
  bytesRead: PublisherFailureEvidence["bytesRead"],
): PublisherFailureEvidence => {
  const mediaType = response.headers
    ?.get("content-type")
    ?.split(";", 1)
    .at(0)
    ?.trim()
    .toLowerCase();
  return {
    ...UNKNOWN,
    status: response.status ?? "unknown",
    contentType:
      mediaType !== undefined && isMediaType(mediaType) ? mediaType : "unknown",
    bytesRead,
  };
};

const CAUSE_DEPTH = 8;
const domExceptionNameDescriptor: TypedPropertyDescriptor<unknown> | undefined =
  Object.getOwnPropertyDescriptor(DOMException.prototype, "name");
const domExceptionName = domExceptionNameDescriptor?.get;

const ownErrorCause = (error: object): unknown =>
  Result.try(() => {
    const value: unknown = Object.getOwnPropertyDescriptor(
      error,
      "cause",
    )?.value;
    return { value };
  }).unwrapOr({ value: undefined }).value;

const transportNameOf = (
  error: object,
): PublisherFailureEvidence["transportError"] =>
  Result.try((): PublisherFailureEvidence["transportError"] => {
    if (!(error instanceof Error)) {
      return "unknown";
    }
    let target: object | null = error;
    for (let depth = 0; target !== null && depth < CAUSE_DEPTH; depth += 1) {
      const field = Object.getOwnPropertyDescriptor(target, "name");
      if (field !== undefined) {
        const name: unknown =
          domExceptionName !== undefined && field.get === domExceptionName
            ? Reflect.apply(domExceptionName, error, [])
            : field.value;
        return typeof name === "string" && isTransportErrorName(name)
          ? name
          : "unknown";
      }
      target = Reflect.getPrototypeOf(target);
    }
    return "unknown";
  }).unwrapOr("unknown");

const publisherTransportErrorName = (
  cause: unknown,
): PublisherFailureEvidence["transportError"] => {
  let current = cause;
  let observed: PublisherFailureEvidence["transportError"] = "unknown";
  for (
    let depth = 0;
    typeof current === "object" && current !== null && depth < CAUSE_DEPTH;
    depth += 1
  ) {
    const name = transportNameOf(current);
    if (name !== "unknown") {
      observed = name;
    }
    current = ownErrorCause(current);
  }
  return observed;
};

/** Counts only the chunks the caller's existing capped read already receives. */
export const observePublisherBody = (response: Response, limit: number) => {
  let bytesRead = 0;
  return {
    onChunk: (chunk: Uint8Array) => {
      bytesRead = Math.min(limit, bytesRead + chunk.byteLength);
    },
    evidence: (transportError?: unknown): PublisherFailureEvidence => ({
      ...publisherResponseEvidence(response, bytesRead),
      transportError: publisherTransportErrorName(transportError),
    }),
  };
};

export const rememberPublisherFailure = <T extends object>(
  failure: T,
  evidence: PublisherFailureEvidence,
): T => {
  evidenceByFailure.set(failure, evidence);
  return failure;
};

/** Read through wrappers without accepting arbitrary diagnostic fields. */
export const publisherFailureEvidenceOf = (
  failure: unknown,
  fallback?: () => PublisherFailureEvidence,
): PublisherFailureEvidence => {
  let current = failure;
  const seen = new Set<object>();
  for (
    let depth = 0;
    depth < CAUSE_DEPTH && typeof current === "object" && current !== null;
    depth += 1
  ) {
    if (seen.has(current)) {
      break;
    }
    const evidence = evidenceByFailure.get(current);
    if (evidence !== undefined) {
      return evidence;
    }
    seen.add(current);
    current = ownErrorCause(current);
  }
  return fallback?.() ?? UNKNOWN;
};

/** Preserve the deepest known transport facts when an adapter wraps a read. */
export const publisherThrownEvidence = (
  error: unknown,
): PublisherFailureEvidence => {
  const reported = publisherFailureEvidenceOf(error);
  if (reported !== UNKNOWN) {
    return reported;
  }
  return { ...UNKNOWN, transportError: publisherTransportErrorName(error) };
};

export const publisherFailureFields = (error: unknown) => {
  const evidence = publisherFailureEvidenceOf(error);
  return {
    "error.publisher.status": evidence.status,
    "error.publisher.mime_type": evidence.contentType,
    "error.publisher.bytes_read": evidence.bytesRead,
    "error.publisher.transport_error": evidence.transportError,
  };
};
