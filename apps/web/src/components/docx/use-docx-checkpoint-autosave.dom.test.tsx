import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, jest, mock, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import type { EditSession } from "./use-edit-session";

GlobalRegistrator.register({ url: "http://localhost:3000/document" });

const { act, cleanup, renderHook } = await import("@testing-library/react");
const { useDocxCheckpointAutosave } =
  await import("./use-docx-checkpoint-autosave");

afterEach(() => {
  cleanup();
  jest.restoreAllMocks();
});
afterAll(unregisterDomEnvironment);

test("a settled edit checkpoints without requestIdleCallback", async () => {
  jest.useFakeTimers();
  const descriptor = Object.getOwnPropertyDescriptor(
    window,
    "requestIdleCallback",
  );
  Object.defineProperty(window, "requestIdleCallback", {
    configurable: true,
    value: undefined,
  });
  try {
    const buffer = new ArrayBuffer(4);
    const save = mock(async () => buffer);
    const saveCheckpoint = mock(
      async () =>
        ({ type: "saved" }) satisfies Awaited<
          ReturnType<EditSession["saveCheckpoint"]>
        >,
    );
    const setAutosaveStatus = mock(() => {});
    const hasSessionChangesRef = { current: false };
    const { result } = renderHook(() =>
      useDocxCheckpointAutosave({
        editorRef: { current: { save } },
        hasSessionChangesRef,
        isCollaborativeEditing: false,
        isUnlocked: true,
        markDirty: mock(() => {}),
        saveCheckpoint,
        setAutosaveStatus,
        timingSurface: "full-view",
      }),
    );
    act(() => result.current.handleChange());
    expect(hasSessionChangesRef.current).toBe(true);
    await act(async () => jest.advanceTimersByTime(2000));
    expect(saveCheckpoint).not.toHaveBeenCalled();
    await act(async () => jest.advanceTimersByTime(2000));
    expect(save).toHaveBeenCalledWith({ selective: true });
    expect(saveCheckpoint).toHaveBeenCalledTimes(1);
    expect(saveCheckpoint).toHaveBeenCalledWith(buffer);
    expect(setAutosaveStatus).toHaveBeenLastCalledWith("synced");
  } finally {
    if (descriptor) {
      Object.defineProperty(window, "requestIdleCallback", descriptor);
    } else {
      Reflect.deleteProperty(window, "requestIdleCallback");
    }
  }
});

test("continuous typing checkpoints before the user pauses", async () => {
  jest.useFakeTimers();
  const save = mock(async () => new ArrayBuffer(4));
  const { result } = renderHook(() =>
    useDocxCheckpointAutosave({
      editorRef: { current: { save } },
      hasSessionChangesRef: { current: false },
      isCollaborativeEditing: false,
      isUnlocked: true,
      markDirty: () => {},
      saveCheckpoint: async () => ({ type: "saved" }),
      setAutosaveStatus: () => {},
      timingSurface: "full-view",
    }),
  );
  for (let second = 0; second < 13; second++) {
    act(() => result.current.handleChange());
    await act(async () => jest.advanceTimersByTime(1000));
  }
  expect(save).toHaveBeenCalledTimes(1);
});

test("reconnecting retries a lost checkpoint once without waiting for another edit", async () => {
  let online = false;
  const setAutosaveStatus = mock(() => {});
  const save = mock(async () => new ArrayBuffer(4));
  const { result } = renderHook(() =>
    useDocxCheckpointAutosave({
      editorRef: { current: { save } },
      hasSessionChangesRef: { current: false },
      isCollaborativeEditing: false,
      isUnlocked: true,
      markDirty: () => {},
      saveCheckpoint: async () =>
        online
          ? { type: "saved" }
          : { type: "unreachable", error: new TypeError("offline") },
      setAutosaveStatus,
      timingSurface: "full-view",
    }),
  );
  act(() => result.current.handleChange());
  await act(async () => await result.current.flushPendingChanges());
  expect(setAutosaveStatus).toHaveBeenLastCalledWith("failed");
  online = true;
  await act(async () => {
    window.dispatchEvent(new Event("online"));
  });
  expect(setAutosaveStatus).toHaveBeenLastCalledWith("synced");
  act(() => {
    window.dispatchEvent(new Event("online"));
  });
  expect(save).toHaveBeenCalledTimes(2);
});
