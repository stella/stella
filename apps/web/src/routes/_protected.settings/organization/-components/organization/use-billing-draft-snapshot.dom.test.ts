import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import {
  useBillingDraftSession,
  useBillingDraftSnapshot,
} from "./use-billing-draft-snapshot";

GlobalRegistrator.register({ url: "http://localhost:3000/" });
const { act, cleanup, renderHook } = await import("@testing-library/react");

afterEach(() => cleanup());
afterAll(async () => await unregisterDomEnvironment());

test("billing pins the first loaded text and timestamp until the file changes", () => {
  const initial = { content: "First", copyVersion: "copy-1" };
  const next = { content: "Second", copyVersion: "copy-2" };
  const hook = renderHook(
    (data: typeof initial) => useBillingDraftSnapshot(data),
    { initialProps: initial },
  );
  hook.rerender(next);
  expect(hook.result.current).toEqual(initial);
  hook.unmount();
  const reopened = renderHook(() => useBillingDraftSnapshot(next));
  expect(reopened.result.current).toEqual(next);
});

test("reopening a file starts a separate read from the previous cached draft", () => {
  const { result } = renderHook(() => useBillingDraftSession<{ id: string }>());
  const file = { id: "one" };
  act(() => result.current.open(file));
  const first = result.current.revision;
  act(() => result.current.open(null));
  act(() => result.current.open(file));
  expect(result.current.file).toEqual(file);
  expect(result.current.revision).not.toBe(first);
});
