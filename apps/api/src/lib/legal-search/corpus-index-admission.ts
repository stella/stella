import { panic } from "better-result";

import { sleepUntilAborted } from "@stll/concurrency/sleep-until-aborted";

import { contextStore } from "@/api/lib/async-context/context-stores";
import { LIMITS } from "@/api/lib/limits";
import { requestStartedAtMs } from "@/api/lib/load/request-latency-budget";
import { createWorkBudget } from "@/api/lib/load/work-budget";

/**
 * The corpus search reads one API process has in flight at once.
 *
 * The search engine answers a single read in a fraction of a second, but a
 * burst of reads (an agent's several phrasings, each a few scan rounds, a
 * highlight round and an aggregation, beside other users' searches) arriving
 * together share its few cores: each runs several times slower, and reads
 * that would have answered one after another inside their caller's budget
 * all run past it together. Holding the reads beyond `slots` in a queue lets
 * the ones admitted run at full speed, so the burst finishes as a sequence
 * instead of failing as a crowd.
 *
 * A request carrying several searches (a multi-search) takes a slot per
 * search, at most all of them: the engine runs a multi-search's searches side
 * by side, so admitting it as one read would let a batch crowd out a lone
 * interactive search inside the engine's thread pool, where nothing is fair.
 * Holding the batch here keeps that decision in this fair queue.
 *
 * The queue is ordered by start-time fair queueing across callers, then by
 * when the request a read serves began, then by the read's lane (an agent
 * search's phrasing index). One caller's backlog is its own: however many reads
 * it queues, each other caller's next read goes ahead of the backlog's tail,
 * while within one caller the request that has waited longest goes first and an
 * agent search's first phrasing completes before its last. Reads without a
 * caller (public routes, background work) keep the plain request order. A read
 * waits no longer than its own timeout, itself bounded by the request's latency
 * budget; the wait counts against that timeout, so admission never extends how
 * long a caller can be held. A read the queue estimates it cannot start within
 * that time is told so at once, rather than waiting out its budget.
 *
 * Process-local by design: it shapes this process's own load on the engine
 * and holds no state another replica needs. Losing it on restart loses
 * nothing but the queue position of reads that are cancelled anyway.
 */

/** Lanes a request's reads are told apart by; later lanes share the last. */
const LANES = 8;

const searchLane = contextStore<number>("corpus.search-lane");
const searchCaller = contextStore<string>("corpus.search-caller");

/**
 * What a patient run's reads met in the queue: whether any was admitted, how
 * many left it unadmitted because their time ran out or they were cancelled,
 * and how long at least one of them was waiting (overlapping waits count
 * once, waits one after another add up). A run that ends with only the
 * second, having spent most of its time waiting, waited for capacity: its
 * engine reads never ran.
 */
export type PatientCorpusReads = {
  admitted: number;
  leftQueued: number;
  queuedMs: number;
  /** Reads waiting right now, and since when one has been. */
  waiting: number;
  waitingSinceMs: number;
};

/** A patient run's counts before any read. */
export const noPatientCorpusReads = (): PatientCorpusReads => ({
  admitted: 0,
  leftQueued: 0,
  queuedMs: 0,
  waiting: 0,
  waitingSinceMs: 0,
});

const startWaiting = (reads: PatientCorpusReads, atMs: number): void => {
  if (reads.waiting === 0) {
    reads.waitingSinceMs = atMs;
  }
  reads.waiting += 1;
};

const stopWaiting = (reads: PatientCorpusReads, atMs: number): void => {
  reads.waiting -= 1;
  if (reads.waiting === 0) {
    reads.queuedMs += atMs - reads.waitingSinceMs;
  }
};

/**
 * The patient callers a run's reads report to: each caller's own counts, and
 * how many of the run's reads are waiting now, so a caller that joins the
 * run while they wait counts them from then on. Reads are patient while any
 * caller is.
 */
type PatientReadAudience = {
  readonly members: Set<PatientCorpusReads>;
  waiting: number;
};

const patientReads = contextStore<PatientReadAudience>("corpus.patient-reads");

/** Report to every patient caller of the run. */
const forEachMember = (
  audience: PatientReadAudience | undefined,
  report: (reads: PatientCorpusReads) => void,
): void => {
  if (audience === undefined) {
    return;
  }
  for (const reads of audience.members) {
    report(reads);
  }
};

/** How often a patient read looks again at a queue that was full. */
const FULL_QUEUE_RETRY_MS = 250;

/**
 * Run `fn` with its reads patient: nobody is waiting on them, so a full queue
 * or a long estimate is a reason to wait, not to fail. Only a run detached from
 * its request may be patient; its own timeout still bounds every read. `reads`
 * counts what they met in the queue.
 */
export const runWithPatientCorpusReads = <T>(
  fn: () => T,
  reads?: PatientCorpusReads,
): T =>
  patientReads.run(
    { members: new Set([reads ?? noPatientCorpusReads()]), waiting: 0 },
    fn,
  );

/**
 * The patient callers of work several requests share, which each caller
 * joins while it waits on that work: its reads count in every caller's
 * counts while that caller waits, and are patient while any caller is.
 */
export const sharedPatientCorpusReads = () => {
  const audience: PatientReadAudience = { members: new Set(), waiting: 0 };
  return {
    /**
     * Count the shared reads in the current caller's counts from `atMs`; the
     * function returned stops, at the time it is given. A read still waiting
     * then left the queue unadmitted, as far as that caller saw.
     */
    addCaller: (atMs: number): ((atMs: number) => void) => {
      const caller = patientReads.getStore();
      if (caller === undefined) {
        return () => undefined;
      }
      const joined = [...caller.members].filter(
        (reads) => !audience.members.has(reads),
      );
      for (const reads of joined) {
        audience.members.add(reads);
        for (let read = 0; read < audience.waiting; read += 1) {
          startWaiting(reads, atMs);
        }
      }
      return (leftAtMs) => {
        for (const reads of joined) {
          audience.members.delete(reads);
          if (audience.waiting > 0) {
            reads.leftQueued += 1;
          }
          for (let read = 0; read < audience.waiting; read += 1) {
            stopWaiting(reads, leftAtMs);
          }
        }
      };
    },
    run: <T>(fn: () => T): T => patientReads.run(audience, fn),
  };
};

/** Reads per caller a queue's fairness tracks; only backlogged callers count. */
type CallerFlow = {
  /**
   * Virtual time this caller's next read starts at: each read advances it by
   * the slots it takes, so a batch costs its caller what its searches would.
   */
  finish: number;
  queued: number;
};

/** The reads a queue needs before it trusts its estimate of a read's wait. */
const MIN_SERVICE_SAMPLES = 8;
/** Exponential moving average weight of the newest service time. */
const SERVICE_EWMA_WEIGHT = 0.2;

/**
 * Run `fn` with the corpus reads it makes queued as lane `lane` of its
 * request: lower lanes of the same request are admitted first.
 */
export const runInCorpusSearchLane = <T>(lane: number, fn: () => T): T =>
  searchLane.run(Math.min(Math.max(0, Math.trunc(lane)), LANES - 1), fn);

const admissionWaitSink = contextStore<(waitedMs: number) => void>(
  "corpus.admission-wait-sink",
);

/**
 * Run `fn` with the time each corpus read it makes waited for an engine slot
 * reported to `sink`, so a search can say how much of its time was queueing
 * rather than searching.
 */
export const runWithCorpusAdmissionWaitSink = <T>(
  sink: (waitedMs: number) => void,
  fn: () => T,
): T => admissionWaitSink.run(sink, fn);

/** Report one read's wait for an engine slot, admitted or refused. */
export const reportCorpusAdmissionWait = (waitedMs: number): void => {
  admissionWaitSink.getStore()?.(waitedMs);
};

const admissionEntrySink = contextStore<() => void>(
  "corpus.admission-entry-sink",
);

/**
 * Run `fn` with `entered` called each time a corpus read it makes takes its
 * place in the engine queue (before it waits for a slot), so a caller can
 * submit a later read of its own behind it: within one caller, reads are
 * admitted in the order they entered.
 */
export const runWithCorpusAdmissionEntrySink = <T>(
  entered: () => void,
  fn: () => T,
): T => admissionEntrySink.run(entered, fn);

/**
 * Run `fn` with the corpus reads it makes attributed to `caller`, so one
 * caller's backlog cannot starve another's next read. Absent, a read queues by
 * request order alone.
 */
export const runAsCorpusSearchCaller = <T>(caller: string, fn: () => T): T =>
  searchCaller.run(caller, fn);

/**
 * Where a read queues: its caller's virtual start time, then its request's
 * start, then its lane. A lane only orders reads of requests that began at
 * the same instant; a start time only orders reads of one caller.
 */
const admissionRank = (virtualStart: number): readonly number[] => [
  virtualStart,
  requestStartedAtMs() ?? performance.now(),
  searchLane.getStore() ?? 0,
];

export type CorpusSearchAdmission =
  | { type: "admitted"; release: () => void; waitedMs: number }
  | {
      type: "refused";
      /**
       * `expired`: the read's own timeout ran out while it queued. `busy`:
       * the queue was already full. `deadline`: the queue's estimate says the
       * read cannot start within its own timeout. `aborted`: the caller
       * cancelled it.
       */
      reason: "expired" | "busy" | "deadline" | "aborted";
      /** The timer's or the caller's abort reason; absent when busy. */
      cause?: unknown;
      waitedMs: number;
      queued: number;
    };

type CreateCorpusSearchAdmissionOptions = {
  slots: number;
  maxWaiters?: number | undefined;
  now?: (() => number) | undefined;
};

export const createCorpusSearchAdmission = ({
  slots,
  maxWaiters = LIMITS.corpusIndexSearchQueueMax,
  now = () => performance.now(),
}: CreateCorpusSearchAdmissionOptions) => {
  const budget = createWorkBudget({
    slots,
    bytes: Number.POSITIVE_INFINITY,
    maxWaiters,
    // An outer bound only: each read's own timeout ends its wait sooner.
    maxWaitMs: LIMITS.corpusIndexSearchQueueMaxWaitMs,
  });
  // Start-time fair queueing: virtual time advances to the start of each read
  // admitted. A caller with no backlog starts now; a backlogged one after its
  // own previous read. Flows exist only while their caller has a read queued.
  const flows = new Map<string, CallerFlow>();
  let virtualNow = 0;
  let serviceMsEwma: number | undefined;
  let serviceSamples = 0;

  const recordServiceMs = (ms: number): void => {
    serviceMsEwma =
      serviceMsEwma === undefined
        ? ms
        : serviceMsEwma * (1 - SERVICE_EWMA_WEIGHT) + ms * SERVICE_EWMA_WEIGHT;
    serviceSamples += 1;
  };

  /**
   * How long a read arriving now would wait for a slot: the slots the reads
   * ahead of it take, divided across the slots, each read taking the average
   * service time. Zero until the queue has seen enough reads to say.
   */
  const estimatedWaitMs = (): number => {
    if (serviceMsEwma === undefined || serviceSamples < MIN_SERVICE_SAMPLES) {
      return 0;
    }
    return ((budget.queuedSlots() + 1) / slots) * serviceMsEwma;
  };

  /** The slots a request carrying `searches` searches takes. */
  const slotsFor = (searches: number): number =>
    Number.isSafeInteger(searches) && searches >= 1
      ? Math.min(searches, slots)
      : panic(`A corpus read carries at least one search, not ${searches}`);

  const enterFlow = (caller: string | undefined, taken: number): number => {
    if (caller === undefined) {
      return virtualNow;
    }
    const flow = flows.get(caller) ?? { finish: virtualNow, queued: 0 };
    const start = Math.max(virtualNow, flow.finish);
    flow.finish = start + taken;
    flow.queued += 1;
    flows.set(caller, flow);
    return start;
  };

  const leaveFlow = (caller: string | undefined): void => {
    if (caller === undefined) {
      return;
    }
    const flow = flows.get(caller);
    if (flow === undefined) {
      return;
    }
    flow.queued -= 1;
    if (flow.queued === 0) {
      flows.delete(caller);
    }
  };

  /**
   * Wait for a slot until `waitLimit` fires (the read's own bounded timeout,
   * which the caller owns) or the caller cancels, or leave at once when the
   * queue already says the read cannot start within `maxWaitMs`. An admitted
   * read must call `release` once its response has been read.
   */
  const acquire = async ({
    waitLimit,
    signal,
    maxWaitMs,
    searches = 1,
  }: {
    waitLimit: AbortSignal;
    signal?: AbortSignal | undefined;
    /** What `waitLimit` allows, for the estimate; absent skips the estimate. */
    maxWaitMs?: number | undefined;
    /** The searches the request carries; it takes a slot for each, at most all. */
    searches?: number | undefined;
  }): Promise<CorpusSearchAdmission> => {
    const taken = slotsFor(searches);
    const startedAt = now();
    const { inFlight, queued: queuedAhead } = budget.stats();
    const audience = patientReads.getStore();
    const isPatient = () => (audience?.members.size ?? 0) > 0;
    if (
      !isPatient() &&
      maxWaitMs !== undefined &&
      inFlight >= slots &&
      queuedAhead > 0 &&
      estimatedWaitMs() > maxWaitMs
    ) {
      return {
        type: "refused",
        reason: "deadline",
        waitedMs: 0,
        queued: queuedAhead,
      };
    }
    const caller = searchCaller.getStore();
    const virtualStart = enterFlow(caller, taken);
    const waitSignal =
      signal === undefined ? waitLimit : AbortSignal.any([signal, waitLimit]);
    const request = {
      slots: taken,
      signal: waitSignal,
      rank: admissionRank(virtualStart),
    };
    admissionEntrySink.getStore()?.();
    if (audience !== undefined) {
      audience.waiting += 1;
    }
    forEachMember(audience, (reads) => {
      startWaiting(reads, startedAt);
    });
    let result = await budget.acquire(request);
    let retriedFullQueue = false;
    while (
      isPatient() &&
      result.type === "refused" &&
      result.reason === "busy" &&
      !waitSignal.aborted
    ) {
      // Cut short by the wait limit or a cancel: the next acquire reports it.
      retriedFullQueue = true;
      await sleepUntilAborted(FULL_QUEUE_RETRY_MS, waitSignal);
      result = await budget.acquire(request);
    }
    leaveFlow(caller);
    const waitedMs = now() - startedAt;
    if (audience !== undefined) {
      audience.waiting -= 1;
    }
    forEachMember(audience, (reads) => {
      stopWaiting(reads, startedAt + waitedMs);
    });
    if (result.type === "admitted") {
      forEachMember(audience, (reads) => {
        reads.admitted += 1;
      });
      virtualNow = Math.max(virtualNow, virtualStart);
      const admittedAt = now();
      return {
        type: "admitted",
        release: () => {
          recordServiceMs(now() - admittedAt);
          result.release();
        },
        // A read admitted without queueing waited for nothing: the time to
        // resume after the await is not time spent waiting for a slot.
        waitedMs: result.queued || retriedFullQueue ? waitedMs : 0,
      };
    }
    const { queued } = budget.stats();
    if (result.reason !== "aborted") {
      return { type: "refused", reason: "busy", waitedMs, queued };
    }
    forEachMember(audience, (reads) => {
      reads.leftQueued += 1;
    });
    return signal?.aborted === true
      ? {
          type: "refused",
          reason: "aborted",
          cause: signal.reason,
          waitedMs,
          queued,
        }
      : {
          type: "refused",
          reason: "expired",
          cause: waitLimit.reason,
          waitedMs,
          queued,
        };
  };

  /**
   * Whether `reads` more reads would each be admitted at once, queueing
   * behind no one: that many slots are free and nothing is waiting. Read from
   * the queue's state, never by entering it.
   */
  const hasRoomFor = (reads: number): boolean => {
    const { inFlight, queued } = budget.stats();
    return queued === 0 && slots - inFlight >= reads;
  };

  return { acquire, estimatedWaitMs, hasRoomFor, stats: budget.stats };
};

export type CorpusSearchAdmissionGate = ReturnType<
  typeof createCorpusSearchAdmission
>;
