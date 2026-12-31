import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { panic } from "better-result";
import { afterAll, afterEach, expect, jest, mock, test } from "bun:test";

import { STORAGE_FULL_CODE } from "@stll/api-contract/request-delivery";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import { APIError } from "@/lib/errors/api";

import { SAVE_RETRY_MAX_MS } from "./checkpoint-retry.logic";
import type { DocxDraft, DraftApply } from "./docx-draft-suggestions";
import type { SnapshotEditor, UnwrittenText } from "./editor-snapshot";
import { neverUnwritten, UNWATCHED } from "./editor-snapshot.test-fixtures";
import type { EditSession } from "./use-edit-session";
import type { CheckpointOutcome } from "./use-edit-session.logic";

GlobalRegistrator.register({ url: "http://localhost:3000/document" });

const { act, cleanup, renderHook, waitFor } =
  await import("@testing-library/react");
const { nameStoredSuggestions, refuseInApply } =
  await import("./docx-draft-suggestions");
const { acceptedDirectly, openTestDraft } =
  await import("./docx-draft-suggestions.test-fixtures");
const { useDocxCheckpointAutosave } =
  await import("./use-docx-checkpoint-autosave");

afterEach(() => {
  cleanup();
  jest.restoreAllMocks();
});
afterAll(unregisterDomEnvironment);

const { draft: DRAFT } = openTestDraft({ entityId: "letter" });

/** An editor that has told of every change it holds. */
const editorOf = (save: SnapshotEditor["save"]): SnapshotEditor => ({
  hasPendingChanges: () => false,
  save,
});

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
        editorRef: { current: editorOf(save) },
        hasSessionChangesRef,
        isCollaborativeEditing: false,
        isUnlocked: true,
        keepUnwritten: neverUnwritten,
        draft: DRAFT,
        record: UNWATCHED,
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
    expect(saveCheckpoint).toHaveBeenCalledWith(buffer, []);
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
      editorRef: { current: editorOf(save) },
      hasSessionChangesRef: { current: false },
      isCollaborativeEditing: false,
      isUnlocked: true,
      keepUnwritten: neverUnwritten,
      draft: DRAFT,
      record: UNWATCHED,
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

test("moving to full view while opening cannot checkpoint the preview over a resumed draft", async () => {
  const preview = new ArrayBuffer(4);
  const resumed = new ArrayBuffer(8);
  const save = mock(async () => preview);
  const saveCheckpoint = mock(async (): Promise<CheckpointOutcome> => ({
    type: "saved",
  }));
  const setAutosaveStatus = mock(() => {});
  const { result, rerender } = renderHook(
    (editing: boolean) =>
      useDocxCheckpointAutosave({
        editorRef: { current: editorOf(save) },
        hasSessionChangesRef: { current: false },
        isCollaborativeEditing: false,
        isUnlocked: editing,
        draft: editing ? DRAFT : null,
        keepUnwritten: neverUnwritten,
        record: UNWATCHED,
        saveCheckpoint,
        setAutosaveStatus,
        timingSurface: "inspector",
      }),
    { initialProps: false },
  );

  await act(async () => await result.current.flushPendingChanges());
  expect(save).not.toHaveBeenCalled();
  expect(saveCheckpoint).not.toHaveBeenCalled();
  expect(setAutosaveStatus).not.toHaveBeenCalled();

  save.mockImplementation(async () => resumed);
  rerender(true);
  await act(async () => await result.current.flushPendingChanges());
  expect(saveCheckpoint).toHaveBeenCalledTimes(1);
  expect(saveCheckpoint).toHaveBeenCalledWith(resumed, []);
  expect(setAutosaveStatus).toHaveBeenLastCalledWith("synced");
});

const offline = () =>
  ({
    type: "unreachable",
    error: new TypeError("offline"),
  }) satisfies CheckpointOutcome;

const delayedUpload = (
  retry?: CheckpointOutcome,
  keepUnwritten: () => Promise<UnwrittenText> = neverUnwritten,
) => {
  const started = Promise.withResolvers<undefined>();
  const response = Promise.withResolvers<CheckpointOutcome>();
  const save = mock(async () => new ArrayBuffer(4));
  const editorRef: { current: SnapshotEditor | null } = {
    current: editorOf(save),
  };
  const setAutosaveStatus = mock(() => {});
  const saveCheckpoint = mock(async (): Promise<CheckpointOutcome> => ({
    type: "saved",
  }))
    .mockImplementationOnce(async () => {
      started.resolve(undefined);
      return await response.promise;
    })
    .mockImplementationOnce(async () => retry ?? { type: "saved" });
  const member = { returned: () => {} };
  // No draft is open while the document loads.
  const opened: { draft: DocxDraft | null } = { draft: DRAFT };
  const hook = renderHook(
    (draft: DocxDraft | null) =>
      useDocxCheckpointAutosave({
        editorRef,
        watchMember: (onReturn) => {
          member.returned = onReturn;
          return () => {
            member.returned = () => {};
          };
        },
        hasSessionChangesRef: { current: false },
        isCollaborativeEditing: false,
        isUnlocked: true,
        keepUnwritten,
        record: UNWATCHED,
        saveCheckpoint,
        draft,
        setAutosaveStatus,
        timingSurface: "full-view",
      }),
    { initialProps: opened.draft },
  );
  act(() => hook.result.current.handleChange());
  return {
    ...hook,
    member,
    editorRef,
    response,
    started,
    save,
    saveCheckpoint,
    setAutosaveStatus,
  };
};

test("signing back in while the editor is absent allows its next save", async () => {
  const {
    result,
    response,
    member,
    editorRef,
    saveCheckpoint,
    setAutosaveStatus,
  } = delayedUpload();
  response.resolve({
    type: "refused",
    error: new APIError({ status: 401, message: "Sign in again." }),
  });
  await act(async () => await result.current.flushPendingChanges());
  const editor = editorRef.current;
  editorRef.current = null;
  await act(async () => member.returned());
  expect(saveCheckpoint).toHaveBeenCalledTimes(1);
  editorRef.current = editor;
  await act(async () => await result.current.flushPendingChanges());
  expect(saveCheckpoint).toHaveBeenCalledTimes(2);
  expect(setAutosaveStatus).toHaveBeenLastCalledWith("synced");
});

test("a taken-over checkpoint keeps the finished file and waits for confirmation", async () => {
  const confirm = Promise.withResolvers<UnwrittenText>();
  const keep = mock(async () => await confirm.promise);
  const { result, response, setAutosaveStatus, save } = delayedUpload(
    undefined,
    keep,
  );
  response.resolve({ type: "recover", recover: async () => false });
  let saving = Promise.resolve();
  act(() => {
    saving = result.current.flushPendingChanges();
  });
  await waitFor(() => expect(keep).toHaveBeenCalledTimes(1));
  expect(keep).toHaveBeenCalledWith(await save.mock.results[0]?.value);
  expect(setAutosaveStatus).toHaveBeenLastCalledWith("syncing");
  await act(async () => {
    confirm.resolve({ type: "kept", end: null });
    await saving;
  });
  expect(setAutosaveStatus).toHaveBeenLastCalledWith("kept");
  expect(setAutosaveStatus).not.toHaveBeenCalledWith("synced");
});

test.each([true, false])(
  "a reconnect before failure retries once (retry succeeds: %s)",
  async (succeeds) => {
    const {
      response,
      started,
      save,
      saveCheckpoint,
      result,
      setAutosaveStatus,
    } = delayedUpload(succeeds ? { type: "saved" } : offline());
    await act(async () => {
      const flush = result.current.flushPendingChanges();
      await started.promise;
      window.dispatchEvent(new Event("online"));
      window.dispatchEvent(new Event("online"));
      expect(save).toHaveBeenCalledTimes(1);
      response.resolve(offline());
      await flush;
    });
    expect(save).toHaveBeenCalledTimes(2);
    expect(saveCheckpoint).toHaveBeenCalledTimes(2);
    expect(setAutosaveStatus).toHaveBeenLastCalledWith(
      succeeds ? "synced" : "failed",
    );
  },
);

test("a missing editor leaves the failed checkpoint available for a later reconnect", async () => {
  const {
    result,
    editorRef,
    response,
    started,
    save,
    saveCheckpoint,
    setAutosaveStatus,
  } = delayedUpload();
  await act(async () => {
    const flush = result.current.flushPendingChanges();
    await started.promise;
    response.resolve(offline());
    await flush;
    editorRef.current = null;
    window.dispatchEvent(new Event("online"));
  });
  expect(saveCheckpoint).toHaveBeenCalledTimes(1);
  editorRef.current = editorOf(save);
  await act(async () => {
    window.dispatchEvent(new Event("online"));
  });
  expect(saveCheckpoint).toHaveBeenCalledTimes(2);
  expect(setAutosaveStatus).toHaveBeenLastCalledWith("synced");
});

test("an already queued save consumes the reconnect without another upload", async () => {
  const { result, response, started, saveCheckpoint, setAutosaveStatus } =
    delayedUpload();
  await act(async () => {
    const flush = result.current.flushPendingChanges();
    await started.promise;
    const trailing = result.current.flushPendingChanges();
    window.dispatchEvent(new Event("online"));
    response.resolve(offline());
    await Promise.all([flush, trailing]);
  });
  expect(saveCheckpoint).toHaveBeenCalledTimes(2);
  expect(setAutosaveStatus).toHaveBeenLastCalledWith("synced");
});

test("a pending close owns the final snapshot even after a missed reconnect", async () => {
  const { result, response, started, save } = delayedUpload();
  const finish = mock(async () => true);
  await act(async () => {
    const flush = result.current.flushPendingChanges();
    await started.promise;
    window.dispatchEvent(new Event("online"));
    const close = result.current.finishAfterCheckpoints(finish);
    response.resolve(offline());
    await flush;
    expect(await close).toBe(true);
  });
  expect(save).toHaveBeenCalledTimes(1);
  expect(finish).toHaveBeenCalledTimes(1);
});

test("a final snapshot serialized for a replaced session is never uploaded", async () => {
  const { result, rerender, saveCheckpoint, response } = delayedUpload();
  const started = Promise.withResolvers<undefined>();
  const serialized = Promise.withResolvers<ArrayBuffer>();
  // Settle even an erroneous upload so the assertion detects it directly.
  response.resolve({ type: "saved" });
  const leaving = result.current.finishAfterCheckpoints(async (prepare) => {
    const checkpoint = prepare();
    expect(checkpoint).not.toBeNull();
    const outcome = await checkpoint?.(
      editorOf(async () => {
        started.resolve(undefined);
        return await serialized.promise;
      }),
    );
    return outcome?.type === "answered";
  });
  await started.promise;
  rerender(openTestDraft({ entityId: "letter" }).draft);
  await act(async () => {
    serialized.resolve(new ArrayBuffer(4));
    expect(await leaving).toBe(false);
  });
  expect(saveCheckpoint).not.toHaveBeenCalled();
});

test.each([true, false])(
  "a failed write cannot close the replacement (waiting for the copy: %s)",
  async (waitingForCopy) => {
    const started = Promise.withResolvers<undefined>();
    const resume = Promise.withResolvers<undefined>();
    const pause = async () => {
      started.resolve(undefined);
      await resume.promise;
    };
    const keep = mock(async (): Promise<UnwrittenText> => {
      if (waitingForCopy) {
        await pause();
      }
      return { type: "kept", end: null };
    });
    const { result, rerender } = delayedUpload(undefined, keep);
    const leaving = result.current.finishAfterCheckpoints(async (prepare) => {
      const outcome = await prepare()?.(
        editorOf(async () => {
          if (!waitingForCopy) {
            await pause();
          }
          return null;
        }),
      );
      return outcome?.type === "unwritten";
    });
    await started.promise;
    rerender(openTestDraft({ entityId: "letter" }).draft);
    await act(async () => {
      resume.resolve(undefined);
      expect(await leaving).toBe(false);
    });
    expect(keep).toHaveBeenCalledTimes(waitingForCopy ? 1 : 0);
  },
);

test("a leave that waits for a decision never ends the session that replaced its own", async () => {
  const { result, rerender } = delayedUpload();
  const decision = Promise.withResolvers<undefined>();
  const finish = mock(async () => true);
  const leaving = result.current.finishAfterCheckpoints(
    finish,
    decision.promise,
  );
  rerender(openTestDraft({ entityId: "letter" }).draft);
  const finishNext = mock(async () => true);
  await act(async () => {
    // The replacement has a leave of its own, which waits for nothing.
    expect(await result.current.finishAfterCheckpoints(finishNext)).toBe(true);
    decision.resolve(undefined);
    expect(await leaving).toBe(false);
  });
  expect(finish).not.toHaveBeenCalled();
  expect(finishNext).toHaveBeenCalledTimes(1);
});

test("a leave asked for while the document loads goes through once it has loaded", async () => {
  const { result, rerender } = delayedUpload();
  rerender(null);
  const decision = Promise.withResolvers<undefined>();
  const finish = mock(async () => true);
  const first = result.current.finishAfterCheckpoints(finish, decision.promise);
  rerender(DRAFT);
  const second = result.current.finishAfterCheckpoints(finish);
  await act(async () => {
    decision.resolve(undefined);
    expect(await Promise.all([first, second])).toEqual([true, true]);
  });
  expect(finish).toHaveBeenCalledTimes(1);
});

test("the end of an older close leaves the save its replacement has queued", async () => {
  const { result, rerender, response, saveCheckpoint } = delayedUpload();
  response.resolve({ type: "saved" });
  const closed = Promise.withResolvers<boolean>();
  const started = Promise.withResolvers<undefined>();
  const leaving = result.current.finishAfterCheckpoints(async () => {
    started.resolve(undefined);
    return await closed.promise;
  });
  await started.promise;
  rerender(openTestDraft({ entityId: "letter" }).draft);
  act(() => result.current.handleChange());
  await act(async () => {
    closed.resolve(true);
    expect(await leaving).toBe(true);
  });
  expect(saveCheckpoint).not.toHaveBeenCalled();

  // Hiding the page sends a queued save at once, and only a queued one.
  jest.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
  await act(async () => {
    document.dispatchEvent(new Event("visibilitychange"));
    await Promise.resolve();
  });
  await waitFor(() => expect(saveCheckpoint).toHaveBeenCalledTimes(1));
});

test("a session saves and closes while the one it replaced is still closing", async () => {
  const { result, rerender, response, saveCheckpoint } = delayedUpload();
  response.resolve({ type: "saved" });
  const closed = Promise.withResolvers<boolean>();
  const started = Promise.withResolvers<undefined>();
  const leaving = result.current.finishAfterCheckpoints(async () => {
    started.resolve(undefined);
    return await closed.promise;
  });
  await started.promise;
  rerender(openTestDraft({ entityId: "letter" }).draft);

  await act(async () => await result.current.flushPendingChanges());
  expect(saveCheckpoint).toHaveBeenCalledTimes(1);
  const closedNext = Promise.withResolvers<boolean>();
  const startedNext = Promise.withResolvers<undefined>();
  const leavingNext = result.current.finishAfterCheckpoints(async () => {
    startedNext.resolve(undefined);
    return await closedNext.promise;
  });
  await startedNext.promise;
  await act(async () => {
    closed.resolve(true);
    expect(await leaving).toBe(true);
  });
  // The end of the older close does not unlock this one.
  expect(result.current.isClosing).toBe(true);
  await act(async () => {
    closedNext.resolve(false);
    expect(await leavingNext).toBe(false);
  });
  expect(result.current.isClosing).toBe(false);
});

test("a replacement session cannot inherit a pending reconnect or late failure", async () => {
  const { result, response, started, rerender, save, setAutosaveStatus } =
    delayedUpload();
  const flush = result.current.flushPendingChanges();
  await started.promise;
  act(() => {
    window.dispatchEvent(new Event("online"));
  });
  rerender(openTestDraft({ entityId: "letter" }).draft);
  await act(async () => {
    response.resolve(offline());
    await flush;
    window.dispatchEvent(new Event("online"));
  });
  expect(save).toHaveBeenCalledTimes(1);
  expect(setAutosaveStatus).not.toHaveBeenCalledWith("failed");
});

test("full storage is named as the reason, and only a new change is saved again", async () => {
  jest.useFakeTimers();
  // The copy beside the document needs room as well.
  let copy: UnwrittenText = { type: "recover", recover: async () => false };
  let isFull = true;
  const setAutosaveStatus = mock(() => {});
  const saveCheckpoint = mock(async (): Promise<CheckpointOutcome> =>
    isFull
      ? {
          type: "refused",
          error: new APIError({
            status: 413,
            code: STORAGE_FULL_CODE,
            message: "Full.",
          }),
        }
      : { type: "saved" },
  );
  const { result } = renderHook(() =>
    useDocxCheckpointAutosave({
      editorRef: {
        current: editorOf(mock(async () => new ArrayBuffer(4))),
      },
      hasSessionChangesRef: { current: false },
      isCollaborativeEditing: false,
      isUnlocked: true,
      keepUnwritten: async () => copy,
      draft: DRAFT,
      record: UNWATCHED,
      saveCheckpoint,
      setAutosaveStatus,
      timingSurface: "full-view",
    }),
  );
  act(() => result.current.handleChange());
  await act(async () => await result.current.flushPendingChanges());
  expect(setAutosaveStatus).toHaveBeenLastCalledWith("storageFull");
  await act(async () => {
    window.dispatchEvent(new Event("online"));
    // Longer than any wait between two tries of a save that failed.
    jest.advanceTimersByTime(10 * SAVE_RETRY_MAX_MS);
  });
  expect(saveCheckpoint).toHaveBeenCalledTimes(1);

  // A copy that found room is what the person needs to know of.
  copy = { type: "kept", end: null };
  act(() => result.current.handleChange());
  await act(async () => await result.current.flushPendingChanges());
  expect(setAutosaveStatus).toHaveBeenLastCalledWith("kept");

  isFull = false;
  act(() => result.current.handleChange());
  await act(async () => await result.current.flushPendingChanges());
  expect(saveCheckpoint).toHaveBeenCalledTimes(3);
  expect(setAutosaveStatus).toHaveBeenLastCalledWith("synced");
});

test("reconnecting retries a lost checkpoint once without waiting for another edit", async () => {
  let online = false;
  const setAutosaveStatus = mock(() => {});
  const save = mock(async () => new ArrayBuffer(4));
  const { result } = renderHook(() =>
    useDocxCheckpointAutosave({
      editorRef: { current: editorOf(save) },
      hasSessionChangesRef: { current: false },
      isCollaborativeEditing: false,
      isUnlocked: true,
      keepUnwritten: neverUnwritten,
      draft: DRAFT,
      record: UNWATCHED,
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

test("an acceptance made during a save goes out with the next one", async () => {
  jest.useFakeTimers();
  const { apply, draft } = openTestDraft({ entityId: "document" });
  const accepted = { id: "suggestion", appliedMode: "direct" } as const;
  const change: { apply: DraftApply | null } = { apply: null };
  const serializing = Promise.withResolvers<ArrayBuffer>();
  const save = mock(async () => new ArrayBuffer(4)).mockImplementationOnce(
    async () => await serializing.promise,
  );
  const saveCheckpoint = mock(
    async (
      ..._args: Parameters<EditSession["saveCheckpoint"]>
    ): Promise<CheckpointOutcome> => ({ type: "saved" }),
  );
  const { result } = renderHook(() =>
    useDocxCheckpointAutosave({
      editorRef: { current: editorOf(save) },
      hasSessionChangesRef: { current: false },
      isCollaborativeEditing: false,
      isUnlocked: true,
      keepUnwritten: neverUnwritten,
      record: UNWATCHED,
      saveCheckpoint,
      draft,
      setAutosaveStatus: () => {},
      timingSurface: "full-view",
    }),
  );
  await act(async () => {
    const flush = result.current.flushPendingChanges();
    await Promise.resolve();
    change.apply = apply(acceptedDirectly(accepted.id));
    serializing.resolve(new ArrayBuffer(4));
    await flush;
  });
  expect(saveCheckpoint.mock.calls).toEqual([[expect.any(ArrayBuffer), []]]);
  await act(async () => jest.advanceTimersByTime(10_000));
  expect(saveCheckpoint).toHaveBeenLastCalledWith(expect.any(ArrayBuffer), [
    accepted,
  ]);

  act(() =>
    refuseInApply(
      new Set([accepted.id]),
      change.apply ?? panic("Nothing was accepted"),
    ),
  );
  await act(async () => jest.advanceTimersByTime(10_000));
  expect(saveCheckpoint).toHaveBeenLastCalledWith(expect.any(ArrayBuffer), []);
});

test("text the server has a row for only now is named by a save that does not wait", async () => {
  jest.useFakeTimers();
  const { apply, draft } = openTestDraft({ entityId: "document" });
  const saveCheckpoint = mock(
    async (
      ..._args: Parameters<EditSession["saveCheckpoint"]>
    ): Promise<CheckpointOutcome> => ({ type: "saved" }),
  );
  const { result } = renderHook(() =>
    useDocxCheckpointAutosave({
      editorRef: { current: editorOf(async () => new ArrayBuffer(4)) },
      hasSessionChangesRef: { current: false },
      isCollaborativeEditing: false,
      isUnlocked: true,
      keepUnwritten: neverUnwritten,
      record: UNWATCHED,
      saveCheckpoint,
      draft,
      setAutosaveStatus: () => {},
      timingSurface: "full-view",
    }),
  );
  await act(async () => {
    apply({ id: "local", persisted: false, appliedMode: "direct" });
    await result.current.flushPendingChanges();
  });
  expect(saveCheckpoint.mock.calls.at(-1)?.[1]).toEqual([]);
  const before = saveCheckpoint.mock.calls.length;

  // No time passes from here on.
  await act(async () =>
    nameStoredSuggestions("document", { local: "suggestion" }),
  );
  expect(saveCheckpoint.mock.calls.slice(before)).toEqual([
    [expect.any(ArrayBuffer), [{ id: "suggestion", appliedMode: "direct" }]],
  ]);
  await act(async () => jest.advanceTimersByTime(10_000));
  expect(saveCheckpoint).toHaveBeenCalledTimes(before + 1);
});

const unwritable = (keepUnwritten: () => Promise<UnwrittenText>) => {
  const setAutosaveStatus = mock(() => {});
  const saveCheckpoint = mock(async () => offline());
  const { result } = renderHook(() =>
    useDocxCheckpointAutosave({
      editorRef: { current: editorOf(async () => null) },
      hasSessionChangesRef: { current: false },
      isCollaborativeEditing: false,
      isUnlocked: true,
      keepUnwritten,
      record: UNWATCHED,
      saveCheckpoint,
      draft: DRAFT,
      setAutosaveStatus,
      timingSurface: "full-view",
    }),
  );
  return { result, saveCheckpoint, setAutosaveStatus };
};

test("a document that cannot be written is kept as a copy and says so", async () => {
  const keepUnwritten = mock(async (): Promise<UnwrittenText> => ({
    type: "kept",
    end: null,
  }));
  const { result, saveCheckpoint, setAutosaveStatus } =
    unwritable(keepUnwritten);
  act(() => result.current.handleChange());
  await act(async () => await result.current.flushPendingChanges());
  expect(keepUnwritten).toHaveBeenCalledTimes(1);
  expect(saveCheckpoint).not.toHaveBeenCalled();
  expect(setAutosaveStatus).toHaveBeenLastCalledWith("kept");
});

test("text no server has is not called saved and is sent on reconnecting", async () => {
  let text: UnwrittenText = { type: "onScreen", error: new Error("offline") };
  const keepUnwritten = mock(async () => text);
  const { result, setAutosaveStatus } = unwritable(keepUnwritten);
  act(() => result.current.handleChange());
  await act(async () => await result.current.flushPendingChanges());
  expect(setAutosaveStatus).toHaveBeenLastCalledWith("failed");
  text = { type: "kept", end: null };
  await act(async () => {
    window.dispatchEvent(new Event("online"));
  });
  expect(keepUnwritten).toHaveBeenCalledTimes(2);
  expect(setAutosaveStatus).toHaveBeenLastCalledWith("kept");
});
