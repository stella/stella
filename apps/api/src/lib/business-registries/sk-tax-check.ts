import { panic, Result } from "better-result";

import type {
  EntityCheckOutcome,
  EntityCheckSource,
  EntityCheckUnavailableReason,
} from "@stll/business-registries/entity-checks";
import type { RpoEntity } from "@stll/business-registries/rpo";
import type { RegistryRequestObservation } from "@stll/business-registries/shared/request-observer";
import type { ScheduleTimeout } from "@stll/concurrency/schedule-timeout";
import { sleep } from "@stll/concurrency/sleep";
import { createTtlFlightCache } from "@stll/concurrency/ttl-flight-cache";
import { TimeoutError, withTimeout } from "@stll/concurrency/with-timeout";
import { classifyFailure } from "@stll/errors";
import { coordinationKey } from "@stll/redis-config/keys";
import { Temporal } from "@stll/time";

import { createAdmissionRedis } from "@/api/lib/admission-redis";
import { safeOutboundFetchBytes } from "@/api/lib/auth/authorized-outbound-fetch";
import type { ThirdPartyOutboundPermit } from "@/api/lib/auth/third-party-outbound-permit";
import {
  lookupRpoByIco,
  parseRpoIco,
} from "@/api/lib/business-registries/dispatch";
import type { CounterpartyCheckSubject } from "@/api/lib/business-registries/entity-checks";
import {
  parseSkTaxSnapshot,
  SK_TAX_EXPORTS,
  skTaxArrearsKey,
  type SkTaxExport,
  type SkTaxFact,
  type SkTaxSnapshot,
} from "@/api/lib/business-registries/sk-tax-snapshot";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { isLocalDevOpen } from "@/api/runtime-mode";

export const SK_TAX_CHECK_KINDS = [
  "sk-vat-status",
  "sk-tax-reliability",
  "sk-tax-arrears",
] as const;
type SkTaxCheckKind = (typeof SK_TAX_CHECK_KINDS)[number];

export const isSkTaxCheck = (value: string): value is SkTaxCheckKind =>
  SK_TAX_CHECK_KINDS.some((kind) => kind === value);

const CHECK_EXPORTS = {
  "sk-vat-status": "vat",
  "sk-tax-reliability": "reliability",
  "sk-tax-arrears": "arrears",
} as const satisfies Record<SkTaxCheckKind, SkTaxExport>;

const AUTHORITY = "Financial Directorate of the Slovak Republic";
const SOURCES = {
  "sk-vat-status": {
    authority: AUTHORITY,
    name: "VAT registrations and grounds for cancellation",
    url: "https://www.financnasprava.sk/sk/elektronicke-sluzby/verejne-sluzby/zoznamy/exporty-z-online-informacnych",
  },
  "sk-tax-reliability": {
    authority: AUTHORITY,
    name: "Tax reliability index",
    url: SK_TAX_EXPORTS.reliability.url,
  },
  "sk-tax-arrears": {
    authority: AUTHORITY,
    name: "Published tax debtors",
    url: SK_TAX_EXPORTS.arrears.url,
  },
} satisfies Record<SkTaxCheckKind, EntityCheckSource>;

type Finding = Exclude<SkTaxFact, { type: "vat" }>;
type SkTaxRecord = Extract<SkTaxFact, { type: "vat" | "reliability" }> | null;
type SkTaxOutcome = EntityCheckOutcome<SkTaxCheckKind, Finding, null>;
type MatchedSkTaxOutcome = Extract<SkTaxOutcome, { status: "clear" | "found" }>;
export type SkTaxCheckResult =
  | (MatchedSkTaxOutcome & { skTaxRecord: SkTaxRecord })
  | Exclude<SkTaxOutcome, MatchedSkTaxOutcome>;

const REFRESH_INTERVAL_MS = 6 * 60 * 60 * 1000;
const RETRY_INTERVAL_MS = 60 * 1000;
const DOWNLOAD_TIMEOUT_MS = 20_000;
const READ_TIMEOUT_MS = 30_000;
const MAX_ZIP_BYTES = 28_000_000;
const SLOT_TIMEOUT_MS = 1200;
const RPO_SLOT_MS = 1000;
export const RPO_SLOT_ATTEMPTS = 8;
const RPO_SLOT_JITTER_MS = 250;
const IDENTITY_TTL_MS = 10 * 60 * 1000;
const IDENTITY_MAX_ENTRIES = 512;
const IDENTITY_TIMEOUT_MS = 15_000;

type ReadSnapshot = Result<SkTaxSnapshot, EntityCheckUnavailableReason>;
type SnapshotCache = {
  ready?: { value: SkTaxSnapshot; expires: number } | undefined;
  inflight?: Promise<ReadSnapshot> | undefined;
  retryAfter?: number;
};

let localRpoRetryAfter = 0;
const admission = createAdmissionRedis();

// The distributed slot limits cold refreshes even when several API processes
// start together. Within each process only one archive inflates at a time.
const reserve = async (
  slot: SkTaxExport | "rpo",
  cooldown: number,
  signal: AbortSignal,
) =>
  (
    await Result.tryPromise({
      try: async () =>
        await withTimeout(
          async () => {
            const client = await admission.ready();
            if (client.isErr()) {
              return Result.err("source-error" as const);
            }
            const reserved = await client.value.send("SET", [
              coordinationKey({
                scope: "api-ratelimit",
                slot: "sk-tax",
                suffix: slot,
              }),
              "1",
              "PX",
              String(cooldown),
              "NX",
            ]);
            return reserved
              .map((reply) => reply === "OK")
              .mapError(() => "source-error" as const);
          },
          {
            label: "Slovak tax source budget",
            timeoutMs: SLOT_TIMEOUT_MS,
            signal,
          },
        ),
      catch: () => "source-error" as const,
    })
  ).andThen((reserved) => reserved);

const readSnapshot = async (
  source: SkTaxExport,
  permit: ThirdPartyOutboundPermit,
  observeRequest: () => void,
  signal: AbortSignal,
): Promise<ReadSnapshot> => {
  if (!isLocalDevOpen()) {
    const budget = await reserve(source, RETRY_INTERVAL_MS, signal);
    if (budget.isErr() || !budget.value) {
      return Result.err("source-error");
    }
  }
  observeRequest();
  const response = await safeOutboundFetchBytes({
    permit,
    url: SK_TAX_EXPORTS[source].url,
    signal,
    timeout: { type: "headers", ms: DOWNLOAD_TIMEOUT_MS },
    maxBytes: MAX_ZIP_BYTES,
    redirect: "error",
  });
  if (response.isErr()) {
    return Result.err(signal.aborted ? "timeout" : "network");
  }
  if (!response.value.ok) {
    return Result.err("http-error");
  }
  const parsed = await parseSkTaxSnapshot(
    source,
    new Uint8Array(response.value.body),
    signal,
  );
  return parsed.mapError((reason) =>
    reason === "aborted" ? "timeout" : "malformed-response",
  );
};

const refresh = async (
  source: SkTaxExport,
  permit: ThirdPartyOutboundPermit,
  observeRequest: () => void,
): Promise<ReadSnapshot> =>
  (
    await Result.tryPromise({
      try: async () =>
        await withTimeout(
          async (signal) =>
            await readSnapshot(source, permit, observeRequest, signal),
          { label: "Slovak tax snapshot", timeoutMs: READ_TIMEOUT_MS },
        ),
      catch: (error) =>
        TimeoutError.is(error)
          ? ("timeout" as const)
          : ("source-error" as const),
    })
  ).andThen((snapshot) => snapshot);

export const createSkTaxSnapshotCache = (
  load: typeof refresh,
  now = () => performance.now(),
) => {
  const snapshotCaches = new Map<SkTaxExport, SnapshotCache>();
  // One archive inflates at a time; a read of another export waits for it.
  let refreshing: Promise<unknown> | undefined;
  const read = async (
    source: SkTaxExport,
    permit: ThirdPartyOutboundPermit,
    observeRequest: () => void,
  ): Promise<ReadSnapshot> => {
    const cache = snapshotCaches.get(source) ?? {};
    snapshotCaches.set(source, cache);
    for (;;) {
      const clock = now();
      if (cache.ready && clock < cache.ready.expires) {
        return Result.ok(cache.ready.value);
      }
      if (cache.inflight) {
        return await cache.inflight;
      }
      if (clock < (cache.retryAfter ?? 0)) {
        return Result.err("source-error");
      }
      if (refreshing === undefined) {
        break;
      }
      await refreshing;
    }

    cache.ready = undefined;
    cache.retryAfter = now() + RETRY_INTERVAL_MS;
    const inflight = Result.tryPromise({
      try: async () => await load(source, permit, observeRequest),
      catch: () => "source-error" as const,
    });
    const resultPromise = inflight.then((result): ReadSnapshot =>
      result.isOk() ? result.value : result,
    );
    cache.inflight = resultPromise;
    refreshing = resultPromise;
    const result = await resultPromise;
    cache.inflight = undefined;
    refreshing = undefined;
    if (result.isOk()) {
      cache.ready = {
        value: result.value,
        expires: now() + REFRESH_INTERVAL_MS,
      };
    }
    return result;
  };

  // A staggered VAT publication invalidates only the older snapshot used by
  // this request. A concurrent refresh may already have replaced it.
  const expire = (source: SkTaxExport, snapshot: SkTaxSnapshot): void => {
    const cache = snapshotCaches.get(source);
    if (cache?.ready?.value === snapshot) {
      cache.ready = undefined;
    }
  };

  return { read, expire };
};

type SkTaxSnapshotCache = ReturnType<typeof createSkTaxSnapshotCache>;
const deployedSnapshotCache = createSkTaxSnapshotCache(refresh);

const unavailable = (
  reason: EntityCheckUnavailableReason,
  detail: string | null = null,
) => ({ status: "unavailable", reason, detail }) as const;

const suitableEdition = (snapshot: SkTaxSnapshot, source: SkTaxExport) => {
  const today = Temporal.Now.plainDateISO("Europe/Bratislava");
  const asOf = Temporal.PlainDate.from(snapshot.asOf);
  // Arrears is month-end data published during the following month.
  const maxAgeDays = source === "arrears" ? 65 : 3;
  const ageDays = asOf.until(today).days;
  return ageDays >= 0 && ageDays <= maxAgeDays;
};

type SkTaxCheckOptions = {
  check: SkTaxCheckKind;
  subject: CounterpartyCheckSubject;
  permit: ThirdPartyOutboundPermit;
  observer: RegistryRequestObservation;
  observeSnapshotRequest: () => void;
  signal: AbortSignal | undefined;
  snapshots?: SkTaxSnapshotCache;
  lookup?: typeof lookupCompany;
};

// Public tax exports include sole traders. RPO establishes a legal company
// before returning tax information from any of the lists.
// Slovak codebook 0056 covers domestic and EU company forms, cooperatives,
// and state enterprises entered in the commercial register.
const COMPANY_FORMS = new Set([
  "111",
  "112",
  "113",
  "121",
  "122",
  "123",
  "124",
  "125",
  "205",
  "301",
]);

type CompanyIdentity = Result<RpoEntity | null, EntityCheckUnavailableReason>;
type LookupCompanyOptions = {
  observer: RegistryRequestObservation;
  signal: AbortSignal;
};

type TryReserveSlot = (
  signal: AbortSignal,
) => Promise<Result<boolean, EntityCheckUnavailableReason>>;

const tryReserveRpoSlot: TryReserveSlot = async (signal) => {
  if (!isLocalDevOpen()) {
    return await reserve("rpo", RPO_SLOT_MS, signal);
  }
  const clock = performance.now();
  if (clock < localRpoRetryAfter) {
    return Result.ok(false);
  }
  localRpoRetryAfter = clock + RPO_SLOT_MS;
  return Result.ok(true);
};

const slotJitter = () => Math.floor(Math.random() * RPO_SLOT_JITTER_MS);

/**
 * Wait for the shared RPO request slot within a bounded number of attempts.
 * Retries are spread by a small jitter so waiting checks do not wake together.
 */
export const waitForRpoSlot = async (
  tryReserve: TryReserveSlot,
  signal: AbortSignal,
  wait: (milliseconds: number, signal: AbortSignal) => Promise<void> = async (
    milliseconds,
    waitSignal,
  ) => await sleep(milliseconds, { signal: waitSignal }),
  jitter: () => number = slotJitter,
): Promise<Result<"reserved", EntityCheckUnavailableReason>> => {
  for (let attempt = 1; attempt <= RPO_SLOT_ATTEMPTS; attempt += 1) {
    const reserved = await tryReserve(signal);
    if (reserved.isErr()) {
      return Result.err(reserved.error);
    }
    if (reserved.value) {
      return Result.ok("reserved" as const);
    }
    if (attempt === RPO_SLOT_ATTEMPTS) {
      break;
    }
    const waited = await Result.tryPromise({
      try: async () => await wait(RPO_SLOT_MS + jitter(), signal),
      catch: () => "timeout" as const,
    });
    if (waited.isErr()) {
      return Result.err(waited.error);
    }
  }
  // The slot stayed busy for every attempt.
  return Result.err("source-error" as const);
};

const loadCompanyIdentity = async (
  ico: string,
  { observer, signal }: LookupCompanyOptions,
): Promise<CompanyIdentity> => {
  const slot = await waitForRpoSlot(tryReserveRpoSlot, signal);
  if (slot.isErr()) {
    return Result.err(slot.error);
  }
  const entity = await lookupRpoByIco(ico, { observer, signal });
  return entity.mapError(() => "source-error");
};

/**
 * The one owner of the company identity every Slovak tax check screens
 * against. A subject's identity is read from RPO once per window and shared
 * by every check that needs it, so the VAT, reliability and arrears checks
 * for one company never disagree on whether its identity is available.
 */
type CompanyIdentitiesOptions = {
  now?: () => number;
  scheduleTimeout?: ScheduleTimeout;
};

export const createSkCompanyIdentities = (
  load: typeof loadCompanyIdentity,
  {
    now = () => Temporal.Now.instant().epochMilliseconds,
    scheduleTimeout,
  }: CompanyIdentitiesOptions = {},
) => {
  const cache = createTtlFlightCache<CompanyIdentity>({
    ttlMs: IDENTITY_TTL_MS,
    maxEntries: IDENTITY_MAX_ENTRIES,
    now,
    // A failed read is answered to the checks waiting on it, never kept.
    keep: (identity) => identity.isOk(),
  });
  return async (
    ico: string,
    { observer }: LookupCompanyOptions,
  ): Promise<CompanyIdentity> =>
    await cache.read(ico, async () => {
      // The shared read is not bound to the first caller's cancellation:
      // other checks wait on the same answer.
      const settled = await Result.tryPromise({
        try: async () =>
          await withTimeout(
            async (signal) => await load(ico, { observer, signal }),
            {
              label: "Slovak company identity",
              timeoutMs: IDENTITY_TIMEOUT_MS,
              scheduleTimeout,
            },
          ),
        catch: (error) =>
          TimeoutError.is(error)
            ? ("timeout" as const)
            : ("source-error" as const),
      });
      return settled.andThen((identity) => identity);
    });
};

const lookupCompany = createSkCompanyIdentities(loadCompanyIdentity);

type CompanyScreenOptions = {
  check: SkTaxCheckKind;
  ico: string;
  permit: ThirdPartyOutboundPermit;
  observer: RegistryRequestObservation;
  observeSnapshotRequest: () => void;
  signal: AbortSignal;
  snapshots: SkTaxSnapshotCache;
  lookup: typeof lookupCompany;
};

const found = (finding: Finding, record: SkTaxRecord, sourceDataAsOf: string) =>
  ({
    status: "found",
    sourceDataAsOf,
    findings: [finding] satisfies [Finding],
    totalMatches: 1,
    record: null,
    skTaxRecord: record,
  }) as const;

type VatScreenOptions = Pick<
  CompanyScreenOptions,
  "ico" | "permit" | "observeSnapshotRequest" | "signal" | "snapshots"
> & {
  snapshot: SkTaxSnapshot;
  row: SkTaxFact | undefined;
};

const screenVat = async ({
  ico,
  permit,
  observeSnapshotRequest,
  signal,
  snapshots,
  snapshot,
  row,
}: VatScreenOptions) => {
  const sourceDataAsOf = snapshot.asOf;
  const cancellations = await snapshots.read(
    "vatCancellation",
    permit,
    observeSnapshotRequest,
  );
  signal.throwIfAborted();
  if (cancellations.isErr()) {
    return unavailable(cancellations.error);
  }
  if (!suitableEdition(cancellations.value, "vatCancellation")) {
    snapshots.expire("vatCancellation", cancellations.value);
    return unavailable("source-error", "edition-outside-publication-window");
  }
  if (cancellations.value.asOf !== sourceDataAsOf) {
    if (cancellations.value.asOf < sourceDataAsOf) {
      snapshots.expire("vatCancellation", cancellations.value);
    } else {
      snapshots.expire("vat", snapshot);
    }
    return unavailable("source-error", "vat-editions-differ");
  }
  const byCompany = cancellations.value.rows.get(ico);
  const registration = row?.type === "vat" ? row : null;
  const vatKey = snapshot.vatRegistrationKeys.get(ico);
  const byVat =
    vatKey === undefined ? undefined : cancellations.value.rows.get(vatKey);
  if (
    byCompany === null ||
    byVat === null ||
    (byCompany !== undefined && byVat !== undefined && byCompany !== byVat)
  ) {
    return unavailable("source-error", "ambiguous-source-record");
  }
  const notice = byCompany ?? byVat;
  if (notice?.type === "vat-cancellation") {
    return found(notice, registration, sourceDataAsOf);
  }
  if (registration && vatKey === undefined) {
    return unavailable(
      "malformed-response",
      "missing-vat-registration-identifier",
    );
  }
  return registration
    ? ({
        status: "clear",
        sourceDataAsOf,
        record: null,
        skTaxRecord: registration,
      } as const)
    : ({ status: "not-registered", sourceDataAsOf } as const);
};

const screenCompany = async ({
  check,
  ico,
  permit,
  observer,
  observeSnapshotRequest,
  signal,
  snapshots,
  lookup,
}: CompanyScreenOptions) => {
  const list = CHECK_EXPORTS[check];

  const companyLookup = await lookup(ico, { observer, signal });
  if (companyLookup.isErr()) {
    return unavailable(companyLookup.error, "company-identity-unavailable");
  }
  const company = companyLookup.value;
  if (!company?.legalForm?.code) {
    return unavailable("source-error", "company-identity-incomplete");
  }
  if (!COMPANY_FORMS.has(company.legalForm.code)) {
    return {
      status: "not-covered",
      reason: "subject-type-not-supported",
      supportedSubjectTypes: ["company-id"] satisfies ["company-id"],
    } as const;
  }
  const identity =
    list === "arrears"
      ? skTaxArrearsKey({
          name: company.name,
          street: company.address?.street ?? null,
          postalCode: company.address?.postalCode ?? null,
        })
      : ico;
  if (
    identity === null ||
    (list === "arrears" && company.status.type !== "active")
  ) {
    return unavailable("source-error", "company-identity-incomplete");
  }

  const snapshot = await snapshots.read(list, permit, observeSnapshotRequest);
  signal.throwIfAborted();
  if (snapshot.isErr()) {
    return unavailable(snapshot.error);
  }
  if (!suitableEdition(snapshot.value, list)) {
    snapshots.expire(list, snapshot.value);
    return unavailable("source-error", "edition-outside-publication-window");
  }

  const sourceDataAsOf = snapshot.value.asOf;
  const row = snapshot.value.rows.get(identity);
  if (row === null) {
    return unavailable("source-error", "ambiguous-source-record");
  }
  const absent = { status: "not-registered", sourceDataAsOf } as const;
  switch (list) {
    case "vat":
      return await screenVat({
        ico,
        permit,
        observeSnapshotRequest,
        signal,
        snapshots,
        snapshot: snapshot.value,
        row,
      });
    case "reliability": {
      if (row?.type !== "reliability") {
        return absent;
      }
      switch (row.grade) {
        case "menej spoľahlivý":
        case "nehodnotený":
          return found(row, row, sourceDataAsOf);
        case "spoľahlivý":
        case "vysoko spoľahlivý":
          return {
            status: "clear",
            sourceDataAsOf,
            record: null,
            skTaxRecord: row,
          } as const;
        default:
          return unavailable(
            "malformed-response",
            "unrecognized-reliability-grade",
          );
      }
    }
    case "arrears":
      // An absent exact match to the currently registered name and seat does
      // not prove that the taxpayer had no debts on the reference date.
      return row?.type === "arrears"
        ? found(row, null, sourceDataAsOf)
        : absent;
    default:
      list satisfies never;
      return panic("Unhandled Slovak tax export");
  }
};

export const runSkTaxCheck = async ({
  check,
  subject,
  permit,
  observer,
  observeSnapshotRequest,
  signal,
  snapshots = deployedSnapshotCache,
  lookup = lookupCompany,
}: SkTaxCheckOptions): Promise<Result<SkTaxCheckResult, HandlerError>> => {
  const ico =
    subject.type === "company-id" && subject.country === "SK"
      ? parseRpoIco(subject.value)
      : null;
  if (ico === null) {
    return Result.err(
      new HandlerError({
        status: 400,
        code: "validation_error",
        message: "Slovak tax checks require a Slovak company IČO",
        hint: 'Use subject type "company-id" with country "SK" and the eight-digit IČO.',
      }),
    );
  }
  const base = {
    kind: check,
    source: SOURCES[check],
    subject: { type: "company-id", value: ico } as const,
  };
  const checkedAt = Temporal.Now.instant().toString();
  const screened = await Result.tryPromise({
    try: async () =>
      await withTimeout(
        async (deadline) =>
          await screenCompany({
            check,
            ico,
            permit,
            observer,
            observeSnapshotRequest,
            signal: deadline,
            snapshots,
            lookup,
          }),
        { label: "Slovak tax check", timeoutMs: READ_TIMEOUT_MS, signal },
      ),
    catch: (error) =>
      unavailable(TimeoutError.is(error) ? "timeout" : "source-error"),
  });
  if (signal?.aborted) {
    return Result.err(
      classifyFailure(
        new HandlerError({
          status: 503,
          code: "entity_check_cancelled",
          message: "The check was cancelled before the source answered",
        }),
        "client_disconnected",
      ),
    );
  }
  const outcome = screened.isOk() ? screened.value : screened.error;
  return Result.ok(
    outcome.status === "not-covered"
      ? { ...base, ...outcome }
      : { ...base, ...outcome, checkedAt },
  );
};
