import { GlobalRegistrator } from "@happy-dom/global-registrator";
import {
  afterAll,
  afterEach,
  beforeEach,
  expect,
  jest,
  mock,
  spyOn,
  test,
} from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";
import { restoreRealTimers } from "@stll/property-testing/fake-timers";

GlobalRegistrator.register({ url: "http://localhost:3000/first" });

const { connectOpenPage, holdStepUntilAnswered } =
  await import("@/lib/account/held-step");
const { QueryClient } = await import("@tanstack/react-query");
const { offerNoticePlace, pageNotices } =
  await import("@/lib/account/page-notices");
const { askAgainAfterWait } = await import("@/lib/account/page-leave-check");
const { APIError } = await import("@/lib/errors/api");

afterAll(async () => {
  await unregisterDomEnvironment();
});

const failure = (status: number) =>
  new APIError({ message: "Not now", rawMessage: undefined, status });

let leave: () => void;
let random: ReturnType<typeof spyOn<Math, "random">>;
beforeEach(() => {
  jest.useFakeTimers();
  // The pauses differ by chance: here the first one is always 3 s.
  random = spyOn(Math, "random").mockReturnValue(0.5);
  leave = offerNoticePlace();
});
afterEach(() => {
  leave();
  mock.restore();
  restoreRealTimers();
  pageNotices.setState(pageNotices.getInitialState(), true);
});

const settle = async () => {
  for (let turn = 0; turn < 20; turn += 1) {
    await Promise.resolve();
  }
};

/** A check whose answers are given one by one. */
const openStep = (answers: readonly (() => Promise<string>)[]) => {
  const controller = new AbortController();
  let asked = 0;
  const step = holdStepUntilAnswered(async () => {
    const answer = answers.at(Math.min(asked, answers.length - 1));
    asked += 1;
    return (await answer?.()) ?? "";
  }, controller.signal);
  const outcome = Promise.allSettled([step]).then(([settled]) => settled);
  return { controller, outcome, asked: () => asked };
};
const refuse = (status: number) => async () =>
  await Promise.reject(failure(status));
const never = async () => await Promise.withResolvers<string>().promise;

test.each([401, 403, 404, 429])(
  "an answer of %p ends the step at once",
  async (status) => {
    const { outcome, asked } = openStep([refuse(status)]);
    expect(await outcome).toMatchObject({
      status: "rejected",
      reason: { status },
    });
    expect(asked()).toBe(1);
    expect(pageNotices.getState().step).toBeNull();
  },
);

test.each([
  {
    how: "ran out of time",
    error: new DOMException("Fetch timed out", "TimeoutError"),
  },
  { how: "never left", error: new TypeError("Failed to fetch") },
  { how: "met a server error", error: failure(500) },
  { how: "has no status", error: failure(0) },
])("a check that $how is no answer", async ({ error }) => {
  const { controller, outcome, asked } = openStep([
    async () => await Promise.reject(error),
  ]);
  await settle();
  expect(asked()).toBe(1);
  expect(pageNotices.getState().step?.action).toBeDefined();
  controller.abort();
  await outcome;
});

test("a slow check says that it waits, and the notice goes with its answer", async () => {
  const answer = Promise.withResolvers<string>();
  const { outcome } = openStep([async () => await answer.promise]);
  await settle();
  expect(pageNotices.getState().step).toBeNull();
  jest.advanceTimersByTime(2000);
  expect(pageNotices.getState().step).not.toBeNull();
  answer.resolve("in");
  expect(await outcome).toEqual({ status: "fulfilled", value: "in" });
  expect(pageNotices.getState().step).toBeNull();
});

test("the step of somebody who types nothing goes on without a click", async () => {
  let asked = 0;
  const { outcome } = openStep([
    async () => {
      asked += 1;
      return await (asked === 1 ? refuse(503)() : Promise.resolve("in"));
    },
  ]);
  await settle();
  expect(pageNotices.getState().step).not.toBeNull();
  jest.advanceTimersByTime(60_000);
  expect(await outcome).toEqual({ status: "fulfilled", value: "in" });
  expect(pageNotices.getState().step).toBeNull();
});

test("somebody who typed meanwhile opens the page themselves, after a new check", async () => {
  let asked = 0;
  const { outcome } = openStep([
    async () => {
      asked += 1;
      return await (asked === 1
        ? refuse(503)()
        : Promise.resolve(`answer ${asked}`));
    },
  ]);
  await settle();
  document.body.dispatchEvent(new Event("input", { bubbles: true }));
  jest.advanceTimersByTime(60_000);
  await settle();
  expect(asked).toBe(2);
  pageNotices.getState().step?.action?.onClick();
  expect(await outcome).toEqual({ status: "fulfilled", value: "answer 3" });
});

test("who agreed to leave for the first of two checks is not asked for the second", async () => {
  let questions = 0;
  connectOpenPage({
    isLeft: () => true,
    holdsWork: () => true,
    askToLeave: async () => {
      questions += 1;
      return await Promise.resolve(true);
    },
  });
  const { signal } = new AbortController();
  const waitOnce = async () => {
    let asked = 0;
    return await holdStepUntilAnswered(async () => {
      asked += 1;
      return await (asked === 1 ? refuse(503)() : Promise.resolve("in"));
    }, signal);
  };
  try {
    const first = waitOnce();
    await settle();
    jest.advanceTimersByTime(60_000);
    await settle();
    pageNotices.getState().step?.action?.onClick();
    expect(await first).toBe("in");

    const second = waitOnce();
    await settle();
    jest.advanceTimersByTime(60_000);
    expect(await second).toBe("in");
    expect(questions).toBe(1);
  } finally {
    connectOpenPage({
      isLeft: () => true,
      holdsWork: () => false,
      askToLeave: async () => await Promise.resolve(true),
    });
  }
});

test("five attempts run by themselves, then only the person's own", async () => {
  const { controller, outcome, asked } = openStep([refuse(503)]);
  for (let attempt = 1; attempt <= 6; attempt += 1) {
    await settle();
    expect(asked()).toBe(attempt);
    jest.advanceTimersByTime(60_000);
  }
  await settle();
  expect(asked()).toBe(6);
  pageNotices.getState().step?.action?.onClick();
  await settle();
  expect(asked()).toBe(7);
  controller.abort();
  await outcome;
});

test.each([
  { when: "before its first answer", answers: [never] },
  { when: "between two attempts", answers: [refuse(503)] },
])("another step takes the notice away $when", async ({ answers }) => {
  const { controller, asked } = openStep(answers);
  await settle();
  jest.advanceTimersByTime(2000);
  await settle();
  expect(pageNotices.getState().step).not.toBeNull();
  controller.abort();
  await settle();
  jest.advanceTimersByTime(20_000);
  await settle();
  expect(pageNotices.getState().step).toBeNull();
  expect(asked()).toBe(1);
});

test("a step replaced before it began asks nothing and leaves no notice", async () => {
  let asked = 0;
  const step = holdStepUntilAnswered(async () => {
    asked += 1;
    return await Promise.resolve("in");
  }, AbortSignal.abort());
  const [settled] = await Promise.allSettled([step]);
  expect(settled.status).toBe("rejected");
  jest.advanceTimersByTime(60_000);
  expect(asked).toBe(0);
  expect(pageNotices.getState().step).toBeNull();
});

test("a step replaced at any moment around its answer leaves no notice", async () => {
  const left: number[] = [];
  for (let moment = 0; moment < 20; moment += 1) {
    const late = Promise.withResolvers<string>();
    const { controller, outcome } = openStep([async () => await late.promise]);
    document.body.dispatchEvent(new Event("input", { bubbles: true }));
    jest.advanceTimersByTime(2000);
    late.resolve("in");
    for (let turn = 0; turn < moment; turn += 1) {
      await Promise.resolve();
    }
    controller.abort();
    await settle();
    if (pageNotices.getState().step !== null) {
      left.push(moment);
      pageNotices.getState().step?.action?.onClick();
    }
    await outcome;
  }
  expect(left).toEqual([]);
});

const locationOf = (pathname: string) => ({
  external: false,
  hash: "",
  href: pathname,
  pathname,
  publicHref: pathname,
  search: {},
  searchStr: "",
  state: { __TSR_index: 0 },
});

test("a step replaced while one editor decides does not ask the next editor", async () => {
  const first = Promise.withResolvers<boolean>();
  const asked: string[] = [];
  const queryClient = new QueryClient();
  askAgainAfterWait(
    {
      history: {
        _getBlockers: () => [
          {
            blockerFn: async () => {
              asked.push("first");
              return await first.promise;
            },
          },
          {
            blockerFn: () => {
              asked.push("second");
              return false;
            },
          },
        ],
      },
      latestLocation: locationOf("/next"),
      state: { resolvedLocation: locationOf("/first") },
    },
    queryClient,
  );
  try {
    const { controller, outcome } = openStep([
      refuse(503),
      async () => await Promise.resolve("in"),
    ]);
    await settle();
    document.body.dispatchEvent(new Event("input", { bubbles: true }));
    jest.advanceTimersByTime(60_000);
    await settle();
    pageNotices.getState().step?.action?.onClick();
    await settle();
    expect(asked).toEqual(["first"]);

    controller.abort();
    first.resolve(false);
    expect((await outcome).status).toBe("rejected");
    expect(asked).toEqual(["first"]);
  } finally {
    connectOpenPage({
      isLeft: () => true,
      holdsWork: () => false,
      askToLeave: async () => await Promise.resolve(true),
    });
    queryClient.clear();
  }
});

test("where no page is on screen the failure goes to the error page", async () => {
  leave();
  const { outcome, asked } = openStep([refuse(503)]);
  expect(await outcome).toMatchObject({ status: "rejected" });
  expect(asked()).toBe(1);
  leave = offerNoticePlace();
});

test.each([
  { person: "one", share: 0, pause: 1500 },
  { person: "another", share: 1, pause: 4500 },
])("$person asks again after $pause ms", async ({ share, pause }) => {
  random.mockReturnValue(share);
  const { controller, outcome, asked } = openStep([refuse(503)]);
  await settle();
  jest.advanceTimersByTime(pause - 1);
  await settle();
  expect(asked()).toBe(1);
  jest.advanceTimersByTime(1);
  await settle();
  expect(asked()).toBe(2);
  controller.abort();
  await outcome;
});
