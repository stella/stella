import type { ReactNode } from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";
import { rejectionOf } from "@stll/property-testing/rejection";

GlobalRegistrator.register({ url: "http://localhost:3000/" });

const { act, renderHook, waitFor } = await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { useSharedFlight, useSingleFlight } =
  await import("@/hooks/use-single-flight");

afterAll(async () => {
  await unregisterDomEnvironment();
});

test("a second submit in the same frame is ignored until the first settles", async () => {
  const { result } = renderHook(() => useSingleFlight());
  const first = Promise.withResolvers<undefined>();
  let calls = 0;
  const submit = async () => {
    calls += 1;
    await first.promise;
    return "saved";
  };

  let firstRun: Promise<string | undefined> = Promise.resolve(undefined);
  let secondRun: Promise<string | undefined> = Promise.resolve(undefined);
  act(() => {
    firstRun = result.current.run(submit);
    secondRun = result.current.run(submit);
  });
  expect(calls).toBe(1);
  expect(result.current.pending).toBe(true);

  await act(async () => {
    first.resolve(undefined);
    expect(await Promise.all([firstRun, secondRun])).toEqual([
      "saved",
      undefined,
    ]);
  });
  expect(result.current.pending).toBe(false);

  await act(async () => {
    await result.current.run(async () => {
      calls += 1;
    });
  });
  expect(calls).toBe(2);
});

test("a failed submit frees the form for the next attempt", async () => {
  const { result } = renderHook(() => useSingleFlight());

  let failed: Promise<void> = Promise.resolve();
  await act(async () => {
    failed = result.current.run(async () => {
      throw new Error("network");
    });
    expect(await rejectionOf(failed)).toMatchObject({ message: "network" });
  });
  expect(result.current.pending).toBe(false);

  let retried = false;
  await act(async () => {
    await result.current.run(async () => {
      retried = true;
    });
  });
  expect(retried).toBe(true);
});

test("a callback-style mutation settles through runSettled once", async () => {
  const { result } = renderHook(() => useSingleFlight());
  let settle: () => void = () => undefined;
  let starts = 0;
  const start = (settled: () => void) => {
    starts += 1;
    settle = settled;
  };

  let firstRun: Promise<void> = Promise.resolve();
  let secondRun: Promise<void> = Promise.resolve();
  act(() => {
    firstRun = result.current.runSettled(start);
    secondRun = result.current.runSettled(start);
  });
  expect(starts).toBe(1);
  expect(result.current.pending).toBe(true);

  await act(async () => {
    settle();
    await Promise.all([firstRun, secondRun]);
  });
  expect(result.current.pending).toBe(false);
});

test("late settlement cannot release a newer visit's submit guard", async () => {
  const { useAsyncOwner } = await import("@/hooks/use-async-owner");
  const { result, rerender } = renderHook(
    (key: string) => useSingleFlight(useAsyncOwner(key)),
    { initialProps: "a" },
  );
  const first = Promise.withResolvers<string>();
  const second = Promise.withResolvers<string>();
  const previous = result.current;
  let oldRun: Promise<string | undefined> | undefined;
  act(() => {
    oldRun = previous.run(async () => await first.promise);
  });
  rerender("b");
  rerender("a");
  expect(result.current.pending).toBeFalse();
  expect(result.current.isPending()).toBeFalse();
  expect(await previous.run(async () => "stale")).toBeUndefined();
  let newRun: Promise<string | undefined> | undefined;
  act(() => {
    newRun = result.current.run(async () => await second.promise);
  });
  await act(async () => {
    first.resolve("old");
    expect(await oldRun).toBe("old");
  });
  expect(result.current.pending).toBeTrue();
  expect(result.current.isPending()).toBeTrue();
  expect(await result.current.run(async () => "duplicate")).toBeUndefined();
  await act(async () => {
    second.resolve("new");
    expect(await newRun).toBe("new");
  });
  expect(result.current.pending).toBeFalse();
});

test("a shared flight outlives the view that started it and holds only its own target", async () => {
  const client = new QueryClient();
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  const open = (target: string) =>
    renderHook(() => useSharedFlight(["invoice", target]), { wrapper });
  const reply = Promise.withResolvers<string>();
  let writes = 0;
  const write = async () => {
    writes += 1;
    return await reply.promise;
  };

  const first = open("one");
  let started: Promise<string | undefined> = Promise.resolve(undefined);
  act(() => {
    started = first.result.current.run(write);
  });
  first.unmount();

  const reopened = open("one");
  const other = open("two");
  expect(reopened.result.current.pending).toBe(true);
  expect(other.result.current.pending).toBe(false);
  await act(async () => {
    expect(await reopened.result.current.run(write)).toBeUndefined();
  });
  expect(writes).toBe(1);

  await act(async () => {
    reply.resolve("saved");
    expect(await started).toBe("saved");
  });
  await waitFor(() => expect(reopened.result.current.pending).toBe(false));

  let failed: Promise<void> = Promise.resolve();
  await act(async () => {
    failed = reopened.result.current.run(async () => {
      throw new Error("network");
    });
    expect(await rejectionOf(failed)).toMatchObject({ message: "network" });
  });
  await waitFor(() => expect(reopened.result.current.pending).toBe(false));
  client.clear();
});
