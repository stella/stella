import type { PublicCorpusClass } from "@/api/public-corpus-policy";

export type AdmissionClass = Exclude<PublicCorpusClass, "browse">;

/** Returns the slot; calling it again is a no-op. */
export type AdmissionLease = () => void;

type AdmissionRequest = {
  routeClass: AdmissionClass;
  /** Who is asking: requests from one client never hold two slots of a class. */
  client: string;
  /** How long to wait for a slot before refusing; 0 refuses at once. */
  waitMs: number;
  signal: AbortSignal;
};

export type AdmissionRefusal = {
  class: AdmissionClass;
  reason:
    "aborted" | "deadline" | "no_wait" | "queue_full" | "class_queue_full";
  blockedBy: "client" | "class" | "total" | "none";
  classActive: number;
  totalActive: number;
  classWaiting: number;
  totalWaiting: number;
  capacity: number;
  totalCapacity: number;
};

type PublicCorpusAdmissionOptions = {
  onRefusal: (refusal: AdmissionRefusal) => void;
  capacityOf: (routeClass: AdmissionClass) => number;
  totalCapacity: number;
  /** Waiters beyond this are refused at once, so a burst cannot pile up. */
  maxWaiters: number;
  /**
   * Waiters of one class beyond this are refused at once, so a class whose
   * requests wait long cannot fill the queue the other classes wait in.
   */
  classMaxWaitersOf: (routeClass: AdmissionClass) => number;
};

type Waiter = {
  routeClass: AdmissionClass;
  client: string;
  admit: (lease: AdmissionLease) => void;
};

/**
 * Concurrency admission for public-corpus reads. A request takes a slot when
 * its class and the total have room and its client holds no slot of that
 * class; otherwise it waits in arrival order, up to its own deadline, and is
 * refused when the deadline passes, its request aborts or the queue is full.
 * The per-client rule is the fairness: one page or one crawler can hold one
 * slot per class, never all of them, while others wait.
 */
export const createPublicCorpusAdmission = ({
  onRefusal,
  capacityOf,
  totalCapacity,
  maxWaiters,
  classMaxWaitersOf,
}: PublicCorpusAdmissionOptions) => {
  const classActive = new Map<AdmissionClass, number>();
  const clientActive = new Map<string, number>();
  const waiters: Waiter[] = [];
  let totalActive = 0;

  const clientKey = (routeClass: AdmissionClass, client: string) =>
    `${routeClass}\u0000${client}`;

  // Report the narrowest binding limit. The counts also show simultaneous
  // class and total saturation without retaining a client identifier.
  const blocker = (
    routeClass: AdmissionClass,
    client: string,
  ): AdmissionRefusal["blockedBy"] => {
    if (clientActive.has(clientKey(routeClass, client))) {
      return "client";
    }
    if ((classActive.get(routeClass) ?? 0) >= capacityOf(routeClass)) {
      return "class";
    }
    return totalActive >= totalCapacity ? "total" : "none";
  };

  const waitingFor = (routeClass: AdmissionClass) => {
    let count = 0;
    for (const waiter of waiters) {
      if (waiter.routeClass === routeClass) {
        count += 1;
      }
    }
    return count;
  };

  const adjust = (routeClass: AdmissionClass, client: string, by: number) => {
    const key = clientKey(routeClass, client);
    classActive.set(routeClass, (classActive.get(routeClass) ?? 0) + by);
    clientActive.set(key, (clientActive.get(key) ?? 0) + by);
    if (clientActive.get(key) === 0) {
      clientActive.delete(key);
    }
    totalActive += by;
  };

  const grant = (
    routeClass: AdmissionClass,
    client: string,
  ): AdmissionLease => {
    adjust(routeClass, client, 1);
    let released = false;
    return () => {
      if (released) {
        return;
      }
      released = true;
      adjust(routeClass, client, -1);
      admitWaiters();
    };
  };

  // Hoisted so a released lease can wake the queue it was granted from.
  function admitWaiters() {
    let index = 0;
    while (index < waiters.length) {
      const waiter = waiters[index];
      if (
        waiter !== undefined &&
        blocker(waiter.routeClass, waiter.client) === "none"
      ) {
        waiters.splice(index, 1);
        waiter.admit(grant(waiter.routeClass, waiter.client));
      } else {
        index += 1;
      }
    }
  }

  const acquire = async ({
    routeClass,
    client,
    waitMs,
    signal,
  }: AdmissionRequest): Promise<AdmissionLease | null> => {
    // Sample before another release changes the active counts. Waiting
    // counts exclude the refused request, even when it was queued.
    const refuse = (reason: AdmissionRefusal["reason"]) => {
      onRefusal({
        class: routeClass,
        reason,
        blockedBy: blocker(routeClass, client),
        classActive: classActive.get(routeClass) ?? 0,
        totalActive,
        classWaiting: waitingFor(routeClass),
        totalWaiting: waiters.length,
        capacity: capacityOf(routeClass),
        totalCapacity,
      });
      return null;
    };
    if (signal.aborted) {
      return refuse("aborted");
    }
    if (blocker(routeClass, client) === "none") {
      return grant(routeClass, client);
    }
    if (waitMs <= 0) {
      return refuse("no_wait");
    }
    if (waiters.length >= maxWaiters) {
      return refuse("queue_full");
    }
    if (waitingFor(routeClass) >= classMaxWaitersOf(routeClass)) {
      return refuse("class_queue_full");
    }
    const { promise, resolve } = Promise.withResolvers<AdmissionLease | null>();
    const waiter: Waiter = { routeClass, client, admit: resolve };
    const leaveQueue = (reason: "deadline" | "aborted") => {
      const index = waiters.indexOf(waiter);
      if (index !== -1) {
        waiters.splice(index, 1);
        resolve(refuse(reason));
      }
    };
    const abort = () => leaveQueue("aborted");
    const timer = setTimeout(() => leaveQueue("deadline"), waitMs);
    signal.addEventListener("abort", abort, { once: true });
    waiters.push(waiter);
    // Whichever way the wait ends, the other trigger must not fire later.
    try {
      return await promise;
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
    }
  };

  return { acquire };
};
