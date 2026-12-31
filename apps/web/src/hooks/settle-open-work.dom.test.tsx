import type { ReactElement } from "react";

import { panic, Result } from "better-result";
import { afterAll, afterEach, expect, jest, mock, spyOn, test } from "bun:test";

import {
  registerDomEnvironment,
  unregisterDomEnvironment,
} from "@stll/property-testing/dom-environment";
import { restoreRealTimers } from "@stll/property-testing/fake-timers";

registerDomEnvironment({ url: "http://localhost:3000/editor" });

const { act, cleanup, fireEvent, render, screen, waitFor } =
  await import("@testing-library/react");
const { useState } = await import("react");
const {
  createBrowserHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} = await import("@tanstack/react-router");
const { IntlProvider } = await import("use-intl");
const { OpenWorkQuestionHost } =
  await import("@/routes/-open-work-question-host");
const { loadLocaleMessages } = await import("@/i18n/i18n-store");
const { SAVE_ANSWER_WAIT_MS } = await import("./open-work");
const {
  leaveOpenWork,
  prepareSignIn,
  settleBeforeSessionChange: settle,
} = await import("./settle-open-work");
// Starting the change mounts the question host. Its answer comes from a later click.
const settleBeforeSessionChange = async <T,>(
  ...args: Parameters<typeof settle<T>>
) => {
  const change = Promise.withResolvers<Awaited<ReturnType<typeof settle<T>>>>();
  act(() => change.resolve(settle(...args)));
  return await change.promise;
};
const { holdUnsavedWork, useUnsavedWork } = await import("./use-unsaved-work");
const { useTimedSave } = await import("./use-timed-save");
const { isTypedTextHeld } = await import("./typed-text");
const { duringPageWork } = await import("@/lib/account/page-work");
const { createUnconfirmedEdits } =
  await import("@/components/docx/unconfirmed-edits");

const messages = await loadLocaleMessages("en");
const LEAVE = messages.session.leaveAction;
const { goBackToEditing: STAY } = messages.common;

const histories: ReturnType<typeof createBrowserHistory>[] = [];
afterEach(async () => {
  restoreRealTimers();
  await act(async () => cleanup());
  for (const history of histories.splice(0)) {
    history.destroy();
  }
  // A page that ended with its session would leave the next test's work out.
  await leaveOpenWork(async () => await Promise.resolve());
});
afterAll(async () => await unregisterDomEnvironment());

const renderPage = async (editors: ReactElement | null) => {
  window.history.replaceState(null, "", "/editor");
  const history = createBrowserHistory();
  histories.push(history);
  const root = createRootRoute({
    component: () => (
      <>
        <Outlet />
        <OpenWorkQuestionHost />
      </>
    ),
  });
  const router = createRouter({
    routeTree: root.addChildren([
      createRoute({
        getParentRoute: () => root,
        path: "/editor",
        component: () => editors,
      }),
      createRoute({ getParentRoute: () => root, path: "/elsewhere" }),
    ]),
    history,
  });
  await router.load();
  render(
    <IntlProvider locale="en" messages={messages} timeZone="UTC">
      <RouterProvider router={router} />
    </IntlProvider>,
  );
  return history;
};

/** An editor with unsaved text and a dialog of its own. */
const Editor = ({ name }: { name: string }) => {
  const [text, setText] = useState(`${name} text`);
  const blocker = useUnsavedWork({
    surface: "playbook-editor",
    guard: "confirm-navigation",
    isDirty: text !== "",
  });
  return (
    <>
      <input
        aria-label={name}
        dir="ltr"
        onChange={({ target }) => setText(target.value)}
        value={text}
      />
      {blocker.status === "blocked" ? (
        <>
          <button onClick={blocker.reset} type="button">
            {`Stay in ${name}`}
          </button>
          <button onClick={blocker.proceed} type="button">
            {`Leave ${name}`}
          </button>
        </>
      ) : null}
    </>
  );
};

const Guarded = ({
  options,
}: {
  options: Parameters<typeof useUnsavedWork>[0];
}) => {
  useUnsavedWork(options);
  return null;
};

const press = async (name: string) => {
  const button = await screen.findByRole("button", { name });
  await act(async () => {
    fireEvent.click(button);
  });
};
const textOf = (name: string) =>
  screen.getByRole("textbox", { name }).getAttribute("value");
/** Closes the tab: false when the browser asks first. */
const closeTab = () =>
  window.dispatchEvent(new Event("beforeunload", { cancelable: true }));
const changeSession = () => mock(async () => await Promise.resolve("changed"));

test("staying in the second editor keeps the work of the first one, which was to be left", async () => {
  const history = await renderPage(
    <>
      <Editor name="first" />
      <Editor name="second" />
    </>,
  );
  const change = changeSession();
  const outcome = settleBeforeSessionChange(change);
  await press("Leave first");
  await press("Stay in second");

  expect(await outcome).toEqual({ type: "stayed" });
  expect(change).not.toHaveBeenCalled();
  expect(textOf("first")).toBe("first text");
  expect(textOf("second")).toBe("second text");

  // Both still guard it.
  expect(closeTab()).toBe(false);
  await act(async () => history.push("/elsewhere"));
  await press("Stay in first");
  expect(history.location.pathname).toBe("/editor");
});

test("a save that never answers is offered to be left", async () => {
  await renderPage(
    <Guarded
      options={{
        surface: "document-docx-editor",
        guard: "decide-navigation",
        isDirty: true,
        onSessionChange: {
          type: "save",
          save: async () => await Promise.withResolvers<boolean>().promise,
        },
        shouldBlockNavigation: async () => await Promise.resolve(true),
      }}
    />,
  );
  jest.useFakeTimers();
  const change = changeSession();
  const outcome = settleBeforeSessionChange(change);
  await act(async () => {
    for (let turn = 0; turn < 4; turn += 1) {
      await Promise.resolve();
    }
    jest.advanceTimersByTime(SAVE_ANSWER_WAIT_MS);
    restoreRealTimers();
  });

  screen.getByText(messages.session.unfinishedWork);
  expect(change).not.toHaveBeenCalled();
  await press(LEAVE);
  expect(await outcome).toEqual({ type: "ran", result: "changed" });
});

test("a second click while one is asked about or on its way starts nothing", async () => {
  await renderPage(<Editor name="note" />);
  const answered = Promise.withResolvers<string>();
  const first = mock(async () => await answered.promise);
  const second = changeSession();
  const outcome = settleBeforeSessionChange(first);
  await screen.findByRole("button", { name: "Leave note" });
  expect(await settleBeforeSessionChange(second)).toEqual({ type: "stayed" });

  await press("Leave note");
  expect(await settleBeforeSessionChange(second)).toEqual({ type: "stayed" });
  answered.resolve("changed");

  expect(await outcome).toEqual({ type: "ran", result: "changed" });
  expect(first).toHaveBeenCalledTimes(1);
  expect(second).not.toHaveBeenCalled();
});

test("a session that ends while the question is open is not changed once more", async () => {
  await renderPage(<Editor name="note" />);
  const change = changeSession();
  const outcome = settleBeforeSessionChange(change);
  await screen.findByRole("button", { name: "Leave note" });
  await leaveOpenWork(async (left) => {
    left.endPage();
    await Promise.resolve();
  });
  await press("Leave note");

  expect(await outcome).toEqual({ type: "stayed" });
  expect(change).not.toHaveBeenCalled();
  expect(closeTab()).toBe(true);
});

test("work that was left holds nothing back while the session changes, and is guarded again when that fails", async () => {
  const history = await renderPage(<Editor name="note" />);
  const answered = Promise.withResolvers<string>();
  const outcome = Result.tryPromise(
    async () =>
      await settleBeforeSessionChange(async () => await answered.promise),
  );
  await press("Leave note");
  expect(closeTab()).toBe(true);

  await act(async () => {
    answered.reject(new DOMException("The request failed"));
    await outcome;
  });
  expect((await outcome).isErr()).toBe(true);
  expect(closeTab()).toBe(false);
  await act(async () => history.push("/elsewhere"));
  await press("Leave note");
  await waitFor(() => expect(history.location.pathname).toBe("/elsewhere"));
});

test("a page that ends with its session does not ask again", async () => {
  await renderPage(<Editor name="note" />);
  const outcome = settleBeforeSessionChange(async (left) => {
    left.endPage();
    await Promise.resolve();
  });
  await press("Leave note");
  await outcome;

  expect(closeTab()).toBe(true);
});

/** Two guards of one editor, as a page and the session it hosts have them. */
const HostedEditor = () => {
  const [isDirty, setIsDirty] = useState(true);
  useUnsavedWork({
    surface: "document-docx-editor",
    guard: "decide-navigation",
    isDirty,
    onSessionChange: {
      type: "save",
      save: async () => {
        act(() => setIsDirty(false));
        return await Promise.resolve(true);
      },
    },
    shouldBlockNavigation: async () => await Promise.resolve(true),
  });
  useUnsavedWork({ surface: "docx-edit-session", guard: "unload", isDirty });
  return null;
};

test("work that another guard's save has stored is not asked about", async () => {
  await renderPage(<HostedEditor />);

  expect(await settleBeforeSessionChange(changeSession())).toEqual({
    type: "ran",
    result: "changed",
  });
});

const PARKED = { surface: "playbook-editor", guard: "unload" } as const;
const MESSAGE = {
  surface: "chat-draft",
  guard: "unload",
  isDirty: true,
} as const;
const SAVING = {
  surface: "skill-editor",
  guard: "decide-navigation",
  isDirty: true,
  shouldBlockNavigation: async () => await Promise.resolve(true),
} as const;
const saveThat = (isSaved: boolean) => ({
  type: "save" as const,
  save: async () => await Promise.resolve(isSaved),
});

for (const {
  name,
  options,
  isAsked,
  question = messages.common.leaveUnsavedDescription,
} of [
  {
    name: "a parked editor with unsaved text",
    options: { ...PARKED, isDirty: true },
    isAsked: true,
  },
  {
    name: "a parked editor that is saved",
    options: { ...PARKED, isDirty: false },
    isAsked: false,
  },
  {
    name: "a message the person typed",
    options: { ...MESSAGE, isOwnWork: () => true },
    isAsked: true,
  },
  {
    name: "a message the app filled in",
    options: { ...MESSAGE, isOwnWork: () => false },
    isAsked: false,
  },
  {
    name: "a message that holds only a file",
    options: {
      ...MESSAGE,
      isOwnWork: () => false,
      isLostOnClose: () => true,
    },
    isAsked: false,
  },
  {
    name: "an editor that could not save",
    options: { ...SAVING, onSessionChange: saveThat(false) },
    isAsked: true,
    question: messages.session.unfinishedWork,
  },
  {
    name: "a guard whose editor has another one that saves",
    options: { ...SAVING, onSessionChange: { type: "covered" } },
    isAsked: false,
  },
  {
    name: "a running upload",
    options: { surface: "file-upload", guard: "unload", isDirty: true },
    isAsked: false,
  },
] satisfies {
  name: string;
  options: Parameters<typeof useUnsavedWork>[0];
  isAsked: boolean;
  question?: string;
}[]) {
  test(`${name} is ${isAsked ? "" : "not "}asked about before the session changes`, async () => {
    await renderPage(<Guarded options={options} />);
    const change = changeSession();
    const outcome = settleBeforeSessionChange(change);
    if (isAsked) {
      await screen.findByText(question);
      expect(change).not.toHaveBeenCalled();
      await press(STAY);
      expect(await outcome).toEqual({ type: "stayed" });
      return;
    }
    expect(await outcome).toEqual({ type: "ran", result: "changed" });
  });
}

const SavingEditor = () => {
  const [isDirty, setIsDirty] = useState(true);
  useUnsavedWork({
    ...SAVING,
    isDirty,
    onSessionChange: {
      type: "save",
      save: async () => {
        act(() => setIsDirty(false));
        return await Promise.resolve(true);
      },
    },
  });
  return null;
};

test("an editor that saves is not asked about before the session changes", async () => {
  await renderPage(<SavingEditor />);

  expect(await settleBeforeSessionChange(changeSession())).toEqual({
    type: "ran",
    result: "changed",
  });
});

test("work a module holds beyond its editor is asked about until it is released", async () => {
  await renderPage(null);
  const release = holdUnsavedWork("contact-notes");
  const outcome = settleBeforeSessionChange(changeSession());
  await press(STAY);
  expect(await outcome).toEqual({ type: "stayed" });
  release();
  expect(await settleBeforeSessionChange(changeSession())).toEqual({
    type: "ran",
    result: "changed",
  });
});

test("a page that cannot ask lets the person leave", async () => {
  const release = holdUnsavedWork("contact-notes");
  const outcome = await settleBeforeSessionChange(changeSession());
  release();
  expect(outcome.type === "ran" ? outcome.result : panic("Stayed")).toBe(
    "changed",
  );
});

const NOTE_WAIT_MS = 60_000;

/** A field that stores its text a while after the last change. */
const Note = ({ store }: { store: (text: string) => Promise<boolean> }) => {
  const save = useTimedSave({
    save: store,
    waitMs: NOTE_WAIT_MS,
  });
  return (
    <input
      aria-label="note"
      onBlur={() => save.flush()}
      dir="ltr"
      onChange={({ target }) => save(target.value)}
    />
  );
};

const failedNote = async (store: (value: string) => Promise<boolean>) => {
  const sent: string[] = [];
  await renderPage(
    <Note
      store={async (text) => {
        sent.push(text);
        return sent.length === 1 ? false : await store(text);
      }}
    />,
  );
  const field = screen.getByRole("textbox", { name: "note" });
  fireEvent.change(field, { target: { value: "initial" } });
  await act(async () => {
    fireEvent.blur(field);
  });
  expect(sent).toEqual(["initial"]);
  expect(isTypedTextHeld()).toBe(true);
  return { field, sent };
};

const changes = [{ kind: "organization" }, { kind: "sign-out" }] as const;
test.each(changes)(
  "a refused retry asks before $kind and keeps the text when staying",
  async ({ kind }) => {
    let stored = "";
    const { field, sent } = await failedNote(async (text) => {
      if (text === "initial") {
        return false;
      }
      stored = text;
      return true;
    });
    const change = changeSession();
    const outcome = settleBeforeSessionChange(change, kind);
    await screen.findByText(messages.session.unfinishedWork);
    await press(STAY);
    expect(await outcome).toEqual({ type: "stayed" });
    expect(change).not.toHaveBeenCalled();
    expect(isTypedTextHeld()).toBe(true);
    expect(screen.getByDisplayValue("initial")).toBe(field);
    expect(sent).toEqual(["initial", "initial"]);
    fireEvent.change(field, { target: { value: "revised" } });
    expect(await settleBeforeSessionChange(change, kind)).toEqual({
      type: "ran",
      result: "changed",
    });
    expect(sent).toEqual(["initial", "initial", "revised"]);
    expect(stored).toBe("revised");
    expect(isTypedTextHeld()).toBe(false);
  },
);

test.each(changes)(
  "an earlier failed timed save retries before $kind",
  async ({ kind }) => {
    const retry = Promise.withResolvers<boolean>();
    let stored = "";
    const { sent } = await failedNote(async (text) => {
      await retry.promise;
      stored = text;
      return true;
    });
    const change = changeSession();
    const outcome = settleBeforeSessionChange(change, kind);
    await waitFor(() =>
      expect(sent.length === 2 || change.mock.calls.length > 0).toBe(true),
    );
    expect(change).not.toHaveBeenCalled();
    expect(sent).toEqual(["initial", "initial"]);
    retry.resolve(true);
    expect(await outcome).toEqual({ type: "ran", result: "changed" });
    expect(stored).toBe("initial");
    expect(isTypedTextHeld()).toBe(false);
  },
);

test("typing during retry waits for the newest text before changing organization", async () => {
  const retry = Promise.withResolvers<boolean>();
  const latest = Promise.withResolvers<boolean>();
  let stored = "";
  const { field, sent } = await failedNote(async (text) => {
    await (text === "initial" ? retry : latest).promise;
    stored = text;
    return true;
  });
  const change = changeSession();
  const outcome = settleBeforeSessionChange(change);
  await waitFor(() =>
    expect(sent.length === 2 || change.mock.calls.length > 0).toBe(true),
  );
  expect(change).not.toHaveBeenCalled();
  fireEvent.change(field, { target: { value: "new" } });
  retry.resolve(true);
  await waitFor(() => expect(sent).toEqual(["initial", "initial", "new"]));
  expect(isTypedTextHeld()).toBe(true);
  expect(change).not.toHaveBeenCalled();
  latest.resolve(true);
  expect(await outcome).toEqual({ type: "ran", result: "changed" });
  expect(stored).toBe("new");
  expect(isTypedTextHeld()).toBe(false);
});

test("an older reply cannot clear the latest refused text", async () => {
  const first = Promise.withResolvers<boolean>();
  const sent: string[] = [];
  await renderPage(
    <Note
      store={async (text) => {
        sent.push(text);
        return text === "first" ? await first.promise : sent.length > 2;
      }}
    />,
  );
  const field = screen.getByRole("textbox", { name: "note" });
  for (const value of ["first", "second"]) {
    fireEvent.change(field, { target: { value } });
    await act(async () => {
      fireEvent.blur(field);
    });
  }
  await act(async () => {
    first.resolve(true);
  });
  expect(isTypedTextHeld()).toBe(true);
  expect(await settleBeforeSessionChange(changeSession())).toEqual({
    type: "ran",
    result: "changed",
  });
  expect(sent).toEqual(["first", "second", "second"]);
  expect(isTypedTextHeld()).toBe(false);
});

test("another sign-in waits for a successful retry of a failed timed save", async () => {
  let stored = "";
  const sent: string[] = [];
  await renderPage(
    <Note
      store={async (text) => {
        sent.push(text);
        if (sent.length === 1) {
          return false;
        }
        stored = text;
        return true;
      }}
    />,
  );
  const open = mock(() => undefined);
  fireEvent.change(screen.getByRole("textbox", { name: "note" }), {
    target: { value: "initial" },
  });
  await act(async () => {
    expect(await prepareSignIn(open)).toBe("unsaved");
  });
  expect(open).not.toHaveBeenCalled();
  await act(async () => {
    expect(await prepareSignIn(open)).toBe("saved");
  });
  expect(sent).toEqual(["initial", "initial"]);
  expect(stored).toBe("initial");
  expect(open).not.toHaveBeenCalled();
  await act(async () => {
    expect(await prepareSignIn(open)).toBe("opened");
  });
  expect(open).toHaveBeenCalledTimes(1);
});

test("text typed a moment ago is stored before the session changes", async () => {
  const log: string[] = [];
  const answer = Promise.withResolvers<boolean>();
  await renderPage(
    <Note
      store={async (text) => {
        log.push(`send ${text}`);
        const stored = await answer.promise;
        log.push("stored");
        return stored;
      }}
    />,
  );
  fireEvent.change(screen.getByRole("textbox", { name: "note" }), {
    target: { value: "last word" },
  });

  const outcome = settleBeforeSessionChange(async () => {
    log.push("change");
    return await Promise.resolve("changed");
  });
  await screen.findByText(messages.common.saving);
  expect(log).toEqual(["send last word"]);
  await act(async () => {
    answer.resolve(true);
    await outcome;
  });

  expect(log).toEqual(["send last word", "stored", "change"]);
  expect(screen.queryByText(messages.common.saving)).toBeNull();
});

test("the last word of a shared document is confirmed before the session changes", async () => {
  const edits = createUnconfirmedEdits();
  await renderPage(
    <Guarded
      options={{
        surface: "docx-edit-session",
        guard: "unload",
        isDirty: false,
        isDirtyNow: edits.isAny,
        onSessionChange: {
          type: "save",
          save: async () => {
            await edits.confirmed();
            return true;
          },
        },
      }}
    />,
  );
  edits.report(1);
  const change = mock(async () => await Promise.resolve(edits.isAny()));
  const outcome = settleBeforeSessionChange(change);
  await screen.findByText(messages.common.saving);
  expect(change).not.toHaveBeenCalled();

  await act(async () => {
    edits.report(0);
    await outcome;
  });
  expect(await outcome).toEqual({ type: "ran", result: false });
});

test("whoever cancels the wait keeps the page, and the save goes on", async () => {
  await renderPage(null);
  const answer = Promise.withResolvers<string>();
  const save = duringPageWork("write", async () => await answer.promise);
  const change = changeSession();
  const outcome = settleBeforeSessionChange(change, "sign-out");
  await screen.findByText(messages.common.signingOut);

  await press(messages.common.cancel);
  expect(await outcome).toEqual({ type: "stayed" });
  expect(change).not.toHaveBeenCalled();
  expect(screen.queryByText(messages.common.signingOut)).toBeNull();

  answer.resolve("stored");
  expect(await save).toBe("stored");
});

test("a save refused during the wait is asked about", async () => {
  await renderPage(null);
  const answer = Promise.withResolvers<boolean>();
  const save = duringPageWork("write", async () => await answer.promise, {
    isDone: (stored) => stored,
  });
  const change = changeSession();
  const outcome = settleBeforeSessionChange(change);
  await act(async () => {
    answer.resolve(false);
    await save;
  });

  await screen.findByText(messages.session.unfinishedWork);
  expect(change).not.toHaveBeenCalled();
  await press(STAY);
  expect(await outcome).toEqual({ type: "stayed" });
});

test.each([
  { answer: LEAVE, expected: { type: "ran", result: "changed" } },
  { answer: STAY, expected: { type: "stayed" } },
])(
  "unsaved text beside an upload that fails is one question: $answer",
  async ({ answer, expected }) => {
    await renderPage(
      <Guarded
        options={{ surface: "playbook-editor", guard: "unload", isDirty: true }}
      />,
    );
    const file = Promise.withResolvers<boolean>();
    const upload = duringPageWork("upload", async () => await file.promise, {
      isDone: (stored) => stored,
    });
    const change = changeSession();
    const outcome = settleBeforeSessionChange(change);
    await screen.findByText(messages.common.uploading);
    expect(screen.queryByRole("button", { name: LEAVE })).toBeNull();
    await act(async () => {
      file.resolve(false);
      await upload;
    });

    await screen.findByText(messages.session.unfinishedWork);
    expect(change).not.toHaveBeenCalled();
    await press(answer);
    expect(await outcome).toEqual(expected);
    expect(change).toHaveBeenCalledTimes(answer === LEAVE ? 1 : 0);
  },
);

/** An editor that is empty until the person types. */
const EmptyEditor = ({
  options,
}: {
  options: Parameters<typeof useUnsavedWork>[0];
}) => {
  const [text, setText] = useState("");
  useUnsavedWork({ ...options, isDirty: text !== "" });
  return (
    <input
      aria-label="note"
      dir="ltr"
      onChange={({ target }) => setText(target.value)}
      value={text}
    />
  );
};

/** An editor the person opens, which holds text from then on. */
const OpenedEditor = () => {
  const [isOpen, setIsOpen] = useState(false);
  return isOpen ? (
    <Editor name="note" />
  ) : (
    <button onClick={() => setIsOpen(true)} type="button">
      {messages.common.open}
    </button>
  );
};

const typeNote = () =>
  fireEvent.change(screen.getByRole("textbox", { name: "note" }), {
    target: { value: "last word" },
  });

test.each([
  {
    name: "an editor with a dialog of its own",
    editor: (
      <EmptyEditor
        options={{
          surface: "playbook-editor",
          guard: "confirm-navigation",
          isDirty: false,
        }}
      />
    ),
    edit: typeNote,
  },
  {
    name: "an editor that saves",
    editor: (
      <EmptyEditor options={{ ...SAVING, onSessionChange: saveThat(true) }} />
    ),
    edit: typeNote,
  },
  {
    name: "a parked editor",
    editor: <EmptyEditor options={{ ...PARKED, isDirty: false }} />,
    edit: typeNote,
  },
  {
    name: "an editor opened only then",
    editor: <OpenedEditor />,
    edit: () =>
      fireEvent.click(
        screen.getByRole("button", { name: messages.common.open }),
      ),
  },
])(
  "text typed before the wait covers the page is asked about: $name",
  async ({ editor, edit }) => {
    await renderPage(editor);
    const file = Promise.withResolvers<string>();
    const upload = duringPageWork("upload", async () => await file.promise);
    const change = changeSession();
    const outcome = settleBeforeSessionChange(change);
    await act(async () => await Promise.resolve());
    expect(screen.queryByText(messages.common.uploading)).toBeNull();
    edit();
    await act(async () => {
      file.resolve("sent");
      await upload;
    });

    await screen.findByText(messages.common.leaveUnsavedDescription);
    expect(change).not.toHaveBeenCalled();
    await press(STAY);
    expect(await outcome).toEqual({ type: "stayed" });
    expect(change).not.toHaveBeenCalled();
    expect(textOf("note")).not.toBe("");
  },
);

test("text typed before the wait covers the page is stored: a timed save", async () => {
  const log: string[] = [];
  const answer = Promise.withResolvers<boolean>();
  await renderPage(
    <Note
      store={async (text) => {
        log.push(`send ${text}`);
        const stored = await answer.promise;
        log.push("stored");
        return stored;
      }}
    />,
  );
  const file = Promise.withResolvers<string>();
  const upload = duringPageWork("upload", async () => await file.promise);
  const outcome = settleBeforeSessionChange(async () => {
    log.push("change");
    return await Promise.resolve("changed");
  });
  await act(async () => await Promise.resolve());
  expect(screen.queryByText(messages.common.uploading)).toBeNull();
  typeNote();
  await act(async () => {
    file.resolve("sent");
    await upload;
  });
  await waitFor(() => expect(log).toEqual(["send last word"]));

  await act(async () => {
    answer.resolve(true);
    await outcome;
  });
  expect(log).toEqual(["send last word", "stored", "change"]);
});

test("a file that could not be prepared is not asked about", async () => {
  await renderPage(null);
  const file = Promise.withResolvers<boolean>();
  const preparing = duringPageWork("download", async () => await file.promise, {
    isDone: (prepared) => prepared,
  });
  const change = changeSession();
  const outcome = settleBeforeSessionChange(change);
  await act(async () => {
    file.resolve(false);
    await preparing;
  });
  expect(await outcome).toEqual({ type: "ran", result: "changed" });
});

test.each([
  { work: "write", isAsked: true },
  { work: "upload", isAsked: false },
] as const)(
  "a $work that takes longer than the limit is asked about: $isAsked",
  async ({ work, isAsked }) => {
    await renderPage(null);
    const limit = spyOn(AbortSignal, "timeout").mockImplementation(
      (milliseconds) => {
        expect(milliseconds).toBe(SAVE_ANSWER_WAIT_MS);
        return AbortSignal.abort();
      },
    );
    try {
      const answer = Promise.withResolvers<string>();
      const running = duringPageWork(work, async () => await answer.promise);
      const change = changeSession();
      const outcome = settleBeforeSessionChange(change);
      if (isAsked) {
        await screen.findByText(messages.session.unfinishedWork);
        await press(LEAVE);
      } else {
        await screen.findByText(messages.common.uploading);
        expect(screen.queryByText(messages.session.unfinishedWork)).toBeNull();
        expect(change).not.toHaveBeenCalled();
        await act(async () => {
          answer.resolve("sent");
          await outcome;
        });
      }
      expect(await outcome).toEqual({ type: "ran", result: "changed" });
      answer.resolve("sent");
      await running;
    } finally {
      limit.mockRestore();
    }
  },
);

test("a file that takes longer than the limit is left without a question", async () => {
  await renderPage(null);
  const limit = spyOn(AbortSignal, "timeout").mockImplementation(() =>
    AbortSignal.abort(),
  );
  const file = Promise.withResolvers<string>();
  const preparing = duringPageWork("download", async () => await file.promise);
  try {
    expect(await settleBeforeSessionChange(changeSession())).toEqual({
      type: "ran",
      result: "changed",
    });
  } finally {
    limit.mockRestore();
    file.resolve("prepared");
    await preparing;
  }
});

test("the page tells of typed text until it is stored", async () => {
  const answer = Promise.withResolvers<boolean>();
  await renderPage(<Note store={async () => await answer.promise} />);
  expect(isTypedTextHeld()).toBe(false);
  fireEvent.change(screen.getByRole("textbox", { name: "note" }), {
    target: { value: "last word" },
  });
  expect(isTypedTextHeld()).toBe(true);

  const outcome = settleBeforeSessionChange(changeSession());
  await screen.findByText(messages.common.saving);
  expect(isTypedTextHeld()).toBe(true);
  await act(async () => {
    answer.resolve(true);
    await outcome;
  });
  expect(isTypedTextHeld()).toBe(false);
});

test("an open editor holds typed text, and a running upload does not", async () => {
  await renderPage(
    <Guarded
      options={{ surface: "file-upload", guard: "unload", isDirty: true }}
    />,
  );
  expect(isTypedTextHeld()).toBe(false);
  await act(async () => cleanup());
  await renderPage(<Editor name="note" />);
  expect(isTypedTextHeld()).toBe(true);
  fireEvent.change(screen.getByRole("textbox", { name: "note" }), {
    target: { value: "" },
  });
  expect(isTypedTextHeld()).toBe(false);
});
