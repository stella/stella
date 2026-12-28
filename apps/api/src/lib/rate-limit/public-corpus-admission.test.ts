import { describe, expect, test } from "bun:test";

import {
  type AdmissionClass,
  type AdmissionRefusal,
  createPublicCorpusAdmission,
} from "./public-corpus-admission";

const createAdmission = ({
  classCapacity = 2,
  totalCapacity = 2,
  maxWaiters = 8,
  sitemapMaxWaiters = maxWaiters,
}: {
  classCapacity?: number;
  totalCapacity?: number;
  maxWaiters?: number;
  sitemapMaxWaiters?: number;
} = {}) => {
  const refusals: AdmissionRefusal[] = [];
  const admission = createPublicCorpusAdmission({
    onRefusal: (refusal) => {
      refusals.push(refusal);
    },
    capacityOf: () => classCapacity,
    totalCapacity,
    maxWaiters,
    classMaxWaitersOf: (routeClass) =>
      routeClass === "sitemap" ? sitemapMaxWaiters : maxWaiters,
  });
  return { ...admission, refusals };
};

const ask = async (
  admission: ReturnType<typeof createAdmission>,
  client: string,
  {
    routeClass = "search",
    waitMs = 1000,
    signal = new AbortController().signal,
  }: {
    routeClass?: AdmissionClass;
    waitMs?: number;
    signal?: AbortSignal;
  } = {},
) => await admission.acquire({ routeClass, client, waitMs, signal });

const flushMicrotasks = async (): Promise<void> => {
  for (let turn = 0; turn < 20; turn += 1) {
    await Promise.resolve();
  }
};

const settled = async <T>(promise: Promise<T>) => {
  const marker = Symbol("pending");
  const result = await Promise.race([
    promise,
    flushMicrotasks().then(() => marker),
  ]);
  return result === marker ? "pending" : result;
};

describe("public corpus admission", () => {
  test("a client's own slot can block it while capacity remains", async () => {
    const admission = createAdmission();
    const holder = await ask(admission, "private-client");
    const refused = ask(admission, "private-client", { waitMs: 0 });
    holder?.();
    expect(await refused).toBeNull();
    expect(admission.refusals).toEqual([
      {
        class: "search",
        reason: "no_wait",
        blockedBy: "client",
        capacity: 2,
        totalCapacity: 2,
        classActive: 1,
        totalActive: 1,
        classWaiting: 0,
        totalWaiting: 0,
      },
    ]);
  });

  test("a waiting request is admitted when a slot is released", async () => {
    const admission = createAdmission({ classCapacity: 1, totalCapacity: 1 });
    const first = await ask(admission, "a");
    expect(first).not.toBeNull();
    const second = ask(admission, "b");
    expect(await settled(second)).toBe("pending");
    first?.();
    expect(await second).toBeInstanceOf(Function);
  });

  test("one client's search and facets queue behind each other instead of failing", async () => {
    const admission = createAdmission({ classCapacity: 1, totalCapacity: 1 });
    const search = await ask(admission, "page");
    const facets = ask(admission, "page", { routeClass: "aggregate" });
    expect(await settled(facets)).toBe("pending");
    search?.();
    expect(await facets).toBeInstanceOf(Function);
  });

  test("a client holds at most one slot per class while others get theirs", async () => {
    const admission = createAdmission({ classCapacity: 2, totalCapacity: 2 });
    const crawlerFirst = await ask(admission, "crawler");
    const crawlerSecond = ask(admission, "crawler");
    expect(await settled(crawlerSecond)).toBe("pending");
    // The free slot goes to the next client, not to the crawler's second request.
    expect(await ask(admission, "reader", { waitMs: 0 })).not.toBeNull();
    crawlerFirst?.();
    expect(await crawlerSecond).toBeInstanceOf(Function);
  });

  test("waiters are admitted in arrival order when they fit", async () => {
    const admission = createAdmission({ classCapacity: 1, totalCapacity: 1 });
    const holder = await ask(admission, "holder");
    const order: string[] = [];
    const waiters = ["x", "y", "z"].map(async (client) => {
      const lease = await ask(admission, client);
      order.push(client);
      return lease;
    });
    holder?.();
    for (const waiter of waiters) {
      (await waiter)?.();
    }
    expect(order).toEqual(["x", "y", "z"]);
  });

  test("the wait deadline refuses and leaves no slot or queue entry behind", async () => {
    const admission = createAdmission({ classCapacity: 1 });
    const holder = await ask(admission, "a");
    expect(await ask(admission, "b", { waitMs: 5 })).toBeNull();
    expect(admission.refusals).toMatchObject([
      { reason: "deadline", blockedBy: "class", totalWaiting: 0 },
    ]);
    holder?.();
    expect(await ask(admission, "c", { waitMs: 0 })).not.toBeNull();
  });

  test("zero wait refuses at once when no slot is free", async () => {
    const admission = createAdmission({ classCapacity: 1, totalCapacity: 1 });
    await ask(admission, "a");
    expect(await settled(ask(admission, "b", { waitMs: 0 }))).toBeNull();
  });

  test("an abort while waiting refuses and frees the queue entry", async () => {
    const admission = createAdmission({
      classCapacity: 1,
      totalCapacity: 1,
      maxWaiters: 1,
    });
    const holder = await ask(admission, "a");
    const cancellation = new AbortController();
    const aborted = ask(admission, "b", { signal: cancellation.signal });
    cancellation.abort();
    expect(await aborted).toBeNull();
    expect(admission.refusals).toMatchObject([
      { reason: "aborted", totalWaiting: 0 },
    ]);
    // The queue has room again, and the aborted request never takes the slot.
    const next = ask(admission, "c");
    holder?.();
    expect(await next).toBeInstanceOf(Function);
  });

  test("an already aborted request is refused without waiting", async () => {
    const admission = createAdmission();
    const cancellation = new AbortController();
    cancellation.abort();
    expect(
      await ask(admission, "a", { signal: cancellation.signal }),
    ).toBeNull();
    expect(admission.refusals).toMatchObject([
      { reason: "aborted", blockedBy: "none", totalActive: 0 },
    ]);
  });

  test("a disconnect after a waiting request wins a slot records no refusal", async () => {
    const admission = createAdmission({ totalCapacity: 1 });
    const holder = await ask(admission, "holder");
    const cancellation = new AbortController();
    const next = ask(admission, "next", { signal: cancellation.signal });
    holder?.();
    cancellation.abort();
    const lease = await next;
    expect(lease).toBeInstanceOf(Function);
    expect(admission.refusals).toEqual([]);
    lease?.();
  });

  test("a full queue refuses at once", async () => {
    const admission = createAdmission({
      classCapacity: 1,
      totalCapacity: 1,
      maxWaiters: 1,
    });
    await ask(admission, "a");
    const queued = ask(admission, "b");
    expect(await settled(ask(admission, "c"))).toBeNull();
    expect(admission.refusals).toMatchObject([
      { reason: "queue_full", classWaiting: 1, totalWaiting: 1 },
    ]);
    expect(await settled(queued)).toBe("pending");
  });

  test("sitemap waiters filling their share leave the queue to a search", async () => {
    const admission = createAdmission({
      classCapacity: 1,
      totalCapacity: 1,
      maxWaiters: 4,
      sitemapMaxWaiters: 2,
    });
    await ask(admission, "page");
    const sitemaps = ["crawler-1", "crawler-2"].map(
      async (client) => await ask(admission, client, { routeClass: "sitemap" }),
    );
    expect(
      await settled(ask(admission, "crawler-3", { routeClass: "sitemap" })),
    ).toBeNull();
    expect(admission.refusals).toMatchObject([
      {
        class: "sitemap",
        reason: "class_queue_full",
        blockedBy: "total",
        classWaiting: 2,
        totalWaiting: 2,
      },
    ]);
    const search = ask(admission, "reader");
    expect(await settled(search)).toBe("pending");
    for (const sitemap of sitemaps) {
      expect(await settled(sitemap)).toBe("pending");
    }
  });

  test("the total cap binds across classes", async () => {
    const admission = createAdmission({ classCapacity: 2, totalCapacity: 1 });
    await ask(admission, "a");
    expect(
      await ask(admission, "b", { routeClass: "aggregate", waitMs: 0 }),
    ).toBeNull();
    expect(admission.refusals).toMatchObject([
      { blockedBy: "total", classActive: 0, totalActive: 1 },
    ]);
  });

  test("releasing a lease twice frees one slot only", async () => {
    const admission = createAdmission({ classCapacity: 1, totalCapacity: 1 });
    const holder = await ask(admission, "a");
    holder?.();
    holder?.();
    expect(await ask(admission, "b", { waitMs: 0 })).not.toBeNull();
    expect(await ask(admission, "c", { waitMs: 0 })).toBeNull();
  });
});
