import { Result } from "better-result";
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import * as v from "valibot";

import {
  BROWSER_CONTROL_ERROR_CODE,
  BROWSER_CONTROL_LIMITS,
  type BrowserControlCommand,
} from "@stll/api-contract/browser-control";
import { pageScript } from "@stll/browser-page/page-script";
import { deferred, rejectionOf, waitFor } from "@stll/test-kit";

import { readFakeHarnessLog } from "../../../../scripts/fake-harness-peer";
import { readLocalBrowserResult } from "../local-result";
import { beginBrowserTurn, browserOperation } from "../turn-deadline";
import { CDP_METHOD_ALLOWLIST } from "./cdp-client";
import {
  chatQueues,
  createStellaBrowserHost,
  NOT_AVAILABLE_ON_STELLA_BROWSER,
} from "./host";

const ALLOWED: readonly string[] = CDP_METHOD_ALLOWLIST;

/**
 * The stella browser's lifecycle against a stand-in browser that speaks
 * the protocol over the same pipe (`scripts/fake-cdp-browser.ts`): it
 * starts on the first open, runs the shared page script in an isolated
 * world made for each run, keeps a chat's tabs between its runs, starts
 * again after a crash, and closes once no chat has a tab.
 */

// timeout: each test starts one or two stand-in browsers.
setDefaultTimeout(30_000);

const FAKE_BROWSER = path.join(
  import.meta.dir,
  "../../../../scripts/fake-cdp-browser.ts",
);

const ACCOUNT = "https://api.example-stella.com";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).toReversed()) {
    await cleanup();
  }
});

const receivedSchema = v.object({
  method: v.string(),
  params: v.optional(v.record(v.string(), v.unknown())),
  sessionId: v.optional(v.string()),
});

const alive = (pid: number) =>
  Result.isOk(Result.try(() => process.kill(pid, 0)));

/** The pid each start of the browser logged. */
const startedPids = (lines: readonly string[]) =>
  lines.flatMap((line) => {
    const pid = /\(pid (\d+)\)$/u.exec(line)?.[1];
    return pid === undefined ? [] : [Number(pid)];
  });

const start = ({
  answerSlowly = false,
  chatIdleMs,
  firstAnswerMs,
  firstAnswerBudget = null,
  slowStart = false,
}: {
  /** The stand-in answers its first message two seconds late. */
  answerSlowly?: boolean;
  chatIdleMs?: number;
  firstAnswerMs?: number;
  firstAnswerBudget?: (() => ReturnType<typeof browserOperation>) | null;
  slowStart?: boolean;
} = {}) => {
  const root = mkdtempSync(path.join(tmpdir(), "stella-browser-host-"));
  cleanups.push(() => {
    rmSync(root, { force: true, recursive: true });
  });
  const executable = path.join(root, "browser");
  // A slow start leaves time to act while the browser is starting.
  writeFileSync(
    executable,
    `#!/bin/sh\n${slowStart ? "sleep 1\n" : ""}exec "${process.execPath}" "${FAKE_BROWSER}" "$@"\n`,
  );
  chmodSync(executable, 0o755);
  const lines: string[] = [];
  const host = createStellaBrowserHost({
    ...(chatIdleMs === undefined ? {} : { chatIdleMs }),
    ...(firstAnswerMs === undefined ? {} : { firstAnswerMs }),
    environment: { PATH: process.env["PATH"] },
    home: null,
    log: (line) => {
      lines.push(line);
    },
    platform: process.platform,
    profileRoot: path.join(root, "browser-profiles"),
    testHooks: {
      args: answerSlowly ? ["--answer-first-slowly"] : [],
      browserLog: null,
      firstAnswerBudget,
      executable,
      methodLog: null,
    },
  });
  cleanups.push(host.stop);
  /** Every message the stand-in browsers received, by account profile. */
  const receivedBy = () => {
    const profiles = path.join(root, "browser-profiles");
    return (existsSync(profiles) ? readdirSync(profiles) : []).map((member) => {
      const log = path.join(profiles, member, "profile", "fake-cdp.log");
      return readFakeHarnessLog(log).map((entry) =>
        v.parse(receivedSchema, entry),
      );
    });
  };
  /** Every message the stand-in browsers received, in order per profile. */
  const received = () => receivedBy().flat();
  const send = async (
    command: BrowserControlCommand,
    controllerId = "chat-1",
    accountOrigin = ACCOUNT,
  ) =>
    readLocalBrowserResult(
      await host.request(
        {
          accountOrigin,
          command,
          controllerId,
          observedTab: null,
          toolCallId: "call-1",
          turnId: "run-1",
        },
        new AbortController().signal,
      ),
    );
  const methods = () => received().map(({ method }) => method);
  const closed = () =>
    lines.some((line) => line.startsWith("the stella browser closed"));
  return { closed, host, lines, methods, received, receivedBy, send };
};

const OPEN = {
  action: "open",
  url: "https://research.example.com/",
} as const satisfies BrowserControlCommand;

describe("the stella browser host", () => {
  test("refuses a non-public or stella address before any browser starts", async () => {
    const { lines, received, send } = start();
    for (const url of [
      "http://research.example.com/",
      "https://127.0.0.1/",
      "https://intranet/",
      "https://api.example-stella.com/",
      // The account's web app, served beside its API.
      "https://app.example-stella.com/",
      "https://example-stella.com./",
      "https://app.stll.app/",
      "https://my.stll.app/",
      "https://staging.stll.app/",
    ]) {
      expect(await send({ action: "open", url })).toMatchObject({
        code: BROWSER_CONTROL_ERROR_CODE.navigationFailed,
      });
    }
    expect(received()).toEqual([]);
    expect(lines).toEqual([]);
  });

  test("refuses no more than the account's API host when its parent is a country's suffix", async () => {
    const { methods, send } = start();
    expect(
      await send(
        { action: "open", url: "https://firm.co.uk/" },
        "chat-1",
        "https://firm.co.uk",
      ),
    ).toMatchObject({ code: BROWSER_CONTROL_ERROR_CODE.navigationFailed });
    expect(methods()).toEqual([]);
    expect(
      await send(
        { action: "open", url: "https://other.co.uk/" },
        "chat-1",
        "https://firm.co.uk",
      ),
    ).toMatchObject({ code: BROWSER_CONTROL_ERROR_CODE.needsMember });
  });

  test("starts on the first open and runs the shared page script in a world made for each run", async () => {
    const { received, send } = start();
    // The stand-in's every frame asks for a sign-in: the member's.
    expect(await send(OPEN)).toMatchObject({
      code: BROWSER_CONTROL_ERROR_CODE.needsMember,
    });
    const messages = received();
    for (const { method } of messages) {
      expect(ALLOWED).toContain(method);
    }
    const calls = messages.filter(
      ({ method }) => method === "Runtime.callFunctionOn",
    );
    const worlds = messages.filter(
      ({ method }) => method === "Page.createIsolatedWorld",
    );
    expect(calls.length).toBeGreaterThan(0);
    // One new isolated world per run of the page script, never reused.
    expect(worlds).toHaveLength(calls.length);
    for (const { params } of calls) {
      // The one page script the extension injects, not a copy.
      expect(params?.["functionDeclaration"]).toBe(pageScript.toString());
    }
    expect(messages.map(({ method }) => method)).not.toContain(
      "Runtime.enable",
    );
    // Its pages download nothing until downloads reach the run's folder.
    expect(messages).toContainEqual({
      method: "Browser.setDownloadBehavior",
      params: { behavior: "deny" },
    });
    // The page asks for a sign-in: the chat's window comes to the front.
    expect(messages.map(({ method }) => method)).toContain(
      "Target.activateTarget",
    );
  });

  test("refuses steps that change a page as not available here, sending nothing", async () => {
    const { received, send } = start();
    expect(await send(OPEN)).toMatchObject({ status: "error" });
    const before = received().length;
    expect(await send({ action: "go-back" })).toEqual({
      code: BROWSER_CONTROL_ERROR_CODE.executionFailed,
      message: NOT_AVAILABLE_ON_STELLA_BROWSER,
      protocolVersion: expect.any(Number),
      status: "error",
    });
    expect(received()).toHaveLength(before);
  });

  test("starts again on the next open after the browser crashed", async () => {
    const { closed, methods, send } = start();
    expect(
      await send({ action: "open", url: "https://crash.example.com/" }),
    ).toMatchObject({ status: "error" });
    await waitFor(() => (closed() ? true : undefined), {
      description: "the crash to be noticed",
      timeoutMs: 10_000,
    });
    // The chat's tab went with the browser.
    expect(await send({ action: "snapshot" })).toMatchObject({
      code: BROWSER_CONTROL_ERROR_CODE.noControlledTab,
    });
    expect(await send(OPEN)).toMatchObject({
      code: BROWSER_CONTROL_ERROR_CODE.needsMember,
    });
    expect(
      methods().filter((method) => method === "Browser.getVersion"),
    ).toHaveLength(2);
  });

  test("keeps a chat's tabs after its run ends, for its next run, and closes them once the chat stays idle", async () => {
    const { closed, host, methods, send } = start({ chatIdleMs: 300 });
    await send(OPEN, "chat-1");
    // The chat's last run is gone; its next run comes before the idle limit.
    host.releaseChat("chat-1");
    expect(await send({ action: "snapshot" }, "chat-1")).toMatchObject({
      code: BROWSER_CONTROL_ERROR_CODE.needsMember,
    });
    expect(methods()).not.toContain("Target.closeTarget");
    // Idle past the limit: its tabs close, and with them the browser.
    host.releaseChat("chat-1");
    await waitFor(() => (closed() ? true : undefined), {
      description: "the idle chat's browser to close",
      timeoutMs: 10_000,
    });
    expect(methods()).toContain("Target.closeTarget");
    expect(methods()).toContain("Browser.close");
  });

  test("closes once no chat has a tab, and opens again for the next chat", async () => {
    const { closed, host, methods, received, send } = start({ chatIdleMs: 0 });
    await send(OPEN, "chat-1");
    await send(OPEN, "chat-2");
    host.releaseChat("chat-1");
    await waitFor(
      () =>
        received().filter(({ method }) => method === "Target.closeTarget")
          .length === 1
          ? true
          : undefined,
      { description: "chat 1's window to close", timeoutMs: 10_000 },
    );
    expect(methods()).not.toContain("Browser.close");
    host.releaseChat("chat-2");
    await waitFor(() => (closed() ? true : undefined), {
      description: "the browser to close",
      timeoutMs: 10_000,
    });
    expect(methods()).toContain("Browser.close");
    expect(await send(OPEN, "chat-3")).toMatchObject({
      code: BROWSER_CONTROL_ERROR_CODE.needsMember,
    });
  });

  test("keeps each account's browser to that account, as each run names it", async () => {
    const { receivedBy, send } = start();
    expect(await send(OPEN, "chat-1", ACCOUNT)).toMatchObject({
      status: "error",
    });
    // A run started for another account: that account's own browser, and
    // the first one closes rather than serve it.
    expect(
      await send(OPEN, "chat-2", "https://api.other-stella.com"),
    ).toMatchObject({ status: "error" });
    const profiles = receivedBy();
    expect(profiles).toHaveLength(2);
    for (const profile of profiles) {
      expect(profile.map(({ method }) => method)).toContain(
        "Browser.getVersion",
      );
    }
    expect(
      profiles.filter((profile) =>
        profile.some(({ method }) => method === "Browser.close"),
      ),
    ).toHaveLength(1);
    // The first account's run reads nothing of the other account's.
    expect(await send({ action: "snapshot" }, "chat-1", ACCOUNT)).toMatchObject(
      { code: BROWSER_CONTROL_ERROR_CODE.noControlledTab },
    );
  });

  test("reads an opened page only on its origin, where each frame refuses another", async () => {
    const { received, send } = start();
    expect(
      await send({
        action: "open",
        url: "https://research.example.com/moves-away",
      }),
    ).toMatchObject({ code: BROWSER_CONTROL_ERROR_CODE.redirected });
    // Every read of the page named the origin it must still be on.
    const reads = received().filter(
      ({ method, params }) =>
        method === "Runtime.callFunctionOn" &&
        JSON.stringify(params).includes('"purpose":"read"'),
    );
    expect(reads.length).toBeGreaterThan(0);
    for (const { params } of reads) {
      expect(JSON.stringify(params)).toContain(
        '"expectedTopOrigin":"https://research.example.com"',
      );
    }
  });

  test("refuses a read whose document is on another origin even when the page itself does not", async () => {
    const { send } = start();
    // The stand-in reads the page and reports another origin, ignoring the
    // origin it was told to hold to: the holder still refuses.
    expect(
      await send({
        action: "open",
        url: "https://research.example.com/moves-away-quietly",
      }),
    ).toMatchObject({
      code: BROWSER_CONTROL_ERROR_CODE.redirected,
      message: expect.not.stringContaining("elsewhere"),
    });
  });

  test("never runs the page script in a frame the origin policy refuses", async () => {
    const { received, send } = start();
    await send({
      action: "open",
      url: "https://research.example.com/framed-private",
    });
    const worlds = received().filter(
      ({ method }) => method === "Page.createIsolatedWorld",
    );
    expect(worlds.length).toBeGreaterThan(0);
    for (const { params } of worlds) {
      expect(params?.["frameId"]).not.toBe("PRIVATE-FRAME");
    }
  });

  test("lets frames inside a frame in another process attach too", async () => {
    const { received, send } = start();
    await send({ action: "open", url: "https://research.example.com/framed" });
    await waitFor(
      () =>
        received().some(
          ({ method, sessionId }) =>
            method === "Target.setAutoAttach" && sessionId === "FRAME-SESSION",
        )
          ? true
          : undefined,
      { description: "the frame's own auto-attach", timeoutMs: 10_000 },
    );
  });

  test("keeps a chat to the tab limit, refused before a window is made", async () => {
    const { methods, send } = start();
    for (let opened = 0; opened < BROWSER_CONTROL_LIMITS.tabs; opened += 1) {
      await send({ ...OPEN, newTab: true });
    }
    expect(await send({ ...OPEN, newTab: true })).toMatchObject({
      code: BROWSER_CONTROL_ERROR_CODE.tabLimitReached,
    });
    expect(
      methods().filter((method) => method === "Target.createTarget"),
    ).toHaveLength(BROWSER_CONTROL_LIMITS.tabs);
  });

  test("a chat released while its open waits for the browser to start makes no window, and the browser closes", async () => {
    const { closed, host, lines, methods, send } = start({
      chatIdleMs: 0,
      slowStart: true,
    });
    const opening = send(OPEN);
    // The browser is still starting (its start is held a second).
    await waitFor(() => (lines.length === 0 ? true : undefined), {
      description: "the start to be under way",
      timeoutMs: 1000,
    });
    host.releaseChat("chat-1");
    expect(await opening).toMatchObject({
      code: BROWSER_CONTROL_ERROR_CODE.cancelled,
    });
    expect(methods()).toContain("Browser.getVersion");
    expect(methods()).not.toContain("Target.createTarget");
    await waitFor(() => (closed() ? true : undefined), {
      description: "the browser no chat needs to close",
      timeoutMs: 10_000,
    });
  });

  test("one chat's release does not close the browser under another chat's first open", async () => {
    const { closed, host, send } = start({ chatIdleMs: 0 });
    await send(OPEN, "chat-1");
    // Chat 2's first open is loading a slow page when chat 1 goes.
    const opening = send(
      { action: "open", url: "https://research.example.com/slow" },
      "chat-2",
    );
    host.releaseChat("chat-1");
    expect(await opening).toMatchObject({
      code: BROWSER_CONTROL_ERROR_CODE.needsMember,
    });
    expect(closed()).toBe(false);
    expect(await send({ action: "snapshot" }, "chat-2")).toMatchObject({
      code: BROWSER_CONTROL_ERROR_CODE.needsMember,
    });
  });

  test("two chats' first opens at once start one browser, which both use", async () => {
    const { lines, methods, send } = start({ slowStart: true });
    const opened = await Promise.all([
      send(OPEN, "chat-1"),
      send(OPEN, "chat-2"),
    ]);
    for (const result of opened) {
      expect(result).toMatchObject({
        code: BROWSER_CONTROL_ERROR_CODE.needsMember,
      });
    }
    expect(
      methods().filter((method) => method === "Browser.getVersion"),
    ).toHaveLength(1);
    expect(startedPids(lines)).toHaveLength(1);
    expect(
      methods().filter((method) => method === "Target.createTarget"),
    ).toHaveLength(2);
  });

  test("a window a chat's page opens past the chat's tab limit closes at once, and counts toward it", async () => {
    const { received, send } = start();
    for (let opened = 2; opened < BROWSER_CONTROL_LIMITS.tabs; opened += 1) {
      await send({ ...OPEN, newTab: true });
    }
    // One more tab, whose page opens a window: the chat's last allowed.
    await send({
      action: "open",
      newTab: true,
      url: "https://research.example.com/popup",
    });
    const closes = () =>
      received().flatMap(({ method, params }) =>
        method === "Target.closeTarget" ? [params?.["targetId"]] : [],
      );
    expect(closes()).toEqual([]);
    // Its page opens another: one past the limit.
    await send({
      action: "open",
      url: "https://research.example.com/popup-again",
    });
    await waitFor(() => (closes().length > 0 ? true : undefined), {
      description: "the window past the limit to close",
      timeoutMs: 10_000,
    });
    expect(closes()).toEqual(["POPUP-2"]);
    // The window the chat keeps counts: no new tab is made.
    expect(await send({ ...OPEN, newTab: true })).toMatchObject({
      code: BROWSER_CONTROL_ERROR_CODE.tabLimitReached,
    });
  });

  test("a window whose close the browser leaves uncertain is closed again on the next release", async () => {
    const { host, received, send } = start({ chatIdleMs: 0 });
    await send(
      { action: "open", url: "https://research.example.com/sticky" },
      "chat-1",
    );
    // Another chat keeps the browser open.
    await send(OPEN, "chat-2");
    const closesOf = (targetId: string) =>
      received().filter(
        ({ method, params }) =>
          method === "Target.closeTarget" && params?.["targetId"] === targetId,
      ).length;
    host.releaseChat("chat-1");
    await waitFor(() => (closesOf("T1") === 1 ? true : undefined), {
      description: "chat 1's window to be closed",
      timeoutMs: 10_000,
    });
    await send(OPEN, "chat-3");
    host.releaseChat("chat-3");
    await waitFor(() => (closesOf("T3") === 1 ? true : undefined), {
      description: "chat 3's window to be closed",
      timeoutMs: 10_000,
    });
    await waitFor(() => (closesOf("T1") === 2 ? true : undefined), {
      description: "chat 1's window to be closed again",
      timeoutMs: 10_000,
    });
  });

  test("waits out a browser slow to answer its first message, as a cold start is", async () => {
    // The stand-in stays silent for two seconds; the deadline allows five.
    const { send } = start({ answerSlowly: true, firstAnswerMs: 5000 });
    expect(await send(OPEN)).toMatchObject({
      code: BROWSER_CONTROL_ERROR_CODE.needsMember,
    });
  });

  test("closes the browser when the turn deadline is invalid", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "browser-turn-"));
    cleanups.push(() => rmSync(dir, { force: true, recursive: true }));
    const file = path.join(dir, "deadline");
    writeFileSync(file, "invalid");
    const { send, methods } = start({
      firstAnswerBudget: () => browserOperation(file, "Browser.getVersion"),
    });
    expect(await send(OPEN)).toMatchObject({
      code: BROWSER_CONTROL_ERROR_CODE.disconnected,
      message: "The browser test could not read its turn deadline.",
    });
    expect(methods()).toEqual(["Browser.close"]);
  });

  test("reports a stalled Browser.getVersion before the turn expires", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "browser-turn-"));
    cleanups.push(() => rmSync(dir, { force: true, recursive: true }));
    const deadlineFile = path.join(dir, "deadline");
    // Inject the budget at the request so process startup cannot consume it.
    const ready = deferred<ReturnType<typeof beginBrowserTurn>>();
    const { send, methods } = start({
      answerSlowly: true,
      firstAnswerBudget: () => {
        ready.resolve(beginBrowserTurn(deadlineFile, 3000));
        return browserOperation(deadlineFile, "Browser.getVersion");
      },
    });
    const opening = send(OPEN);
    const turn = await ready.promise;
    const error = await rejectionOf(
      waitFor(
        () => {
          turn.check();
          return undefined;
        },
        { timeoutMs: turn.remainingMs(), description: "the browser turn" },
      ),
    );
    expect(String(error)).toContain("Browser.getVersion");
    expect(turn.remainingMs()).toBeGreaterThan(0);
    expect(await opening).toMatchObject({
      code: BROWSER_CONTROL_ERROR_CODE.disconnected,
    });
    expect(methods()).toContain("Browser.getVersion");
    expect(methods()).not.toContain("Target.createTarget");
  });

  test("ends a browser that does not answer within the first-answer deadline", async () => {
    const { lines, methods, send } = start({
      answerSlowly: true,
      firstAnswerMs: 300,
    });
    expect(await send(OPEN)).toMatchObject({
      code: BROWSER_CONTROL_ERROR_CODE.disconnected,
      message: "The stella browser started but did not answer. Try again.",
    });
    expect(lines).toContain("the stella browser did not start: no-answer");
    expect(methods()).toContain("Browser.close");
    expect(methods()).not.toContain("Target.createTarget");
  });

  test("stopping while the browser has not answered yet ends the wait at once", async () => {
    // The default deadline; the stand-in would answer after two seconds.
    const { host, lines, methods, send } = start({ answerSlowly: true });
    const opening = send(OPEN);
    await waitFor(
      () => (methods().includes("Browser.getVersion") ? true : undefined),
      { description: "the browser to be asked", timeoutMs: 10_000 },
    );
    await host.stop();
    expect(await opening).toMatchObject({ status: "error" });
    // The stop ended the wait: the browser's answer never came.
    expect(lines).toContain("the stella browser did not start: no-answer");
    expect(methods()).toContain("Browser.close");
  });

  test("stopping while the browser starts closes it, and starts none again", async () => {
    const { host, methods, send } = start({ slowStart: true });
    const opening = send(OPEN);
    await waitFor(
      () => (methods().includes("Browser.getVersion") ? true : undefined),
      { description: "the browser to start", timeoutMs: 10_000 },
    );
    await host.stop();
    expect(await opening).toMatchObject({ status: "error" });
    expect(await send(OPEN)).toMatchObject({
      code: BROWSER_CONTROL_ERROR_CODE.disconnected,
    });
    expect(
      methods().filter((method) => method === "Browser.getVersion"),
    ).toHaveLength(1);
    expect(methods()).toContain("Browser.close");
  });

  test("stopping while a page loads ends its open with the browser", async () => {
    const { host, methods, send } = start();
    const opening = send({
      action: "open",
      url: "https://research.example.com/slow",
    });
    await waitFor(
      () => (methods().includes("Page.navigate") ? true : undefined),
      { description: "the page to be asked for", timeoutMs: 10_000 },
    );
    await host.stop();
    // Not `timedOut`: the wait does not last until the load deadline.
    expect(await opening).toMatchObject({
      code: BROWSER_CONTROL_ERROR_CODE.navigationFailed,
    });
  });

  test("a browser that goes right after a page loaded fails its open", async () => {
    const { send } = start();
    // Not `redirected`: nobody knows where the page went.
    expect(
      await send({
        action: "open",
        url: "https://research.example.com/gone-after-load",
      }),
    ).toMatchObject({ code: BROWSER_CONTROL_ERROR_CODE.navigationFailed });
  });

  test("a browser whose pipe ends but that ignores SIGTERM is killed", async () => {
    const { lines, send } = start();
    expect(
      await send({ action: "open", url: "https://research.example.com/hang" }),
    ).toMatchObject({ status: "error" });
    const [pid] = startedPids(lines);
    expect(pid).toBeDefined();
    await waitFor(() => (pid !== undefined && !alive(pid) ? true : undefined), {
      description: "the hung browser to be killed",
      timeoutMs: 15_000,
    });
  });

  test("a failed load says so in one message, whatever the browser met", async () => {
    const { send } = start();
    expect(
      await send({ action: "open", url: "https://unreachable.example.com/" }),
    ).toEqual({
      code: BROWSER_CONTROL_ERROR_CODE.navigationFailed,
      message: "The page could not be loaded.",
      protocolVersion: expect.any(Number),
      status: "error",
    });
  });
});

describe("a chat's command queue", () => {
  test("runs the next command after one that failed, and a cancel stops the queued ones too", async () => {
    const queues = chatQueues();
    const signal = new AbortController().signal;
    const failing = queues.run("chat-1", signal, async () => {
      await Promise.resolve();
      throw new TypeError("the command failed");
    });
    const held = Promise.withResolvers<null>();
    const running = queues.run("chat-1", signal, async (stop) => {
      await held.promise;
      return stop.aborted;
    });
    const queued = queues.run(
      "chat-1",
      signal,
      async (stop) => await Promise.resolve(stop.aborted),
    );
    queues.cancel("chat-1");
    held.resolve(null);
    expect(
      Result.isError(await Result.tryPromise(async () => await failing)),
    ).toBe(true);
    expect(await running).toBe(true);
    expect(await queued).toBe(true);
    // A later command of the chat starts fresh.
    expect(
      await queues.run(
        "chat-1",
        signal,
        async (stop) => await Promise.resolve(stop.aborted),
      ),
    ).toBe(false);
  });
});
