// parser-output-unchanged: These fields describe observed upstream reads for telemetry only.
import { Result } from "better-result";

const UNKNOWN_EVIDENCE = { type: "unknown" } as const;
type UpstreamReadFact<T> =
  { readonly type: "known"; readonly value: T } | typeof UNKNOWN_EVIDENCE;

export type UpstreamReadEvidence = {
  readonly status: UpstreamReadFact<number>;
  readonly contentType: UpstreamReadFact<string>;
  readonly bytesRead: UpstreamReadFact<number>;
  readonly transportErrorName: UpstreamReadFact<string>;
};

const MEDIA_TYPE =
  /^[a-z0-9][a-z0-9!#$&^_.+-]{0,62}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,62}$/u;
const ERROR_NAME = /^[a-zA-Z][a-zA-Z0-9_.-]{0,63}$/u;

const transportName = (error: unknown): string | undefined => {
  const name: unknown = Result.try({
    try: () => (error instanceof Error ? error.name : undefined),
    catch: () => undefined,
  }).unwrapOr(undefined);
  return typeof name === "string" && ERROR_NAME.test(name) ? name : undefined;
};

const fact = <T>(value: T | undefined): UpstreamReadFact<T> =>
  value === undefined ? UNKNOWN_EVIDENCE : { type: "known", value };

export const upstreamReadEvidence = ({
  status,
  contentType,
  bytesRead,
  transportError,
}: {
  status?: number | undefined;
  contentType?: string | null | undefined;
  bytesRead?: number | undefined;
  transportError?: unknown;
} = {}): UpstreamReadEvidence => {
  const mediaType = contentType?.split(";", 1).at(0)?.trim().toLowerCase();
  return {
    status: fact(
      status !== undefined &&
        Number.isInteger(status) &&
        status >= 100 &&
        status <= 599
        ? status
        : undefined,
    ),
    contentType: fact(
      mediaType !== undefined && MEDIA_TYPE.test(mediaType)
        ? mediaType
        : undefined,
    ),
    bytesRead: fact(
      bytesRead !== undefined &&
        Number.isSafeInteger(bytesRead) &&
        bytesRead >= 0
        ? bytesRead
        : undefined,
    ),
    transportErrorName: fact(transportName(transportError)),
  };
};

// Keep evidence on the live read or error. Serialised errors and result
// payloads must not inherit diagnostic data by accident.
const observations = new WeakMap<object, UpstreamReadEvidence>();

export const withUpstreamReadEvidence = <T extends object>(
  value: T,
  evidence: UpstreamReadEvidence,
): T => {
  observations.set(value, evidence);
  return value;
};

export const upstreamReadEvidenceOf = (
  value: object,
): UpstreamReadEvidence | undefined => observations.get(value);
