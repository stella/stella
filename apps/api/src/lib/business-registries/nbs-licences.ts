import { Result } from "better-result";
import * as v from "valibot";

import { apiDateSchema } from "@stll/api-contract/api-date";
import type { RegistryRequestObservation } from "@stll/business-registries/shared/request-observer";
import { withTimeout } from "@stll/concurrency/with-timeout";
import { ZipArchive } from "@stll/docx-core/zip";
import { readBodyWithIdleDeadline } from "@stll/fetch/body-reader";
import { Temporal } from "@stll/time";

import { createAdmissionRedis } from "@/api/lib/admission-redis";
import { safeOutboundFetchStreamWithHeadersTimeout } from "@/api/lib/auth/authorized-outbound-fetch";
import type { ThirdPartyOutboundPermit } from "@/api/lib/auth/third-party-outbound-permit";
import {
  coordinationKey,
  coordinationSetArguments,
} from "@/api/lib/redis-keys";
import { isLocalDevOpen } from "@/api/runtime-mode";

const SOURCE = {
  name: "Národná banka Slovenska",
  attribution: "Zdroj: Národná banka Slovenska",
  originalFileUrl: "https://subjekty.nbs.sk/sk/api/json",
} as const;

const MAX_ZIP_BYTES = 5_000_000;
const MAX_JSON_BYTES = 45_000_000;
const DOWNLOAD_TIMEOUT_MS = 9000;
const BODY_IDLE_TIMEOUT_MS = 4000;
const BUDGET_TIMEOUT_MS = 1000;
const RETRY_INTERVAL_MS = 60_000;
const REFRESH_INTERVAL_MS = 6 * 60 * 60_000;
const MAX_SNAPSHOT_AGE_DAYS = 3;
const ICO = /^\d{8}$/u;
const LEI_SHAPE = /^[A-Z0-9]{18}\d{2}$/u;

const scope = v.pipe(v.string(), v.minLength(1), v.maxLength(512));
const validity = {
  valid_from: v.optional(apiDateSchema),
  valid_to: v.optional(apiDateSchema),
};
const activitySchema = v.object({
  scope,
  ...validity,
  country: v.optional(v.pipe(v.string(), v.regex(/^[A-Z]{2}$/u))),
});
const licenceSchema = v.object({
  scope,
  ...validity,
  licenses: v.array(activitySchema),
});
const snapshotSchema = v.object({
  updated: apiDateSchema,
  institutions: v.pipe(
    v.array(
      v.object({
        id: v.nullable(v.string()),
        country: v.string(),
        licenses: v.unknown(),
      }),
    ),
    v.minLength(1),
  ),
});
const licencesSchema = v.pipe(v.array(licenceSchema), v.minLength(1));

type ValidityInput = {
  valid_from?: string | undefined;
  valid_to?: string | undefined;
};
const validityAsOf = (
  { valid_from, valid_to }: ValidityInput,
  asOf: string,
) => {
  const validFrom = valid_from ?? null;
  const validTo = valid_to ?? null;
  const state = (() => {
    if (validFrom !== null && validFrom > asOf) {
      return "not-yet-effective";
    }
    if (validTo !== null && validTo < asOf) {
      return "expired";
    }
    return validFrom === null ? "not-stated" : "active";
  })();
  return { validFrom, validTo, status: state };
};

const licenceAsOf = (
  licence: v.InferOutput<typeof licenceSchema>,
  asOf: string,
) => ({
  type: licence.scope,
  ...validityAsOf(licence, asOf),
  activities: licence.licenses.map((activity) => ({
    name: activity.scope,
    jurisdiction: activity.country ?? null,
    ...validityAsOf(activity, asOf),
  })),
});

type NbsLicence = ReturnType<typeof licenceAsOf>;
type NbsSnapshot = {
  asOf: string;
  hasMalformedDomesticId: boolean;
  licencesByIco: ReadonlyMap<string, NbsLicence[] | null>;
};
type UnavailableReason =
  | "rate-limited"
  | "upstream-unavailable"
  | "invalid-snapshot"
  | "stale-snapshot";

export type NbsLicenceSection = { source: typeof SOURCE } & (
  | { status: "ok"; asOf: string; licences: NbsLicence[] }
  /** The current NBS edition has no entry under this exact IČO. */
  | { status: "not-registered"; asOf: string }
  | { status: "not-covered" }
  | { status: "unavailable"; reason: UnavailableReason }
);

const parseSnapshot = (
  data: unknown,
): Result<NbsSnapshot, UnavailableReason> => {
  const parsed = v.safeParse(snapshotSchema, data);
  if (!parsed.success) {
    return Result.err("invalid-snapshot");
  }
  const { updated: asOf, institutions } = parsed.output;
  const licencesByIco = new Map<string, NbsLicence[] | null>();
  let hasMalformedDomesticId = false;
  for (const institution of institutions) {
    const { id, country, licenses } = institution;
    // The export also contains funds with LEI-shaped IDs and entities without an ID.
    if (country !== "SK" || id === null || id === "" || LEI_SHAPE.test(id)) {
      continue;
    }
    if (!ICO.test(id)) {
      hasMalformedDomesticId = true;
      continue;
    }
    const facts = v.safeParse(licencesSchema, licenses);
    licencesByIco.set(
      id,
      licencesByIco.has(id) || !facts.success
        ? null
        : facts.output.map((licence) => licenceAsOf(licence, asOf)),
    );
  }
  if (licencesByIco.size === 0) {
    return Result.err("invalid-snapshot");
  }
  return Result.ok({ asOf, hasMalformedDomesticId, licencesByIco });
};

export const readNbsSnapshot = async (
  bytes: ArrayBuffer | Uint8Array,
): Promise<Result<NbsSnapshot, UnavailableReason>> => {
  const decoded = await Result.tryPromise({
    try: async () => {
      const archive = await ZipArchive.read(bytes, {
        limits: {
          maxEntries: 1,
          maxEntryBytes: MAX_JSON_BYTES,
          maxTotalBytes: MAX_JSON_BYTES,
        },
      });
      const entry = archive.entry("subjekty-nbs-sk.json");
      if (entry === undefined) {
        return null;
      }
      const json = new TextDecoder("utf-8", { fatal: true }).decode(
        await entry.bytes(),
      );
      const data: unknown = JSON.parse(json);
      return data;
    },
    catch: () => "invalid-snapshot" as const,
  });
  return decoded.isOk() ? parseSnapshot(decoded.value) : decoded;
};

type LookupOptions = {
  permit: ThirdPartyOutboundPermit;
  observer: RegistryRequestObservation;
};

const admissionStore = createAdmissionRedis();

const reserveDownload = async (): Promise<
  Result<boolean, "upstream-unavailable">
> => {
  const reservation = await Result.tryPromise({
    try: async () =>
      await withTimeout(
        async () => {
          const client = await admissionStore.ready();
          if (client.isErr()) {
            return Result.err("upstream-unavailable" as const);
          }
          const reply = await client.value.send(
            "SET",
            coordinationSetArguments({
              key: coordinationKey({
                scope: "api-ratelimit",
                slot: "nbs-licences",
              }),
              value: "1",
              ttl: { unit: "milliseconds", value: RETRY_INTERVAL_MS },
              onlyIfAbsent: true,
            }),
          );
          return reply.isOk()
            ? Result.ok(reply.value === "OK")
            : Result.err("upstream-unavailable" as const);
        },
        { label: "NBS download budget", timeoutMs: BUDGET_TIMEOUT_MS },
      ),
    catch: () => "upstream-unavailable" as const,
  });
  return reservation.isOk() ? reservation.value : reservation;
};

const reserveDeploymentDownload = async () =>
  isLocalDevOpen() ? Result.ok(true) : await reserveDownload();

const observeDownload = (observer: RegistryRequestObservation): void => {
  if (observer === "unobserved") {
    return;
  }
  const observed = Result.try({
    try: observer.onRequest,
    catch: (cause: unknown) => cause,
  });
  if (observed.isErr()) {
    // Observation and reporting must not prevent the licensed data read.
    Result.try(() => observer.onError(observed.error)).unwrapOr(undefined);
  }
};

export const createNbsSnapshotDownloader =
  ({
    reserve = reserveDeploymentDownload,
    fetchStream = safeOutboundFetchStreamWithHeadersTimeout,
  }: {
    reserve?: typeof reserveDeploymentDownload;
    fetchStream?: typeof safeOutboundFetchStreamWithHeadersTimeout;
  } = {}) =>
  async ({
    permit,
    observer,
  }: LookupOptions): Promise<Result<NbsSnapshot, UnavailableReason>> => {
    const reserved = await reserve();
    if (reserved.isErr()) {
      return reserved;
    }
    if (!reserved.value) {
      return Result.err("rate-limited");
    }
    observeDownload(observer);
    const downloaded = await Result.tryPromise({
      try: async () =>
        await withTimeout(
          async (signal) => {
            const response = await fetchStream({
              permit,
              url: SOURCE.originalFileUrl,
              maxBytes: MAX_ZIP_BYTES,
              timeout: { type: "headers", ms: DOWNLOAD_TIMEOUT_MS },
              signal,
              redirect: "error",
            });
            if (response.isErr()) {
              return Result.err("upstream-unavailable" as const);
            }
            if (!response.value.ok) {
              await response.value.body.cancel();
              return Result.err("upstream-unavailable" as const);
            }
            const bytes = await readBodyWithIdleDeadline(
              new Response(response.value.body),
              { idleMs: BODY_IDLE_TIMEOUT_MS, signal },
            );
            return await readNbsSnapshot(bytes);
          },
          { label: "NBS archive download", timeoutMs: DOWNLOAD_TIMEOUT_MS },
        ),
      catch: () => "upstream-unavailable" as const,
    });
    return downloaded.isOk() ? downloaded.value : downloaded;
  };

const downloadSnapshot = createNbsSnapshotDownloader();

const isCurrent = (asOf: string, now: number): boolean => {
  const today = Temporal.Instant.fromEpochMilliseconds(now)
    .toZonedDateTimeISO("Europe/Bratislava")
    .toPlainDate();
  const ageDays = Temporal.PlainDate.from(asOf).until(today).days;
  return ageDays >= 0 && ageDays <= MAX_SNAPSHOT_AGE_DAYS;
};

export const createNbsLicenceLookup = ({
  download = downloadSnapshot,
  now = () => Temporal.Now.instant().epochMilliseconds,
}: {
  download?: typeof downloadSnapshot;
  now?: () => number;
} = {}) => {
  // Retain only projected facts. Concurrent calls share the in-progress read.
  let ready: { snapshot: NbsSnapshot; expires: number } | undefined;
  let active: Promise<Result<NbsSnapshot, UnavailableReason>> | undefined;
  let retryAfter = 0;

  const read = async (
    options: LookupOptions,
  ): Promise<Result<NbsSnapshot, UnavailableReason>> => {
    const clock = now();
    if (
      ready &&
      clock < ready.expires &&
      isCurrent(ready.snapshot.asOf, clock)
    ) {
      return Result.ok(ready.snapshot);
    }
    if (active) {
      return await active;
    }
    if (clock < retryAfter) {
      return Result.err("rate-limited");
    }
    ready = undefined;
    retryAfter = clock + RETRY_INTERVAL_MS;
    active = (async () => {
      const attempt = await Result.tryPromise({
        try: async () => await download(options),
        catch: () => "upstream-unavailable" as const,
      });
      const received = attempt.isOk() ? attempt.value : attempt;
      if (received.isErr()) {
        return received;
      }
      if (!isCurrent(received.value.asOf, now())) {
        return Result.err("stale-snapshot" as const);
      }
      ready = {
        snapshot: received.value,
        expires: now() + REFRESH_INTERVAL_MS,
      };
      return received;
    })();
    try {
      return await active;
    } finally {
      active = undefined;
    }
  };

  return async (
    ico: string,
    options: LookupOptions,
  ): Promise<NbsLicenceSection> => {
    if (!ICO.test(ico)) {
      return { status: "not-covered", source: SOURCE };
    }
    const result = await read(options);
    if (result.isErr()) {
      return { status: "unavailable", source: SOURCE, reason: result.error };
    }
    const { asOf, hasMalformedDomesticId, licencesByIco } = result.value;
    const licences = licencesByIco.get(ico);
    if (
      licences === null ||
      (licences === undefined && hasMalformedDomesticId)
    ) {
      return {
        status: "unavailable",
        source: SOURCE,
        reason: "invalid-snapshot",
      };
    }
    return licences === undefined
      ? { status: "not-registered", source: SOURCE, asOf }
      : { status: "ok", source: SOURCE, asOf, licences };
  };
};

export const lookupNbsLicences = createNbsLicenceLookup();
