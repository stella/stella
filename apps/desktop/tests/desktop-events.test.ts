import { beforeEach, describe, expect, mock, test } from "bun:test";

beforeEach(() => {
  listenMock.mockReset();
});

const listenMock = mock();

// The module registry is shared across test files, so the replacement keeps
// every real export and overrides only what this file asserts on.
const actualEvent = { ...(await import("@tauri-apps/api/event")) };
await mock.module("@tauri-apps/api/event", () => ({
  ...actualEvent,
  listen: listenMock,
}));

const { subscribeDesktopEvent } = await import("../src/shared/desktop-events");

const EVENT = "clipboard-history-changed";
const noop = () => {};

/** Lets the subscription promise and any teardown promise settle. */
const settle = async () => {
  for (let i = 0; i < 4; i += 1) {
    await Promise.resolve();
  }
};

describe("subscribeDesktopEvent", () => {
  test("reports a subscription that never comes up, with its rejection", async () => {
    const rejection = new Error("event.listen not allowed");
    listenMock.mockRejectedValue(rejection);
    const onError = mock((_rejection: unknown) => {});

    subscribeDesktopEvent({ event: EVENT, handler: noop, onError });
    await settle();

    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith(rejection);
  });

  test("reports a teardown that fails, with its rejection", async () => {
    const rejection = new Error("window is gone");
    const unlisten = mock(async () => {
      await Promise.reject(rejection);
    });
    listenMock.mockResolvedValue(unlisten);
    const onError = mock((_rejection: unknown) => {});

    const stopListening = subscribeDesktopEvent({
      event: EVENT,
      handler: noop,
      onError,
    });
    await settle();
    stopListening();
    await settle();

    expect(unlisten).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith(rejection);
  });

  test("runs onSubscribed once the subscription is live", async () => {
    listenMock.mockResolvedValue(mock(noop));
    const onSubscribed = mock(noop);

    subscribeDesktopEvent({
      event: EVENT,
      handler: noop,
      onError: mock(noop),
      onSubscribed,
    });

    expect(onSubscribed).not.toHaveBeenCalled();
    await settle();
    expect(onSubscribed).toHaveBeenCalledTimes(1);
  });

  test("unsubscribes when cancelled before the subscription resolves", async () => {
    const unlisten = mock(noop);
    listenMock.mockResolvedValue(unlisten);
    const onSubscribed = mock(noop);

    const stopListening = subscribeDesktopEvent({
      event: EVENT,
      handler: noop,
      onError: mock(noop),
      onSubscribed,
    });
    stopListening();
    await settle();

    expect(unlisten).toHaveBeenCalledTimes(1);
    expect(onSubscribed).not.toHaveBeenCalled();
  });
});
