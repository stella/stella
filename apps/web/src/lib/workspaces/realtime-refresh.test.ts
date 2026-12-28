import {
  InfiniteQueryObserver,
  infiniteQueryOptions,
  MutationObserver,
  QueryClient,
  QueryObserver,
} from "@tanstack/react-query";
import type { QueryFunctionContext, QueryKey } from "@tanstack/react-query";
import { expect, spyOn, test } from "bun:test";

import { captureSessionQueryOwner } from "@/lib/account/auth-query-owner";
import { MEMBER_SESSION } from "@/lib/account/auth-session.test-fixtures";
import { sessionOptions } from "@/lib/auth-query-options";
import { detached } from "@/lib/detached";
import { LIVE_REFRESH_INTERVAL_MS } from "@/lib/workspaces/live-refresh-interval";
import {
  createRealtimeRefreshScheduler,
  SHOWN_AHEAD_LIMIT_MS,
} from "@/lib/workspaces/realtime-refresh";

const QUERY_KEY = ["realtime-refresh-test"] as const;

const deferred = <T>() => {
  let resolveDeferred!: (value: T) => void;
  let rejectDeferred!: (error: Error) => void;
  const promise = new Promise<T>((resolve, reject) => {
    resolveDeferred = resolve;
    rejectDeferred = reject;
  });
  return {
    promise,
    reject: rejectDeferred,
    resolve: resolveDeferred,
  };
};

const settle = async () => {
  await new Promise<void>((resolve) => {
    setImmediate(resolve);
  });
};

/** A clock that moves only when the test moves it. */
const createClock = () => {
  let time = 0;
  let timers: { at: number; callback: () => void }[] = [];
  return {
    now: () => time,
    schedule: (callback: () => void, delayMs: number) => {
      const timer = { at: time + delayMs, callback };
      timers.push(timer);
      return () => {
        timers = timers.filter((other) => other !== timer);
      };
    },
    armed: () => timers.length,
    advance: (ms: number) => {
      time += ms;
      const due = timers.filter(({ at }) => at <= time);
      timers = timers.filter(({ at }) => at > time);
      for (const timer of due) {
        timer.callback();
      }
    },
  };
};

const createHarness = () => {
  const clock = createClock();
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  const requests: ReturnType<typeof deferred<number>>[] = [];
  let aborts = 0;
  // The query function records requests and aborts for the assertions; the
  // records are instrumentation, not part of the query's identity.
  const queryFn = async ({ signal }: QueryFunctionContext) => {
    const request = deferred<number>();
    requests.push(request);
    signal.addEventListener("abort", () => {
      aborts += 1;
    });
    return await request.promise;
  };
  const observer = new QueryObserver(client, { queryKey: QUERY_KEY, queryFn });
  const unsubscribe = observer.subscribe(() => undefined);
  return {
    client,
    requests,
    clock,
    scheduler: createRealtimeRefreshScheduler(client, clock),
    aborts: () => aborts,
    /** A screen shows the list; returns how to leave it. */
    open: () => observer.subscribe(() => undefined),
    leave: unsubscribe,
    close: () => {
      unsubscribe();
      client.clear();
    },
  };
};

test("fifty realtime events queue one refresh without aborting the tree fetch", async () => {
  const harness = createHarness();
  expect(harness.requests).toHaveLength(1);
  for (let index = 0; index < 50; index += 1) {
    harness.scheduler.refresh(QUERY_KEY);
  }
  expect(harness.requests).toHaveLength(1);
  expect(harness.aborts()).toBe(0);

  harness.requests[0]?.resolve(1);
  await settle();
  expect(harness.requests).toHaveLength(2);
  harness.requests[1]?.resolve(2);
  await settle();

  expect(harness.requests).toHaveLength(2);
  expect(harness.aborts()).toBe(0);
  harness.close();
});

test("an event during the trailing fetch queues one more refresh after the interval", async () => {
  const harness = createHarness();
  harness.scheduler.refresh(QUERY_KEY);
  harness.requests[0]?.resolve(1);
  await settle();
  expect(harness.requests).toHaveLength(2);

  harness.scheduler.refresh(QUERY_KEY);
  harness.requests[1]?.resolve(2);
  await settle();
  harness.clock.advance(LIVE_REFRESH_INTERVAL_MS - 1);
  expect(harness.requests).toHaveLength(2);
  harness.clock.advance(1);
  expect(harness.requests).toHaveLength(3);
  harness.requests[2]?.resolve(3);
  await settle();
  expect(harness.aborts()).toBe(0);
  harness.close();
});

test("two hundred events over twenty seconds refresh once per interval, the last one included", async () => {
  const harness = createHarness();
  harness.requests[0]?.resolve(0);
  await settle();
  const eventGapMs = 100;
  const eventsPerInterval = LIVE_REFRESH_INTERVAL_MS / eventGapMs;
  const eventCount = 200;
  let answered = 1;
  let seen = 0;
  for (let event = 1; event <= eventCount; event += 1) {
    harness.scheduler.refresh(QUERY_KEY);
    for (; answered < harness.requests.length; answered += 1) {
      seen = event;
      harness.requests[answered]?.resolve(event);
    }
    await settle();
    harness.clock.advance(eventGapMs);
    for (; answered < harness.requests.length; answered += 1) {
      seen = event;
      harness.requests[answered]?.resolve(event);
    }
    await settle();
  }
  harness.clock.advance(LIVE_REFRESH_INTERVAL_MS);
  for (; answered < harness.requests.length; answered += 1) {
    seen = eventCount;
    harness.requests[answered]?.resolve(eventCount);
  }
  await settle();
  // The first event at once, then one refresh an interval.
  const refreshes = harness.requests.length - 1;
  expect(refreshes).toBeGreaterThanOrEqual(eventCount / eventsPerInterval);
  expect(refreshes).toBeLessThanOrEqual(eventCount / eventsPerInterval + 1);
  expect(seen).toBe(eventCount);
  expect(harness.client.getQueryData<number>(QUERY_KEY)).toBe(eventCount);
  expect(harness.clock.armed()).toBe(0);
  harness.close();
});

/** Reads once live and leaves a second refresh waiting for the interval. */
const createWaitingHarness = async () => {
  const harness = createHarness();
  harness.requests[0]?.resolve(1);
  await settle();
  harness.scheduler.refresh(QUERY_KEY);
  harness.requests[1]?.resolve(2);
  await settle();
  harness.scheduler.refresh(QUERY_KEY);
  expect(harness.requests).toHaveLength(2);
  expect(harness.clock.armed()).toBe(1);
  return harness;
};

test("a read held back after a running fetch is stale at once", async () => {
  const harness = createHarness();
  harness.requests[0]?.resolve(1);
  await settle();
  harness.scheduler.refresh(QUERY_KEY);
  harness.scheduler.refresh(QUERY_KEY);
  harness.requests[1]?.resolve(2);
  await settle();
  expect(harness.requests).toHaveLength(2);
  expect(harness.client.getQueryState(QUERY_KEY)?.isInvalidated).toBe(true);
  harness.clock.advance(LIVE_REFRESH_INTERVAL_MS);
  expect(harness.requests).toHaveLength(3);
  harness.requests[2]?.resolve(3);
  await settle();
  harness.close();
});

test("an exact and a prefix event for one read share its interval", async () => {
  const harness = createHarness();
  harness.requests[0]?.resolve(1);
  await settle();
  harness.scheduler.refresh(QUERY_KEY, undefined, { match: "exact" });
  harness.requests[1]?.resolve(2);
  await settle();
  harness.scheduler.refresh(QUERY_KEY.slice(0, 1));
  harness.scheduler.refresh(QUERY_KEY, undefined, { match: "exact" });
  await settle();
  expect(harness.requests).toHaveLength(2);
  harness.clock.advance(LIVE_REFRESH_INTERVAL_MS);
  expect(harness.requests).toHaveLength(3);
  harness.requests[2]?.resolve(3);
  await settle();
  harness.clock.advance(LIVE_REFRESH_INTERVAL_MS);
  expect(harness.requests).toHaveLength(3);
  harness.close();
});

test("a query that is gone takes its waiting refresh and timer along", async () => {
  const harness = await createWaitingHarness();
  harness.close();
  expect(harness.clock.armed()).toBe(0);
  harness.clock.advance(LIVE_REFRESH_INTERVAL_MS);
  expect(harness.requests).toHaveLength(2);
});

test("a screen that closed while its refresh waits requests nothing and stays stale", async () => {
  const harness = await createWaitingHarness();
  harness.leave();
  harness.clock.advance(LIVE_REFRESH_INTERVAL_MS);
  await settle();
  expect(harness.requests).toHaveLength(2);
  expect(harness.client.getQueryState(QUERY_KEY)?.isInvalidated).toBe(true);
  harness.close();
});

const OTHER_ORGANIZATION_SESSION = {
  ...MEMBER_SESSION,
  session: {
    ...MEMBER_SESSION.session,
    activeOrganizationId: "other-organization",
  },
} satisfies typeof MEMBER_SESSION;

for (const { name, sessions } of [
  { name: "another organization", sessions: [OTHER_ORGANIZATION_SESSION] },
  {
    name: "another organization and back",
    sessions: [OTHER_ORGANIZATION_SESSION, MEMBER_SESSION],
  },
]) {
  test(`switching to ${name} drops a waiting refresh and its timer`, async () => {
    const harness = createHarness();
    harness.client.setQueryData(sessionOptions.queryKey, MEMBER_SESSION);
    const owner = captureSessionQueryOwner(harness.client);
    expect(owner).toBeDefined();
    harness.requests[0]?.resolve(1);
    await settle();
    harness.scheduler.refresh(QUERY_KEY, undefined, { owner });
    harness.requests[1]?.resolve(2);
    await settle();
    harness.scheduler.refresh(QUERY_KEY, undefined, { owner });
    expect(harness.clock.armed()).toBe(1);

    for (const session of sessions) {
      harness.client.setQueryData(sessionOptions.queryKey, session);
    }
    expect(harness.clock.armed()).toBe(0);
    harness.clock.advance(LIVE_REFRESH_INTERVAL_MS);
    await settle();
    expect(harness.requests).toHaveLength(2);
    harness.close();
  });
}

test("a person's own save replaces the waiting refresh and starts the interval anew", async () => {
  const harness = await createWaitingHarness();
  harness.clock.advance(LIVE_REFRESH_INTERVAL_MS / 2);
  detached(
    harness.client.invalidateQueries({ queryKey: QUERY_KEY }),
    "test.own-save",
  );
  expect(harness.requests).toHaveLength(3);
  expect(harness.clock.armed()).toBe(0);
  harness.requests[2]?.resolve(3);
  await settle();
  harness.clock.advance(LIVE_REFRESH_INTERVAL_MS / 2);
  expect(harness.requests).toHaveLength(3);

  harness.scheduler.refresh(QUERY_KEY);
  expect(harness.requests).toHaveLength(3);
  harness.clock.advance(LIVE_REFRESH_INTERVAL_MS / 2);
  expect(harness.requests).toHaveLength(4);
  harness.requests[3]?.resolve(4);
  await settle();
  harness.close();
});

test("an immediate invalidation replaces the waiting refresh", async () => {
  const harness = await createWaitingHarness();
  const read = harness.scheduler.invalidateImmediately(QUERY_KEY);
  expect(harness.requests).toHaveLength(3);
  harness.requests[2]?.resolve(3);
  await read;
  harness.clock.advance(LIVE_REFRESH_INTERVAL_MS);
  expect(harness.requests).toHaveLength(3);
  expect(harness.clock.armed()).toBe(0);
  harness.close();
});

test("a read that replaces the waiting refresh and fails leaves it waiting", async () => {
  const harness = await createWaitingHarness();
  detached(
    harness.client.invalidateQueries({ queryKey: QUERY_KEY }),
    "test.own-save",
  );
  harness.requests[2]?.reject(new Error("fixture failure"));
  await settle();
  harness.clock.advance(LIVE_REFRESH_INTERVAL_MS);
  expect(harness.requests).toHaveLength(4);
  harness.requests[3]?.resolve(4);
  await settle();
  harness.close();
});

test("a failed fetch still releases its queued refresh", async () => {
  const harness = createHarness();
  harness.scheduler.refresh(QUERY_KEY);
  harness.requests[0]?.reject(new Error("fixture failure"));
  await settle();
  expect(harness.requests).toHaveLength(2);
  harness.requests[1]?.resolve(2);
  await settle();
  expect(harness.aborts()).toBe(0);
  harness.close();
});

test("an idle query refreshes immediately once", async () => {
  const harness = createHarness();
  harness.requests[0]?.resolve(1);
  await settle();
  harness.scheduler.refresh(QUERY_KEY);
  expect(harness.requests).toHaveLength(2);
  harness.requests[1]?.resolve(2);
  await settle();
  expect(harness.requests).toHaveLength(2);
  harness.close();
});

const createPagedNotificationsHarness = () => {
  const clock = createClock();
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  const requests: {
    pageParam: number;
    request: ReturnType<typeof deferred<string>>;
  }[] = [];
  const options = infiniteQueryOptions({
    queryKey: ["notifications", "organization-1", "user-1", "list"],
    initialPageParam: 0,
    queryFn: async ({ pageParam }) => {
      const request = deferred<string>();
      requests.push({ pageParam, request });
      return await request.promise;
    },
    getNextPageParam: (_lastPage, pages) => pages.length,
  });
  client.setQueryData(options.queryKey, {
    pages: [
      "notification page 1",
      "notification page 2",
      "notification page 3",
    ],
    pageParams: [0, 1, 2],
  });
  const observer = new InfiniteQueryObserver(client, options);
  const unsubscribe = observer.subscribe(() => undefined);
  const prepare = () => {
    client.setQueryData(options.queryKey, (cached) =>
      cached === undefined
        ? cached
        : {
            pages: cached.pages.slice(0, 1),
            pageParams: cached.pageParams.slice(0, 1),
          },
    );
  };
  return {
    client,
    close: () => {
      unsubscribe();
      client.clear();
    },
    observer,
    options,
    prepare,
    requests,
    clock,
    scheduler: createRealtimeRefreshScheduler(client, clock),
  };
};

test("an in-flight notification page settles before trimming and refreshing only the first page", async () => {
  const harness = createPagedNotificationsHarness();
  const nextPage = harness.observer.fetchNextPage();
  expect(harness.requests.map(({ pageParam }) => pageParam)).toEqual([3]);

  harness.scheduler.refresh(harness.options.queryKey, harness.prepare);
  expect(
    harness.client.getQueryData(harness.options.queryKey)?.pages,
  ).toHaveLength(3);

  harness.requests[0]?.request.resolve("notification page 4");
  await nextPage;
  await settle();
  expect(harness.requests.map(({ pageParam }) => pageParam)).toEqual([3, 0]);
  harness.requests[1]?.request.resolve("refreshed notification page 1");
  await settle();

  expect(harness.client.getQueryData(harness.options.queryKey)).toEqual({
    pages: ["refreshed notification page 1"],
    pageParams: [0],
  });
  harness.close();
});

test("an idle notification query trims and refreshes its first page once", async () => {
  const harness = createPagedNotificationsHarness();
  harness.scheduler.refresh(harness.options.queryKey, harness.prepare);

  expect(harness.requests.map(({ pageParam }) => pageParam)).toEqual([0]);
  expect(
    harness.client.getQueryData(harness.options.queryKey)?.pages,
  ).toHaveLength(1);
  harness.requests[0]?.request.resolve("refreshed notification page 1");
  await settle();

  expect(harness.requests).toHaveLength(1);
  expect(harness.client.getQueryData(harness.options.queryKey)).toEqual({
    pages: ["refreshed notification page 1"],
    pageParams: [0],
  });
  harness.close();
});

test("other queries' cache events leave a retained refresh unread until its own fetch settles", async () => {
  const harness = createHarness();
  harness.scheduler.refresh(QUERY_KEY);
  const lookups = spyOn(harness.client.getQueryCache(), "findAll");
  try {
    for (let index = 0; index < 50; index += 1) {
      harness.client.setQueryData(["unrelated", index], index);
    }
    await settle();
    expect(lookups).not.toHaveBeenCalled();
    expect(harness.requests).toHaveLength(1);

    harness.requests[0]?.resolve(1);
    await settle();
    expect(harness.requests).toHaveLength(2);
    harness.requests[1]?.resolve(2);
    await settle();
  } finally {
    lookups.mockRestore();
  }
  harness.close();
});

test("loading one more page does not stand in for a waiting refresh", async () => {
  const harness = createPagedNotificationsHarness();
  harness.scheduler.refresh(harness.options.queryKey);
  for (const page of [0, 1, 2]) {
    harness.requests[page]?.request.resolve(`refreshed page ${page + 1}`);
    await settle();
  }
  harness.scheduler.refresh(harness.options.queryKey);
  expect(harness.requests).toHaveLength(3);
  const nextPage = harness.observer.fetchNextPage();
  harness.requests[3]?.request.resolve("page 4");
  await nextPage;
  harness.clock.advance(LIVE_REFRESH_INTERVAL_MS);
  await settle();
  expect(harness.requests.map(({ pageParam }) => pageParam)).toEqual([
    0, 1, 2, 3, 0,
  ]);
  harness.close();
});

const SAVE_ANSWERS = [
  {
    outcome: "saved",
    settle: (answer: ReturnType<typeof deferred<undefined>>) => {
      answer.resolve(undefined);
    },
    status: "fulfilled",
  },
  {
    outcome: "refused",
    settle: (answer: ReturnType<typeof deferred<undefined>>) => {
      answer.reject(new TypeError("refused"));
    },
    status: "rejected",
  },
] as const;

for (const { outcome, settle: answerSave, status } of SAVE_ANSWERS) {
  test(`an event during a save leaves the shown value alone until the save is ${outcome}`, async () => {
    const harness = createHarness();
    harness.requests[0]?.resolve(1);
    await settle();
    const answer = deferred<undefined>();
    const save = new MutationObserver(harness.client, {
      meta: { showsAhead: [{ queryKey: QUERY_KEY }] },
      onMutate: async () => {
        await harness.client.cancelQueries({ queryKey: QUERY_KEY });
        harness.client.setQueryData(QUERY_KEY, 2);
        return { previous: 1 };
      },
      mutationFn: async () => await answer.promise,
      onError: () => {
        harness.client.setQueryData(QUERY_KEY, 1);
      },
    });
    const saving = Promise.allSettled([save.mutate()]);
    await settle();

    harness.scheduler.refresh(QUERY_KEY);
    harness.clock.advance(LIVE_REFRESH_INTERVAL_MS);
    await settle();
    expect(harness.requests).toHaveLength(1);
    expect(harness.client.getQueryData<number>(QUERY_KEY)).toBe(2);
    expect(harness.client.getQueryState(QUERY_KEY)?.isInvalidated).toBe(true);

    answerSave(answer);
    const [settled] = await saving;
    expect(settled.status).toBe(status);
    await settle();
    expect(harness.requests).toHaveLength(2);
    harness.requests[1]?.resolve(3);
    await settle();
    expect(harness.client.getQueryData<number>(QUERY_KEY)).toBe(3);
    harness.close();
  });
}

test("a save that shows nothing ahead holds no refresh back", async () => {
  const harness = createHarness();
  harness.requests[0]?.resolve(1);
  await settle();
  const answer = deferred<undefined>();
  const save = new MutationObserver(harness.client, {
    mutationFn: async () => await answer.promise,
  });
  const saving = save.mutate();
  await settle();
  harness.client.setQueryData(QUERY_KEY, 2);
  harness.scheduler.refresh(QUERY_KEY);
  expect(harness.requests).toHaveLength(2);
  answer.resolve(undefined);
  await saving;
  harness.close();
});

test("the refresh waits for every save the read shows, whichever is answered first", async () => {
  const harness = createHarness();
  harness.requests[0]?.resolve(1);
  await settle();
  const answers = [deferred<undefined>(), deferred<undefined>()] as const;
  const save = async (index: 0 | 1) => {
    await new MutationObserver(harness.client, {
      meta: { showsAhead: [{ queryKey: QUERY_KEY }] },
      onMutate: () => {
        harness.client.setQueryData(QUERY_KEY, index + 2);
        return { index };
      },
      mutationFn: async () => await answers[index].promise,
    }).mutate();
  };
  const first = save(0);
  await settle();
  const second = save(1);
  await settle();
  harness.scheduler.refresh(QUERY_KEY);
  answers[1].resolve(undefined);
  await second;
  await settle();
  expect(harness.requests).toHaveLength(1);
  answers[0].resolve(undefined);
  await first;
  await settle();
  expect(harness.requests).toHaveLength(2);
  harness.close();
});

test("a save whose first step returns nothing holds no other list back", async () => {
  const harness = createHarness();
  harness.requests[0]?.resolve(1);
  await settle();
  const answer = deferred<undefined>();
  // The shape of every `useIdempotentMutation` whose caller has no `onMutate`.
  const save = new MutationObserver(harness.client, {
    onMutate: async () => await Promise.resolve(undefined),
    mutationFn: async () => await answer.promise,
  });
  const saving = save.mutate();
  await settle();
  harness.client.setQueryData(QUERY_KEY, 2);
  harness.scheduler.refresh(QUERY_KEY);
  expect(harness.requests).toHaveLength(2);
  answer.resolve(undefined);
  await saving;
  harness.close();
});

test("overlapping saves of two lists let each list go on by itself", async () => {
  const harness = createHarness();
  harness.requests[0]?.resolve(1);
  await settle();
  const otherKey = ["realtime-refresh-test-other"] as const;
  const otherReads: ReturnType<typeof deferred<number>>[] = [];
  const closeOther = new QueryObserver(harness.client, {
    queryKey: otherKey,
    initialData: 1,
    queryFn: async () => {
      const request = deferred<number>();
      otherReads.push(request);
      return await request.promise;
    },
  }).subscribe(() => undefined);
  const prepared = deferred<undefined>();
  const answers = {
    first: deferred<undefined>(),
    second: deferred<undefined>(),
  };
  const first = new MutationObserver(harness.client, {
    meta: { showsAhead: [{ queryKey: QUERY_KEY }] },
    onMutate: async () => {
      await prepared.promise;
      harness.client.setQueryData(QUERY_KEY, 2);
    },
    mutationFn: async () => await answers.first.promise,
  }).mutate();
  await settle();
  // The other save shows its outcome while the first one still prepares.
  const second = new MutationObserver(harness.client, {
    meta: { showsAhead: [{ queryKey: otherKey }] },
    onMutate: () => {
      harness.client.setQueryData(otherKey, 2);
      return { previous: 1 };
    },
    mutationFn: async () => await answers.second.promise,
  }).mutate();
  await settle();
  prepared.resolve(undefined);
  await settle();
  harness.scheduler.refresh(QUERY_KEY);
  harness.scheduler.refresh(otherKey);
  expect(harness.requests).toHaveLength(1);
  expect(otherReads).toHaveLength(0);

  answers.second.resolve(undefined);
  await second;
  await settle();
  expect(otherReads).toHaveLength(1);
  expect(harness.requests).toHaveLength(1);

  answers.first.resolve(undefined);
  await first;
  await settle();
  expect(harness.requests).toHaveLength(2);
  closeOther();
  harness.close();
});

/** A list that shows a save the server does not answer. */
const createUnansweredSave = async () => {
  const harness = createHarness();
  harness.requests[0]?.resolve(1);
  await settle();
  const answer = deferred<undefined>();
  const save = new MutationObserver(harness.client, {
    meta: { showsAhead: [{ queryKey: QUERY_KEY }] },
    onMutate: () => {
      harness.client.setQueryData(QUERY_KEY, 2);
    },
    mutationFn: async () => await answer.promise,
    onError: () => {
      harness.client.setQueryData(QUERY_KEY, 1);
    },
  });
  const saving = Promise.allSettled([save.mutate()]);
  await settle();
  return { ...harness, answer, save, saving };
};

test("a save taken out of the cache lets its list go on", async () => {
  const harness = await createUnansweredSave();
  harness.scheduler.refresh(QUERY_KEY);
  expect(harness.requests).toHaveLength(1);
  harness.client.getMutationCache().clear();
  await settle();
  expect(harness.requests).toHaveLength(2);
  harness.answer.resolve(undefined);
  await harness.saving;
  harness.close();
});

test("a save without an answer holds its list back only so long", async () => {
  const harness = await createUnansweredSave();
  harness.scheduler.refresh(QUERY_KEY);
  harness.clock.advance(SHOWN_AHEAD_LIMIT_MS / 2);
  // A later event does not start the wait again.
  harness.scheduler.refresh(QUERY_KEY);
  harness.clock.advance(SHOWN_AHEAD_LIMIT_MS / 2 - 1);
  await settle();
  expect(harness.requests).toHaveLength(1);
  harness.clock.advance(1);
  await settle();
  expect(harness.requests).toHaveLength(2);
  expect(harness.clock.armed()).toBe(0);
  harness.answer.resolve(undefined);
  await harness.saving;
  harness.close();
});

test("the read after a reconnect waits for the save on its way", async () => {
  const harness = await createUnansweredSave();
  detached(
    harness.scheduler.invalidateImmediately(QUERY_KEY),
    "realtime-refresh.test",
  );
  await settle();
  expect(harness.requests).toHaveLength(1);
  expect(harness.client.getQueryData<number>(QUERY_KEY)).toBe(2);
  expect(harness.client.getQueryState(QUERY_KEY)?.isInvalidated).toBe(true);
  harness.answer.resolve(undefined);
  await harness.saving;
  await settle();
  expect(harness.requests).toHaveLength(2);
  harness.close();
});

test("the read after a reconnect waits no longer than any other", async () => {
  const harness = await createUnansweredSave();
  detached(
    harness.scheduler.invalidateImmediately(QUERY_KEY),
    "realtime-refresh.test",
  );
  await settle();
  expect(harness.requests).toHaveLength(1);
  harness.clock.advance(SHOWN_AHEAD_LIMIT_MS);
  await settle();
  expect(harness.requests).toHaveLength(2);
  harness.answer.resolve(undefined);
  await harness.saving;
  harness.close();
});

test("a save keeps its own list when its component moves on to another", async () => {
  const harness = await createUnansweredSave();
  harness.save.setOptions({
    ...harness.save.options,
    meta: { showsAhead: [{ queryKey: ["realtime-refresh-test-other"] }] },
  });
  harness.scheduler.refresh(QUERY_KEY);
  expect(harness.requests).toHaveLength(1);
  harness.answer.resolve(undefined);
  await harness.saving;
  await settle();
  expect(harness.requests).toHaveLength(2);
  harness.close();
});

test("a save that fails after its list was read ends with the server's value", async () => {
  const harness = await createUnansweredSave();
  harness.scheduler.refresh(QUERY_KEY);
  harness.clock.advance(SHOWN_AHEAD_LIMIT_MS);
  harness.requests[1]?.resolve(3);
  await settle();
  expect(harness.client.getQueryData<number>(QUERY_KEY)).toBe(3);

  harness.answer.reject(new TypeError("refused"));
  await harness.saving;
  harness.clock.advance(LIVE_REFRESH_INTERVAL_MS);
  await settle();
  expect(harness.requests).toHaveLength(3);
  harness.requests[2]?.resolve(3);
  await settle();
  expect(harness.client.getQueryData<number>(QUERY_KEY)).toBe(3);
  harness.close();
});

test("a save that lands after its list was read is read as well", async () => {
  const harness = await createUnansweredSave();
  harness.scheduler.refresh(QUERY_KEY);
  harness.clock.advance(SHOWN_AHEAD_LIMIT_MS);
  // The server still had the value from before the save.
  harness.requests[1]?.resolve(1);
  await settle();
  harness.answer.resolve(undefined);
  await harness.saving;
  harness.clock.advance(LIVE_REFRESH_INTERVAL_MS);
  await settle();
  expect(harness.requests).toHaveLength(3);
  harness.close();
});

test("a list already read past a save waits for it no more", async () => {
  const harness = await createUnansweredSave();
  harness.scheduler.refresh(QUERY_KEY);
  harness.clock.advance(SHOWN_AHEAD_LIMIT_MS);
  harness.requests[1]?.resolve(3);
  await settle();
  harness.clock.advance(LIVE_REFRESH_INTERVAL_MS);
  harness.scheduler.refresh(QUERY_KEY);
  await settle();
  expect(harness.requests).toHaveLength(3);
  harness.answer.resolve(undefined);
  await harness.saving;
  harness.close();
});

test("a refused save is read once, and not again if its component read it", async () => {
  const silent = await createUnansweredSave();
  silent.answer.reject(new TypeError("refused"));
  await silent.saving;
  await settle();
  expect(silent.requests).toHaveLength(2);
  silent.close();

  const harness = await createUnansweredSave();
  harness.save.setOptions({
    ...harness.save.options,
    onSettled: async () => {
      await harness.client.invalidateQueries({ queryKey: QUERY_KEY });
    },
  });
  harness.answer.reject(new TypeError("refused"));
  await settle();
  harness.requests[1]?.resolve(1);
  await harness.saving;
  harness.clock.advance(LIVE_REFRESH_INTERVAL_MS);
  await settle();
  expect(harness.requests).toHaveLength(2);
  harness.close();
});

test("a save that is answered in time is not read for that alone", async () => {
  const harness = await createUnansweredSave();
  harness.answer.resolve(undefined);
  await harness.saving;
  harness.clock.advance(LIVE_REFRESH_INTERVAL_MS);
  await settle();
  expect(harness.requests).toHaveLength(1);
  harness.close();
});

test("one reconnect after another does not extend the wait", async () => {
  const harness = await createUnansweredSave();
  const reconnect = async () => {
    detached(
      harness.scheduler.invalidateImmediately(QUERY_KEY),
      "realtime-refresh.test",
    );
    await settle();
  };
  await reconnect();
  harness.clock.advance(SHOWN_AHEAD_LIMIT_MS / 2);
  await reconnect();
  expect(harness.requests).toHaveLength(1);
  harness.clock.advance(SHOWN_AHEAD_LIMIT_MS / 2);
  await settle();
  expect(harness.requests).toHaveLength(2);
  harness.answer.resolve(undefined);
  await harness.saving;
  harness.close();
});

test("a read for one save that lands during the next is repeated after it", async () => {
  const harness = createHarness();
  harness.requests[0]?.resolve(1);
  await settle();
  const answers = [deferred<undefined>(), deferred<undefined>()] as const;
  const save = async (index: 0 | 1) =>
    await new MutationObserver(harness.client, {
      // Two quick picks are stored one after the other.
      scope: { id: "realtime-refresh-test" },
      meta: { showsAhead: [{ queryKey: QUERY_KEY }] },
      onMutate: () => {
        harness.client.setQueryData(QUERY_KEY, index + 2);
      },
      mutationFn: async () => await answers[index].promise,
      onError: async () => {
        await harness.client.invalidateQueries({ queryKey: QUERY_KEY });
      },
    }).mutate();
  const first = Promise.allSettled([save(0)]);
  await settle();
  const second = save(1);
  await settle();
  answers[0].reject(new TypeError("refused"));
  await settle();
  expect(harness.requests).toHaveLength(2);
  // The second pick is not stored yet.
  harness.requests[1]?.resolve(1);
  await first;
  await settle();
  expect(harness.client.getQueryData<number>(QUERY_KEY)).toBe(1);

  answers[1].resolve(undefined);
  await second;
  harness.clock.advance(LIVE_REFRESH_INTERVAL_MS);
  await settle();
  harness.requests.at(-1)?.resolve(3);
  await settle();
  expect(harness.client.getQueryData<number>(QUERY_KEY)).toBe(3);
  expect(harness.requests).toHaveLength(3);
  harness.close();
});

test.each([
  { name: "landed", isLanded: true },
  { name: "is under way", isLanded: false },
])(
  "a read begun before the answer is repeated once the save ends: it $name",
  async ({ isLanded }) => {
    const harness = await createUnansweredSave();
    detached(
      harness.client.invalidateQueries({ queryKey: QUERY_KEY }),
      "realtime-refresh.test",
    );
    await settle();
    if (isLanded) {
      harness.requests[1]?.resolve(1);
      await settle();
    }
    harness.answer.resolve(undefined);
    await harness.saving;
    harness.requests[1]?.resolve(1);
    await settle();
    harness.clock.advance(LIVE_REFRESH_INTERVAL_MS);
    await settle();
    expect(harness.requests).toHaveLength(3);
    harness.close();
  },
);

test.each([
  { name: "stored", isAwaited: true, isStored: true },
  { name: "stored", isAwaited: false, isStored: true },
  { name: "refused", isAwaited: true, isStored: false },
  { name: "refused", isAwaited: false, isStored: false },
])(
  "a $name save whose component reads its list again causes no other read (awaited: $isAwaited)",
  async ({ isAwaited, isStored }) => {
    const harness = await createUnansweredSave();
    // The list was read past the save as well.
    harness.scheduler.refresh(QUERY_KEY);
    harness.clock.advance(SHOWN_AHEAD_LIMIT_MS);
    harness.requests[1]?.resolve(1);
    await settle();
    harness.save.setOptions({
      ...harness.save.options,
      onSettled: async () => {
        const read = harness.client.invalidateQueries({ queryKey: QUERY_KEY });
        if (isAwaited) {
          await read;
        } else {
          detached(read, "realtime-refresh.test");
        }
      },
    });
    if (isStored) {
      harness.answer.resolve(undefined);
    } else {
      harness.answer.reject(new TypeError("refused"));
    }
    await settle();
    harness.requests[2]?.resolve(2);
    await harness.saving;
    harness.clock.advance(LIVE_REFRESH_INTERVAL_MS);
    await settle();
    expect(harness.requests).toHaveLength(3);
    harness.close();
  },
);

const PAGED_KEY = ["realtime-refresh-test-paged"] as const;
/** What the page after the first holds; no save touches it. */
const SECOND_PAGE = 0;
const BEFORE_SAVE = 1;
const AFTER_SAVE = 2;
/** What a colleague adds, which only a read after it can show. */
const COLLEAGUE_CHANGE = 10;

type ReadKind = "whole" | "one more page";
type ReadEnd = "lands" | "is cancelled" | "fails";
/**
 * Where a save stands. `answered`: the server answered, and the steps of the
 * component that saved are still running.
 */
type SaveStep = "not sent" | "pending" | "answered" | "ended";
const SAVE_STEPS: SaveStep[] = ["not sent", "pending", "answered", "ended"];
type ReadCourse = {
  kind: ReadKind;
  begins: SaveStep;
  finishes: SaveStep;
  end: ReadEnd;
};
type SaveCourse = {
  isStored: boolean;
  /** A live event names the list while the save is pending. */
  isAnnounced: boolean;
  read: ReadCourse | undefined;
};

const READ_KINDS: ReadKind[] = ["whole", "one more page"];
const READ_ENDS: ReadEnd[] = ["lands", "is cancelled", "fails"];
const READ_COURSES: ReadCourse[] = READ_KINDS.flatMap((kind) =>
  SAVE_STEPS.slice(0, -1).flatMap((begins) =>
    SAVE_STEPS.slice(Math.max(1, SAVE_STEPS.indexOf(begins))).flatMap(
      (finishes) => READ_ENDS.map((end) => ({ kind, begins, finishes, end })),
    ),
  ),
);
const SAVE_COURSES: SaveCourse[] = [true, false].flatMap((isStored) =>
  [true, false].flatMap((isAnnounced) =>
    [undefined, ...READ_COURSES].map((read) => ({
      isStored,
      isAnnounced,
      read,
    })),
  ),
);

/**
 * Whether the list must be read once more after the save: it may show
 * something the server does not have.
 */
const needsAnotherRead = ({
  isStored,
  isAnnounced,
  read,
}: SaveCourse): boolean => {
  if (read === undefined) {
    return isAnnounced || !isStored;
  }
  if (read.kind === "whole" && read.begins === "answered") {
    // It answers with the outcome, unless it never does.
    return (isAnnounced || !isStored) && read.end !== "lands";
  }
  if (isAnnounced || !isStored) {
    return true;
  }
  // A page read that began with the save's value keeps it.
  const isHarmless =
    read.kind === "one more page" && read.begins !== "not sent";
  // One still under way when the save ends may land later.
  const mayLand = read.end === "lands" || read.finishes === "ended";
  return !isHarmless && mayLand;
};

/** A list of two pages whose first holds what a save changes. */
const createPagedHarness = async () => {
  const clock = createClock();
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  const server = { value: BEFORE_SAVE, added: 0, reads: 0, isHeld: false };
  let held: ReturnType<typeof deferred<undefined>>[] = [];
  // The records are instrumentation, not part of the query's identity.
  const queryFn = async ({
    pageParam,
  }: QueryFunctionContext<QueryKey, number>) => {
    // The server answers with what it had when the request came.
    const answer = pageParam === 0 ? server.value + server.added : SECOND_PAGE;
    if (pageParam === 0) {
      server.reads += 1;
    }
    if (server.isHeld) {
      const request = deferred<undefined>();
      held.push(request);
      await request.promise;
    }
    return answer;
  };
  const options = infiniteQueryOptions({
    queryKey: PAGED_KEY,
    queryFn,
    initialPageParam: 0,
    getNextPageParam: (_last, pages) => pages.length,
  });
  const observer = new InfiniteQueryObserver(client, options);
  const unsubscribe = observer.subscribe(() => undefined);
  await settle();
  await observer.fetchNextPage();
  const scheduler = createRealtimeRefreshScheduler(client, clock);
  const release = async (error?: Error) => {
    server.isHeld = false;
    for (const request of held) {
      if (error === undefined) {
        request.resolve(undefined);
      } else {
        request.reject(error);
      }
    }
    held = [];
    await settle();
  };
  return {
    client,
    server,
    write: (value: number) => {
      client.setQueryData(options.queryKey, (data) =>
        data === undefined
          ? data
          : { ...data, pages: [value, ...data.pages.slice(1)] },
      );
    },
    /** What the server has now, on every page the list shows. */
    stored: () => [server.value + server.added, SECOND_PAGE],
    announce: () => {
      server.added = COLLEAGUE_CHANGE;
      scheduler.refresh(PAGED_KEY);
    },
    begin: async (kind: ReadKind) => {
      server.isHeld = true;
      detached(
        kind === "whole" ? observer.refetch() : observer.fetchNextPage(),
        "realtime-refresh.test",
      );
      await settle();
      server.isHeld = false;
    },
    finish: async (end: ReadEnd) => {
      if (end === "is cancelled") {
        await client.cancelQueries({ queryKey: PAGED_KEY });
      }
      await release(end === "fails" ? new TypeError("no answer") : undefined);
    },
    rest: async () => {
      clock.advance(LIVE_REFRESH_INTERVAL_MS);
      await settle();
    },
    shown: () => client.getQueryData(options.queryKey)?.pages.slice(0, 2),
    close: () => {
      unsubscribe();
      client.clear();
    },
  };
};
type PagedHarness = Awaited<ReturnType<typeof createPagedHarness>>;

/** Walks a save through its steps, with something done at each of them. */
const walkSave = async (
  harness: PagedHarness,
  isStored: boolean,
  atStep: (step: SaveStep) => Promise<void>,
) => {
  const answer = deferred<undefined>();
  const steps = deferred<undefined>();
  await atStep("not sent");
  const saving = Promise.allSettled([
    new MutationObserver(harness.client, {
      meta: { showsAhead: [{ queryKey: PAGED_KEY }] },
      onMutate: () => {
        harness.write(AFTER_SAVE);
      },
      mutationFn: async () => await answer.promise,
      onError: () => {
        harness.write(BEFORE_SAVE);
      },
      onSettled: async () => {
        await steps.promise;
      },
    }).mutate(),
  ]);
  await settle();
  await atStep("pending");
  if (isStored) {
    harness.server.value = AFTER_SAVE;
    answer.resolve(undefined);
  } else {
    harness.server.added = COLLEAGUE_CHANGE;
    answer.reject(new TypeError("refused"));
  }
  await settle();
  await atStep("answered");
  steps.resolve(undefined);
  await saving;
  await settle();
  await atStep("ended");
};

test("a list shows what the server has after a save, whatever read of it was under way", async () => {
  const outcomes = await Promise.all(
    SAVE_COURSES.map(async (course) => {
      const { isStored, isAnnounced, read } = course;
      const harness = await createPagedHarness();
      const before = harness.server.reads;
      await walkSave(harness, isStored, async (step) => {
        if (isAnnounced && step === "pending") {
          harness.announce();
        }
        if (read?.begins === step) {
          await harness.begin(read.kind);
        }
        if (read?.finishes === step) {
          await harness.finish(read.end);
        }
      });
      await harness.rest();
      const own = read?.kind === "whole" ? 1 : 0;
      const outcome = {
        course,
        shown: harness.shown(),
        stored: harness.stored(),
        reads: harness.server.reads - before - own,
      };
      harness.close();
      return outcome;
    }),
  );
  expect(outcomes).toEqual(
    outcomes.map(({ course, stored }) => ({
      course,
      shown: stored,
      stored,
      reads: needsAnotherRead(course) ? 1 : 0,
    })),
  );
  expect(new Set(outcomes.map(({ stored }) => stored.at(0)))).toEqual(
    new Set([
      AFTER_SAVE,
      AFTER_SAVE + COLLEAGUE_CHANGE,
      BEFORE_SAVE + COLLEAGUE_CHANGE,
    ]),
  );
});

test.each(
  [true, false].flatMap((isStored) =>
    READ_KINDS.map((kind) => ({ isStored, kind })),
  ),
)(
  "a component that reads its list after the answer replaces a read of $kind under way (stored: $isStored)",
  async ({ isStored, kind }) => {
    const harness = await createPagedHarness();
    await walkSave(harness, isStored, async (step) => {
      if (step === "pending") {
        await harness.begin(kind);
      }
      if (step === "answered") {
        const before = harness.server.reads;
        await harness.client.invalidateQueries({ queryKey: PAGED_KEY });
        expect(harness.server.reads - before).toBe(1);
      }
    });
    const before = harness.server.reads;
    await harness.rest();
    expect(harness.server.reads).toBe(before);
    expect(harness.shown()).toEqual(harness.stored());
    harness.close();
  },
);

test("the callbacks of a mutation cache are replaced once", () => {
  const client = new QueryClient();
  createRealtimeRefreshScheduler(client);
  const { config } = client.getMutationCache();
  createRealtimeRefreshScheduler(client);
  expect(client.getMutationCache().config).toBe(config);
});

test("a list that nobody looks at when its save is refused is read when it comes back", async () => {
  const harness = await createUnansweredSave();
  harness.leave();
  harness.answer.reject(new TypeError("refused"));
  await harness.saving;
  harness.clock.advance(LIVE_REFRESH_INTERVAL_MS);
  await settle();
  expect(harness.requests).toHaveLength(1);

  const leave = harness.open();
  await settle();
  expect(harness.requests).toHaveLength(2);
  harness.requests[1]?.resolve(3);
  await settle();
  harness.clock.advance(LIVE_REFRESH_INTERVAL_MS);
  await settle();
  expect(harness.client.getQueryData<number>(QUERY_KEY)).toBe(3);
  expect(harness.requests).toHaveLength(2);
  leave();
  harness.close();
});

test.each([
  { name: "stays", session: MEMBER_SESSION, reads: 1 },
  { name: "signs out", session: null, reads: 0 },
])(
  "a refused save reads its list $reads times if the person who sent it $name",
  async ({ session, reads }) => {
    const harness = createHarness();
    harness.client.setQueryData(sessionOptions.queryKey, MEMBER_SESSION);
    harness.requests[0]?.resolve(1);
    await settle();
    const answer = deferred<undefined>();
    const saving = Promise.allSettled([
      new MutationObserver(harness.client, {
        meta: { showsAhead: [{ queryKey: QUERY_KEY }] },
        onMutate: () => {
          harness.client.setQueryData(QUERY_KEY, 2);
        },
        mutationFn: async () => await answer.promise,
      }).mutate(),
    ]);
    await settle();
    harness.client.setQueryData(sessionOptions.queryKey, session);
    answer.reject(new TypeError("refused"));
    await saving;
    await settle();
    expect(harness.requests).toHaveLength(1 + reads);
    expect(harness.clock.armed()).toBe(0);
    harness.close();
  },
);

test("a scheduler that starts late follows only the saves still under way", async () => {
  const client = new QueryClient();
  const save = async (answer: Promise<undefined>) => {
    await new MutationObserver(client, {
      meta: { showsAhead: [{ queryKey: QUERY_KEY }] },
      onMutate: () => {
        client.setQueryData(QUERY_KEY, 2);
      },
      mutationFn: async () => await answer,
    }).mutate();
  };
  let reads = 0;
  // The count is instrumentation, not part of the query's identity.
  const queryFn = () => {
    reads += 1;
    return 3;
  };
  const close = new QueryObserver(client, {
    queryKey: QUERY_KEY,
    initialData: 1,
    staleTime: Infinity,
    queryFn,
  }).subscribe(() => undefined);
  await Promise.allSettled([save(Promise.reject(new TypeError("refused")))]);
  createRealtimeRefreshScheduler(client, createClock());
  client.getMutationCache().clear();
  await settle();
  expect(reads).toBe(0);
  close();
  client.clear();
});
