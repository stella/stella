// parser-output-unchanged: Only the constitutional supplement uses the BOE gate.
// parser-output-unchanged: Italian archive registration leaves existing sources and their publisher policies unchanged.
// parser-output-unchanged: Run controls receive the typed refusal in place of its deadline; accepted payloads are unchanged.
// parser-output-unchanged: Publisher reservations honor the stored cooldown without changing accepted payloads.
// parser-output-unchanged: The HUDOC adapter alone uses the new publisher gate.
// parser-output-unchanged: Gate error classification moves to the ingestion core without changing response bytes.
// parser-output-unchanged: Gate operation failures keep their existing disposition without changing read payloads.
// parser-output-unchanged: pure helper and publisher-gate hook imports moved to @stll/case-law-ingestion-core; parser output unchanged.
// parser-output-unchanged: imports moved to @stll/case-law-ingestion-core; runtime behavior unchanged.
// parser-output-unchanged: the cz-isir adapter entry is new; existing adapters read only their own keys, so their parsed output is unchanged.
// parser-output-unchanged: the cz-ns-sbirka adapter entry is new; existing adapters read only their own keys, so their parsed output is unchanged.
// parser-output-unchanged: the br-tjdft adapter entry is new; existing adapters read only their own keys, so their parsed output is unchanged.
// parser-output-unchanged: the TST adapter entry is new; existing adapters read only their own keys, so their parsed output is unchanged.
// parser-output-unchanged: timeout reports carry a static label; parsing and stored output are unchanged.
// parser-output-unchanged: the UK_FCL publisher mapping is new; existing adapter mappings and shared functions are unchanged, so their parsed output is identical.
// parser-output-unchanged: the ÚOHS adapter entry is new; existing adapters read only their own keys, so their parsed output is unchanged.
// parser-output-unchanged: completion admission uses typed Results and job-boundary rejection; parsing and stored output are unchanged.
// parser-output-unchanged: gate definitions share their owner; response parsing and stored output are unchanged.
// parser-output-unchanged: every request waits for its slot; response parsing and stored output are unchanged.
// parser-output-unchanged: gates that opt in pace adaptively from request outcomes; response parsing and stored output are unchanged.
// parser-output-unchanged: exclusive gates admit requests through their one connection; response parsing and stored output are unchanged.
/**
 * What each publisher costs, declared once, and the only fetch that spends it.
 *
 * A budget an adapter keeps for itself is a budget the next adapter does not
 * know about, and a loop that reaches the publisher through a plain `fetch`
 * spends requests nothing counts. So the pacing is not a habit of any loop:
 * every adapter names its publisher here, the shared publisher-gates map names
 * its interval, and `retry.ts` reserves a slot before the request leaves.
 * `publisher-gate-coverage.test.ts` fails the build on an adapter module that
 * reaches the network any other way.
 *
 * The interval is the declared figure and the daily ceiling is derived from
 * it ({@link publisherRequestsPerDay}), not the other way round: it is what
 * the gate enforces, and three of these publishers stated a gap between
 * requests rather than a total.
 */

import { panic, Result } from "better-result";
import { AsyncLocalStorage } from "node:async_hooks";

import type { DocumentFetchStage } from "@stll/legal-atlas/document-fetch-diagnostics";
import { DAY_IN_MS } from "@stll/time";

import type { AdapterFetchError } from "./adapter-fetch-error";
import { ADAPTER_KEYS, type AdapterKey } from "./ingestion-constants";
import { getIngestionDiagnosticsSink } from "./ingestion-diagnostics-sink";
import {
  type ExclusivePublisherGateId,
  PUBLISHER_GATES,
  type PublisherGateId,
  publisherGatePaceLimit,
  type SharedPublisherGateId,
} from "./publisher-gates";
import {
  getPublisherRequestGate,
  type PublisherConnection,
  type PublisherPaceOutcome,
  type PublisherPaceStep,
  type PublisherRequestGateDependencies,
  type PublisherRequestGateImplementation,
  type PublisherRequestSlot,
} from "./publisher-request-gate-hook";

export {
  NALUS_DAILY_REQUEST_LIMIT,
  PUBLISHER_GATES,
  publisherGatePaceLimit,
} from "./publisher-gates";
export type { PublisherGateId } from "./publisher-gates";

const MILLISECONDS_PER_SECOND = 1000;
const MAX_PUBLISHER_REQUESTS_PER_SECOND = 2;

/**
 * Which publisher each adapter spends against.
 *
 * Total by type: an adapter key added to {@link ADAPTER_KEYS} without a
 * publisher does not compile, which is the point — an adapter cannot reach
 * the network without first having named whose budget it is spending.
 */
export const ADAPTER_PUBLISHER_GATES = {
  [ADAPTER_KEYS.CZ_US]: "nalus-usoud",
  [ADAPTER_KEYS.CZ_NS]: "nsoud-cz",
  [ADAPTER_KEYS.CZ_NSS]: "nssoud-cz",
  [ADAPTER_KEYS.CZ_REGIONAL]: "justice-cz",
  [ADAPTER_KEYS.CZ_UOHS]: "uohs-cz",
  [ADAPTER_KEYS.BR_TST]: "tst-jus-br",
  [ADAPTER_KEYS.SK_COURTS]: "justice-sk",
  [ADAPTER_KEYS.SK_US]: "ustavnysud-sk",
  [ADAPTER_KEYS.PL_COURTS]: "saos-pl",
  [ADAPTER_KEYS.PL_SN]: "sn-pl",
  [ADAPTER_KEYS.PL_KIO]: "uzp-pl",
  [ADAPTER_KEYS.ES_TC_BOE]: "boe-es",
  [ADAPTER_KEYS.IT_CONSTITUTIONAL]: "corte-costituzionale-it",
  [ADAPTER_KEYS.PL_TK]: "trybunal-pl",
  [ADAPTER_KEYS.PL_NSA]: "huggingface-datasets",
  [ADAPTER_KEYS.PL_NCOURT]: "ms-gov-pl",
  [ADAPTER_KEYS.AT_COURTS]: "ris-bka",
  [ADAPTER_KEYS.AT_VFGH]: "ris-bka",
  [ADAPTER_KEYS.AT_VWGH]: "ris-bka",
  [ADAPTER_KEYS.AT_BVWG]: "ris-bka",
  [ADAPTER_KEYS.AT_LVWG]: "ris-bka",
  [ADAPTER_KEYS.AT_ASYLGH]: "ris-bka",
  [ADAPTER_KEYS.AT_UBAS]: "ris-bka",
  [ADAPTER_KEYS.AT_UVS]: "ris-bka",
  [ADAPTER_KEYS.AT_VERG]: "ris-bka",
  [ADAPTER_KEYS.AT_UMSE]: "ris-bka",
  [ADAPTER_KEYS.AT_BKS]: "ris-bka",
  [ADAPTER_KEYS.AT_FINDOK]: "findok-bmf",
  [ADAPTER_KEYS.EU_ECJ]: "cellar-eu",
  [ADAPTER_KEYS.COE_ECHR]: "hudoc-echr",
  [ADAPTER_KEYS.HU_BHGY]: "birosag-hu",
  [ADAPTER_KEYS.UK_FCL]: "fcl-uk",
  [ADAPTER_KEYS.PL_KIS]: "eureka-mf",
  [ADAPTER_KEYS.PL_UODO]: "uodo-gov-pl",
  [ADAPTER_KEYS.PL_UOKIK]: "uokik-gov-pl",
  [ADAPTER_KEYS.BR_TJDFT]: "tjdft-jus-br",
  [ADAPTER_KEYS.CZ_NS_SBIRKA]: "nsoud-sbirka-cz",
  [ADAPTER_KEYS.CZ_ISIR]: "isir-justice-cz",
} as const satisfies Record<AdapterKey, PublisherGateId>;

/** Adapters whose publisher lets a caller reserve a slot and send by itself. */
export type SharedGateAdapterKey = {
  [
    Key in AdapterKey
  ]: (typeof ADAPTER_PUBLISHER_GATES)[Key] extends SharedPublisherGateId
    ? Key
    : never;
}[AdapterKey];

const CHECKED_CASE_LAW_GATES = new Set<PublisherGateId>([
  "nsud-sk",
  "nssud-sk",
  ...Object.values(ADAPTER_PUBLISHER_GATES).filter(
    (gateId) => gateId !== ADAPTER_PUBLISHER_GATES[ADAPTER_KEYS.CZ_US],
  ),
]);

/** The hosts an adapter's publisher serves from. */
export const publisherHosts = (adapterKey: AdapterKey): readonly string[] =>
  PUBLISHER_GATES[ADAPTER_PUBLISHER_GATES[adapterKey]].hosts;

/** Minimum gap between two requests the adapter sends to its publisher. */
export const publisherRequestIntervalMs = (adapterKey: AdapterKey): number =>
  PUBLISHER_GATES[ADAPTER_PUBLISHER_GATES[adapterKey]].intervalMs;

/**
 * What the declared interval leaves the whole slice per publisher per day. An
 * upper bound for a gate with request hours, which admits only part of it.
 */
export const publisherRequestsPerDay = (gateId: PublisherGateId): number =>
  Math.floor(DAY_IN_MS / PUBLISHER_GATES[gateId].intervalMs);

/**
 * The gate for one adapter's publisher, with the reservation seam exposed.
 *
 * Tests reach the gate through this to drive the reservation without Redis
 * or a clock; production goes through {@link fetchPublisher}.
 */
export const createPublisherSlot = (
  adapterKey: SharedGateAdapterKey,
  dependencies?: PublisherRequestGateDependencies,
) => createPublisherGateSlot(ADAPTER_PUBLISHER_GATES[adapterKey], dependencies);

/**
 * The gate for a publisher this slice reaches outside a crawl — a roster
 * import, say. Named by gate rather than by adapter, because the host it
 * spends against is not the one any adapter's cursor walks.
 */
export const createPublisherGateSlot = (
  gateId: SharedPublisherGateId,
  dependencies?: PublisherRequestGateDependencies,
): PublisherRequestSlot =>
  createPublisherGateSlotAtInterval({
    gateId,
    intervalMs: PUBLISHER_GATES[gateId].intervalMs,
    ...(dependencies === undefined ? {} : { dependencies }),
  });

type CreatePublisherGateSlotWithIntervalOptions = {
  gateId: PublisherGateId;
  intervalMs: number;
  dependencies?: PublisherRequestGateDependencies;
};

const createPublisherGateSlotAtInterval = ({
  gateId,
  intervalMs,
  dependencies,
}: CreatePublisherGateSlotWithIntervalOptions): PublisherRequestSlot => {
  const { publisher } = PUBLISHER_GATES[gateId];
  const pace = publisherGatePaceLimit(gateId);
  return getPublisherRequestGate().createPublisherRequestSlot(
    {
      intervalMs: Math.max(PUBLISHER_GATES[gateId].intervalMs, intervalMs),
      key: gateId,
      publisherCode: gateId,
      publisher,
      ...(CHECKED_CASE_LAW_GATES.has(gateId)
        ? {
            cooldown: "shared",
            ...(pace === undefined
              ? {}
              : { pace: { maxIntervalMs: pace.maxIntervalMs } }),
          }
        : {}),
    },
    dependencies,
  );
};

/**
 * One reserver per gate, created on first use.
 *
 * Lazy rather than a map built at import: the gate resolves its Redis client
 * when it first reserves, and a module that builds every gate eagerly would
 * pull that resolution into import order.
 */
const slotsByGate = new WeakMap<
  PublisherRequestGateImplementation,
  Map<PublisherGateId, PublisherRequestSlot>
>();

type RunPublisherLimit = {
  gateId: "cellar-eu";
  gateSlot: PublisherRequestSlot;
  controls?: PublisherRunControls;
};

type PublisherRunControls = {
  check: () => Promise<Result<void, unknown>>;
  checkBeforeSend: () => Result<void, unknown>;
  chargeRequest: () => Promise<Result<void, unknown>>;
  /** The job boundary adapts typed failures to the adapter's Promise rejection contract. */
  raiseFailure: (error: unknown) => never;
  retry: "durable";
  /** The refusal as its reader sees it, with Retry-After and the deadline. */
  onRefusal?: (refusal: AdapterFetchError) => void;
  observeResponse?: (response: {
    status: number;
    retryAfter: string | null;
    fetchStage: DocumentFetchStage;
    refused: boolean;
  }) => Promise<Result<void, unknown>>;
  onFailure?: (error: unknown) => void;
  limitResponse?: (response: Response) => Response;
};

// context-store: case-law-ingestion.publisher-limit
const runPublisherLimit = new AsyncLocalStorage<RunPublisherLimit>();

export const publisherRunControls = (gateId: PublisherGateId) => {
  const run = runPublisherLimit.getStore();
  return run?.gateId === gateId ? run.controls : undefined;
};

const getPublisherGateSlot = (
  gateId: PublisherGateId,
): PublisherRequestSlot => {
  const implementation = getPublisherRequestGate();
  const slots =
    slotsByGate.get(implementation) ??
    new Map<PublisherGateId, PublisherRequestSlot>();
  slotsByGate.set(implementation, slots);
  const slot =
    slots.get(gateId) ??
    createPublisherGateSlotAtInterval({
      gateId,
      intervalMs: PUBLISHER_GATES[gateId].intervalMs,
    });
  slots.set(gateId, slot);
  return slot;
};

type WithPublisherRequestRateLimitOptions<T> = {
  gateId: "cellar-eu";
  requestsPerSecond: number;
  operation: () => Promise<T>;
  dependencies?: PublisherRequestGateDependencies;
  controls?: PublisherRunControls;
};

/**
 * Apply a run-specific interval through the shared EU publisher gate, so
 * retries, cooldowns, and coordination use the same reservation.
 */
export const withPublisherRequestRateLimit = async <T>({
  gateId,
  requestsPerSecond,
  operation,
  dependencies,
  controls,
}: WithPublisherRequestRateLimitOptions<T>): Promise<T> => {
  if (
    !Number.isFinite(requestsPerSecond) ||
    requestsPerSecond <= 0 ||
    requestsPerSecond > MAX_PUBLISHER_REQUESTS_PER_SECOND
  ) {
    return panic(
      `requestsPerSecond must be greater than 0 and at most ${MAX_PUBLISHER_REQUESTS_PER_SECOND}`,
    );
  }

  const requestedIntervalMs = Math.ceil(
    MILLISECONDS_PER_SECOND / requestsPerSecond,
  );
  return await runPublisherLimit.run(
    {
      gateId,
      ...(controls === undefined ? {} : { controls }),
      gateSlot: createPublisherGateSlotAtInterval({
        gateId,
        intervalMs: requestedIntervalMs,
        ...(dependencies === undefined ? {} : { dependencies }),
      }),
    },
    operation,
  );
};

export const reservePublisherSlot = async (
  adapterKey: SharedGateAdapterKey,
  signal?: AbortSignal,
): Promise<void> =>
  await reservePublisherGateSlot(ADAPTER_PUBLISHER_GATES[adapterKey], signal);

export const reservePublisherGateSlot = async (
  gateId: SharedPublisherGateId,
  signal?: AbortSignal,
): Promise<void> => {
  const runLimit = runPublisherLimit.getStore();
  if (runLimit?.gateId === gateId) {
    await runLimit.gateSlot(signal);
    return;
  }
  if (!getPublisherRequestGate().publisherGateReserves()) {
    return;
  }
  await getPublisherGateSlot(gateId)(signal);
};

/**
 * Run one operation on an exclusive publisher's only connection. The
 * operation reserves each request it sends and finishes reading every body
 * before it settles, because the connection is released then.
 */
export const withPublisherConnection = async <T>(
  gateId: ExclusivePublisherGateId,
  signal: AbortSignal | undefined,
  operation: (connection: PublisherConnection) => Promise<T>,
): Promise<T> => {
  const connection = await getPublisherRequestGate().openPublisherConnection(
    gateId,
    signal,
  );
  try {
    return await operation(connection);
  } finally {
    const released = await Result.tryPromise({
      try: async () => await connection.release(),
      catch: (cause) => cause,
    });
    // The lease expires by itself, so the operation's own outcome stands.
    if (released.isErr()) {
      getIngestionDiagnosticsSink().warn(
        "case_law.ingestion.publisher_connection_unreleased",
        {
          gateId,
          "error.type":
            released.error instanceof Error
              ? released.error.name
              : typeof released.error,
        },
      );
    }
  }
};

export const deferPublisherGate = async (
  gateId: PublisherGateId,
  durationMs: number,
  signal?: AbortSignal,
): Promise<number | null> => {
  const runLimit = runPublisherLimit.getStore();
  const reserve =
    (runLimit?.gateId === gateId ? runLimit.gateSlot : undefined) ??
    getPublisherGateSlot(gateId);
  return await reserve.defer(durationMs, signal);
};

/**
 * Feed one request's outcome to the gate's adaptive pacing, through the same
 * slot its reservation used. Null when the gate does not pace adaptively or
 * this process does not reserve.
 */
export const observePublisherGate = async (
  gateId: PublisherGateId,
  outcome: PublisherPaceOutcome,
  signal?: AbortSignal,
): Promise<PublisherPaceStep | null> => {
  const runLimit = runPublisherLimit.getStore();
  if (runLimit?.gateId === gateId) {
    return await runLimit.gateSlot.observe(outcome, signal);
  }
  if (!getPublisherRequestGate().publisherGateReserves()) {
    return null;
  }
  return await getPublisherGateSlot(gateId).observe(outcome, signal);
};

/** Shared deadline in epoch milliseconds, based on Redis TIME, not the caller clock. */
export const readPublisherCooldown = async (
  publisherKey: PublisherGateId,
  dependencies?: PublisherRequestGateDependencies,
): Promise<number | null> => {
  if (dependencies !== undefined) {
    return await createPublisherGateSlotAtInterval({
      gateId: publisherKey,
      intervalMs: PUBLISHER_GATES[publisherKey].intervalMs,
      dependencies,
    }).readCooldown();
  }
  const runLimit = runPublisherLimit.getStore();
  const reserve =
    (runLimit?.gateId === publisherKey ? runLimit.gateSlot : undefined) ??
    getPublisherGateSlot(publisherKey);
  return await reserve.readCooldown();
};
