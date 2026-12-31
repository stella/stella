import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { MutationObserver, onlineManager } from "@tanstack/react-query";
import { plugin } from "bun";
import { afterAll, afterEach, expect, jest, mock, spyOn, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";
import { restoreRealTimers } from "@stll/property-testing/fake-timers";

const ORIGIN = "http://localhost:3000";

GlobalRegistrator.register({ url: `${ORIGIN}/` });
plugin({
  name: "vite-worker-url",
  setup(build) {
    build.onLoad({ filter: /\?worker&url$/u }, () => ({
      contents: 'export default "/worker.js";',
      loader: "js",
    }));
  },
});

const { getRouter } = await import("./router");
const { setLeavePhase } = await import("@/hooks/open-work");
const { browserStorage } = await import("@/lib/account/browser-storage");
const { finishHandoff, loadMcpHandoff } =
  await import("@/lib/account/mcp-handoff");
const { pageStays } = await import("@/lib/account/page-stays");
const { sessionFetch } = await import("@/lib/account/session-fetch");
const { authClient, OAUTH_RESTART_SETTLE_MS } =
  await import("@/lib/auth-client");
const { getOauthHashFragment } = await import("@/lib/oauth-provider");

const TIMEOUT = { type: "total", ms: 60_000 } as const;

const { queryClient } = getRouter().options.context;

afterEach(() => {
  onlineManager.setOnline(true);
  setLeavePhase("idle");
  queryClient.clear();
  mock.restore();
  browserStorage("session")?.clear();
  window.takeStellaHandoff = undefined;
  window.location.hash = "";
});

afterAll(async () => await unregisterDomEnvironment());

/** Whether the browser asks before it closes the tab. */
const asksOnClose = () =>
  !window.dispatchEvent(new Event("beforeunload", { cancelable: true }));

const answerWith = (answer: () => Response | Promise<Response>) => {
  spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(async () => await answer(), { preconnect: () => undefined }),
  );
};

/** Every request waits for `answer`. */
const holdAnswers = () => {
  const answer = Promise.withResolvers<Response>();
  answerWith(async () => await answer.promise);
  return answer;
};

const post = async () =>
  await sessionFetch(`${ORIGIN}/change`, { method: "POST", timeout: TIMEOUT });

type StartOptions = {
  scope?: { id: string };
};

const startChange = ({ scope }: StartOptions = {}) => {
  const observer = new MutationObserver(queryClient, {
    mutationFn: post,
    networkMode: "online",
    ...(scope && { scope }),
  });
  return { observer, settled: Promise.allSettled([observer.mutate()]) };
};

test("a change that waits for the connection is asked about until it is sent", async () => {
  const answer = holdAnswers();
  onlineManager.setOnline(false);
  const { observer, settled } = startChange();
  await Promise.resolve();
  expect(observer.getCurrentResult().isPaused).toBe(true);
  expect(asksOnClose()).toBe(true);

  onlineManager.setOnline(true);
  answer.resolve(new Response(null));
  await queryClient.resumePausedMutations();
  await settled;
  expect(observer.getCurrentResult().status).toBe("success");
  expect(asksOnClose()).toBe(false);
});

test("a change that waits behind another one is asked about", async () => {
  const answer = holdAnswers();
  const scope = { id: "one-after-the-other" };
  const first = startChange({ scope });
  await Promise.resolve();
  expect(asksOnClose()).toBe(false);
  const second = startChange({ scope });
  await Promise.resolve();
  expect(second.observer.getCurrentResult().isPaused).toBe(true);
  expect(asksOnClose()).toBe(true);
  answer.resolve(new Response(null));
  await Promise.all([first.settled, second.settled]);
  expect(asksOnClose()).toBe(false);
});

test("a change that failed is not asked about", async () => {
  answerWith(async () => await Promise.reject(new TypeError("No answer")));
  const { observer, settled } = startChange();
  await settled;
  expect(observer.getCurrentResult().status).toBe("error");
  expect(asksOnClose()).toBe(false);
});

const connectSignIn = async () => {
  answerWith(() =>
    Response.json({ url: "https://provider.example/", redirect: true }),
  );
  return async () => await authClient.linkSocial({ provider: "google" });
};

const confirmAssistant = async () => {
  window.takeStellaHandoff = () => ({
    code: "sh1_sample",
    path: "/law",
    destination: "/law",
  });
  answerWith(() =>
    Response.json({
      status: "needs_confirmation",
      email: "person@example.com",
      organizationName: "Example",
    }),
  );
  await loadMcpHandoff();
  answerWith(() => Response.json({ status: "redeemed" }));
  return finishHandoff;
};

const restartSignIn = async () => {
  window.location.hash = getOauthHashFragment("client_id=client-1&sig=abc");
  answerWith(() =>
    Response.json({ error: "invalid_signature" }, { status: 400 }),
  );
  return async () => await authClient.signIn.social({ provider: "google" });
};

test.each([
  { step: "connecting a sign-in", prepare: connectSignIn },
  { step: "confirming an assistant", prepare: confirmAssistant },
  { step: "restarting an expired sign-in", prepare: restartSignIn },
])("$step opens the next address without a question", async ({ prepare }) => {
  const mutationFn = await prepare();
  const observer = new MutationObserver<unknown>(queryClient, { mutationFn });
  const opened = Promise.withResolvers<{ status: string; asks: boolean }>();
  const open = () =>
    opened.resolve({
      status: observer.getCurrentResult().status,
      asks: asksOnClose(),
    });
  spyOn(window.location, "replace").mockImplementation(open);
  // The sign-in client opens the provider by setting `href`.
  Object.defineProperty(window.location, "href", {
    configurable: true,
    get: () => `${ORIGIN}/`,
    set: open,
  });
  jest.useFakeTimers();
  try {
    const settled = Promise.allSettled([observer.mutate()]);
    // The address opens while the change still counts as under way.
    expect(await opened.promise).toEqual({ status: "pending", asks: false });
    jest.advanceTimersByTime(OAUTH_RESTART_SETTLE_MS);
    await settled;
  } finally {
    restoreRealTimers();
    Reflect.deleteProperty(window.location, "href");
  }
});

test("nothing is asked when the page stays, or once its session is over", async () => {
  onlineManager.setOnline(false);
  startChange();
  await Promise.resolve();
  expect(asksOnClose()).toBe(true);
  setLeavePhase("page-ends");
  expect(asksOnClose()).toBe(false);
  setLeavePhase("idle");
  expect(asksOnClose()).toBe(true);
  jest.useFakeTimers();
  try {
    pageStays("download");
    expect(asksOnClose()).toBe(false);
    jest.runOnlyPendingTimers();
    expect(asksOnClose()).toBe(true);
  } finally {
    restoreRealTimers();
  }
});
