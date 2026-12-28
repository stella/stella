import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import { DESKTOP_DICTATION_TRANSLATION_LANGUAGES } from "@stll/api-contract/desktop-dictation-cleanup";

GlobalRegistrator.register({ url: "http://localhost/" });

const { act, cleanup, fireEvent, render, waitFor, within } =
  await import("@testing-library/react");
const { clearMocks, mockIPC } = await import("@tauri-apps/api/mocks");
const { emit } = await import("@tauri-apps/api/event");
const { DesktopIntlProvider, defaultMessages } = await import("../src/i18n");
const { DictationSetting } = await import("../src/mainview/DictationSetting");

/** One macrotask, for the mocked IPC promises and React's scheduler. */
const nextMacrotask = async () =>
  await new Promise<void>((resolve) => {
    setImmediate(resolve);
  });

// A native answer that lands after a test's last assertion still renders,
// and React schedules its effects; both settle before the DOM goes away.
afterEach(async () => {
  await act(nextMacrotask);
  cleanup();
  clearMocks();
});

afterAll(async () => {
  await nextMacrotask();
  await GlobalRegistrator.unregister();
});

const ENABLED_SNAPSHOT = {
  appSettings: [],
  access: "available",
  cleanup: true,
  cloudAccess: "unavailable",
  cloudModel: null,
  customWords: [],
  destination: "local",
  enabled: true,
  keepsInHistory: true,
  language: {
    choice: "auto",
    inferred: ["cs", "en"],
    supported: ["cs", "en", "sk"],
  },
  shareWindowTitle: false,
  shareTextBeforeCursor: false,
  sounds: true,
  speakersOnly: true,
  textBeforeCursorAvailable: true,
  learnFromEdits: "off",
  learnFromEditsSeconds: 30,
  cleanupStyle: "polished",
  citationForm: "written",
  translateTo: null,
  cleanupPlace: "automatic",
  cleanupComputerMiss: "notOffered",
  cleanupFallback: null,
  cleanupInstructions: null,
  cleanupModel: null,
  failure: null,
  failureKeptInHistory: false,
  fixKeys: { code: "KeyT", modifiers: ["control", "alt", "shift"] },
  fixShortcut: true,
  fixShortcutTaken: false,
  holdKey: "combination",
  holdKeys: ["combination"],
  holdKeyWaiting: false,
  systemRespondsToHoldKey: false,
  instructionPhrases: {
    builtIn: ["pokyn k úpravě", "cleanup instruction"],
    mode: "builtIn",
  },
  keyMode: "holdOrLock",
  keyModes: ["holdOrLock", "hold"],
  keys: { code: "Space", modifiers: ["control", "alt"] },
  lockGestures: "doubleTap",
  model: { status: "ready" },
  modelBytes: 740_363_168,
  speechBackend: null,
  phase: "idle",
  recentApps: [],
  retypeKeys: { code: "KeyV", modifiers: ["control", "alt", "shift"] },
  retypeShortcut: true,
  retypeShortcutTaken: false,
  shortcutTaken: false,
  stopPhrases: {
    builtIn: ["konec diktátu", "end dictation", "stop dictation"],
    mode: "builtIn",
  },
  whileDictating: "nothing",
  whileDictatingOffered: ["nothing", "lower", "pause"],
};

/** Renders the setting over a native side that answers with `snapshot`. */
const renderSetting = async (
  snapshot: unknown,
  onCommand: (command: string, payload: unknown) => unknown = () => undefined,
) => {
  mockIPC((command, payload) => {
    const answered = onCommand(command, payload);
    // A test may answer the snapshot read itself, to change it between reads.
    if (command === "dictation_get_snapshot") {
      return answered ?? snapshot;
    }
    // Nothing learned yet, unless a test answers otherwise.
    if (command === "dictation_learned_get") {
      return answered ?? { fixes: [] };
    }
    return answered;
  });
  const view = render(
    <DesktopIntlProvider language="en" messages={defaultMessages}>
      <DictationSetting />
    </DesktopIntlProvider>,
  );
  await act(async () => {
    await Promise.resolve();
  });
  return view;
};

test("shows nothing at all without the feature", async () => {
  const { container } = await renderSetting({ access: "unavailable" });

  expect(container.innerHTML).toBe("");
});

test("turned off by the organization, the page says so and offers nothing", async () => {
  const { getByRole, getByText, queryByRole } = await renderSetting({
    ...ENABLED_SNAPSHOT,
    access: "managed",
    cloudAccess: "managed",
  });

  expect(
    getByRole("heading", { name: defaultMessages.dictation.title }),
  ).toBeTruthy();
  expect(getByText(defaultMessages.dictation.managed)).toBeTruthy();
  expect(queryByRole("switch")).toBeNull();
  expect(queryByRole("button")).toBeNull();
});

test.each([
  ["has no answer", undefined],
  ["sends something else", { status: "unknown" }],
])(
  "a native side that %s is reported with a way to read again",
  async (_case, answer) => {
    let reply: unknown = answer;
    const { findByRole, getByRole } = await renderSetting(
      undefined,
      (command) => (command === "dictation_get_snapshot" ? reply : undefined),
    );
    expect((await findByRole("alert")).textContent).toBe(
      defaultMessages.dictation.settingsUnread,
    );

    reply = ENABLED_SNAPSHOT;
    await act(async () => {
      fireEvent.click(
        getByRole("button", { name: defaultMessages.settings.tryAgain }),
      );
    });

    expect(
      await findByRole("switch", { name: defaultMessages.dictation.title }),
    ).toBeTruthy();
  },
);

test("shows the page to an enrolled account, with the switch in its header", async () => {
  const { getByRole } = await renderSetting(ENABLED_SNAPSHOT);

  const heading = getByRole("heading", {
    level: 1,
    name: defaultMessages.dictation.title,
  });
  expect(
    within(heading.closest("header") ?? document.body)
      .getByRole("switch", { name: defaultMessages.dictation.title })
      .getAttribute("aria-checked"),
  ).toBe("true");
  // The header names the key to hold as a key cap.
  expect(
    heading.closest("header")?.querySelector("kbd")?.textContent,
  ).toContain("Space");
});

test("the speech model's licence stays one press away", async () => {
  const { getByRole, findByText } = await renderSetting(ENABLED_SNAPSHOT);

  const title = getByRole("button", {
    name: defaultMessages.dictation.speechModel,
  });
  await act(async () => {
    title.focus();
    fireEvent.click(title);
  });

  expect(
    await findByText(defaultMessages.dictation.modelAttribution),
  ).toBeTruthy();
});

test("offers the model download until it is installed", async () => {
  const { getByRole } = await renderSetting({
    ...ENABLED_SNAPSHOT,
    model: { status: "missing" },
  });

  expect(getByRole("button", { name: /Download/u }).textContent).toContain(
    "740",
  );
});

test("reports a failed dictation", async () => {
  const { getByRole } = await renderSetting({
    ...ENABLED_SNAPSHOT,
    failure: "microphone",
  });

  expect(getByRole("status").textContent).toBe(
    defaultMessages.dictation.failure.microphonePc,
  );
});

/** The switch's line says what cleanup learns about the app, everywhere. */
const cleanupDescription = `${defaultMessages.dictation.cleanup.description} ${defaultMessages.dictation.cleanup.toldAppKind}`;
/** Its line when no row below it says where the text goes. */
const cleanupInCloudDescription = `${cleanupDescription} ${defaultMessages.dictation.cleanupPlace.cloudDescription}`;

test("offers AI cleanup, on by default, with a truthful description", async () => {
  const { getByRole, getByText } = await renderSetting(ENABLED_SNAPSHOT);

  const toggle = getByRole("switch", {
    name: defaultMessages.dictation.cleanup.title,
  });
  expect(toggle.getAttribute("aria-checked")).toBe("true");
  const description = getByText(cleanupInCloudDescription);
  expect(description.textContent).toContain("not the audio");
  expect(description.textContent).toContain(
    "through stella to your organization’s AI provider",
  );
  expect(description.textContent).toContain("stella does not store it");
  expect(description.textContent).not.toContain("stella AI");
});

test("the transcription row says speech stays on this computer and leaves cleanup to its own row", async () => {
  const { container } = await renderSetting(ENABLED_SNAPSHOT);

  const description = container.querySelector(
    "#dictation-destination-description",
  );
  expect(description?.textContent).toContain("transcribed on this computer");
  expect(description?.textContent).toContain("is not stored");
  expect(description?.textContent).not.toContain("AI provider");
  expect(
    container.querySelector("#dictation-description")?.textContent,
  ).not.toContain("AI provider");
  // Where the text goes is said once, on the switch that sends it.
  expect(
    container.querySelector("#dictation-cleanup-description")?.textContent,
  ).toContain("through stella to your organization’s AI provider");
});

test("turning cleanup off asks the native side and shows its answer", async () => {
  const calls: unknown[] = [];
  const { getByRole } = await renderSetting(
    ENABLED_SNAPSHOT,
    (command, payload) => {
      if (command !== "dictation_set_cleanup") {
        return undefined;
      }
      calls.push(payload);
      return { ...ENABLED_SNAPSHOT, cleanup: false };
    },
  );
  const toggle = getByRole("switch", {
    name: defaultMessages.dictation.cleanup.title,
  });

  fireEvent.click(toggle);

  await waitFor(() => {
    expect(toggle.getAttribute("aria-checked")).toBe("false");
  });
  expect(calls).toEqual([{ enabled: false }]);
});

test("citations are written in citation form until the speaker turns it off, cleanup on or off", async () => {
  const calls: unknown[] = [];
  const { getByRole } = await renderSetting(
    { ...ENABLED_SNAPSHOT, cleanup: false },
    (command, payload) => {
      if (command !== "dictation_set_citation_form") {
        return undefined;
      }
      calls.push(payload);
      return {
        ...ENABLED_SNAPSHOT,
        cleanup: false,
        citationForm: "as-dictated",
      };
    },
  );
  const toggle = getByRole("switch", {
    name: defaultMessages.dictation.citations.title,
  });
  expect(toggle.getAttribute("aria-checked")).toBe("true");

  fireEvent.click(toggle);

  await waitFor(() => {
    expect(toggle.getAttribute("aria-checked")).toBe("false");
  });
  expect(calls).toEqual([{ form: "as-dictated" }]);
});

test("the speaker picks a cleanup style, and its description follows", async () => {
  const picked: unknown[] = [];
  const view = await renderSetting(ENABLED_SNAPSHOT, (command, payload) => {
    if (command !== "dictation_set_cleanup_style") {
      return undefined;
    }
    picked.push(payload);
    return { ...ENABLED_SNAPSHOT, cleanupStyle: "notes" };
  });
  const { cleanupStyle } = defaultMessages.dictation;
  expect(
    view.container.querySelector("#dictation-cleanup-style-description")
      ?.textContent,
  ).toBe(cleanupStyle.polished.description);

  const listbox = await openSelect(view, cleanupStyle.title);
  expect(within(listbox).getAllByRole("option")).toHaveLength(4);
  const notes = within(listbox).getByRole("option", {
    name: cleanupStyle.notes.title,
  });
  await act(async () => {
    fireEvent.pointerDown(notes, { pointerType: "mouse" });
    fireEvent.click(notes);
  });

  await waitFor(() => {
    expect(picked).toEqual([{ style: "notes" }]);
  });
  await waitFor(() => {
    expect(
      view.container.querySelector("#dictation-cleanup-style-description")
        ?.textContent,
    ).toBe(cleanupStyle.notes.description);
  });
});

test("the speaker picks a language to write in, and turns it off again", async () => {
  const asked: unknown[] = [];
  const view = await renderSetting(ENABLED_SNAPSHOT, (command, payload) => {
    if (command !== "dictation_set_translate_to") {
      return undefined;
    }
    asked.push(payload);
    return { ...ENABLED_SNAPSHOT, translateTo: "en" };
  });
  const { translateTo } = defaultMessages.dictation;

  const listbox = await openSelect(view, translateTo.title);
  // Off, then every language cleanup can write in.
  expect(within(listbox).getAllByRole("option")).toHaveLength(
    DESKTOP_DICTATION_TRANSLATION_LANGUAGES.length + 1,
  );
  const english = within(listbox).getByRole("option", { name: "English" });
  await act(async () => {
    fireEvent.pointerDown(english, { pointerType: "mouse" });
    fireEvent.click(english);
  });
  await waitFor(() => {
    expect(asked).toEqual([{ language: "en" }]);
  });

  const again = await openSelect(view, translateTo.title);
  const off = within(again).getByRole("option", { name: translateTo.off });
  await act(async () => {
    fireEvent.pointerDown(off, { pointerType: "mouse" });
    fireEvent.click(off);
  });
  await waitFor(() => {
    expect(asked).toEqual([{ language: "en" }, { language: null }]);
  });
});

test("the cleanup style and language are offered only while cleanup runs", async () => {
  const view = await renderSetting({ ...ENABLED_SNAPSHOT, cleanup: false });
  const { cleanupStyle, translateTo } = defaultMessages.dictation;

  for (const name of [cleanupStyle.title, translateTo.title]) {
    expect(
      Object.hasOwn(view.getByRole("combobox", { name }).dataset, "disabled"),
    ).toBe(true);
  }
});

test("hides the cleanup switch while dictation is off", async () => {
  const { queryByText } = await renderSetting({
    ...ENABLED_SNAPSHOT,
    enabled: false,
  });

  expect(queryByText(defaultMessages.dictation.cleanup.title)).toBeNull();
});

test("explains a dictation that focus moved away from", async () => {
  const { getByRole } = await renderSetting({
    ...ENABLED_SNAPSHOT,
    failure: "focusChanged",
  });

  expect(getByRole("status").textContent).toBe(
    defaultMessages.dictation.failure.focusChanged,
  );
});

test.each(["focusUnconfirmed", "shortcutHeld"] as const)(
  "explains a dictation that typed nothing because of %s",
  async (failure) => {
    const { getByRole } = await renderSetting({
      ...ENABLED_SNAPSHOT,
      failure,
    });

    expect(getByRole("status").textContent).toBe(
      defaultMessages.dictation.failure[failure],
    );
  },
);

test("a dictation that typed nothing says its text is in clipboard history", async () => {
  const { getByRole } = await renderSetting({
    ...ENABLED_SNAPSHOT,
    failure: "focusChanged",
    failureKeptInHistory: true,
  });

  expect(getByRole("status").textContent).toBe(
    `${defaultMessages.dictation.failure.focusChanged} ${defaultMessages.dictation.failureKeptInHistory}`,
  );
});

test("a failure whose text was not kept never promises clipboard history", async () => {
  const { getByRole } = await renderSetting({
    ...ENABLED_SNAPSHOT,
    keepsInHistory: false,
    failure: "shortcutHeld",
    failureKeptInHistory: false,
  });

  expect(getByRole("status").textContent).not.toContain(
    defaultMessages.dictation.failureKeptInHistory,
  );
});

test("says dictations are kept in clipboard history only while it keeps them", async () => {
  const kept = await renderSetting(ENABLED_SNAPSHOT);
  expect(
    kept.queryByText(defaultMessages.dictation.keptInHistory),
  ).not.toBeNull();
  kept.unmount();
  clearMocks();

  const off = await renderSetting({
    ...ENABLED_SNAPSHOT,
    keepsInHistory: false,
  });
  expect(off.queryByText(defaultMessages.dictation.keptInHistory)).toBeNull();
});

test("offers the context switches under cleanup, off by default, with what they send", async () => {
  const { getByRole, getByText } = await renderSetting(ENABLED_SNAPSHOT);
  const { windowTitle, textBeforeCursor } = defaultMessages.dictation.context;

  for (const title of [windowTitle.title, textBeforeCursor.title]) {
    const toggle = getByRole("switch", { name: title });
    expect(toggle.getAttribute("aria-checked")).toBe("false");
  }
  // Each says what it adds; where it goes is said once, by cleanup above.
  expect(getByText(windowTitle.description).textContent).toContain(
    "client or matter names",
  );
  const textCopy = getByText(
    /characters of the document you are in/u,
  ).textContent;
  expect(textCopy).toContain("1,000 characters");
});

test("the context switches stay under cleanup, disabled while it is off", async () => {
  const commands: string[] = [];
  const { getByRole } = await renderSetting(
    { ...ENABLED_SNAPSHOT, cleanup: false },
    (command) => {
      commands.push(command);
      return undefined;
    },
  );
  const { windowTitle, textBeforeCursor } = defaultMessages.dictation.context;

  for (const title of [windowTitle.title, textBeforeCursor.title]) {
    const toggle = getByRole("switch", { name: title });
    expect(toggle.dataset["disabled"] !== undefined).toBe(true);
    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    expect(
      toggle.closest<HTMLElement>("[data-slot=settings-row]")?.dataset[
        "disabled"
      ],
    ).toBe("");
  }
  expect(
    commands.filter((command) => command.startsWith("dictation_set")),
  ).toEqual([]);
  // Cleanup itself stays switchable.
  expect(
    getByRole("switch", {
      name: defaultMessages.dictation.cleanup.title,
    }).dataset["disabled"],
  ).toBeUndefined();
});

test("offers no text-before-cursor switch where this computer cannot read it", async () => {
  const { queryByRole, getByRole } = await renderSetting({
    ...ENABLED_SNAPSHOT,
    textBeforeCursorAvailable: false,
  });
  const { windowTitle, textBeforeCursor } = defaultMessages.dictation.context;

  expect(getByRole("switch", { name: windowTitle.title })).toBeTruthy();
  expect(queryByRole("switch", { name: textBeforeCursor.title })).toBeNull();
});

test.each([
  ["dictation_set_share_window_title", "windowTitle", "shareWindowTitle"],
  [
    "dictation_set_share_text_before_cursor",
    "textBeforeCursor",
    "shareTextBeforeCursor",
  ],
] as const)(
  "turning on %s asks the native side and shows its answer",
  async (command, copy, field) => {
    const calls: unknown[] = [];
    const { getByRole } = await renderSetting(
      ENABLED_SNAPSHOT,
      (called, payload) => {
        if (called !== command) {
          return undefined;
        }
        calls.push(payload);
        return { ...ENABLED_SNAPSHOT, [field]: true };
      },
    );
    const toggle = getByRole("switch", {
      name: defaultMessages.dictation.context[copy].title,
    });

    fireEvent.click(toggle);

    await waitFor(() => {
      expect(toggle.getAttribute("aria-checked")).toBe("true");
    });
    expect(calls).toEqual([{ enabled: true }]);
  },
);

test("learning from edits starts off, says what it reads, and turns on through the native side", async () => {
  const calls: unknown[] = [];
  const { getByRole, getByText } = await renderSetting(
    ENABLED_SNAPSHOT,
    (called, payload) => {
      if (called !== "dictation_set_learn_from_edits") {
        return undefined;
      }
      calls.push(payload);
      return { ...ENABLED_SNAPSHOT, learnFromEdits: "on" };
    },
  );
  const { learnFromEdits } = defaultMessages.dictation;
  const toggle = getByRole("switch", { name: learnFromEdits.title });
  expect(toggle.getAttribute("aria-checked")).toBe("false");
  expect(getByText(/stella reads that field again/u).textContent).toContain(
    "30 seconds",
  );

  fireEvent.click(toggle);

  await waitFor(() => {
    expect(toggle.getAttribute("aria-checked")).toBe("true");
  });
  expect(calls).toEqual([{ choice: "on" }]);
});

test("learning from edits the organization turned off is shown off, disabled, with why", async () => {
  const commands: string[] = [];
  const { getByRole, getByText } = await renderSetting(
    { ...ENABLED_SNAPSHOT, learnFromEdits: "turnedOffByOrganization" },
    (command) => {
      commands.push(command);
      return undefined;
    },
  );
  const { learnFromEdits } = defaultMessages.dictation;
  const toggle = getByRole("switch", { name: learnFromEdits.title });
  expect(toggle.getAttribute("aria-checked")).toBe("false");
  expect(toggle.dataset["disabled"] !== undefined).toBe(true);
  fireEvent.click(toggle);
  expect(getByText(learnFromEdits.managed)).toBeTruthy();
  expect(commands).not.toContain("dictation_set_learn_from_edits");
});

test("learning from edits is not offered where this computer cannot read the field", async () => {
  const { queryByRole } = await renderSetting({
    ...ENABLED_SNAPSHOT,
    learnFromEdits: "unsupported",
  });
  expect(
    queryByRole("switch", {
      name: defaultMessages.dictation.learnFromEdits.title,
    }),
  ).toBeNull();
});

test("turning the sounds off asks the native side and shows its answer", async () => {
  const calls: unknown[] = [];
  const { getByRole } = await renderSetting(
    ENABLED_SNAPSHOT,
    (called, payload) => {
      if (called !== "dictation_set_sounds") {
        return undefined;
      }
      calls.push(payload);
      return { ...ENABLED_SNAPSHOT, sounds: false };
    },
  );
  const toggle = getByRole("switch", {
    name: defaultMessages.dictation.sounds.title,
  });
  expect(toggle.getAttribute("aria-checked")).toBe("true");

  fireEvent.click(toggle);

  await waitFor(() => {
    expect(toggle.getAttribute("aria-checked")).toBe("false");
  });
  expect(calls).toEqual([{ enabled: false }]);
});

test("turning the retype shortcut off asks the native side and shows its answer", async () => {
  const calls: unknown[] = [];
  const { getByRole } = await renderSetting(
    ENABLED_SNAPSHOT,
    (called, payload) => {
      if (called !== "dictation_set_retype_shortcut") {
        return undefined;
      }
      calls.push(payload);
      return { ...ENABLED_SNAPSHOT, retypeShortcut: false };
    },
  );
  const toggle = getByRole("switch", {
    name: defaultMessages.dictation.retype.title,
  });
  expect(toggle.getAttribute("aria-checked")).toBe("true");

  fireEvent.click(toggle);

  await waitFor(() => {
    expect(toggle.getAttribute("aria-checked")).toBe("false");
  });
  expect(calls).toEqual([{ enabled: false }]);
});

test("a retype shortcut another app holds says so", async () => {
  const { findByText } = await renderSetting({
    ...ENABLED_SNAPSHOT,
    retypeShortcutTaken: true,
  });
  expect(await findByText(/^Another app is using /u)).toBeTruthy();
});

test("turning the fix shortcut off asks the native side and shows its answer", async () => {
  const calls: unknown[] = [];
  const { getByRole } = await renderSetting(
    ENABLED_SNAPSHOT,
    (called, payload) => {
      if (called !== "dictation_set_fix_shortcut") {
        return undefined;
      }
      calls.push(payload);
      return { ...ENABLED_SNAPSHOT, fixShortcut: false };
    },
  );
  const toggle = getByRole("switch", {
    name: defaultMessages.dictation.fix.title,
  });
  expect(toggle.getAttribute("aria-checked")).toBe("true");

  fireEvent.click(toggle);

  await waitFor(() => {
    expect(toggle.getAttribute("aria-checked")).toBe("false");
  });
  expect(calls).toEqual([{ enabled: false }]);
});

test("learned fixes that are on or off are listed with a switch, and all can be deleted", async () => {
  const learned = {
    fixes: [
      { from: "najem", seen: 2, status: "on", to: "Nájem" },
      { from: "zapis", seen: 1, status: "learning", to: "Zápis" },
    ],
  };
  const calls: [string, unknown][] = [];
  const { findByLabelText, findByRole, getByText, queryByLabelText } =
    await renderSetting(ENABLED_SNAPSHOT, (called, payload) => {
      if (called === "dictation_learned_get") {
        return learned;
      }
      if (called === "dictation_learned_switch") {
        calls.push([called, payload]);
        return { fixes: [{ ...learned.fixes[0], status: "off" }] };
      }
      if (called === "dictation_learned_delete") {
        calls.push([called, payload]);
        return { fixes: [] };
      }
      return undefined;
    });
  const toggle = await findByLabelText("najem → Nájem");
  expect(toggle.getAttribute("role")).toBe("switch");
  // A fix still being learned is not listed.
  expect(queryByLabelText("zapis → Zápis")).toBeNull();

  // Each change answers with the list it leaves; act waits for that answer.
  await act(async () => {
    fireEvent.click(toggle);
  });
  await waitFor(() => {
    expect(toggle.getAttribute("aria-checked")).toBe("false");
  });

  await act(async () => {
    fireEvent.click(getByText(defaultMessages.dictation.learned.delete));
  });
  // Nothing is deleted until the question is answered.
  const question = await findByRole("alertdialog");
  expect(calls).toHaveLength(1);
  await act(async () => {
    fireEvent.click(
      within(question).getByRole("button", {
        name: defaultMessages.dictation.learned.delete,
      }),
    );
  });
  await waitFor(() => {
    expect(queryByLabelText("najem → Nájem")).toBeNull();
  });
  expect(calls).toEqual([
    ["dictation_learned_switch", { from: "najem", status: "off" }],
    ["dictation_learned_delete", {}],
  ]);
});

test("the question to delete the learned fixes stays until its answer and never comes back by itself", async () => {
  const fix = { from: "najem", seen: 2, status: "on", to: "Nájem" };
  let learned = { fixes: [fix] };
  const deleted = Promise.withResolvers<typeof learned>();
  mockIPC(
    async (command) => {
      switch (command) {
        case "dictation_get_snapshot":
          return ENABLED_SNAPSHOT;
        case "dictation_learned_get":
          return learned;
        case "dictation_learned_delete":
          return await deleted.promise;
        default:
          return undefined;
      }
    },
    { shouldMockEvents: true },
  );
  const view = render(
    <DesktopIntlProvider language="en" messages={defaultMessages}>
      <DictationSetting />
    </DesktopIntlProvider>,
  );
  const label = defaultMessages.dictation.learned.delete;
  await view.findByLabelText("najem → Nájem");
  await act(async () => {
    fireEvent.click(view.getByRole("button", { name: label }));
  });
  const question = await view.findByRole("alertdialog");
  await act(async () => {
    fireEvent.click(within(question).getByRole("button", { name: label }));
  });

  // The native side says the list changed before it answers the delete.
  learned = { fixes: [] };
  await act(async () => {
    await emit("dictation-learned-changed");
  });
  await waitFor(() => {
    expect(view.queryByLabelText("najem → Nájem") === null).toBe(true);
  });
  expect(view.queryByRole("alertdialog") === null).toBe(false);
  await act(async () => {
    deleted.resolve({ fixes: [] });
    await deleted.promise;
  });
  await waitFor(() => {
    expect(view.queryByRole("alertdialog") === null).toBe(true);
  });

  learned = { fixes: [fix] };
  await act(async () => {
    await emit("dictation-learned-changed");
  });
  await view.findByLabelText("najem → Nájem");
  expect(view.queryByRole("alertdialog") === null).toBe(true);
});

test("deleting the learned fixes comes after the switches pressed before it", async () => {
  const fix = { from: "najem", seen: 2, status: "on", to: "Nájem" };
  const sent: string[] = [];
  const first = Promise.withResolvers<{ fixes: (typeof fix)[] }>();
  mockIPC(async (command) => {
    switch (command) {
      case "dictation_get_snapshot":
        return ENABLED_SNAPSHOT;
      case "dictation_learned_get":
        return { fixes: [fix] };
      case "dictation_learned_switch":
        sent.push("switch");
        return sent.length === 1 ? await first.promise : { fixes: [fix] };
      case "dictation_learned_delete":
        sent.push("delete");
        return { fixes: [] };
      default:
        return undefined;
    }
  });
  const view = render(
    <DesktopIntlProvider language="en" messages={defaultMessages}>
      <DictationSetting />
    </DesktopIntlProvider>,
  );
  const toggle = await view.findByLabelText("najem → Nájem");
  // The second press waits for the first one's answer.
  for (const pressed of [toggle, toggle]) {
    await act(async () => {
      fireEvent.click(pressed);
    });
  }
  const label = defaultMessages.dictation.learned.delete;
  await act(async () => {
    fireEvent.click(view.getByRole("button", { name: label }));
  });
  const question = await view.findByRole("alertdialog");
  await act(async () => {
    fireEvent.click(within(question).getByRole("button", { name: label }));
  });
  expect(sent).toEqual(["switch"]);
  await act(async () => {
    first.resolve({ fixes: [{ ...fix, status: "off" }] });
    await first.promise;
  });
  await waitFor(() => {
    expect(view.queryByRole("alertdialog") === null).toBe(true);
  });
  expect(sent).toEqual(["switch", "switch", "delete"]);
});

test("removing an app's own settings stores the rest", async () => {
  const calls: unknown[] = [];
  const code = {
    cleanup: "off",
    language: null,
    target: { kind: "code", type: "kind" },
  };
  const mail = {
    cleanup: null,
    language: "cs",
    target: { identifier: "com.apple.mail", name: "Mail", type: "app" },
  };
  const { getByRole } = await renderSetting(
    { ...ENABLED_SNAPSHOT, appSettings: [code, mail] },
    (called, payload) => {
      if (called !== "dictation_set_app_settings") {
        return undefined;
      }
      calls.push(payload);
      return { ...ENABLED_SNAPSHOT, appSettings: [mail] };
    },
  );

  fireEvent.click(
    getByRole("button", {
      name: `Remove ${defaultMessages.dictation.perApp.kinds.code}`,
    }),
  );

  await waitFor(() => {
    expect(calls).toEqual([{ settings: [mail] }]);
  });
});

test("speakers only is offered once dictation changes other sound", async () => {
  const calls: unknown[] = [];
  const { getByRole, queryByRole } = await renderSetting(
    { ...ENABLED_SNAPSHOT, whileDictating: "lower" },
    (called, payload) => {
      if (called !== "dictation_set_speakers_only") {
        return undefined;
      }
      calls.push(payload);
      return {
        ...ENABLED_SNAPSHOT,
        speakersOnly: false,
        whileDictating: "lower",
      };
    },
  );
  const toggle = getByRole("switch", {
    name: defaultMessages.dictation.whileDictating.speakersOnly.title,
  });
  expect(toggle.getAttribute("aria-checked")).toBe("true");

  fireEvent.click(toggle);

  await waitFor(() => {
    expect(toggle.getAttribute("aria-checked")).toBe("false");
  });
  expect(calls).toEqual([{ enabled: false }]);
  cleanup();

  await renderSetting(ENABLED_SNAPSHOT);
  expect(
    queryByRole("switch", {
      name: defaultMessages.dictation.whileDictating.speakersOnly.title,
    }),
  ).toBeNull();
});

test("an unread focus is not reported as switching apps", () => {
  expect(defaultMessages.dictation.failure.focusUnconfirmed).not.toBe(
    defaultMessages.dictation.failure.focusChanged,
  );
  expect(defaultMessages.dictation.failure.focusUnconfirmed).not.toContain(
    "switched",
  );
});

test.each([
  ["cleanup is on", { cleanup: true, model: { status: "missing" } }, true],
  ["the installed model takes a language hint", { cleanup: false }, true],
  [
    "cleanup is off and no model is installed",
    { cleanup: false, model: { status: "missing" } },
    false,
  ],
  [
    "cleanup is off and the model lists no languages",
    {
      cleanup: false,
      language: { choice: "auto", inferred: [], supported: [] },
    },
    false,
  ],
])(
  "the dictation language row shows only when it has an effect: %s",
  async (_case, overrides, shown) => {
    const { container } = await renderSetting({
      ...ENABLED_SNAPSHOT,
      ...overrides,
    });

    expect(container.querySelector("#dictation-language") !== null).toBe(shown);
  },
);

test("automatic dictation language names the languages of this computer", async () => {
  const { container } = await renderSetting(ENABLED_SNAPSHOT);

  const input = container.querySelector<HTMLInputElement>(
    "#dictation-language",
  );
  expect(input?.value).toBe("Automatic (Čeština and English)");
});

test("a chosen dictation language is shown in its own name", async () => {
  const { container } = await renderSetting({
    ...ENABLED_SNAPSHOT,
    language: { ...ENABLED_SNAPSHOT.language, choice: "sk" },
  });

  const input = container.querySelector<HTMLInputElement>(
    "#dictation-language",
  );
  expect(input?.value).toBe("Slovenčina");
});

const CLOUD_MODELS = {
  defaultModelId: "mistralai/voxtral-mini-transcribe",
  models: [
    {
      displayName: "Voxtral Mini Transcribe",
      id: "mistralai/voxtral-mini-transcribe",
    },
  ],
  unavailable: null,
};

/** Opens the select labelled `name` and returns its list of options. */
const openSelect = async (
  view: Awaited<ReturnType<typeof renderSetting>>,
  name: string,
) => {
  const trigger = view.getByRole("combobox", { name });
  await act(async () => {
    fireEvent.click(trigger);
  });
  // Closed lists may stay mounted; the open one is the trigger's.
  return await waitFor(() => {
    const popup = view
      .getAllByRole("listbox")
      .find(({ id }) => id === trigger.getAttribute("aria-controls"));
    if (popup === undefined) {
      throw new TypeError(`The ${name} list did not open`);
    }
    return popup;
  });
};

test("stella AI transcription names the region's model and says audio leaves the computer", async () => {
  const { getByText, queryByRole } = await renderSetting(
    {
      ...ENABLED_SNAPSHOT,
      cloudAccess: "available",
      destination: "cloud",
      model: { status: "missing" },
    },
    (command) =>
      command === "dictation_get_cloud_models" ? CLOUD_MODELS : undefined,
  );
  await waitFor(() => {
    expect(getByText("Voxtral Mini Transcribe")).toBeTruthy();
  });
  expect(
    getByText(defaultMessages.dictation.destination.cloudDescription),
  ).toBeTruthy();
  expect(
    getByText(
      `${defaultMessages.dictation.cleanup.descriptionCloud} ${defaultMessages.dictation.cleanup.toldAppKind}`,
    ),
  ).toBeTruthy();
  // The speech model download is not needed for stella AI.
  expect(queryByRole("button", { name: /Download/u })).toBeNull();
});

test("a region without a transcription model says so", async () => {
  const { getByRole } = await renderSetting(
    { ...ENABLED_SNAPSHOT, cloudAccess: "available" },
    (command) =>
      command === "dictation_get_cloud_models"
        ? { defaultModelId: null, models: [], unavailable: "region" }
        : undefined,
  );
  await waitFor(() => {
    expect(getByRole("note").textContent).toBe(
      defaultMessages.dictation.destination.unavailableRegion,
    );
  });
});

test("this computer keeps the local description and the model download", async () => {
  const view = await renderSetting(
    {
      ...ENABLED_SNAPSHOT,
      cloudAccess: "available",
      model: { status: "missing" },
    },
    (command) =>
      command === "dictation_get_cloud_models" ? CLOUD_MODELS : undefined,
  );
  const { getByRole, getByText, queryByRole } = view;
  const { local: thisComputer } = defaultMessages.dictation.destination;
  const destinations = getByRole("group", {
    name: defaultMessages.dictation.destination.title,
  });
  expect(
    within(destinations)
      .getByRole("button", {
        name: thisComputer,
      })
      .getAttribute("aria-pressed"),
  ).toBe("true");
  // Once the region's models arrive, stella AI can be chosen.
  await waitFor(() => {
    expect(
      within(destinations).getByRole("button", {
        name: defaultMessages.dictation.destination.cloud,
      }).dataset["disabled"],
    ).toBeUndefined();
  });

  expect(queryByRole("note")).toBeNull();
  expect(getByRole("button", { name: /Download/u })).toBeTruthy();
  expect(getByText(cleanupInCloudDescription)).toBeTruthy();
});

test("choosing stella AI asks the native side to transcribe there", async () => {
  const calls: unknown[] = [];
  const view = await renderSetting(
    {
      ...ENABLED_SNAPSHOT,
      cloudAccess: "available",
      model: { status: "missing" },
    },
    (command, payload) => {
      if (command === "dictation_get_cloud_models") {
        return CLOUD_MODELS;
      }
      if (command === "dictation_set_destination") {
        calls.push(payload);
        return {
          ...ENABLED_SNAPSHOT,
          cloudAccess: "available",
          destination: "cloud",
        };
      }
      return undefined;
    },
  );
  const cloud = view.getByRole("button", {
    name: defaultMessages.dictation.destination.cloud,
  });
  await waitFor(() => {
    expect(cloud.dataset["disabled"] !== undefined).toBe(false);
  });

  await act(async () => {
    fireEvent.click(cloud);
  });

  await waitFor(() => {
    expect(calls).toEqual([{ destination: "cloud" }]);
  });
  await waitFor(() => {
    expect(cloud.getAttribute("aria-pressed")).toBe("true");
  });
});

test("with stella AI turned off by the organization, the destination row says so", async () => {
  const commands: string[] = [];
  const { getByText, queryByText } = await renderSetting(
    { ...ENABLED_SNAPSHOT, cloudAccess: "managed" },
    (command) => {
      commands.push(command);
      return undefined;
    },
  );

  expect(getByText(defaultMessages.dictation.destination.managed)).toBeTruthy();
  expect(
    queryByText(defaultMessages.dictation.destination.localDescription),
  ).toBeNull();
  expect(commands).not.toContain("dictation_get_cloud_models");
});

test("without the stella AI decision only this computer is named and no models are asked for", async () => {
  const commands: string[] = [];
  const { getByText, queryByRole } = await renderSetting(
    { ...ENABLED_SNAPSHOT, model: { status: "missing" } },
    (command) => {
      commands.push(command);
      return command === "dictation_get_cloud_models"
        ? CLOUD_MODELS
        : undefined;
    },
  );

  expect(
    getByText(defaultMessages.dictation.destination.localDescription),
  ).toBeTruthy();
  expect(
    queryByRole("button", {
      name: defaultMessages.dictation.destination.cloud,
    }),
  ).toBeNull();
  expect(commands).not.toContain("dictation_get_cloud_models");
});

test("a stored model no longer offered stays the choice until another is picked", async () => {
  const stored: unknown[] = [];
  const snapshot = {
    ...ENABLED_SNAPSHOT,
    cloudAccess: "available",
    cloudModel: "retired/transcribe",
    destination: "cloud",
  };
  const view = await renderSetting(snapshot, (command, payload) => {
    if (command === "dictation_get_cloud_models") {
      return CLOUD_MODELS;
    }
    if (command === "dictation_set_cloud_model") {
      stored.push(payload);
      // The native side answers with the snapshot that now holds the pick.
      return { ...snapshot, cloudModel: "mistralai/voxtral-mini-transcribe" };
    }
    return undefined;
  });
  // Not shown as the default: the picker asks for a model and says why.
  await waitFor(() => {
    expect(
      view.getByRole("combobox", {
        name: defaultMessages.dictation.destination.model,
      }).textContent,
    ).toContain(defaultMessages.dictation.destination.chooseModel);
  });
  expect(
    view.getByText(defaultMessages.dictation.destination.modelWithdrawn),
  ).toBeTruthy();
  expect(stored).toEqual([]);
  const listbox = await openSelect(
    view,
    defaultMessages.dictation.destination.model,
  );
  const shown = within(listbox).getByRole("option", {
    name: "Voxtral Mini Transcribe",
  });
  await act(async () => {
    fireEvent.pointerDown(shown, { pointerType: "mouse" });
    fireEvent.click(shown);
  });

  await waitFor(() => {
    expect(stored).toEqual([{ modelId: "mistralai/voxtral-mini-transcribe" }]);
  });
  // The stored pick stays shown.
  expect(
    view.getByRole("combobox", {
      name: defaultMessages.dictation.destination.model,
    }).textContent,
  ).toContain("Voxtral Mini Transcribe");
});

test("a stored model that cannot be read shows none chosen, never the default, until one is picked", async () => {
  const stored: unknown[] = [];
  const snapshot = {
    ...ENABLED_SNAPSHOT,
    cloudAccess: "available",
    cloudModel: null,
    cloudModelUnreadable: true,
    destination: "cloud",
  };
  const view = await renderSetting(snapshot, (command, payload) => {
    if (command === "dictation_get_cloud_models") {
      return CLOUD_MODELS;
    }
    if (command === "dictation_set_cloud_model") {
      stored.push(payload);
      return {
        ...snapshot,
        cloudModel: "mistralai/voxtral-mini-transcribe",
        cloudModelUnreadable: false,
      };
    }
    return undefined;
  });
  // The region's default is offered but not shown as chosen.
  await waitFor(() => {
    expect(
      view.getByRole("combobox", {
        name: defaultMessages.dictation.destination.model,
      }).textContent,
    ).toContain(defaultMessages.dictation.destination.chooseModel);
  });
  expect(stored).toEqual([]);
  const listbox = await openSelect(
    view,
    defaultMessages.dictation.destination.model,
  );
  const shown = within(listbox).getByRole("option", {
    name: "Voxtral Mini Transcribe",
  });
  await act(async () => {
    fireEvent.pointerDown(shown, { pointerType: "mouse" });
    fireEvent.click(shown);
  });
  await waitFor(() => {
    expect(stored).toEqual([{ modelId: "mistralai/voxtral-mini-transcribe" }]);
  });
  expect(
    view.getByRole("combobox", {
      name: defaultMessages.dictation.destination.model,
    }).textContent,
  ).toContain("Voxtral Mini Transcribe");
});

test("a model outside the organization's region is named with its provider and says so", async () => {
  const view = await renderSetting(
    {
      ...ENABLED_SNAPSHOT,
      cloudAccess: "available",
      cloudModel: "google/chirp-3",
      destination: "cloud",
    },
    (command) =>
      command === "dictation_get_cloud_models"
        ? {
            ...CLOUD_MODELS,
            models: [
              ...CLOUD_MODELS.models,
              {
                displayName: "Chirp 3",
                id: "google/chirp-3",
                outsideRegion: true,
                provider: "Google",
              },
            ],
          }
        : undefined,
  );
  const { destination } = defaultMessages.dictation;
  await waitFor(() => {
    expect(
      view.getByRole("combobox", { name: destination.model }).textContent,
    ).toBe("Chirp 3");
  });
  const tags = view.container.querySelector(
    "#dictation-cloud-model-description",
  );
  expect(tags?.textContent).toContain("Google");
  expect(tags?.textContent).toContain(destination.outsideRegion);
  expect(view.queryByRole("alert")).toBeNull();

  const models = await openSelect(view, destination.model);
  expect(
    within(models).getByRole("option", { name: "Voxtral Mini Transcribe" }),
  ).toBeTruthy();
});

test("a model whose provider keeps the audio is labeled and warned about when chosen", async () => {
  const view = await renderSetting(
    {
      ...ENABLED_SNAPSHOT,
      cloudAccess: "available",
      cloudModel: "elevenlabs-direct/scribe-v3",
      destination: "cloud",
    },
    (command) =>
      command === "dictation_get_cloud_models"
        ? {
            ...CLOUD_MODELS,
            models: [
              ...CLOUD_MODELS.models,
              {
                displayName: "Scribe v3",
                id: "elevenlabs-direct/scribe-v3",
                outsideRegion: false,
                provider: "ElevenLabs",
                retainsData: true,
              },
            ],
          }
        : undefined,
  );
  const { destination } = defaultMessages.dictation;
  await waitFor(() => {
    expect(
      view.getByRole("combobox", { name: destination.model }).textContent,
    ).toBe("Scribe v3");
  });
  expect(
    view.container.querySelector("#dictation-cloud-model-description")
      ?.textContent,
  ).toContain(destination.retainsData);
  const warning = view.getByRole("alert");
  expect(warning.textContent).toContain(
    destination.retainsDataTitle.replace("{provider}", "ElevenLabs"),
  );
  expect(warning.textContent).toContain(
    destination.retainsDataWarning.replace("{provider}", "ElevenLabs"),
  );
});

test("a model whose provider keeps the audio is never shown as the fallback", async () => {
  const view = await renderSetting(
    {
      ...ENABLED_SNAPSHOT,
      cloudAccess: "available",
      cloudModel: null,
      destination: "cloud",
    },
    (command) =>
      command === "dictation_get_cloud_models"
        ? {
            defaultModelId: null,
            models: [
              {
                displayName: "Scribe v3",
                id: "elevenlabs-direct/scribe-v3",
                outsideRegion: false,
                provider: "ElevenLabs",
                retainsData: true,
              },
            ],
            unavailable: null,
          }
        : undefined,
  );
  const { destination } = defaultMessages.dictation;
  await waitFor(() => {
    expect(view.getByText(destination.chooseModel)).toBeTruthy();
  });
  expect(view.queryByRole("alert")).toBeNull();
});

test("a model in the region adds no note", async () => {
  const { getByText, queryByRole, queryByText } = await renderSetting(
    { ...ENABLED_SNAPSHOT, cloudAccess: "available", destination: "cloud" },
    (command) =>
      command === "dictation_get_cloud_models" ? CLOUD_MODELS : undefined,
  );
  await waitFor(() => {
    expect(getByText("Voxtral Mini Transcribe")).toBeTruthy();
  });
  expect(
    queryByText(defaultMessages.dictation.destination.outsideRegion),
  ).toBeNull();
  expect(
    queryByText(defaultMessages.dictation.destination.retainsData),
  ).toBeNull();
  expect(queryByRole("alert")).toBeNull();
});

test("a downloaded speech model can be removed, also while stella AI transcribes", async () => {
  const commands: string[] = [];
  const { getByRole } = await renderSetting(
    { ...ENABLED_SNAPSHOT, destination: "cloud" },
    (command) => {
      commands.push(command);
      return command === "dictation_remove_model"
        ? {
            ...ENABLED_SNAPSHOT,
            destination: "cloud",
            model: { status: "missing" },
          }
        : undefined;
    },
  );

  fireEvent.click(
    getByRole("button", { name: defaultMessages.dictation.removeModel }),
  );

  await waitFor(() => {
    expect(commands).toContain("dictation_remove_model");
  });
  // Gone, and stella AI needs no download prompt in its place.
  await waitFor(() => {
    expect(
      document.body.textContent.includes(defaultMessages.dictation.removeModel),
    ).toBe(false);
  });
  expect(document.body.textContent).not.toContain(
    defaultMessages.dictation.modelNeeded,
  );
});

test("the model cannot be removed while a dictation runs", async () => {
  const { getByRole } = await renderSetting({
    ...ENABLED_SNAPSHOT,
    phase: "recording",
  });

  expect(
    getByRole("button", {
      name: defaultMessages.dictation.removeModel,
    }).getAttribute("aria-disabled"),
  ).toBe("true");
});

test("the retention warning shows only while the chosen model keeps the audio", async () => {
  const models = {
    ...CLOUD_MODELS,
    models: [
      ...CLOUD_MODELS.models,
      {
        displayName: "Scribe v3",
        id: "elevenlabs-direct/scribe-v3",
        outsideRegion: false,
        provider: "ElevenLabs",
        retainsData: true,
      },
    ],
  };
  const snapshot = {
    ...ENABLED_SNAPSHOT,
    cloudAccess: "available",
    cloudModel: "elevenlabs-direct/scribe-v3",
    destination: "cloud",
  };
  const view = await renderSetting(snapshot, (command) => {
    if (command === "dictation_get_cloud_models") {
      return models;
    }
    if (command === "dictation_set_cloud_model") {
      return { ...snapshot, cloudModel: "mistralai/voxtral-mini-transcribe" };
    }
    return undefined;
  });
  const { destination } = defaultMessages.dictation;
  await waitFor(() => {
    expect(view.getByRole("alert").textContent).toContain(
      destination.retainsDataTitle.replace("{provider}", "ElevenLabs"),
    );
  });

  const listbox = await openSelect(view, destination.model);
  const other = within(listbox).getByRole("option", {
    name: "Voxtral Mini Transcribe",
  });
  await act(async () => {
    fireEvent.pointerDown(other, { pointerType: "mouse" });
    fireEvent.click(other);
  });

  await waitFor(() => {
    expect(view.queryByRole("alert")).toBeNull();
  });
});

const HOLD_KEY_SNAPSHOT = {
  ...ENABLED_SNAPSHOT,
  holdKey: "fn",
  holdKeys: ["fn", "rightOption", "combination"],
};

/** The hold key's Change button, named by the row it changes. */
const HOLD_KEY_CHANGE = `${defaultMessages.shortcut.change} ${defaultMessages.dictation.holdKey.title}`;

const openHoldKeyMenu = async (
  view: Pick<Awaited<ReturnType<typeof renderSetting>>, "getByRole">,
) => {
  await act(async () => {
    fireEvent.click(view.getByRole("button", { name: HOLD_KEY_CHANGE }));
  });
  return await waitFor(() => view.getByRole("menu"));
};

/** The keycaps beside the Change button: the key held now. */
const shownHoldKey = (change: HTMLElement) =>
  change.parentElement?.querySelector("kbd")?.textContent;

test("the header names the key to hold", async () => {
  const { container } = await renderSetting(HOLD_KEY_SNAPSHOT);

  expect(
    container.querySelector("#dictation-description kbd")?.textContent,
  ).toBe("fn");
});

test("the speaker picks another key from what this computer offers", async () => {
  const picked: unknown[] = [];
  const view = await renderSetting(HOLD_KEY_SNAPSHOT, (command, payload) => {
    if (command === "dictation_set_hold_key") {
      picked.push(payload);
      return { ...HOLD_KEY_SNAPSHOT, holdKey: "rightOption" };
    }
    return undefined;
  });

  expect(
    view.getByRole("heading", {
      name: defaultMessages.dictation.groups.shortcut,
    }),
  ).toBeTruthy();
  // The key reads as keycaps beside a Change button, like the clipboard
  // shortcut.
  expect(
    shownHoldKey(view.getByRole("button", { name: HOLD_KEY_CHANGE })),
  ).toBe("fn");
  const menu = await openHoldKeyMenu(view);
  const options = within(menu).getAllByRole("menuitemradio");
  expect(options).toHaveLength(3);
  expect(
    within(menu)
      .getByRole("menuitemradio", { name: "fn" })
      .getAttribute("aria-checked"),
  ).toBe("true");
  const right = within(menu).getByRole("menuitemradio", { name: /^Right /u });
  await act(async () => {
    fireEvent.click(right);
  });

  await waitFor(() => {
    expect(picked).toEqual([{ holdKey: "rightOption" }]);
  });
});

test("a key the system also acts on offers its Keyboard settings until that is changed there", async () => {
  const opened: string[] = [];
  let responds = true;
  const view = await renderSetting(
    { ...HOLD_KEY_SNAPSHOT, systemRespondsToHoldKey: true },
    (command) => {
      if (command === "dictation_get_snapshot") {
        return { ...HOLD_KEY_SNAPSHOT, systemRespondsToHoldKey: responds };
      }
      if (command === "dictation_open_keyboard_settings") {
        opened.push(command);
        return null;
      }
      return undefined;
    },
  );
  const note = defaultMessages.dictation.holdKey.systemRespondsMac.replace(
    "{shortcut}",
    "fn",
  );
  expect(view.getByText(note)).toBeTruthy();

  await act(async () => {
    fireEvent.click(
      view.getByRole("button", {
        name: defaultMessages.dictation.holdKey.openKeyboardSettings,
      }),
    );
  });
  await waitFor(() => {
    expect(opened).toHaveLength(1);
  });

  // The speaker chose "Do Nothing" there and comes back to the window.
  responds = false;
  await act(async () => {
    window.dispatchEvent(new Event("focus"));
  });
  await waitFor(() => {
    expect(view.queryByText(note)).toBeNull();
  });
});

test("a page that cannot hear of changes stays failed when the window gets the focus back", async () => {
  const view = await renderSetting(HOLD_KEY_SNAPSHOT, (command) => {
    if (command === "plugin:event|listen") {
      throw new TypeError("the event could not be subscribed to");
    }
    return undefined;
  });
  const failed = defaultMessages.dictation.settingsUnread;
  await waitFor(() => {
    expect(view.getByText(failed)).toBeTruthy();
  });

  await act(async () => {
    window.dispatchEvent(new Event("focus"));
    await Promise.resolve();
  });

  expect(view.getByText(failed)).toBeTruthy();
});

test("hands-free is explained for the chosen key and can be turned off", async () => {
  const picked: unknown[] = [];
  const snapshot = { ...HOLD_KEY_SNAPSHOT, lockGestures: "doubleTapOrSpace" };
  const view = await renderSetting(snapshot, (command, payload) => {
    if (command === "dictation_set_key_mode") {
      picked.push(payload);
      return { ...snapshot, keyMode: "hold" };
    }
    return undefined;
  });

  expect(
    view.getByText(
      defaultMessages.dictation.keyMode.descriptionSpace.replaceAll(
        "{shortcut}",
        "fn",
      ),
    ),
  ).toBeTruthy();
  const listbox = await openSelect(
    view,
    defaultMessages.dictation.keyMode.title,
  );
  const off = within(listbox).getByRole("option", {
    name: defaultMessages.dictation.keyMode.choices.hold,
  });
  await act(async () => {
    fireEvent.pointerDown(off, { pointerType: "mouse" });
    fireEvent.click(off);
  });

  await waitFor(() => {
    expect(picked).toEqual([{ keyMode: "hold" }]);
  });
});

test("a read that started before a new key was picked does not bring the old key back", async () => {
  let reads = 0;
  let answerLateRead: (() => void) | undefined;
  mockIPC(
    async (command) => {
      if (command === "dictation_get_snapshot") {
        reads += 1;
        if (reads === 2) {
          await new Promise<void>((resolve) => {
            answerLateRead = resolve;
          });
        }
        return HOLD_KEY_SNAPSHOT;
      }
      if (command === "dictation_set_hold_key") {
        return { ...HOLD_KEY_SNAPSHOT, holdKey: "rightOption" };
      }
      return undefined;
    },
    { shouldMockEvents: true },
  );
  const view = render(
    <DesktopIntlProvider language="en" messages={defaultMessages}>
      <DictationSetting />
    </DesktopIntlProvider>,
  );
  const change = await view.findByRole("button", { name: HOLD_KEY_CHANGE });
  expect(shownHoldKey(change)).not.toMatch(/^Right /u);

  // A read starts with fn still chosen and answers only after the change.
  await act(async () => {
    await emit("dictation-changed");
  });
  await waitFor(() => {
    expect(answerLateRead).toBeDefined();
  });
  const menu = await openHoldKeyMenu(view);
  const right = within(menu).getByRole("menuitemradio", { name: /^Right /u });
  await act(async () => {
    fireEvent.click(right);
  });
  await waitFor(() => {
    expect(shownHoldKey(change)).toMatch(/^Right /u);
  });

  await act(async () => {
    answerLateRead?.();
    await Promise.resolve();
  });

  expect(shownHoldKey(change)).toMatch(/^Right /u);
});

test("a computer that offers one key shows no choice", async () => {
  const { queryByText } = await renderSetting(ENABLED_SNAPSHOT);

  expect(queryByText(defaultMessages.dictation.holdKey.title)).toBeNull();
  // The group stays for the microphone choice.
  expect(queryByText(defaultMessages.dictation.groups.shortcut)).not.toBeNull();
});

test("a key that cannot be heard yet says so", async () => {
  const { getByText } = await renderSetting({
    ...HOLD_KEY_SNAPSHOT,
    holdKeyWaiting: true,
  });

  const messages = [
    defaultMessages.dictation.holdKey.waiting,
    defaultMessages.dictation.holdKey.unavailable,
  ].map((message) => message.replace("{shortcut}", "fn"));
  expect(getByText((text) => messages.includes(text))).toBeTruthy();
});

test("a dictation refused in a password field says nothing was recorded", async () => {
  const { getByText } = await renderSetting({
    ...ENABLED_SNAPSHOT,
    failure: "passwordField",
  });

  expect(
    getByText(defaultMessages.dictation.failure.passwordField),
  ).toBeTruthy();
});

const customWords = defaultMessages.dictation.customWords;

type SentWord = { word: string; misheard: string[] };

const isSentWord = (value: unknown): value is SentWord =>
  typeof value === "object" &&
  value !== null &&
  "word" in value &&
  typeof value.word === "string" &&
  "misheard" in value &&
  Array.isArray(value.misheard) &&
  value.misheard.every((form) => typeof form === "string");

const sentWords = (payload: unknown): SentWord[] =>
  typeof payload === "object" &&
  payload !== null &&
  "words" in payload &&
  Array.isArray(payload.words)
    ? payload.words.filter(isSentWord)
    : [];

test("custom words are added and removed through the native side, which answers with the stored list", async () => {
  const calls: unknown[] = [];
  const { findByRole, getByRole } = await renderSetting(
    ENABLED_SNAPSHOT,
    (command, payload) => {
      if (command !== "dictation_set_custom_words") {
        return undefined;
      }
      calls.push(payload);
      return { ...ENABLED_SNAPSHOT, customWords: sentWords(payload) };
    },
  );
  const input = getByRole("textbox", { name: customWords.input });

  fireEvent.change(input, { target: { value: "  custom terms list " } });
  await act(async () => {
    fireEvent.click(getByRole("button", { name: customWords.add }));
  });

  const remove = await findByRole("button", {
    name: customWords.remove.replace("{word}", "custom terms list"),
  });
  expect(calls).toEqual([
    { words: [{ word: "custom terms list", misheard: [] }] },
  ]);
  expect(input instanceof HTMLInputElement && input.value).toBe("");
  expect(input.getAttribute("maxlength")).toBe("100");

  await act(async () => {
    fireEvent.click(remove);
  });

  expect(calls.at(-1)).toEqual({ words: [] });
});

test("a custom word already listed, whatever its case, is not sent again", async () => {
  const calls: unknown[] = [];
  const { findByRole, getByRole } = await renderSetting(
    { ...ENABLED_SNAPSHOT, customWords: [{ word: "Libeňská", misheard: [] }] },
    (command, payload) => {
      if (command === "dictation_set_custom_words") {
        calls.push(payload);
      }
      return undefined;
    },
  );

  fireEvent.change(getByRole("textbox", { name: customWords.input }), {
    target: { value: "libeňská" },
  });
  await act(async () => {
    fireEvent.click(getByRole("button", { name: customWords.add }));
  });

  expect((await findByRole("alert")).textContent).toBe(customWords.duplicate);
  expect(calls).toEqual([]);
});

test("a full list of custom words takes no more", async () => {
  const full = Array.from({ length: 100 }, (_unused, index) => ({
    word: `w${index}`,
    misheard: [],
  }));
  const { getByRole } = await renderSetting({
    ...ENABLED_SNAPSHOT,
    customWords: full,
  });

  fireEvent.change(getByRole("textbox", { name: customWords.input }), {
    target: { value: "one more" },
  });

  expect(
    getByRole("button", { name: customWords.add }).getAttribute(
      "aria-disabled",
    ),
  ).toBe("true");
});

const misheard = customWords.misheard;

test("a custom word's misheard forms are added and removed in place, and one already listed is refused", async () => {
  const calls: unknown[] = [];
  const { findByRole, getByRole, queryByRole } = await renderSetting(
    {
      ...ENABLED_SNAPSHOT,
      customWords: [
        { word: "Věřitel", misheard: [] },
        { word: "Libeňská", misheard: ["libenska"] },
      ],
    },
    (command, payload) => {
      if (command !== "dictation_set_custom_words") {
        return undefined;
      }
      calls.push(payload);
      return { ...ENABLED_SNAPSHOT, customWords: sentWords(payload) };
    },
  );
  const chip = getByRole("button", { name: "Věřitel, 0 misheard forms" });
  expect(chip.getAttribute("aria-expanded")).toBe("false");
  expect(
    getByRole("button", { name: "Libeňská, 1 misheard form" }),
  ).toBeTruthy();

  await act(async () => {
    fireEvent.click(chip);
  });
  expect(chip.getAttribute("aria-expanded")).toBe("true");
  const editor = getByRole("region", {
    name: misheard.title.replace("{word}", "Věřitel"),
  });
  expect(chip.getAttribute("aria-controls")).toBe(editor.id);
  const field = within(editor).getByRole("textbox", {
    name: misheard.input.replace("{word}", "Věřitel"),
  });
  expect(document.activeElement).toBe(field);

  // A form another word lists already is not sent.
  fireEvent.change(field, { target: { value: "LIBENSKA" } });
  await act(async () => {
    fireEvent.click(
      within(editor).getByRole("button", { name: customWords.add }),
    );
  });
  expect((await findByRole("alert")).textContent).toBe(misheard.duplicate);
  expect(calls).toEqual([]);

  fireEvent.change(field, { target: { value: " verzitel " } });
  await act(async () => {
    fireEvent.click(
      within(editor).getByRole("button", { name: customWords.add }),
    );
  });
  expect(calls).toEqual([
    {
      words: [
        { word: "Věřitel", misheard: ["verzitel"] },
        { word: "Libeňská", misheard: ["libenska"] },
      ],
    },
  ]);
  expect(
    await findByRole("button", { name: "Věřitel, 1 misheard form" }),
  ).toBeTruthy();

  await act(async () => {
    fireEvent.click(
      getByRole("button", {
        name: customWords.remove.replace("{word}", "verzitel"),
      }),
    );
  });
  expect(calls.at(-1)).toEqual({
    words: [
      { word: "Věřitel", misheard: [] },
      { word: "Libeňská", misheard: ["libenska"] },
    ],
  });

  // Escape in its field closes the editor and gives focus back to the word.
  fireEvent.keyDown(
    within(
      getByRole("region", {
        name: misheard.title.replace("{word}", "Věřitel"),
      }),
    ).getByRole("textbox"),
    { key: "Escape" },
  );
  await act(async () => {
    await Promise.resolve();
  });
  expect(
    queryByRole("region", {
      name: misheard.title.replace("{word}", "Věřitel"),
    }),
  ).toBeNull();
  expect(document.activeElement?.getAttribute("aria-label")).toBe(
    "Věřitel, 0 misheard forms",
  );
});

test("a second save of the custom words waits for the first to answer", async () => {
  const calls: unknown[] = [];
  const answers: ((value: unknown) => void)[] = [];
  const { getByRole } = await renderSetting(
    { ...ENABLED_SNAPSHOT, customWords: [{ word: "Věřitel", misheard: [] }] },
    // A native side that answers only when the test says.
    (command, payload): unknown => {
      if (command !== "dictation_set_custom_words") {
        return undefined;
      }
      calls.push(payload);
      return new Promise((resolve) => {
        answers.push(resolve);
      });
    },
  );
  const input = getByRole("textbox", { name: customWords.input });
  const submit = async (word: string) => {
    fireEvent.change(input, { target: { value: word } });
    await act(async () => {
      fireEvent.submit(input.closest("form") ?? input);
      await Promise.resolve();
    });
  };

  await submit("Libeňská");
  await submit("Kubernetes");

  expect(calls).toHaveLength(1);
  await act(async () => {
    for (const answer of answers) {
      answer({ ...ENABLED_SNAPSHOT, customWords: sentWords(calls.at(0)) });
    }
    await Promise.resolve();
  });
});

test("an import waits for a pending custom words save, and a form typed meanwhile stays", async () => {
  const calls: unknown[] = [];
  const answers: ((value: unknown) => void)[] = [];
  const transfer = customWords.transfer;
  const { findByText, getByRole } = await renderSetting(
    { ...ENABLED_SNAPSHOT, customWords: [{ word: "Věřitel", misheard: [] }] },
    // A native side that answers a save only when the test says.
    (command, payload): unknown => {
      if (command === "dictation_words_open_file") {
        return { status: "picked", name: "words.txt", text: "Kubernetes\n" };
      }
      if (command !== "dictation_set_custom_words") {
        return undefined;
      }
      calls.push(payload);
      return new Promise((resolve) => {
        answers.push(resolve);
      });
    },
  );
  await act(async () => {
    fireEvent.click(getByRole("button", { name: "Věřitel, 0 misheard forms" }));
  });
  const field = getByRole("textbox", {
    name: misheard.input.replace("{word}", "Věřitel"),
  });
  fireEvent.change(field, { target: { value: "verzitel" } });
  await act(async () => {
    fireEvent.submit(field.closest("form") ?? field);
    await Promise.resolve();
  });
  fireEvent.change(field, { target: { value: "dvorschak" } });

  await act(async () => {
    fireEvent.click(getByRole("button", { name: transfer.import }));
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
  });
  await act(async () => {
    fireEvent.click(getByRole("button", { name: transfer.confirm }));
    await Promise.resolve();
  });
  expect(await findByText(transfer.applyFailed)).toBeTruthy();
  expect(calls).toHaveLength(1);

  await act(async () => {
    for (const answer of answers) {
      answer({ ...ENABLED_SNAPSHOT, customWords: sentWords(calls.at(0)) });
    }
    await Promise.resolve();
  });
  expect(field instanceof HTMLInputElement && field.value).toBe("dvorschak");
});

test("a custom word with all its misheard forms takes no more", async () => {
  const { getByRole } = await renderSetting({
    ...ENABLED_SNAPSHOT,
    customWords: [
      { word: "Věřitel", misheard: ["a1", "b1", "c1", "d1", "e1"] },
    ],
  });

  await act(async () => {
    fireEvent.click(getByRole("button", { name: "Věřitel, 5 misheard forms" }));
  });
  const editor = getByRole("region", {
    name: misheard.title.replace("{word}", "Věřitel"),
  });
  fireEvent.change(within(editor).getByRole("textbox"), {
    target: { value: "verzitel" },
  });

  expect(
    within(editor)
      .getByRole("button", { name: customWords.add })
      .getAttribute("aria-disabled"),
  ).toBe("true");
});

test("custom words are offered with the speech model on this computer and cleanup off, which spell with them", async () => {
  const { queryByText } = await renderSetting({
    ...ENABLED_SNAPSHOT,
    cleanup: false,
    destination: "local",
  });

  expect(queryByText(customWords.title)).not.toBeNull();
});

const { cleanupInstructions, cleanupModel } = defaultMessages.dictation;

const CLEANUP_MODELS = {
  models: [
    {
      value: "anthropic::claude-haiku-4-5",
      displayName: "Claude Haiku 4.5",
      provider: "anthropic",
    },
    {
      value: "anthropic::claude-sonnet-4-5",
      displayName: "Claude Sonnet 4.5",
      provider: "anthropic",
    },
  ],
};

/** The field a native answer was asked to store, or null. */
const asked = (payload: unknown, field: string): unknown =>
  typeof payload === "object" && payload !== null && field in payload
    ? Reflect.get(payload, field)
    : null;

test("the speaker's instructions are saved when the field is left, and cleared when emptied", async () => {
  const saved: unknown[] = [];
  const view = await renderSetting(ENABLED_SNAPSHOT, (command, payload) => {
    if (command !== "dictation_set_cleanup_instructions") {
      return undefined;
    }
    saved.push(payload);
    return {
      ...ENABLED_SNAPSHOT,
      cleanupInstructions: asked(payload, "instructions"),
    };
  });
  const field = view.getByRole("textbox", { name: cleanupInstructions.title });
  // The limit is counted in code points, as the contract counts it, so no
  // UTF-16 cap sits on the field.
  expect(field.getAttribute("maxlength")).toBeNull();

  fireEvent.change(field, {
    target: { value: "Use British spelling.\nNever use emoji." },
  });
  // Nothing is sent while the speaker types.
  expect(saved).toEqual([]);
  await act(async () => {
    fireEvent.blur(field);
  });
  await waitFor(() => {
    expect(saved).toEqual([
      { instructions: "Use British spelling.\nNever use emoji." },
    ]);
  });

  const stored = view.getByRole("textbox", { name: cleanupInstructions.title });
  expect(stored instanceof HTMLTextAreaElement && stored.value).toBe(
    "Use British spelling.\nNever use emoji.",
  );
  // Leaving it unchanged sends nothing again.
  await act(async () => {
    fireEvent.blur(stored);
  });
  fireEvent.change(stored, { target: { value: "  " } });
  await act(async () => {
    fireEvent.blur(stored);
  });
  await waitFor(() => {
    expect(saved).toEqual([
      { instructions: "Use British spelling.\nNever use emoji." },
      { instructions: null },
    ]);
  });
});

test("the instructions limit counts characters as code points", async () => {
  const view = await renderSetting(ENABLED_SNAPSHOT, () => undefined);
  const field = view.getByRole("textbox", { name: cleanupInstructions.title });
  const value = () => (field instanceof HTMLTextAreaElement ? field.value : "");
  // 999 letters and one emoji: 1,000 code points, 1,001 UTF-16 units.
  const atLimit = `${"a".repeat(999)}🙂`;
  fireEvent.change(field, { target: { value: atLimit } });
  expect(value()).toBe(atLimit);
  expect(
    view.container.querySelector('[data-slot="textarea-count"]')?.textContent,
  ).toBe("1000/1000");
  fireEvent.change(field, { target: { value: `${atLimit}a` } });
  expect(value()).toBe(atLimit);
});

test("an edit made while a save is on its way is kept when the save returns", async () => {
  let answer: ((snapshot: unknown) => void) | undefined;
  // Answers a held promise for the save and nothing for any other command.
  const view = await renderSetting(
    ENABLED_SNAPSHOT,
    (command, payload): unknown => {
      if (command !== "dictation_set_cleanup_instructions") {
        return undefined;
      }
      return new Promise((resolve) => {
        answer = () => {
          resolve({
            ...ENABLED_SNAPSHOT,
            cleanupInstructions: asked(payload, "instructions"),
          });
        };
      });
    },
  );
  const field = view.getByRole("textbox", { name: cleanupInstructions.title });
  const value = () => (field instanceof HTMLTextAreaElement ? field.value : "");
  fireEvent.change(field, { target: { value: "Use British spelling." } });
  await act(async () => {
    fireEvent.blur(field);
  });
  fireEvent.change(field, {
    target: { value: "Use British spelling. Keep fragments." },
  });
  await act(async () => {
    answer?.(undefined);
    await nextMacrotask();
  });
  expect(value()).toBe("Use British spelling. Keep fragments.");
});

test("instructions the native side refuses say so beside the field", async () => {
  const view = await renderSetting(ENABLED_SNAPSHOT, (command) => {
    if (command === "dictation_set_cleanup_instructions") {
      throw new TypeError(
        "cleanup instructions are longer than stella AI accepts",
      );
    }
    return undefined;
  });
  const field = view.getByRole("textbox", { name: cleanupInstructions.title });
  fireEvent.change(field, {
    target: { value: "Keep my sentence fragments." },
  });
  await act(async () => {
    fireEvent.blur(field);
  });
  expect((await view.findByRole("alert")).textContent).toBe(
    cleanupInstructions.saveFailed,
  );
});

test("the speaker picks a cleanup model from the organization's list, or automatic", async () => {
  const picked: unknown[] = [];
  const view = await renderSetting(ENABLED_SNAPSHOT, (command, payload) => {
    if (command === "dictation_get_cleanup_models") {
      return CLEANUP_MODELS;
    }
    if (command !== "dictation_set_cleanup_model") {
      return undefined;
    }
    picked.push(payload);
    return { ...ENABLED_SNAPSHOT, cleanupModel: asked(payload, "model") };
  });
  await view.findByRole("combobox", { name: cleanupModel.title });
  expect(
    view.container.querySelector("#dictation-cleanup-model-description")
      ?.textContent,
  ).toBe(cleanupModel.automaticDescription);

  const listbox = await openSelect(view, cleanupModel.title);
  // Automatic, chosen, then the organization's models in the list's order.
  const options = within(listbox).getAllByRole("option");
  expect(options).toHaveLength(3);
  expect(options[0]?.getAttribute("aria-selected")).toBe("true");
  expect(options[0]?.textContent).toContain(cleanupModel.automatic);
  expect(options[1]?.textContent).toBe("Claude Haiku 4.5");
  expect(options[2]?.textContent).toBe("Claude Sonnet 4.5");
  const sonnet = within(listbox).getByRole("option", {
    name: "Claude Sonnet 4.5",
  });
  await act(async () => {
    fireEvent.pointerDown(sonnet, { pointerType: "mouse" });
    fireEvent.click(sonnet);
  });
  await waitFor(() => {
    expect(picked).toEqual([{ model: "anthropic::claude-sonnet-4-5" }]);
  });
  await waitFor(() => {
    expect(
      view.container.querySelector("#dictation-cleanup-model-description")
        ?.textContent,
    ).toBe(cleanupModel.chosenDescription);
  });

  const again = await openSelect(view, cleanupModel.title);
  const automatic = within(again).getByRole("option", {
    name: cleanupModel.automatic,
  });
  await act(async () => {
    fireEvent.pointerDown(automatic, { pointerType: "mouse" });
    fireEvent.click(automatic);
  });
  await waitFor(() => {
    expect(picked).toEqual([
      { model: "anthropic::claude-sonnet-4-5" },
      { model: null },
    ]);
  });
});

test("a chosen model the organization no longer offers reads as automatic, and the page says so", async () => {
  const view = await renderSetting(
    { ...ENABLED_SNAPSHOT, cleanupModel: "openai::gpt-5" },
    (command) =>
      command === "dictation_get_cleanup_models" ? CLEANUP_MODELS : undefined,
  );
  const select = await view.findByRole("combobox", {
    name: cleanupModel.title,
  });
  expect(select.textContent).toBe(cleanupModel.automatic);
  expect(
    view.container.querySelector("#dictation-cleanup-model-description")
      ?.textContent,
  ).toBe(cleanupModel.withdrawn);
});

test("a stored model stays visible, as replaced by automatic, when the organization offers none", async () => {
  const view = await renderSetting(
    { ...ENABLED_SNAPSHOT, cleanupModel: "openai::gpt-5" },
    (command) =>
      command === "dictation_get_cleanup_models" ? { models: [] } : undefined,
  );
  const select = await view.findByRole("combobox", {
    name: cleanupModel.title,
  });
  expect(select.textContent).toBe(cleanupModel.automatic);
  expect(
    view.container.querySelector("#dictation-cleanup-model-description")
      ?.textContent,
  ).toBe(cleanupModel.withdrawn);
});

test("instructions and the model are offered only while cleanup runs", async () => {
  const view = await renderSetting(
    { ...ENABLED_SNAPSHOT, cleanup: false },
    (command) =>
      command === "dictation_get_cleanup_models" ? CLEANUP_MODELS : undefined,
  );
  await act(nextMacrotask);
  expect(
    view.queryByRole("textbox", { name: cleanupInstructions.title }),
  ).toBeNull();
  expect(view.queryByRole("combobox", { name: cleanupModel.title })).toBeNull();
});

const { instructionPhrases, stopPhrases, voicePhrases } =
  defaultMessages.dictation;

test("hands-free offers stop phrases: the built-in ones until the speaker lists their own", async () => {
  const saved: unknown[] = [];
  const view = await renderSetting(ENABLED_SNAPSHOT, (command, payload) => {
    if (command !== "dictation_set_stop_phrases") {
      return undefined;
    }
    saved.push(payload);
    return {
      ...ENABLED_SNAPSHOT,
      stopPhrases: {
        builtIn: ENABLED_SNAPSHOT.stopPhrases.builtIn,
        mode: "own",
        phrases: ["hotovo, odeslat"],
      },
    };
  });
  const field = view.getByRole("textbox", { name: stopPhrases.phrases });
  expect(field.getAttribute("placeholder")).toBe(
    "konec diktátu\nend dictation\nstop dictation",
  );

  fireEvent.change(field, { target: { value: " hotovo, odeslat \n\n" } });
  await act(async () => {
    fireEvent.blur(field);
  });
  await waitFor(() => {
    expect(saved).toEqual([
      { choice: { mode: "own", phrases: ["hotovo, odeslat"] } },
    ]);
  });
  const stored = view.getByRole("textbox", { name: stopPhrases.phrases });
  expect(stored instanceof HTMLTextAreaElement && stored.value).toBe(
    "hotovo, odeslat",
  );

  // Emptied, the field goes back to the built-in phrases.
  fireEvent.change(stored, { target: { value: "" } });
  await act(async () => {
    fireEvent.blur(stored);
  });
  await waitFor(() => {
    expect(saved).toEqual([
      { choice: { mode: "own", phrases: ["hotovo, odeslat"] } },
      { choice: { mode: "builtIn" } },
    ]);
  });
});

test("stop phrases can be turned off, and a list the native side refuses is said so", async () => {
  const saved: unknown[] = [];
  const view = await renderSetting(ENABLED_SNAPSHOT, (command, payload) => {
    if (command !== "dictation_set_stop_phrases") {
      return undefined;
    }
    saved.push(payload);
    const choice = asked(payload, "choice");
    if (typeof choice === "object" && choice !== null && "phrases" in choice) {
      throw new TypeError("a phrase needs at least two words");
    }
    return {
      ...ENABLED_SNAPSHOT,
      stopPhrases: {
        builtIn: ENABLED_SNAPSHOT.stopPhrases.builtIn,
        mode: "off",
      },
    };
  });
  const field = view.getByRole("textbox", { name: stopPhrases.phrases });
  fireEvent.change(field, { target: { value: "hotovo" } });
  await act(async () => {
    fireEvent.blur(field);
  });
  expect(await view.findByText(voicePhrases.saveFailed)).toBeTruthy();

  await act(async () => {
    view.getByRole("switch", { name: stopPhrases.title }).click();
  });
  await waitFor(() => {
    expect(saved.at(-1)).toEqual({ choice: { mode: "off" } });
  });
  await waitFor(() => {
    expect(
      view.queryByRole("textbox", { name: stopPhrases.phrases }),
    ).toBeNull();
  });
});

test("stop phrases are offered only with hands-free on", async () => {
  const view = await renderSetting({ ...ENABLED_SNAPSHOT, keyMode: "hold" });

  expect(view.queryByRole("switch", { name: stopPhrases.title })).toBeNull();
});

test("turning stop phrases on that the native side refuses says so", async () => {
  const view = await renderSetting(
    {
      ...ENABLED_SNAPSHOT,
      stopPhrases: {
        builtIn: ENABLED_SNAPSHOT.stopPhrases.builtIn,
        mode: "off",
      },
    },
    (command) => {
      if (command === "dictation_set_stop_phrases") {
        throw new TypeError("the preference could not be stored");
      }
      return undefined;
    },
  );
  await act(async () => {
    view.getByRole("switch", { name: stopPhrases.title }).click();
  });
  expect(await view.findByText(voicePhrases.saveFailed)).toBeTruthy();
});

test("an edit made while stop phrases save stays in the field", async () => {
  let answer: (() => void) | undefined;
  const saved = new Promise<void>((resolve) => {
    answer = resolve;
  });
  // Async throughout, so it answers the reads itself.
  const view = await renderSetting(ENABLED_SNAPSHOT, async (command) => {
    if (command === "dictation_get_snapshot") {
      return ENABLED_SNAPSHOT;
    }
    if (command === "dictation_learned_get") {
      return { fixes: [] };
    }
    if (command !== "dictation_set_stop_phrases") {
      return undefined;
    }
    await saved;
    return {
      ...ENABLED_SNAPSHOT,
      stopPhrases: {
        builtIn: ENABLED_SNAPSHOT.stopPhrases.builtIn,
        mode: "own",
        phrases: ["hotovo, odeslat"],
      },
    };
  });
  const field = view.getByRole("textbox", { name: stopPhrases.phrases });
  fireEvent.change(field, { target: { value: "hotovo, odeslat" } });
  await act(async () => {
    fireEvent.blur(field);
  });
  fireEvent.change(field, { target: { value: "hotovo, odeslat\nkonec teď" } });
  await act(async () => {
    answer?.();
    await nextMacrotask();
  });
  const value = view.getByRole("textbox", { name: stopPhrases.phrases });
  expect(value instanceof HTMLTextAreaElement && value.value).toBe(
    "hotovo, odeslat\nkonec teď",
  );
});

test("instruction phrases are offered with cleanup off too, and saved on their own command", async () => {
  const saved: unknown[] = [];
  const snapshot = { ...ENABLED_SNAPSHOT, cleanup: false };
  const view = await renderSetting(snapshot, (command, payload) => {
    if (command !== "dictation_set_instruction_phrases") {
      return undefined;
    }
    saved.push(payload);
    return {
      ...snapshot,
      instructionPhrases: {
        builtIn: snapshot.instructionPhrases.builtIn,
        mode: "own",
        phrases: ["uprav to takto"],
      },
    };
  });
  const field = view.getByRole("textbox", { name: instructionPhrases.phrases });
  expect(field.getAttribute("placeholder")).toBe(
    "pokyn k úpravě\ncleanup instruction",
  );

  fireEvent.change(field, { target: { value: "uprav to takto" } });
  await act(async () => {
    fireEvent.blur(field);
  });
  await waitFor(() => {
    expect(saved).toEqual([
      { choice: { mode: "own", phrases: ["uprav to takto"] } },
    ]);
  });
  // Each list has its own row: the stop phrases' field is untouched.
  const stop = view.getByRole("textbox", { name: stopPhrases.phrases });
  expect(stop instanceof HTMLTextAreaElement && stop.value).toBe("");
});

test("Windows says where the speech model runs, and why on the processor after a crash", async () => {
  const messages = defaultMessages.dictation.speechBackend;
  const crashed = await renderSetting({
    ...ENABLED_SNAPSHOT,
    speechBackend: "cpuAfterGpuCrash",
  });
  await waitFor(() => {
    expect(crashed.getByText(messages.title)).toBeTruthy();
  });
  expect(crashed.getByText(messages.cpuAfterGpuCrash)).toBeTruthy();
  crashed.unmount();

  // One failed start moves only this session, so the lockout line is not
  // shown for it.
  const failedNow = await renderSetting({
    ...ENABLED_SNAPSHOT,
    speechBackend: "cpuForThisSession",
  });
  await waitFor(() => {
    expect(failedNow.getByText(messages.cpuForThisSession)).toBeTruthy();
  });
  expect(failedNow.queryByText(messages.cpuAfterGpuCrash)).toBeNull();
  failedNow.unmount();

  const gpu = await renderSetting({
    ...ENABLED_SNAPSHOT,
    speechBackend: "gpu",
  });
  await waitFor(() => {
    expect(gpu.getByText(messages.gpu)).toBeTruthy();
  });
  gpu.unmount();

  // A Mac has no choice to show.
  const mac = await renderSetting(ENABLED_SNAPSHOT);
  await waitFor(() => {
    expect(mac.getByText(defaultMessages.dictation.speechModel)).toBeTruthy();
  });
  expect(mac.queryByText(messages.title)).toBeNull();
});

const { cleanupPlace } = defaultMessages.dictation;

/** An account with local agents and Claude Code connected. */
const PLACED_SNAPSHOT = { ...ENABLED_SNAPSHOT, cleanupComputerMiss: null };

const placeDescription = (view: { container: HTMLElement }) =>
  view.container.querySelector("#dictation-cleanup-place-description");

test("where cleanup runs is not offered without local agents, unless this computer was chosen before", async () => {
  const view = await renderSetting(ENABLED_SNAPSHOT);
  expect(view.queryByRole("combobox", { name: cleanupPlace.title })).toBeNull();
  expect(view.getByText(cleanupInCloudDescription)).toBeTruthy();
  cleanup();

  const chosen = await renderSetting({
    ...ENABLED_SNAPSHOT,
    cleanupPlace: "computer",
  });
  expect(
    chosen.getByRole("combobox", { name: cleanupPlace.title }),
  ).toBeTruthy();
  expect(chosen.getByRole("note").textContent).toBe(
    `${cleanupPlace.nowInCloud} ${cleanupPlace.reason.notOffered}`,
  );
});

test("a role without AI is told that no cleanup runs, not that the cloud does it", async () => {
  const withheld = { ...ENABLED_SNAPSHOT, cleanupComputerMiss: "notPermitted" };
  const view = await renderSetting(withheld);
  expect(view.queryByRole("combobox", { name: cleanupPlace.title })).toBeNull();
  cleanup();

  const chosen = await renderSetting({ ...withheld, cleanupPlace: "computer" });
  expect(chosen.getByRole("note").textContent).toBe(
    cleanupPlace.reason.notPermitted,
  );
});

test("the speaker chooses where cleanup runs, and the line says where the text goes", async () => {
  const picked: unknown[] = [];
  const view = await renderSetting(PLACED_SNAPSHOT, (command, payload) => {
    if (command !== "dictation_set_cleanup_place") {
      return undefined;
    }
    picked.push(payload);
    return { ...PLACED_SNAPSHOT, cleanupPlace: asked(payload, "place") };
  });
  // Automatic follows Claude Code here, so the text goes to its account.
  expect(placeDescription(view)?.textContent).toBe(
    cleanupPlace.computerDescription,
  );
  // The switch no longer says the text goes through stella only.
  expect(view.getByText(cleanupDescription)).toBeTruthy();

  const listbox = await openSelect(view, cleanupPlace.title);
  const options = within(listbox).getAllByRole("option");
  expect(options).toHaveLength(3);
  expect(options[0]?.getAttribute("aria-selected")).toBe("true");
  expect(options[0]?.textContent).toContain(cleanupModel.automatic);
  expect(options[1]?.textContent).toBe(cleanupPlace.computer);
  expect(options[2]?.textContent).toBe(cleanupPlace.cloud);
  const cloud = within(listbox).getByRole("option", {
    name: cleanupPlace.cloud,
  });
  await act(async () => {
    fireEvent.pointerDown(cloud, { pointerType: "mouse" });
    fireEvent.click(cloud);
  });
  await waitFor(() => {
    expect(picked).toEqual([{ place: "cloud" }]);
  });
  await waitFor(() => {
    expect(placeDescription(view)?.textContent).toBe(
      cleanupPlace.cloudDescription,
    );
  });
});

test.each([
  ["Claude Code is not connected", { cleanupComputerMiss: "notConnected" }],
  ["a cloud model is chosen", { cleanupModel: "anthropic::claude-sonnet-4-5" }],
])("automatic says the text goes to the cloud when %s", async (_case, over) => {
  const view = await renderSetting({ ...PLACED_SNAPSHOT, ...over });
  expect(placeDescription(view)?.textContent).toBe(
    cleanupPlace.cloudDescription,
  );
  expect(view.queryByRole("note")).toBeNull();
});

test.each([
  ["answerRefused", "lastInCloud"],
  ["failed", "lastInCloud"],
  ["notReady", "lastInCloud"],
  ["slower", "lastInCloud"],
  ["usageLimit", "lastInCloud"],
] as const)(
  "with this computer chosen, a last cleanup in the cloud says why: %s",
  async (reason, when) => {
    const view = await renderSetting({
      ...PLACED_SNAPSHOT,
      cleanupFallback: reason,
      cleanupPlace: "computer",
    });
    expect(view.getByRole("note").textContent).toBe(
      `${cleanupPlace[when]} ${cleanupPlace.reason[reason]}`,
    );
    // The fallback itself is said too, above the reason.
    expect(placeDescription(view)?.textContent).toStartWith(
      cleanupPlace.computerDescription,
    );
  },
);

test("a reason that still stands is said before any cleanup ran, and one that is gone is not", async () => {
  const standing = await renderSetting({
    ...PLACED_SNAPSHOT,
    cleanupComputerMiss: "notConnected",
    cleanupFallback: "slower",
    cleanupPlace: "computer",
  });
  expect(standing.getByRole("note").textContent).toBe(
    `${cleanupPlace.nowInCloud} ${cleanupPlace.reason.notConnected}`,
  );
  cleanup();

  const connected = await renderSetting({
    ...PLACED_SNAPSHOT,
    cleanupFallback: "notConnected",
    cleanupPlace: "computer",
  });
  expect(connected.queryByRole("note")).toBeNull();
});
